import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Detail, TaskThread } from '@linker/contracts'
import { fixture } from './harness.ts'

test('dispatch, task discussion, participant inbox and revocation share a single timeline', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('originator', 2001)
  const b = await f.login('reviewer', 2002)
  const c = await f.login('colleague', 2003)
  const p = await a.post('/projects', { name: '语言模型评测', prefix: 'LLM2' })
  const path = '/projects/' + p.id
  for (const who of [b, c]) {
    const invite = await a.post(path + '/invitations', { target_github_login: who.me.github_login })
    await who.post('/invitations/' + invite.token + '/accept')
  }
  const task = await a.post(path + '/tasks', {
    title: '核对样本数量',
    goal: '核对每一批的样本数',
    assignee_user_id: b.me.id,
    dispatch: true,
  })
  const real = path + '/tasks/' + task.id
  const base = real + '/session'
  const notes = base + '/messages'
  const read = (user: typeof a) => user.get('/me/threads') as Promise<TaskThread[]>
  const [start] = await read(b)
  assert(start.active && start.mine && start.received && start.unread)
  assert.equal(start.id, task.id)
  assert.equal(start.read_seq,0)
  assert.equal(start.first_unread_seq,1)
  assert.equal(start.membership_id,(await b.get(path)).membership_id)
  await b.post(base + '/read',{seq:start.last_seq,membership_id:(await a.get(path)).membership_id},undefined,404)
  await b.post(base + '/read',{seq:1,membership_id:start.membership_id})
  const [partial]=await b.get('/me/threads?project_id='+p.id)
  assert.equal(partial.read_seq,1)
  assert.equal(partial.first_unread_seq,2)
  assert.equal((await b.get(real)).read_seq,1)
  assert.equal((await read(c))[0].mine, false)
  await b.post(base + '/read', { seq: start.last_seq })
  assert.equal((await read(b))[0].unread, false)
  await b.post(base + '/read', { seq: start.last_seq + 1 }, undefined, 404)
  const payload = { message: '请 @colleague 复核', mentions: [{ kind: 'member', id: c.me.id }] }
  await a.post(notes, payload, undefined, 200, 'publish-once')
  await a.post(notes, payload, undefined, 200, 'publish-once')
  const view = (await a.get(real)) as Detail
  assert.equal(view.version, task.version)
  assert.equal(view.events.filter((e) => e.event_type === 'message').length, 1)
  const first = view.events.at(-1)!
  const [inbox] = await read(c)
  assert(inbox.mine && inbox.unread)
  assert.equal(inbox.preview, payload.message)
  assert((await read(b))[0].unread)
  await b.post(notes, { message: '数量一致', reply_to: first.id })
  await b.request('PATCH', notes + '/' + first.id, { message: '不能改写' }, 1, undefined, 404)
  await a.request('PATCH', notes + '/' + first.id, { message: '已收到' }, 1)
  await a.request('DELETE', notes + '/' + first.id, undefined, 1, undefined, 412)
  await a.request('DELETE', notes + '/' + first.id, undefined, 2)
  const fresh = (await b.get(real)) as Detail
  const items = fresh.events.filter((e) => e.event_type === 'message')
  assert.equal(items[0].payload_json.deleted, true)
  assert.equal(items[0].payload_json.message, undefined)
  assert.equal(items[1].payload_json.reply_to, first.id)
  assert.equal(items[1].payload_json.message, '数量一致')
  const [projectThread]=await a.get('/me/threads?project_id='+p.id)
  assert(projectThread.participant_ids.includes(start.membership_id))
  assert(projectThread.participants.some((label:string)=>label.includes('@reviewer')))
  await a.post(notes,{message:'引用尚未交付',delivery_round:1},undefined,404)
  await a.post(notes,{message:'引用不存在的文件',source_comment_id:task.id},undefined,404)
  const other = await a.post('/projects', { name: '其他项目', prefix: 'DEV' })
  const secret = await a.post('/projects/' + other.id + '/tasks', {
    title: '另一测试',
    goal: '不跨项目公开',
    dispatch: true,
  })
  await a.post(notes, { message: '引用', reference: secret.id }, undefined, 404)
  assert.equal((await a.get('/me/threads?project_id='+p.id)).length,1)
  await b.get('/me/threads?project_id='+other.id,404)
  assert.equal((await read(b)).length, 1)
  // Reassign can be the first dispatch. A later return to the backlog must
  // keep the old executor's stop request visible even without a chat message.
  const draft = await a.post(path + '/tasks', {
    title: '复核样本划分',
    goal: '检查是否有重复样本',
    dispatch: false,
  })
  const move = path + '/tasks/' + draft.id + '/reassign'
  const started = await a.post(move, { assignee_user_id: c.me.id }, draft.version)
  await a.post(move, { assignee_user_id: a.me.id, dispatch: false }, started.version)
  const previous = (await read(c)).find((x) => x.id === draft.id)
  assert(previous?.active && previous.mine && previous.received && previous.stage === 'todo')
  const membership = path + '/members/' + b.me.id
  const effect = await a.get(membership + '/impact')
  await a.post(membership + '/change', { action: 'remove', impact: effect.impact, replacement: a.me.id })
  assert.deepEqual(await read(b), [])
  await b.get(real, 404)
  await b.post(notes, { message: '不能再发' }, undefined, 404)
  const [stop] = await b.get('/me/stops')
  assert(stop)
  await b.post('/me/stops/' + stop.id + '/confirm-manual', { note: '已停止' })
  await f.restart(false)
  assert.equal((await read(a)).find((x) => x.id === task.id)?.id, task.id)
  assert.equal(
    (await a.get(real)).events.filter((e: Detail['events'][number]) => e.event_type === 'message')
      .length,
    2,
  )
})
