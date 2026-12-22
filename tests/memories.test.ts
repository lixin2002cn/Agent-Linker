import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, type Session } from './harness.ts'
import { memoryPacket } from '../apps/server/src/memory-context.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'

test('memory budget counts escaped data and excludes whole entries without clipping existing input', () => {
  const candidates = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    scope: 'task',
    version: 2,
    body: '简短',
  }))
  const packet = memoryPacket(candidates, 64000)
  assert.equal(packet.ids.length, 8)
  assert.equal(memoryPacket(candidates, 1).content, '')
  candidates[0].body = '\n'.repeat(1500)
  candidates[1].body = '"'.repeat(1500)
  const escaped = memoryPacket(candidates, 12000)
  assert(escaped.content.length <= 4096)
  assert(escaped.ids.includes('0') && !escaped.ids.includes('1') && escaped.ids.includes('2'))
})

test('scoped memory CRUD, source validity, membership cutoffs, project and private isolation survive a restart', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('maintainer', 9221),
    b = await f.login('participant', 9222)
  const project = await a.post('/projects', { name: '口径', prefix: 'MEM' })
  const p = '/projects/' + project.id,
    path = p + '/memories'
  const invite = async (who: Session) => {
    const token = (await a.post(p + '/invitations', { target_github_login: who.me.github_login })).token
    await who.post('/invitations/' + token + '/accept')
    return (await who.get(p)).membership_id
  }
  const owner = (await a.get(p)).membership_id
  const save = (scope: string, body: string, extra: object = {}, status = 200) =>
    a.post(path, { membership_id: owner, scope, body, ...extra }, undefined, status)
  const rule = await save('project', '共同目标')
  const msg = await a.post(p + '/room/messages', { body: '引用这句话' })
  const source = { id: msg.id, version: msg.version }
  const note = await save('room', '群内保存', { source })
  await save('room', '群内手工')
  await save('private', '本人手工')
  const member = await invite(b)
  const create = (scope: string, body: string, extra: object = {}, status = 200) =>
    b.post(path, { membership_id: member, scope, body, ...extra }, undefined, status)
  await create('project', '越权', {}, 403)
  await create('room', '越界', { source }, 404)
  await b.request('DELETE', path + '/' + note.id, undefined, 1, undefined, 404)
  assert.deepEqual(
    (await b.get(path)).map((x: { body: string }) => x.body),
    ['共同目标'],
  )
  await b.request('PATCH', path + '/' + rule.id, { body: '越权编辑' }, 1, undefined, 403)
  const agent = await b.post('/me/agents', { name: 'Helper', kind: 'claude' })
  await b.post(p + '/agents', { agent_id: agent.id })
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true}' WHERE id=$1`,
    [agent.id],
  )
  const privateMessage = await b.post(p + '/private-threads', {
    agent_id: agent.id,
    membership_id: member,
    body: '受限原文',
  })
  const privateSource = { id: privateMessage.id, version: privateMessage.version }
  const secret = await create('private', '受限摘录', { source: privateSource })
  await save('private', '冒认', { source: privateSource }, 404)
  await create('room', '冒认', { source: privateSource }, 404)
  await save('project', '冒认', { source: privateSource }, 422)
  await a.request('DELETE', path + '/' + secret.id, undefined, 1, undefined, 404)
  assert.doesNotMatch(JSON.stringify(await a.get(path)), /受限/)
  await f.restart(false)
  assert.match(JSON.stringify(await b.get(path)), /受限摘录/)
  assert.doesNotMatch(
    JSON.stringify(
      (await f.pool.query("SELECT response_json FROM task_events WHERE event_type='command'")).rows,
    ),
    /受限摘录/,
  )
  await b.request(
    'DELETE',
    p + '/private-threads/' + privateMessage.thread_id + '/messages/' + privateMessage.id,
    undefined,
    privateMessage.version,
  )
  assert.doesNotMatch(JSON.stringify(await b.get(path)), /受限/)
  await a.request('PATCH', path + '/' + rule.id, { body: '新目标' }, 1)
  await a.request('PATCH', path + '/' + rule.id, { body: '过期版本' }, 1, undefined, 412)
  await a.request('DELETE', path + '/' + rule.id, undefined, 2)
  assert.equal((await b.get(path)).length, 0)
  await a.request('PATCH', p + '/room/messages/' + msg.id, { body: '编辑后的原文' }, msg.version)
  assert.doesNotMatch(JSON.stringify(await a.get(path)), /群内保存|引用这句话/)
  await save('room', '过期', { source }, 404)
  const task = await a.post(p + '/tasks', { title: '复核', goal: '按口径评估', dispatch: true })
  const topic = p + '/tasks/' + task.id
  await a.post(topic + '/session/messages', { message: '基线版本' })
  const e = (await a.get(topic)).events.find((e: { event_type: string }) => e.event_type === 'message')
  const origin = { task_id: task.id, source: { id: e.id, version: 1 } }
  await save('task', '基线摘录', origin)
  await create('task', '无权修改', origin, 403)
  await a.request('PATCH', topic + '/session/messages/' + e.id, { message: '修改基线' }, 1)
  assert.doesNotMatch(JSON.stringify(await a.get(path)), /基线摘录/)
  const other = '/projects/' + (await a.post('/projects', { name: '外部', prefix: 'EXT' })).id
  await a.post(
    other + '/memories',
    {
      membership_id: (await a.get(other)).membership_id,
      scope: 'task',
      body: '跨项目',
      task_id: task.id,
    },
    undefined,
    404,
  )
  await create('private', '前成员私有')
  const impact = p + '/members/' + b.me.id
  await a.post(impact + '/change', {
    action: 'remove',
    impact: (await a.get(impact + '/impact')).impact,
    replacement: a.me.id,
  })
  await b.get(path, 404)
  assert.notEqual(await invite(b), member)
  assert.deepEqual(await b.get(path), [])
  await create('private', '旧页面', {}, 403)
})

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean) {
  const deadline = Date.now() + 15000
  for (;;) {
    const value = await read()
    if (ok(value)) return value
    if (Date.now() > deadline) assert.fail('Missing transition: ' + JSON.stringify(value))
    await delay(50)
  }
}

