import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, type Session } from './harness.ts'
import { tx } from '../apps/server/src/db.ts'
import { advance, locked, reconcileStops, submit } from '../apps/server/src/tasks.ts'
import { request, session } from '../apps/web/src/common.tsx'
import type { Detail, Task, Report } from '@linker/contracts'

const files = [{ name: 'counts.md', content_base64: 'eA==' }]
async function prepare(t: TestContext) {
  const f = await fixture()
  t.after(() => f.close())
  const owner = await f.login('lead', 3001)
  const peer = await f.login('peer', 3002)
  const project = await owner.post('/projects', { name: '任务评审', prefix: 'WAKE' })
  const root = '/projects/' + project.id
  const invitation = await owner.post(root + '/invitations', { target_github_login: 'peer' })
  await peer.post('/invitations/' + invitation.token + '/accept')
  const add = async (user: Session, grant = true) => {
    const agent = await user.post('/me/agents', { name: '分析', kind: 'codex' })
    if (grant) await user.post(root + '/agents', { agent_id: agent.id })
    const device = crypto.randomUUID()
    await f.pool.query('UPDATE agents SET device_id=$1 WHERE id=$2', [device, agent.id])
    return { user: user.me.id, agent: agent.id, device }
  }
  const worker = await add(peer)
  const create = (fields: object = {}) =>
    owner.post(root + '/tasks', {
      title: '任务',
      goal: '核对',
      dispatch: true,
      ...fields,
    }) as Promise<Task>
  const route = (item: Task) => root + '/tasks/' + item.id
  const detail = (item: Task) => owner.get(route(item)) as Promise<Detail>
  const intake = (accepting_tasks: boolean) =>
    peer.request('PATCH', '/me/agents/' + worker.agent, { accepting_tasks })
  return { f, owner, peer, root, project, worker, add, create, route, detail, intake }
}

test('recipient hands a task only to their authorized Agent and confirms their own manual stop', async (t) => {
  const { owner, peer, worker, create, add, route, detail } = await prepare(t)
  const theirs = await add(owner)
  const privateAgent = await add(peer, false)
  const task = await create({ assignee_user_id: peer.me.id })
  const path = route(task) + '/handoff'
  const body = { agent_id: worker.agent, stop_note: '已停止手动核对' }
  await owner.post(path, { ...body, agent_id: theirs.agent }, task.version, 403)
  await peer.post(path, { ...body, agent_id: theirs.agent }, task.version, 403)
  await peer.post(path, { ...body, agent_id: privateAgent.agent }, task.version, 403)
  await peer.post(path, { agent_id: worker.agent }, task.version, 422)
  const next = await peer.post(path, body, task.version, 200, 'handoff-once')
  assert.deepEqual(await peer.post(path, body, task.version, 200, 'handoff-once'), next)
  assert.equal(next.owner_id, owner.me.id)
  assert.equal(next.generation, task.generation + 1)
  assert.equal(next.assignee_agent_id, worker.agent)
  const after = await detail(task)
  assert.equal(after.events.filter((e) => e.event_type === 'handed_off').length, 1)
  assert.equal(after.attempts[0].status, 'stopped')
  assert.equal(after.attempts[1].status, 'queued')
  assert.equal(after.pending_stops, 0)
})

test('an offline unoffered attempt can be withdrawn immediately, a lease or external job cannot', async (t) => {
  const { f, owner, peer, worker, create, route, detail } = await prepare(t)
  for (const evidence of ['none', 'lease', 'external', 'offer', 'legacy']) {
    const task = await create({ assignee_agent_id: worker.agent })
    const id = (await detail(task)).attempts[0].id
    const fact = {
      lease: "lease_expires_at=now()-interval '1 second'",
      external: "external_job_id='simulated'",
      offer: 'offered_at=now()',
      legacy: 'tracks_offer=false',
    }[evidence]
    if (fact) await f.pool.query('UPDATE attempts SET ' + fact + ' WHERE id=$1', [id])
    const next = await owner.post(
      route(task) + '/reassign',
      { assignee_user_id: peer.me.id },
      task.version,
    )
    const old = (await f.pool.query('SELECT * FROM attempts WHERE id=$1', [id])).rows[0]
    if (evidence === 'none') {
      assert.equal(next.stage, 'in_progress')
      assert.equal(next.pending_stops, 0)
      assert.equal(old.stop_proof_json.signal, 'never_offered')
    } else {
      assert.equal(next.stage, 'queued')
      assert.equal(next.pending_stops, 1)
      assert.equal(old.stop_confirmed_at, null)
    }
  }
})

test('manual handoff acknowledged during recovery wakes exactly once on return to service', async (t) => {
  const { f, owner, peer, create, route, detail } = await prepare(t)
  const task = await create({ assignee_user_id: peer.me.id })
  const next = await owner.post(
    route(task) + '/reassign',
    { assignee_user_id: owner.me.id },
    task.version,
  )
  const old = (await detail(task)).attempts[0]
  await f.restart(true)
  await peer.post(route(task) + '/stops/' + old.id + '/confirm-manual', { note: '已停止' }, next.version)
  const waiting = await detail(task)
  assert.equal(waiting.stage, 'queued')
  assert(waiting.wait_reasons?.includes('recovery'))
  await f.restart(false)
  await Promise.all([reconcileStops(f.context), reconcileStops(f.context)])
  const resumed = await detail(task)
  assert.equal(resumed.stage, 'in_progress')
  assert.equal(resumed.events.filter((e) => e.event_type === 'unblocked').length, 1)
})

