import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './harness.ts'
import { migrate } from '../apps/server/src/db.ts'

test('only visible group messages reach search, cursors, replies and member summaries', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const a = await f.login('lead', 200),
    b = await f.login('peer', 201)
  const { id } = await a.post('/projects', { name: '人机讨论', prefix: 'ROOM' })
  const p = '/projects/' + id,
    r = p + '/room'
  const send = (body: string) => a.post(r + '/messages', { body })
  const before = await send('before joining')
  await b.get(r, 404)
  const invite = await a.post(p + '/invitations', { target_github_login: 'peer' })
  await b.post('/invitations/' + invite.token + '/accept')
  const empty = await b.get(r)
  assert.equal(empty.messages.length, 0)
  assert.deepEqual((await b.get('/me/rooms'))[0].authors, [])
  await b.get(r + '?around=' + before.seq, 404)
  await b.post(r + '/messages', { body: 'forged reply', reply_to: before.id }, undefined, 404)
  const key = crypto.randomUUID()
  const both = await Promise.all(
    [0, 1].map(() => a.post(r + '/messages', { body: '@unknown plain' }, undefined, undefined, key)),
  )
  assert.deepEqual(both[0], both[1])
  assert.equal((await b.get('/me/rooms'))[0].unread, 1)
  const msg = both[0]
  const reply = await b.post(r + '/messages', { body: 'reply', reply_to: msg.id })
  await b.post(r + '/read', { membership_id: empty.membership_id, through: reply.seq, muted: true })
  await b.post(r + '/read', { membership_id: empty.membership_id, through: msg.seq })
  const now = await b.get(r)
  assert.equal(now.read_seq, reply.seq)
  assert.equal(now.messages[0].can_reply, true)
  assert.deepEqual(now.messages[1].quote, { state: 'visible', seq: msg.seq })
  assert.equal(now.muted, true)
  assert.equal((await a.get(r)).muted, false)
  await b.request('DELETE', r + '/messages/' + msg.id, undefined, msg.version, undefined, 409)
  const edit = await a.request('PATCH', r + '/messages/' + msg.id, { body: 'revised' }, msg.version)
  await a.request('PATCH', r + '/messages/' + msg.id, { body: 'old' }, msg.version, undefined, 409)
  await a.request('DELETE', r + '/messages/' + msg.id, undefined, edit.version)
  const after = await b.get(r)
  assert.equal(after.messages[0].body, null)
  assert.equal(after.messages[1].reply_to, msg.id)
  assert.deepEqual(after.messages[1].quote, { state: 'deleted' })
  assert.equal(after.messages[1].body, 'reply')
  const old = (await b.get('/me/rooms'))[0]
  assert.equal(old.authors.length, 1)
  await migrate(f.pool)
  assert.deepEqual(await b.get(r), after)
  await Promise.all(Array.from({ length: 66 }, (_, i) => send('example-' + i)))
  const page = await b.get(r)
  assert.equal(page.messages.length, 60)
  assert(page.after)
  const next = await b.get(r + '?after=' + page.messages.at(-1).seq)
  assert.equal(next.messages[0].seq, page.messages.at(-1).seq + 1)
  assert.equal(next.messages.at(-1).seq, next.last_seq)
  const recent = await b.post(r + '/messages', { body: 'outside this page', reply_to: reply.id })
  const distant = await b.get(r + '?around=' + recent.seq)
  assert(distant.messages[0].seq > reply.seq)
  assert.deepEqual(distant.messages.at(-1).quote, { state: 'visible', seq: reply.seq })
  // A legacy row can reference a message from before this viewer joined.
  await f.pool.query('UPDATE chat_messages SET reply_to=$2 WHERE id=$1', [recent.id, before.id])
  const hidden = (await b.get(r + '?around=' + recent.seq)).messages.at(-1)
  assert.deepEqual(hidden.quote, { state: 'unavailable' })
  assert.equal(hidden.reply_to, null)
  assert(!JSON.stringify(hidden).includes('before joining'))
  assert.equal((await b.get(r + '?before=' + msg.seq)).messages.length, 0)
  assert.equal((await f.pool.query('SELECT count(*) FROM tasks')).rows[0].count, '0')
  const toTask = r + '/messages/' + before.id + '/to-task'
  const publicText = {
    title: 'Find',
    goal: 'Public summary',
    assignee_user_id: b.me.id,
    dispatch: false,
  }
  await b.post(toTask, publicText, before.version, 404)
  const converted = await a.post(toTask, publicText, before.version)
  assert(!JSON.stringify(await b.get(p + '/tasks/' + converted.id)).includes('before joining'))
  await a.post(toTask, publicText, before.version, 409)
  await a.request('DELETE', p + '/tasks/' + converted.id, undefined, converted.version)
  const m = p + '/members/' + b.me.id
  const { impact } = await a.get(m + '/impact')
  await a.post(m + '/change', { action: 'remove', impact })
  await b.get(r, 404)
  assert.equal((await b.get('/me/rooms')).length, 0)
  const i2 = await a.post(p + '/invitations', { target_github_login: 'peer' })
  await b.post('/invitations/' + i2.token + '/accept')
  assert.equal((await b.get(r)).messages.length, 0)
  await b.post(r + '/read', { membership_id: empty.membership_id, muted: true }, undefined, 403)
  await b.get(r + '?around=' + reply.seq, 404)
  await b.post(
    r + '/messages',
    { membership_id: empty.membership_id, body: '旧页面消息' },
    undefined,
    403,
  )
  await b.post(r + '/messages', { body: '旧版延迟消息' }, undefined, 409)
  const fresh = (await b.get(r)).membership_id
  await b.post(r + '/messages', { membership_id: fresh, body: '重邀后可见' })
  assert.deepEqual(
    (await b.get(r)).messages.map((m: { body: string }) => m.body),
    ['重邀后可见'],
  )
  const personal = await a.post('/projects', {
    name: '自用',
    prefix: 'SINGLE',
    project_type: 'personal',
  })
  await a.get('/projects/' + personal.id + '/room', 404)
})

