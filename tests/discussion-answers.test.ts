import { writeFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { fixture } from './harness.ts'
import { pickAgent, translatePicks, recipients } from '../apps/web/src/selected-agents.ts'

test('a selected identity follows edited prefixes, never a pasted namesake', () => {
  const tags = pickAgent('@', '@小王 ', [], 'one', 0, 3)
  const moved = translatePicks('@小王 ', ' 🙂@小王 ', tags)
  assert.deepEqual(recipients(' 🙂@小王 ', moved, [{ id: 'one' }]), [{ id: 'one', start: 2, end: 5 }])
  assert.deepEqual(translatePicks('@小王 ', '@小王子 ', tags), [])
  assert.deepEqual(translatePicks('@小王 ', 'xx @小王', tags), [])
})

test('file and task questions require explicit picks and publish only on the original thread', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const a = await f.login('alice', 981),
    b = await f.login('bob', 982)
  const { id } = await a.post('/projects', { name: 'QA', prefix: 'ASK' })
  const p = '/projects/' + id
  const { token } = await a.post(p + '/invitations', { target_github_login: 'bob' })
  await b.post('/invitations/' + token + '/accept')
  const agent = await b.post('/me/agents', { name: 'Assistant', kind: 'claude' })
  await b.post(p + '/agents', { agent_id: agent.id })
  const cred = await pair(
    f.base.replace('http:', 'ws:'),
    (await b.post('/me/agents/' + agent.id + '/pair-code')).code,
  )
  const client = new Connector(new Inbox(join(f.root, 'ask')), cred, {
    kind: 'claude',
    slots: 1,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs: {},
  })
  t.after(async () => {
    client.disconnect()
    for (const r of client.inbox.status()) await client.adapter.interrupt(String(r.attempt_id))
    client.inbox.close()
  })
  client.connect()
  for (let i = 0; i < 125 && !client.online; i++) await wait(40)
  assert(client.online)
  const run = async (messageId: string) =>
    (await f.pool.query('SELECT * FROM answer_runs WHERE message_id=$1', [messageId])).rows[0]
  async function status(msg: string, expected: string) {
    for (let i = 0; i < 190; i++) {
      const r = await run(msg)
      if (r.status === expected) return r
      await wait(50)
    }
    assert.fail('unexpected ' + (await run(msg)).status + ' expected ' + expected)
  }
  const space = (await a.get(p + '/files')).sources.find((s: { scope: string }) => s.scope === 'project')
  const file_path = '研究.md',
    ref = { source_type: 'space', source_ref: space.source_ref, file_path }
  await a.post(p + '/space-files', {
    space_id: space.source_ref,
    file_path,
    mode: 'upload',
    audience: 'project',
    content_base64: Buffer.from('报告内容 其它未选内容').toString('base64'),
  })
  const endpoint = p + '/comments'
  const ask = [{ id: agent.id, start: 0, end: 10 }]
  const note = {
    ...ref,
    body: '@Assistant 请分析',
    anchor_json: { type: 'text', quote: '报告内容' },
    mentions_json: [{ type: 'agent', id: agent.id }],
  }
  const no = await a.post(endpoint, note)
  assert.equal(await run(no.id), undefined)
  for (const [body, valid] of [
    ['@bob2 复核', false],
    ['@bob-2', false],
    ['@bob，复核', true],
    ['@bob2 和 @bob。', true],
  ] as const) {
    const tags = [{ type: 'member', id: b.me.id }]
    const n = await a.post(endpoint, { ...ref, body, mentions_json: tags })
    const {
      rows: [saved],
    } = await f.pool.query('SELECT mentions_json FROM file_comments WHERE id=$1', [n.id])
    assert.deepEqual(saved.mentions_json, valid ? tags : [])
  }
  await a.post(endpoint, { ...note, ask: [{ ...ask[0], start: 1 }] }, undefined, 409)
  const [{ auth_version, pairing_fingerprint }] = await a.get(p + '/agents')
  const binding = { id: agent.id, auth_version, pairing_fingerprint }
  for (const change of [{ auth_version: auth_version + 1 }, { pairing_fingerprint: '0'.repeat(64) }]) {
    const result = await a.post(
      endpoint,
      { ...note, ask, model_bindings: [{ ...binding, ...change }] },
      undefined,
      409,
    )
    assert.equal(result.error, 'recipient_changed')
    assert.equal((await f.pool.query('SELECT FROM answer_runs WHERE project_id=$1', [id])).rowCount, 0)
  }
  const q = await a.post(endpoint, {
    ...note,
    ask,
    model_bindings: [binding],
    body: '@Assistant wait_for_gate',
  })
  const running = await status(q.id, 'running')
  assert.match(running.context, /报告内容/)
  assert.doesNotMatch(running.context, /其它未选内容|研究.md/)
  await a.request('PATCH', endpoint + '/' + q.id, { body: '问题有变' }, q.version)
  await status(q.id, 'stopped')
  const first = await a.post(endpoint, { ...note, ask })
  await status(first.id, 'completed')
  const answers = (await a.get(endpoint + '?' + new URLSearchParams(ref))).filter(
    (x: any) => x.author_agent_id,
  )
  assert.equal(answers.length, 1)
  assert.equal(answers[0].parent_comment_id, first.id)
  assert.equal(answers[0].author_agent_id, agent.id)
  assert.equal(answers[0].body, 'verified response')
  const task = await a.post(p + '/tasks', { title: '分析问题', goal: '分析', assignee_user_id: a.me.id })
  const url = p + '/tasks/' + task.id
  const input = { message: '@Assistant 请解释', mentions: [{ kind: 'agent', id: agent.id }], ask }
  const key = crypto.randomUUID()
  await a.post(url + '/session/messages', input, undefined, 200, key)
  await a.post(url + '/session/messages', input, undefined, 200, key)
  const evt = (await a.get(url)).events.find((x: any) => x.payload_json.message === input.message)
  await status(evt.id, 'completed')
  const after = await a.get(url)
  assert.equal(
    after.events.filter((x: any) => x.payload_json.reply_to === evt.id && x.actor_agent_id === agent.id)
      .length,
    1,
  )
  assert.equal(after.stage, task.stage)
  assert.equal((await f.pool.query('SELECT FROM chat_messages')).rowCount, 0)
  assert.equal((await f.pool.query('SELECT FROM tasks')).rowCount, 1)

  const t2 = await a.post(p + '/tasks', {
    title: '核对',
    goal: 'old_goal wait_for_gate',
    acceptance: 'keep',
    assignee_agent_id: agent.id,
    dispatch: true,
  })
  const path = p + '/tasks/' + t2.id
  const read = () => a.get(path)
  for (let i = 0; i < 120 && (await read()).stage !== 'in_progress'; i++) await wait(50)
  const active = await read()
  assert.equal(active.stage, 'in_progress')
  const old = active.attempts[0]
  const replace = { goal: 'replacement', generation: t2.generation, attempt_id: old.id }
  await b.post(path + '/guide', replace, active.version, 403)
  await a.post(path + '/guide', { ...replace, attempt_id: crypto.randomUUID() }, active.version, 409)
  await a.post(path + '/guide', replace, active.version)
  await a.post(path + '/guide', replace, active.version, 412)
  for (let i = 0; i < 210 && (await read()).stage !== 'in_review'; i++) await wait(50)
  const end = await read()
  assert.equal(end.stage, 'in_review')
  assert.equal(end.attempts[0].status, 'stopped')
  assert.equal(end.generation, t2.generation + 1)
  assert.equal(end.acceptance, 'keep')
  assert.match(end.goal, /replacement/)
  assert(!end.goal.includes('old_goal'))
  const {
    rows: [order],
  } = await f.pool.query(
    `SELECT a.stop_confirmed_at<=b.offered_at safe FROM attempts a JOIN attempts b USING(task_id)
   WHERE a.id=$1 AND b.id=$2`,
    [old.id, end.attempts[1].id],
  )
  assert(order.safe)

  await b.request('PATCH', '/me/agents/' + agent.id, { accepting_tasks: false })
  const delivered = end.events.find((e: any) => e.event_type === 'delivered')
  assert(delivered)
  await a.post(path + '/session/messages', { ...input, delivery_round: 1, reply_to: delivered.id })
  const discussion = (await read()).events.find((e: any) => e.payload_json.reply_to === delivered.id)
  const pending = discussion.answers[0]
  assert.equal(pending.state, 'paused')
  const queued = await run(discussion.id)
  assert.equal(queued.id, pending.id)
  assert.deepEqual(JSON.parse(queued.context).delivery, { round: 1, summary: end.deliveries[0].summary })
  const cancel = p + '/discussion-answers/' + pending.id + '/cancel'
  await b.post(cancel, {}, undefined, 404)
  await a.post(cancel)
  assert.equal((await run(discussion.id)).status, 'stopped')
  await b.request('PATCH', '/me/agents/' + agent.id, { accepting_tasks: true })

  const r = p + '/room'
  for (const action of ['allow', 'add']) {
    const { revision } = (await b.get(r)).agents[0]
    await b.post(r + '/agents/' + agent.id, { revision, action })
  }
  const parent = await a.post(r + '/messages', {
    body: '@Assistant wait_for_gate',
    mentions: [{ type: 'agent', ...ask[0] }],
    targets: [agent.id],
  })
  const firstRun = await status(parent.id, 'running')
  const correct = r + '/answers/' + firstRun.id
  const follow = { instruction: '请改成第二种' }
  await b.post(correct + '/guide', follow, undefined, 404)
  const second = await a.post(correct + '/guide', follow)
  await a.post(correct + '/guide', follow, undefined, 409)
  await status(parent.id, 'stopped')
  await a.post(correct + '/retry', {}, undefined, 409)
  writeFileSync(join(client.inbox.home, 'release'), 'go')
  const replacement = await status(second.id, 'completed')
  const previous = await run(parent.id)
  assert(previous.stop_confirmed_at && previous.stop_confirmed_at <= replacement.offered_at)
  assert.equal(replacement.predecessor, previous.id)
  const history = (await a.get(r)).messages
  assert(history.some((x: any) => x.id === second.id && x.body.includes('改成第二种')))
  assert.equal(history.filter((x: any) => x.author_agent_id).length, 1)
  assert.equal(history.find((x: any) => x.author_agent_id).reply_to, second.id)
})

test('removing either identical label retains only the other owner selected at that position', () => {
  const tags = [
    { id: 'one', start: 0, end: 2 },
    { id: 'two', start: 3, end: 5 },
  ]
  assert.deepEqual(translatePicks('@A @A 问题', '@A 问题', tags, 0), [{ id: 'two', start: 0, end: 2 }])
  assert.deepEqual(translatePicks('@A @A 问题', '@A 问题', tags, 3), [tags[0]])
  assert.deepEqual(translatePicks('@A @A 问题', '@A 问题', tags), [])
})
