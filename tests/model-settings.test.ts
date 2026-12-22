import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import type { Device, Gateway, Job, ModelCatalog } from '@linker/contracts'
import { pair, reportProbeFailure } from '../apps/connector/src/client.ts'
import { fixture, type Fixture, type Session } from './harness.ts'

const catalog: ModelCatalog = {
  models: [
    { id: 'private-one', label: 'Private One', efforts: ['low', 'high'], default_effort: 'low' },
    { id: 'private-two', label: 'Private Two', efforts: ['medium', 'xhigh'], default_effort: 'medium' },
  ],
  custom: false,
  local: { model: 'private-one', effort: 'low' },
}
const first = { model: 'private-one', effort: 'high' }
const second = { model: 'private-two', effort: 'xhigh' }
let f: Fixture, owner: Session, peer: Session, project: string
before(async () => {
  f = await fixture()
  owner = await f.login('agent-owner', 301)
  peer = await f.login('project-owner', 302)
  project = '/projects/' + (await peer.post('/projects', { name: 'LLM', prefix: 'LLM' })).id
  const { token } = await peer.post(project + '/invitations', {
    target_github_login: owner.me.github_login,
  })
  await owner.post('/invitations/' + token + '/accept')
})
after(async () => f?.close())

async function setup(t: TestContext, name: string, kind: 'codex' | 'gemini' | 'pi' = 'codex') {
  const { id } = await owner.post('/me/agents', { name, kind })
  const path = '/me/agents/' + id
  await owner.post(project + '/agents', { agent_id: id })
  const { code } = await owner.post(path + '/pair-code')
  const device = await pair(f.base.replace('http:', 'ws:'), code)
  const sockets: WebSocket[] = []
  t.after(() => {
    for (const ws of sockets) ws.terminate()
  })
  const connect = async (list: ModelCatalog | null = catalog, limit?: number) => {
    const ws = new WebSocket(device.url + '/api/v1/connector')
    sockets.push(ws)
    const packets: Gateway[] = []
    ws.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
    const send = (value: Device) => ws.send(JSON.stringify(value))
    async function next<T extends Gateway['type']>(type: T) {
      const deadline = Date.now() + 5000
      for (;;) {
        const index = packets.findIndex((p) => p.type === type)
        if (index >= 0) return packets.splice(index, 1)[0] as Extract<Gateway, { type: T }>
        if (Date.now() >= deadline)
          assert.fail('Missing ' + type + ', received ' + packets.map((p) => p.type))
        await delay(15)
      }
    }
    await once(ws, 'open')
    send({
      type: 'hello',
      device_token: device.device_token,
      capabilities: {
        kind,
        slots: 1,
        slot_limit: limit,
        resume: true,
        version: 'test',
        catalog: list ?? undefined,
      },
    })
    await next('reconcile')
    send({ type: 'reconcile', active: [] })
    await next('heartbeat')
    return { ws, next, send, packets }
  }
  const choose = (inference: unknown, status = 200) =>
    owner.request('PATCH', path, { inference }, undefined, undefined, status)
  const create = () =>
    peer.post(project + '/tasks', {
      title: 'Compare',
      goal: 'Test model',
      assignee_agent_id: id,
      dispatch: true,
    })
  return { id, path, connect, create, choose, device }
}

function receipt(offer: Job): Device {
  const { attempt_id, generation, auth_version } = offer
  return { type: 'received', attempt_id, generation, auth_version }
}

for (const kind of ['gemini', 'pi'] as const) {
  test(
    kind + ' missing executable withdraws stale capabilities and keeps settings for recovery',
    async (t) => {
      const { id, path, connect, choose, device } = await setup(t, 'Probe ' + kind, kind)
      const selection = { model: first.model, effort: null }
      const list = { ...catalog, image_inputs: { local: false, models: [first.model] } }
      const { ws } = await connect(list)
      await choose(selection)
      // A failed second launcher must never supersede a live device.
      await reportProbeFailure(device)
      assert.equal((await owner.get(path)).capabilities_json.discussion_images, true)
      ws.close()
      const until = Date.now() + 5000
      while ((await owner.get(path)).status !== 'offline') {
        assert(Date.now() < until)
        await delay(20)
      }
      assert.deepEqual((await owner.get(path)).catalog, list)
      const home = join(f.root, 'missing-' + kind)
      mkdirSync(home)
      writeFileSync(join(home, 'device.json'), JSON.stringify(device))
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          'apps/connector/src/cli.ts',
          'connect',
          '--home',
          home,
          '--bin',
          join(home, kind),
        ],
        {
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: home,
            GEMINI_API_KEY: 'test-only',
          },
          timeout: 12000,
        },
      )
      let errors = ''
      child.stderr.on('data', (s) => (errors += s.toString()))
      const [code] = await once(child, 'close')
      assert.equal(code, 1)
      assert.match(errors, /ENOENT|CLI not found/)
      const failed = await owner.get(path)
      assert.equal(failed.status, 'offline')
      assert.equal(failed.runtime.reason, 'cli_failed')
      assert.deepEqual(failed.inference, selection)
      assert.equal(failed.catalog, null)
      assert.equal(failed.catalog_reported_at, null)
      assert.deepEqual(failed.capabilities_json, {})
      assert.deepEqual(
        (await peer.get(project + '/agents')).find((a: { id: string }) => a.id === id).capabilities_json,
        {},
      )
      await connect(list)
      const restored = await owner.get(path)
      assert.equal(restored.status, 'online')
      assert.deepEqual(restored.inference, selection)
      assert.equal(restored.capabilities_json.discussion_images, true)
    },
  )
}