test('Connector delivers only authorized memory to CLI stdin and drops a withdrawn prior task session', async (t) => {
  const f = await fixture()
  const user = await f.login('executor', 9223)
  const { id: project } = await user.post('/projects', { name: '记忆投递', prefix: 'RCL' })
  const p = '/projects/' + project,
    room = p + '/room',
    path = p + '/memories'
  const membership_id = (await user.get(p)).membership_id
  const { id } = await user.post('/me/agents', { name: 'A', kind: 'claude' })
  await user.post(p + '/agents', { agent_id: id })
  const credential = await pair(
    f.base.replace('http:', 'ws:'),
    (await user.post('/me/agents/' + id + '/pair-code')).code,
  )
  const home = join(f.root, 'agent'),
    inbox = new Inbox(home)
  const client = new Connector(inbox, credential, {
    kind: 'claude',
    slots: 1,
    dirs: {},
    executable: resolve('tests/fixtures/cli.mjs'),
  })
  t.after(async () => {
    client.disconnect()
    for (const row of inbox.status()) await client.adapter.interrupt(String(row.attempt_id))
    await delay(60)
    inbox.close()
    await f.close()
  })
  client.connect()
  await until(async () => client.online, Boolean)
  async function manage(action: string) {
    const { revision } = (await user.get(room)).agents.find((x: { id: string }) => x.id === id)
    await user.post(room + '/agents/' + id, { action, revision })
  }
  await manage('allow')
  await manage('add')
  const save = (scope: string, body: string, extra: object = {}) =>
    user.post(path, { membership_id, scope, body, ...extra })
  const run = (message: string, state = 'completed') =>
    until(
      async () =>
        (await f.pool.query('SELECT * FROM answer_runs WHERE message_id=$1', [message])).rows[0],
      (x) => x?.status === state,
    )
  const cli = (sid: string) => JSON.parse(readFileSync(join(home, 'session-' + sid), 'utf8'))
  const ask = async (body = '核对') =>
    user.post(room + '/messages', {
      body: '@A ' + body,
      mentions: [{ type: 'agent', id, start: 0, end: 2 }],
      targets: [id],
    })
  const projectEntry = await save('project', 'PROJECT_MARK')
  const paused = await save('project', 'PAUSED_MARK', { enabled: false })
  const origin = await user.post(room + '/messages', { body: 'original group message' })
  await save('room', 'ROOM_MARK', { source: { id: origin.id, version: origin.version } })
  await save('private', 'PERSONAL_MARK')
  const draft = await user.post(p + '/tasks', { title: '核对', goal: '执行目标', assignee_agent_id: id })
  const task = p + '/tasks/' + draft.id
  const taskEntry = await save('task', 'TASK_MARK', { task_id: draft.id })
  const another = await user.post(p + '/tasks', {
    title: '另一任务',
    goal: '其他目标',
    assignee_agent_id: id,
  })
  await save('task', 'OTHER_TASK', { task_id: another.id })
  const anotherProject =
    '/projects/' + (await user.post('/projects', { name: '第二组', prefix: 'SND' })).id
  await user.post(anotherProject + '/memories', {
    membership_id: (await user.get(anotherProject)).membership_id,
    scope: 'project',
    body: 'OTHER_PROJECT',
  })
  const first = await run((await ask()).id)
  const group = cli(first.external_session_id).discussion_excerpt
  assert.match(group, /ROOM_MARK/)
  assert.match(group, /PROJECT_MARK/)
  assert.doesNotMatch(group, /PERSONAL_MARK|TASK_MARK|OTHER_|PAUSED_MARK/)
  assert.equal(first.context, '')
  assert.deepEqual(new Set(first.memory_ids).size, 2)
  const privateChat = p + '/private-threads'
  const start = () => user.post(privateChat, { agent_id: id, membership_id, body: '我的问题' })
  const personal = await start()
  const privateInput = cli((await run(personal.id)).external_session_id).discussion_excerpt
  assert.match(privateInput, /PERSONAL_MARK/)
  assert.doesNotMatch(privateInput, /ROOM_MARK|TASK_MARK|OTHER_/)
  await save('private', 'SOURCE_SECRET', { source: { id: personal.id, version: 1 } })
  const follow = await user.post(privateChat + '/' + personal.thread_id + '/messages', { body: '继续' })
  assert.match(cli((await run(follow.id)).external_session_id).discussion_excerpt, /SOURCE_SECRET/)
  assert.doesNotMatch(
    cli((await run((await start()).id)).external_session_id).discussion_excerpt,
    /SOURCE_SECRET/,
  )
  await user.post(task + '/session/messages', {
    message: '@A 单独核对',
    mentions: [{ id, kind: 'agent' }],
    ask: [{ id, start: 0, end: 2 }],
  })
  const question = (await user.get(task)).events.find(
    (e: { event_type: string }) => e.event_type === 'message',
  )
  const discussion = cli((await run(question.id)).external_session_id).discussion_excerpt
  assert.match(discussion, /TASK_MARK/)
  assert.match(discussion, /PROJECT_MARK/)
  assert.doesNotMatch(discussion, /ROOM_MARK|PERSONAL_MARK|SOURCE_SECRET|OTHER_/)
  const status = () =>
    until(
      () => user.get(task),
      (x) => x.stage === 'in_review',
    )
  await user.post(task + '/dispatch', {}, (await user.get(task)).version)
  const reviewed = await status()
  const session = (detail: typeof reviewed) => inbox.get(detail.attempts.at(-1).id)!.external_session_id!
  const input = cli(session(reviewed))
  assert.equal(input.goal, '执行目标')
  assert.match(input.approved_follow_up, /TASK_MARK/)
  assert.match(input.approved_follow_up, /PROJECT_MARK/)
  assert.doesNotMatch(JSON.stringify(input), /ROOM_MARK|PERSONAL_MARK|SOURCE_SECRET|OTHER_|PAUSED_MARK/)
  await user.request('DELETE', path + '/' + taskEntry.id, undefined, 1)
  await user.post(
    task + '/deliveries/1/review',
    { decision: 'rejected', comment: '再检查一次' },
    reviewed.version,
  )
  const next = await status()
  assert.notEqual(session(next), session(reviewed))
  assert.doesNotMatch(JSON.stringify(cli(session(next))), /TASK_MARK|SOURCE_SECRET/)
  await user.request('PATCH', path + '/' + paused.id, { enabled: true }, 1)
  const late = await f.login('later', 9224)
  const invitation = await user.post(p + '/invitations', { target_github_login: 'later' })
  await late.post('/invitations/' + invitation.token + '/accept')
  const afterJoin = cli((await run((await ask()).id)).external_session_id)
  assert.match(afterJoin.discussion_excerpt, /PAUSED_MARK/)
  assert.doesNotMatch(afterJoin.discussion_excerpt, /ROOM_MARK|original group message/)
  await save('room', 'MANUAL_ROOM')
  await manage('remove')
  await manage('add')
  assert.doesNotMatch(
    cli((await run((await ask()).id)).external_session_id).discussion_excerpt,
    /MANUAL_ROOM/,
  )
  const active = await ask('wait_for_gate')
  await until(
    async () =>
      (await f.pool.query('SELECT * FROM answer_runs WHERE message_id=$1', [active.id])).rows[0],
    (x) => x?.external_session_id && existsSync(join(home, 'session-' + x.external_session_id)),
  )
  await user.request('PATCH', path + '/' + projectEntry.id, { body: 'UPDATED_PROJECT' }, 1)
  await run(active.id, 'stopped')
  assert.equal(
    (await f.pool.query('SELECT FROM chat_messages WHERE reply_to=$1', [active.id])).rowCount,
    0,
  )
  const pending = await user.post(p + '/tasks', {
    title: 'wait_for_gate',
    goal: '复核',
    assignee_agent_id: id,
    dispatch: true,
  })
  const working = p + '/tasks/' + pending.id
  const live = await until(
    () => user.get(working),
    (d) => d.attempts.at(-1)?.status === 'running' && !!session(d),
  )
  assert.match(JSON.stringify(cli(session(live))), /UPDATED_PROJECT/)
  await user.request('PATCH', path + '/' + projectEntry.id, { enabled: false }, 2)
  const stopped = await until(
    () => user.get(working),
    (d) => d.attempts.at(-1)?.status === 'stopped',
  )
  assert.equal(stopped.stage, 'todo')
  assert.equal(stopped.deliveries.length, 0)
})

