import { test } from 'node:test'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { pair } from '../apps/connector/src/client.ts'
import { grantChange } from './grants.ts'
import type { Gateway, Device, Job } from '@linker/contracts'
import assert from 'node:assert/strict'
import { collaborationInput, device, type Detail } from '@linker/contracts'
import { parsePlan } from '../apps/connector/src/collaboration.ts'
import type { Connector } from '../apps/connector/src/client.ts'
import { fixture } from './harness.ts'
import { closeClients, team, watch } from './collaboration-fixture.ts'
import { migrate } from '../apps/server/src/db.ts'

test('bounded worker indexes, acyclic graph, strict plan and report shape', () => {
  const step = { worker: 1, title: 'verify', goal: 'check', depends_on: [] }
  const scope = { phase: 'plan' as const, max_tasks: 2, workers: [{ name: 'agent', kind: 'claude' }] }
  const planned = {
    type: 'planned',
    attempt_id: crypto.randomUUID(),
    message_id: crypto.randomUUID(),
    generation: 1,
    external_session_id: crypto.randomUUID(),
    plan: { tasks: [step] },
  }
  assert.equal(device.parse(planned).type, 'planned')
  assert.equal(device.safeParse({ ...planned, files: [] }).success, false)
  for (const tasks of [
    [],
    [{ ...step, worker: 2 }],
    [{ ...step, depends_on: [1] }],
    [step, { ...step, depends_on: [1, 1] }],
    [{ ...step, depends_on: [2] }, step],
    [step, step, step],
    [{ ...step, requires_code_write: true }],
    [{ ...step, agent_id: crypto.randomUUID() }],
    [{ ...step, task_materials: [] }],
  ]) {
    assert.throws(() => parsePlan(JSON.stringify({ tasks }), scope))
  }
  const lead = crypto.randomUUID()
  assert.equal(
    collaborationInput.safeParse({
      title: 'task',
      goal: 'review',
      lead_agent_id: lead,
      agent_ids: [lead.toUpperCase()],
      max_tasks: 1,
    }).success,
    false,
  )
})

test('real Connector plan, concurrent execution, serial approval and one fresh synthesis', async (t) => {
  const f = await fixture()
  const clients: Connector[] = []
  t.after(async () => {
    try {
      await closeClients(clients)
    } finally {
      await f.close()
    }
  })
  const { p, owner, partner, request, lead, first, second, detail, stage, review, children } =
    await team(f, clients)
  const api = p + '/collaborations'
  await owner.post(p + '/memories', {
    membership_id: (await owner.get(p)).membership_id,
    scope: 'project',
    body: 'private-memory-marker',
  })
  const message = await owner.post(p + '/room/messages', { body: 'unshared-chat-marker' })
  const body = { ...request, goal: 'hold-work', message_id: message.id }
  await owner.post(api, body, message.version + 1, 409)
  await owner.post(api, { ...request, max_tasks: 9 }, undefined, 422)
  await owner.post(api, { ...request, agent_ids: [crypto.randomUUID()] }, undefined, 403)
  await owner.post(api, { ...request, attachments: [] }, undefined, 422)
  assert.equal((await owner.get(p + '/tasks')).length, 0)
  const key = crypto.randomUUID()
  const start = () => owner.post(api, body, message.version, 200, key)
  const [root, replay] = await Promise.all([start(), start()])
  assert.equal(root.id, replay.id)
  await owner.post(api, body, message.version, 409)
  assert.equal((await owner.get(p + '/room')).messages[0].linked_task_id, root.id)
  const [a, b, c] = await watch(
    () => children(root.id),
    (rows) => rows.length === 3 && rows[0].stage === 'in_progress' && rows[1].stage === 'in_progress',
  )
  assert.equal(c.stage, 'queued')
  assert.deepEqual(c.blocked_by, [a.id, b.id])
  assert.equal(a.owner_id, owner.me.id)
  assert.equal(a.creator_id, partner.me.id)
  assert.equal(a.assignee_agent_id, first.id)
  assert.equal(b.assignee_agent_id, second.id)
  assert.equal((await detail(root.id)).deliveries.length, 0)
  assert.equal((await detail(root.id)).collaboration_root, root.id)
  await owner.post(
    p + '/tasks',
    { title: 'escape', goal: 'delegate', parent_task_id: root.id },
    undefined,
    403,
  )
  await owner.post(p + '/tasks/' + c.id + '/reassign', { assignee_agent_id: lead.id }, c.version, 403)
  await owner.request(
    'DELETE',
    p + '/tasks/' + c.id + '/dependencies',
    { upstream_task_id: a.id, dep_type: 'serial' },
    c.version,
    undefined,
    403,
  )
  first.release('work')
  second.release('work')
  const one = await stage(a.id, 'in_review')
  const two = await stage(b.id, 'in_review')
  await partner.post(
    p + '/tasks/' + a.id + '/deliveries/1/review',
    { decision: 'approved' },
    one.version,
    403,
  )
  await review(one, '修订后的结论')
  const revised = await watch(
    () => detail(a.id),
    (v) => v.deliveries.length === 2,
  )
  await review(revised)
  assert.equal((await detail(c.id)).stage, 'queued')
  assert.equal(first.calls().length, 2)
  await review(two)
  const serial = await stage(c.id, 'in_review')
  assert.equal(serial.deliveries[0].summary, '核验 修订后的结论，独立复核')
  assert.equal(lead.calls().length, 1)
  await review(serial)
  const final: Detail = await stage(root.id, 'in_review')
  assert.equal(final.attempts.length, 2)
  assert.equal(final.deliveries.length, 1)
  assert.match(final.deliveries[0].summary, /^汇总 .*核验/)
  assert.equal(lead.calls().length, 2)
  assert.notEqual(lead.calls()[0].sid, lead.calls()[1].sid)
  assert.equal(lead.calls()[1].payload.approved_results.length, 3)
  assert.equal(lead.calls()[1].payload.goal, 'hold-work')
  for (const call of [...lead.calls(), ...first.calls(), ...second.calls()]) {
    assert.doesNotMatch(
      JSON.stringify(call),
      /unshared-chat-marker|private-memory-marker|hidden_alias|evidence-only|private-evidence-body/,
    )
    for (const result of call.payload.approved_results ?? []) assert.deepEqual(result.evidence, [])
  }
  await review(final)
  assert.equal((await detail(root.id)).stage, 'done')
  await migrate(f.pool)
  assert.equal((await start()).id, root.id)
  assert.equal((await children(root.id)).length, 3)
})