test('only a paired owner can select a supported model and mode; project peers cannot see the catalog', async (t) => {
  const { id, path, connect, choose } = await setup(t, 'Evaluation')
  const mcp = await owner.post('/me/agents', { name: 'Docs', kind: 'custom', mode: 'mcp' })
  for (const inference of [first, null])
    await owner.request('PATCH', '/me/agents/' + mcp.id, { inference }, undefined, undefined, 422)
  await choose(first, 422)
  const { ws } = await connect()
  await peer.get(path, 403)
  await peer.request('PATCH', path, { inference: first }, undefined, undefined, 403)
  await choose({ ...first, effort: 'xhigh' }, 422)
  await choose({ ...first, model: 'unknown' }, 422)
  await choose({ ...first, model: '--bad' }, 422)
  await choose(first)
  await owner.request('PATCH', path, { name: 'Updated', accepting_tasks: false })
  const personal = await owner.get(path)
  assert.deepEqual(personal.catalog, catalog)
  assert.deepEqual(personal.inference, first)
  assert(!('catalog' in personal.capabilities_json))
  assert.deepEqual(
    (await owner.get('/me/agents')).find((a: { id: string }) => a.id === id).inference,
    first,
  )
  for (const user of [peer, owner]) {
    const shared = (await user.get(project + '/agents')).find((a: { id: string }) => a.id === id)
    assert.equal(shared.capabilities_json.slots, 1)
    assert(!('catalog' in shared || 'inference' in shared))
    assert(!JSON.stringify(shared).includes('private-'))
  }
  ws.terminate()
  await choose({ ...second, effort: null })
  await choose(null)
  assert.equal((await owner.get(path)).inference, null)
  await choose(second)
  await owner.request('DELETE', path + '/device')
  const removed = await owner.get(path)
  assert.equal(removed.inference, null)
  assert.equal(removed.catalog, null)
  assert.deepEqual(removed.capabilities_json, {})
})

test('repeated offers keep their chosen model; the next turn in the same session gets the new mode', async (t) => {
  const { connect, create, choose } = await setup(t, 'Agent B')
  const initial = await connect()
  await choose(first)
  const task = await create()
  const offer = await initial.next('dispatch')
  assert.deepEqual(offer.inference, first)
  await choose(second)
  initial.ws.terminate()

  // Old and incompatible clients cannot claim an offer by replaying a saved receipt.
  for (const list of [null, { ...catalog, models: [catalog.models[1]] }]) {
    const old = await connect(list)
    old.send(receipt(offer))
    old.send({ type: 'heartbeat', active: [] })
    await old.next('heartbeat')
    assert(!old.packets.some((m) => m.type === 'dispatch' || m.type === 'start'))
    old.ws.terminate()
  }
  const active = await connect()
  assert.deepEqual(await active.next('dispatch'), offer)
  active.send(receipt(offer))
  await active.next('start')
  const session = crypto.randomUUID()
  active.send({
    type: 'question',
    question: 'More?',
    external_session_id: session,
    attempt_id: offer.attempt_id,
    generation: offer.generation,
    message_id: crypto.randomUUID(),
  })
  assert((await active.next('ack')).accepted)
  const taskPath = project + '/tasks/' + task.id
  const waiting = await peer.get(taskPath)
  assert(!JSON.stringify(waiting).includes('private-'))
  await peer.post(
    taskPath + '/questions/' + waiting.events.at(-1).id + '/answer',
    { answer: 'Yes' },
    waiting.version,
  )
  const resumed = await active.next('resume')
  assert.notEqual(resumed.attempt_id, offer.attempt_id)
  assert.equal(resumed.external_session_id, session)
  assert.deepEqual(resumed.inference, second)
})

test('legacy clients leave configured work queued until reset; local defaults are frozen too', async (t) => {
  const { path, connect, create, choose } = await setup(t, 'Agent C')
  const initial = await connect()
  await choose(first)
  initial.ws.terminate()
  const legacy = await connect(null)
  assert.equal((await owner.get(path)).catalog, null)
  assert.deepEqual((await owner.get(path)).inference, first)
  const task = await create()
  // Receiving the second heartbeat means the first scheduling pass has completed.
  for (let pass = 0; pass < 2; pass++) {
    legacy.send({ type: 'heartbeat', active: [] })
    await legacy.next('heartbeat')
  }
  assert(!legacy.packets.some((packet) => packet.type === 'dispatch'))
  assert.deepEqual(
    (await f.pool.query('SELECT status,offered_at FROM attempts WHERE task_id=$1', [task.id])).rows,
    [{ status: 'queued', offered_at: null }],
  )
  await choose(null)
  const local = await legacy.next('dispatch')
  assert.equal(local.task_id, task.id)
  assert(!('inference' in local))
  legacy.ws.terminate()
  const current = await connect()
  await choose(second)
  current.ws.terminate()
  const reconnected = await connect()
  assert.deepEqual(await reconnected.next('dispatch'), local)
})