for (const early of [true, false])
  test('question and child are independent, ' + (early ? 'answer first' : 'child first'), async (t) => {
    const { f, owner, project, worker, create, route, detail, intake } = await prepare(t)
    const parent = await create({ assignee_agent_id: worker.agent })
    const child = await create({ parent_task_id: parent.id })
    // Only the device transport is simulated. Use the normal submit transaction,
    // real project lock, lease, grant, task events, receipt files and review API.
    const report = async (type: 'question' | 'delivery') =>
      tx(f.pool, async (db) => {
        await db.query('SELECT FROM projects WHERE id=$1 FOR UPDATE', [project.id])
        const row = await locked(db, project.id, parent.id)
        const result = await db.query(
          "UPDATE attempts SET status='running',offered_at=clock_timestamp(),lease_expires_at=now()+interval '60 seconds' WHERE task_id=$1 AND status='queued' AND NOT awaiting_release RETURNING id",
          [parent.id],
        )
        assert.equal(result.rowCount, 1)
        const base = {
          attempt_id: result.rows[0].id,
          generation: row.generation,
          message_id: crypto.randomUUID(),
          external_session_id: crypto.randomUUID(),
        }
        const payload: Extract<Report, { type: 'question' | 'delivery' }> =
          type === 'question'
            ? { ...base, type, question: '使用哪种口径？' }
            : { ...base, type, summary: '核对完成', files }
        const current = await advance(db, worker, row, 'in_progress', 'received')
        await submit(
          f.context,
          db,
          worker,
          current,
          type === 'question' ? 'ask' : 'deliver',
          payload,
          payload,
        )
      })
    await report('question')
    const waiting = await detail(parent)
    assert.deepEqual(waiting.wait_reasons?.sort(), ['answer', 'dependency'])
    const question = waiting.events.find((e) => e.event_type === 'question')!
    await intake(false)
    const answer = async () => {
      const state = await detail(parent)
      await owner.post(
        route(parent) + '/questions/' + question.id + '/answer',
        { answer: '类别等权' },
        state.version,
      )
      const next = await detail(parent)
      assert(next.wait_reasons?.includes('paused'))
      assert(!next.wait_reasons?.includes('answer'))
      assert.equal(next.attempts.length, 2)
    }
    if (early) await answer()
    await owner.post(
      route(child) + '/deliveries',
      { generation: child.generation, summary: '子结果', files },
      child.version,
    )
    await owner.post(
      route(child) + '/deliveries/1/review',
      { decision: 'approved' },
      (await detail(child)).version,
    )
    if (!early) {
      const still = await detail(parent)
      assert.equal(still.stage, 'waiting_answer')
      assert.equal(still.attempts.length, 1)
      assert.equal(still.attempts[0].status, 'waiting')
      await answer()
    }
    await f.restart(false)
    await intake(true)
    await Promise.all([reconcileStops(f.context), reconcileStops(f.context)])
    const after = await detail(parent)
    assert.equal(after.attempts.length, 2)
    const queued = async () =>
      (await f.pool.query("SELECT * FROM attempts WHERE task_id=$1 AND status='queued'", [parent.id]))
        .rows[0]
    const wake = await queued()
    assert.equal(wake.awaiting_release, false)
    assert.equal(wake.instruction, '类别等权')
    assert.equal(wake.handoff_json[0].summary, '子结果')
    await report('delivery')
    await intake(false)
    await owner.post(
      route(parent) + '/deliveries/1/review',
      { decision: 'rejected', comment: '补一张表', rework_mode: 'clarify_only' },
      (await detail(parent)).version,
    )
    const rejected = await detail(parent)
    assert.equal(rejected.deliveries[0].review_comment, '补一张表')
    assert(rejected.wait_reasons?.includes('paused'))
    assert.equal((await queued()).awaiting_release, true)
    await intake(true)
    await reconcileStops(f.context)
    assert.equal((await queued()).instruction, '补一张表')
    assert.equal((await queued()).awaiting_release, false)
    assert.equal((await detail(parent)).attempts.length, 3)
  })

test('a truncated create response reuses one key, a new command or account gets a fresh key', async (t) => {
  const { owner, peer, root } = await prepare(t)
  const original = globalThis.fetch
  const keys: string[] = []
  let user = owner
  session(user.me)
  try {
    globalThis.fetch = async (_url, options) => {
      if (String(_url).startsWith('http')) return original(_url, options)
      const key = new Headers(options?.headers).get('Idempotency-Key')!
      keys.push(key)
      const task = await user.post(
        root + '/tasks',
        JSON.parse(String(options?.body)),
        undefined,
        201,
        key,
      )
      return keys.length === 1 || keys.length === 4
        ? new Response('{"id":', { status: 201 })
        : Response.json(task, { status: 201 })
    }
    const send = (op: string) =>
      request(root + '/tasks', 'POST', { title: '创建', goal: '去重' }, undefined, op)
    await assert.rejects(send('first'))
    await send('first')
    await send('first')
    assert.equal(keys[0], keys[1])
    assert.notEqual(keys[1], keys[2])
    await assert.rejects(send('second'))
    user = peer
    session(peer.me)
    await send('second')
    assert.notEqual(keys[3], keys[4])
  } finally {
    globalThis.fetch = original
  }
  assert.equal((await owner.get(root + '/tasks')).length, 4)
})