test('server independently enforces authority, budget, receipt replay and stop boundaries', async (t) => {
  const f = await fixture()
  const clients: Connector[] = []
  const { owner, partner, request, first, second, p, children, detail, stage } = await team(f, clients)
  const agent = await partner.post('/me/agents', { name: 'protocol lead', kind: 'claude' })
  await partner.post(p + '/agents', { agent_id: agent.id, work_dir_alias: 'classified' })
  const credentials = await pair(
    f.base.replace('http:', 'ws:'),
    (await partner.post('/me/agents/' + agent.id + '/pair-code')).code,
  )
  const ws = new WebSocket(credentials.url + '/api/v1/connector')
  t.after(async () => {
    ws.terminate()
    try {
      await closeClients(clients)
    } finally {
      await f.close()
    }
  })
  const packets: Gateway[] = []
  ws.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
  const send = (msg: Device) => ws.send(JSON.stringify(msg))
  async function next<T extends Gateway['type']>(type: T) {
    const index = await watch(
      () => packets.findIndex((row) => row.type === type),
      (i) => i !== -1,
    )
    return packets.splice(index, 1)[0] as Extract<Gateway, { type: T }>
  }
  await once(ws, 'open')
  send({
    type: 'hello',
    device_token: credentials.device_token,
    capabilities: {
      kind: 'claude',
      version: 'fixture',
      resume: true,
      slots: 1,
      reliable_receipts: true,
      collaboration: true,
    },
  })
  await next('reconcile')
  send({ type: 'reconcile', active: [] })
  await next('heartbeat')
  const start = async () => {
    const root = await owner.post(p + '/collaborations', {
      ...request,
      lead_agent_id: agent.id,
      agent_ids: [first.id],
      max_tasks: 1,
    })
    const job: Job = await next('dispatch')
    assert.equal(job.task_id, root.id)
    assert.deepEqual(job.collaboration, {
      phase: 'plan',
      max_tasks: 1,
      workers: [{ name: '分析员', kind: 'claude' }],
    })
    assert.equal(job.work_dir_alias, null)
    assert.deepEqual(job.shared_dirs_json, [])
    const { attempt_id, generation, auth_version } = job
    send({ type: 'received', attempt_id, generation, auth_version })
    const { start_id } = await next('prepare_start')
    send({ type: 'confirm_start', attempt_id, generation, auth_version, start_id })
    assert.equal((await next('start')).materials, undefined)
    return {
      root,
      job,
      report: {
        type: 'planned' as const,
        attempt_id,
        generation,
        message_id: crypto.randomUUID(),
        external_session_id: crypto.randomUUID(),
      },
    }
  }
  const step = { worker: 1, title: 'single', goal: 'one', depends_on: [] }
  for (const tasks of [[step, step], [{ ...step, worker: 2 }]]) {
    const { root, report } = await start()
    send({ ...report, plan: { tasks } })
    assert.equal((await next('ack')).accepted, false)
    assert.equal((await detail(root.id)).stage, 'todo')
    assert.deepEqual(await children(root.id), [])
  }
  const obsolete = await start()
  await grantChange(partner, p, { agent_id: first.id }, true)
  await grantChange(partner, p, { agent_id: first.id })
  send({ ...obsolete.report, plan: { tasks: [step] } })
  assert.equal((await next('ack')).code, 'forbidden')
  assert.deepEqual(await children(obsolete.root.id), [])
  const { root, report, job } = await start()
  const packet = { ...report, plan: { tasks: [step] } }
  send(packet)
  assert.equal((await next('ack')).accepted, true)
  send(packet)
  assert.equal((await next('ack')).accepted, true)
  send({
    type: 'report_check',
    report_id: packet.message_id,
    attempt_id: packet.attempt_id,
    generation: packet.generation,
    auth_version: job.auth_version,
  })
  assert.equal((await next('report_status')).action, 'accepted')
  send({ ...packet, plan: { tasks: [{ ...step, title: 'edited' }] } })
  assert.equal((await next('ack')).code, 'conflict')
  send({ ...packet, message_id: crypto.randomUUID() })
  assert.equal((await next('ack')).accepted, false)
  const branches = await children(root.id)
  assert.equal(branches.length, 1)
  assert.equal(branches[0].assignee_agent_id, first.id)
  assert.equal(second.calls().length, 0)
  await stage(branches[0].id, 'in_review')
  ws.close()
  await once(ws, 'close')
  const path = p + '/tasks/' + root.id
  const current = await detail(root.id)
  await partner.post(path + '/cancel', {}, current.version, 403)
  await owner.post(path + '/cancel', {}, current.version, 202)
  const stopped = await stage(root.id, 'cancelled')
  assert.deepEqual(
    stopped.attempts.map((a) => a.status),
    ['completed', 'stopped'],
  )
  assert.equal((await detail(branches[0].id)).stage, 'cancelled')
})