test('restoring a snapshot drops edited and deleted memory without exporting its text', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const owner = await f.login('restore', 9225)
  const p = '/projects/' + (await owner.post('/projects', { name: '恢复', prefix: 'SAV' })).id
  const membership_id = (await owner.get(p)).membership_id
  const path = p + '/memories'
  const keep = await owner.post(path, { membership_id, scope: 'project', body: 'unchanged text' })
  const deleted = await owner.post(path, { membership_id, scope: 'private', body: 'deleted text' })
  const edited = await owner.post(path, { membership_id, scope: 'private', body: 'edited text' })
  const { captureSql, restrictSql } = await import(
    new URL('../scripts/recovery-boundary.mjs', import.meta.url).href
  )
  const { catalogSql } = await import(new URL('../scripts/backup-catalog.mjs', import.meta.url).href)
  const schema = (
    await f.pool.query(`SELECT tablename name FROM pg_tables WHERE schemaname='public'
    UNION ALL SELECT table_name||'.'||column_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name IN ('space_files','discussion_preparations','discussion_file_runs')`)
  ).rows.map((r) => r.name)
  const db = await f.pool.connect()
  try {
    const catalog = (await db.query(catalogSql(schema))).rows[0].jsonb_build_object
    assert.equal(catalog.counts.memories, 3)
    await db.query('BEGIN')
    await db.query('DELETE FROM memories WHERE id=$1', [deleted.id])
    await db.query("UPDATE memories SET version=version+1,body='new version' WHERE id=$1", [edited.id])
    const snapshot = (await db.query(captureSql(schema))).rows[0].jsonb_build_object
    assert.doesNotMatch(JSON.stringify(snapshot), /edited text|deleted text|unchanged text|new version/)
    await db.query('ROLLBACK')
    const restrict = restrictSql(snapshot, schema)
    assert.match(restrict, /COMMIT;$/)
    await db.query(restrict.slice(0, -'COMMIT;'.length))
    assert.deepEqual((await db.query('SELECT id FROM memories')).rows, [{ id: keep.id }])
  } finally {
    await db.query('ROLLBACK')
    db.release()
  }
})