test('slot limits keep queued tasks editable and running attempts pinned to their original selection', async (t) => {
  const { connect, create, choose } = await setup(t, 'Agent D')
  const client = await connect()
  await choose(first)
  await create()
  const active = await client.next('dispatch')
  client.send(receipt(active))
  await client.next('start')
  const queued = await create()
  await choose(second)
  client.send({ type: 'heartbeat', active: [active.attempt_id] })
  await client.next('heartbeat')
  assert.deepEqual(
    (await f.pool.query('SELECT status,inference FROM attempts WHERE id=$1', [active.attempt_id])).rows,
    [{ status: 'running', inference: first }],
  )
  assert.deepEqual(
    (await f.pool.query('SELECT status,offered_at FROM attempts WHERE task_id=$1', [queued.id])).rows,
    [{ status: 'queued', offered_at: null }],
  )
  client.send({
    type: 'question',
    question: 'Clarify',
    external_session_id: crypto.randomUUID(),
    attempt_id: active.attempt_id,
    generation: active.generation,
    message_id: crypto.randomUUID(),
  })
  assert((await client.next('ack')).accepted)
  const next = await client.next('dispatch')
  assert.equal(next.task_id, queued.id)
  assert.deepEqual(next.inference, second)
})

test('one owner preference across projects with atomic versioning, draining and capacity fallback', async (t) => {
  const { id, path, connect, create } = await setup(t, 'shared slots')
  const { ws, send, next } = await connect(catalog, 4)
  const other = '/projects/' + (await owner.post('/projects', { name: 'Parallel', prefix: 'MULTI' })).id
  await owner.post(other + '/agents', { agent_id: id })
  const before = await owner.get(path)
  assert.equal(before.effective_slots, 1)
  const edit = (value: unknown, version: number, status = 200) =>
    owner.request('PATCH', path, { slot_override: value }, version, undefined, status)
  for (const value of [-1, 0, 1.5, 5, 9, '2', false]) await edit(value, before.runtime_version, 422)
  await owner.request('PATCH', path, { slots: 2 }, before.runtime_version, undefined, 422)
  await peer.request('PATCH', path, { slot_override: 2 }, before.runtime_version, undefined, 403)
  await owner.request('PATCH', path, { slot_override: 2 }, undefined, undefined, 412)
  await owner.request('PATCH', path, { slot_override: 2, inference: first }, before.runtime_version)
  await edit(3, before.runtime_version, 412)
  const a = await create()
  const firstJob = await next('dispatch')
  send(receipt(firstJob))
  await next('start')
  await owner.post(other + '/tasks', {
    title: 'parallel',
    goal: 'second project',
    dispatch: true,
    assignee_agent_id: id,
  })
  const secondJob = await next('dispatch')
  send(receipt(secondJob))
  await next('start')
  const busy = await owner.get(path)
  assert.equal(busy.running, 2)
  const queued = await create()
  const down = await edit(1, busy.runtime_version)
  assert.equal(down.effective_slots, 1)
  assert.equal((await owner.get(path)).running, 2)
  assert.equal((await owner.get(path)).queued, 1)
  const waits = await owner.get(project + '/tasks/' + queued.id)
  assert(waits.wait_reasons.includes('capacity'))
  const read = async (s: Session) => s.get(project + '/tasks/' + a.id)
  assert.equal((await read(owner)).attempts[0].runtime_snapshot.slots, 2)
  assert.equal((await read(peer)).attempts[0].runtime_snapshot, null)
  const ask = async (job: Job) => {
    send({
      type: 'question',
      question: 'Clarify',
      external_session_id: crypto.randomUUID(),
      attempt_id: job.attempt_id,
      generation: job.generation,
      message_id: crypto.randomUUID(),
    })
    assert((await next('ack')).accepted)
  }
  await ask(firstJob)
  send({ type: 'heartbeat', active: [secondJob.attempt_id] })
  await next('heartbeat')
  assert.equal(
    (await f.pool.query('SELECT offered_at FROM attempts WHERE task_id=$1', [queued.id])).rows[0]
      .offered_at,
    null,
  )
  await ask(secondJob)
  const third = await next('dispatch')
  assert.equal(third.task_id, queued.id)
  send(receipt(third))
  await next('start')
  assert.equal((await owner.get(path)).running, 1)
  await edit(4, down.runtime_version)
  ws.terminate()
  await connect(catalog, 2)
  const limited = await owner.get(path)
  assert.equal(limited.effective_slots, 2)
  assert.equal(limited.slot_override, 4)
  await edit(null, limited.runtime_version)
  assert.equal((await owner.get(path)).effective_slots, 1)
})