test('an invalid model response cannot dispatch, and one worker never exceeds its single slot', async (t) => {
  const f = await fixture()
  const clients: Connector[] = []
  t.after(async () => {
    try {
      await closeClients(clients)
    } finally {
      await f.close()
    }
  })
  const { p, owner, request, lead, first, second, children, stage, detail } = await team(f, clients)
  const api = p + '/collaborations'
  const invalid = await owner.post(api, { ...request, max_tasks: 1 })
  const rejected = await stage(invalid.id, 'todo')
  assert.equal(rejected.attempts[0].status, 'failed')
  assert.deepEqual(await children(invalid.id), [])
  assert.equal(first.calls().length + second.calls().length, 0)
  const root = await owner.post(api, { ...request, goal: 'hold-work', agent_ids: [first.id] })
  await watch(
    () => first.calls(),
    (calls) => calls.length === 1,
  )
  const branches = await children(root.id)
  assert.deepEqual(
    branches
      .slice(0, 2)
      .map((task) => task.stage)
      .sort(),
    ['in_progress', 'queued'],
  )
  const queued = branches.slice(0, 2).find((task) => task.stage === 'queued')
  assert(queued?.wait_reasons?.includes('capacity'))
  assert.equal(branches[2].stage, 'queued')
  assert(branches[2].wait_reasons?.includes('dependency'))
  assert.equal(second.calls().length, 0)
  const current = await detail(root.id)
  await owner.post(p + '/tasks/' + root.id + '/cancel', {}, current.version, 202)
  await stage(root.id, 'cancelled')
  assert((await children(root.id)).every((task) => task.stage === 'cancelled'))
  assert.equal(first.calls().length, 1)
  assert.equal(lead.calls().length, 2)
})