test('a distant quoted reply is retained once, then expires on audience change', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const a = await f.login('moderator', 301),
    b = await f.login('newreader', 302)
  const { id } = await a.post('/projects', { name: '摘要', prefix: 'READ' })
  const p = '/projects/' + id,
    r = p + '/room'
  const worker = await a.post('/me/agents', { name: 'Note', kind: 'codex' })
  await a.post(p + '/agents', { agent_id: worker.id })
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true}' WHERE id=$1`,
    [worker.id],
  )
  for (const action of ['allow', 'add'])
    await a.post(r + '/agents/' + worker.id, { action, revision: (await a.get(r)).agents[0].revision })
  const first = await a.post(r + '/messages', { body: 'original-quote' })
  for (let i = 0; i < 29; i++) await a.post(r + '/messages', { body: 'intervening-' + i + '!' })
  const input = {
    body: '@Note summarize',
    targets: [worker.id],
    mentions: [{ type: 'agent', id: worker.id, start: 0, end: 5 }],
  }
  const msg = await a.post(r + '/messages', { ...input, reply_to: first.id })
  const lookup = async () =>
    (await f.pool.query('SELECT * FROM answer_runs WHERE message_id=$1', [msg.id])).rows[0]
  const queued = await lookup()
  assert.equal(queued.context.split('original-quote').length, 2)
  assert.doesNotMatch(queued.context, /intervening-0!/)
  const invitation = await a.post(p + '/invitations', { target_github_login: 'newreader' })
  await b.post('/invitations/' + invitation.token + '/accept')
  const stopped = await lookup()
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.context, '')
  assert.equal(stopped.question, '')
  const historical = await a.get(r)
  assert.equal(historical.messages[0].can_reply, false)
  assert.equal(historical.messages.at(-1).can_reply, false)
  assert.equal(historical.runs[0].requires_materials, false)
  await a.post(r + '/answers/' + queued.id + '/retry', {}, undefined, 403)
  await a.post(r + '/messages', { ...input, reply_to: first.id }, undefined, 404)
  const next = await a.post(r + '/messages', input)
  assert.equal((await a.get(r)).messages.at(-1).can_reply, true)
  assert.equal(
    (await f.pool.query('SELECT context FROM answer_runs WHERE message_id=$1', [next.id])).rows[0]
      .context,
    '',
  )
})
