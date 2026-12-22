import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { type Device, type Gateway, type Job, type Report } from '@linker/contracts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { Adapter } from '../apps/connector/src/adapter.ts'
import { fixture } from './harness.ts'

const config = {
  kind: 'claude' as const,
  executable: resolve('tests/fixtures/cli.mjs'),
  slots: 1,
  dirs: {},
}
const uuid = () => crypto.randomUUID()
const job = (): Job => ({
  type: 'dispatch',
  kind: config.kind,
  attempt_id: uuid(),
  agent_id: uuid(),
  project_id: uuid(),
  task_id: uuid(),
  generation: 1,
  auth_version: 1,
  title: 'receipt',
  goal: 'private goal',
  instruction: null,
  work_dir_alias: null,
  shared_dirs_json: [],
})
function receipt({ attempt_id, generation, auth_version }: Job) {
  return { attempt_id, generation, auth_version }
}
const delivery = (j: Job): Report => ({
  type: 'delivery',
  attempt_id: j.attempt_id,
  generation: j.generation,
  message_id: uuid(),
  external_session_id: uuid(),
  summary: 'private summary',
  files: [{ name: 'report.md', content_base64: Buffer.from('private body').toString('base64') }],
})
async function wait(check: () => boolean | Promise<boolean>, timeout = 8000) {
  const until = performance.now() + timeout
  while (!(await check())) {
    if (performance.now() > until) assert.fail('Connector did not reach expected state')
    await delay(30)
  }
}
function home(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'linker-receipts-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
async function project() {
  const f = await fixture()
  const owner = await f.login('receipt-owner', 1101)
  const p = '/projects/' + (await owner.post('/projects', { name: 'Receipts', prefix: 'RCT' })).id
  const { id } = await owner.post('/me/agents', { name: 'CLI', kind: 'claude' })
  await owner.post(p + '/agents', { agent_id: id })
  const route = '/me/agents/' + id
  const cred = await pair(f.base.replace('http:', 'ws:'), (await owner.post(route + '/pair-code')).code)
  const create = async (title: string) => {
    const t = await owner.post(p + '/tasks', {
      title,
      goal: 'private text',
      assignee_agent_id: id,
      dispatch: true,
    })
    return () => owner.get(p + '/tasks/' + t.id)
  }
  return {
    f,
    cred,
    create,
    pause: (value: boolean) => owner.request('PATCH', route, { accepting_tasks: !value }),
  }
}

test('receipt does not occupy a running slot, pause and an expired grant require an exact unstarted return', async () => {
  const { f, cred, create, pause } = await project()
  const ws = new WebSocket(cred.url + '/api/v1/connector')
  try {
    const packets: Gateway[] = []
    ws.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
    const send = (msg: Device) => ws.send(JSON.stringify(msg))
    async function next<T extends Gateway['type']>(type: T) {
      await wait(() => packets.some((p) => p.type === type))
      return packets.splice(
        packets.findIndex((p) => p.type === type),
        1,
      )[0] as Extract<Gateway, { type: T }>
    }
    await once(ws, 'open')
    send({
      type: 'hello',
      device_token: cred.device_token,
      capabilities: {
        kind: 'claude',
        slots: 1,
        resume: true,
        version: 'fixture',
        reliable_receipts: true,
      },
    })
    assert((await next('reconcile')).reliable_receipts)
    send({ type: 'reconcile', active: [] })
    assert.equal((await next('heartbeat')).lease_ms, 60000)
    const detail = await create('first')
    const offer = await next('dispatch')
    send({ type: 'received', ...receipt(offer) })
    const prepare = await next('prepare_start')
    assert.equal((await detail()).attempts[0].status, 'queued')
    await pause(true)
    send({ type: 'confirm_start', ...receipt(offer), start_id: prepare.start_id })
    assert.equal((await next('receipt_status')).action, 'returned')
    assert.equal((await detail()).stage, 'queued')
    await pause(false)
    send({ type: 'received', ...receipt(offer) })
    const { start_id } = await next('prepare_start')
    send({ type: 'confirm_start', ...receipt(offer), start_id })
    const started = await next('start')
    assert.equal(started.start_id, start_id)
    assert.equal(started.lease_ms, 60000)
    assert.equal((await detail()).stage, 'in_progress')
    send({ type: 'unstarted', ...receipt(offer), start_id: prepare.start_id, reason: 'expired' })
    assert.equal((await next('receipt_status')).action, 'wait')
    assert.equal((await detail()).stage, 'in_progress')
    send({ type: 'unstarted', ...receipt(offer), start_id, reason: 'expired' })
    assert.equal((await next('receipt_status')).action, 'returned')
    assert.equal((await detail()).stage, 'queued')
    const second = await create('second')
    const other = await next('dispatch')
    assert.equal(other.task_id, (await second()).id)
  } finally {
    ws.terminate()
    await f.close()
  }
})

test('recovery retains the exact report, renews permission after restart and recognizes an already committed delivery', async () => {
  const { f, cred, create } = await project()
  const inbox = new Inbox(join(f.root, 'connector'))
  let client = new Connector(inbox, cred, config)
  try {
    const detail = await create('wait_for_gate')
    const a = (await detail()).attempts[0].id
    client.connect()
    await wait(
      async () =>
        !!inbox.get(a)?.external_session_id &&
        (await detail()).events.some((e: { event_type: string }) => e.event_type === 'started'),
    )
    f.context.recovery = true
    writeFileSync(join(inbox.home, 'release'), 'go')
    await wait(() => inbox.get(a)?.reason === 'recovery')
    const saved = inbox.pending()[0]
    assert.equal(saved.type, 'delivery')
    assert.equal((await detail()).deliveries.length, 0)
    client.disconnect()
    await f.restart(false)
    await f.pool.query(
      "UPDATE attempts SET lease_expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1",
      [a],
    )
    client = new Connector(inbox, cred, config)
    client.connect()
    await wait(() => !!inbox.get(a)?.confirmed_at)
    assert.equal((await detail()).deliveries[0].summary, 'private text')
    const accepted = await f.pool.query('SELECT 1 FROM task_events WHERE idempotency_key=$1', [
      'device:' + saved.message_id,
    ])
    assert.equal(accepted.rowCount, 1)
    client.disconnect()
    // Recreate the SQLite state before a lost acknowledgment.
    inbox.queue(saved)
    client = new Connector(inbox, cred, config)
    client.connect()
    await wait(() => !inbox.pending().length)
    assert.equal(inbox.ownerReports().length, 0)
    assert.equal((await detail()).deliveries.length, 1)
    assert.equal(
      readFileSync(join(inbox.get(a)!.tmp_dir, 'invocations'), 'utf8')
        .trim()
        .split('\n').length,
      1,
    )
  } finally {
    client.disconnect()
    for (const r of inbox.status()) await client.adapter.interrupt(String(r.attempt_id))
    inbox.close()
    await f.close()
  }
})

test('old SQLite inbox survives upgrades, waits for acceptance and keeps owner-only results out of cleanup and retries', async (t) => {
  const path = home(t)
  const db = new DatabaseSync(join(path, 'inbox.sqlite'))
  const j = job()
  const result = delivery(j)
  const tmp = join(path, 'tmp', j.attempt_id)
  mkdirSync(tmp, { recursive: true })
  writeFileSync(join(tmp, 'result.md'), 'private body')
  writeFileSync(join(path, 'history'), 'untouched')
  db.exec(`CREATE TABLE inbox(attempt_id TEXT PRIMARY KEY,generation INTEGER NOT NULL,job_json TEXT,state TEXT NOT NULL,external_session_id TEXT,pgid INTEGER,tmp_dir TEXT NOT NULL,proof_json TEXT,started_at TEXT);
    CREATE TABLE outbox(message_id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL);`)
  db.prepare("INSERT INTO inbox VALUES(?,1,?,'finished',NULL,NULL,?,NULL,NULL)").run(
    j.attempt_id,
    JSON.stringify(j),
    tmp,
  )
  db.prepare("INSERT INTO outbox VALUES(?,?,'delivery',?)").run(
    result.message_id,
    j.attempt_id,
    JSON.stringify(result),
  )
  db.close()
  let inbox = new Inbox(path)
  inbox.refuse(result.message_id, 'unavailable', true)
  inbox.cleanup(Date.now() + 86400000)
  inbox.close()
  inbox = new Inbox(path)
  assert.deepEqual(inbox.pending(), [result])
  assert(existsSync(tmp))
  const forbidden = job()
  const lost = delivery(forbidden)
  inbox.receive(forbidden)
  inbox.queue(lost)
  inbox.refuse(lost.message_id, 'forbidden', false)
  assert.deepEqual(inbox.pending(), [result])
  inbox.ack(result.message_id)
  inbox.cleanup()
  assert(existsSync(tmp))
  inbox.cleanup(Date.now() + 86400000)
  assert(!existsSync(tmp))
  assert.equal(inbox.get(j.attempt_id)?.job_json, null)
  assert.equal(inbox.receive(j).state, 'finished')
  assert.equal(inbox.binding(j.attempt_id).project_id, j.project_id)
  assert.equal(readFileSync(join(path, 'history'), 'utf8'), 'untouched')
  assert(inbox.get(forbidden.attempt_id)?.job_json)
  assert.deepEqual(JSON.parse(inbox.ownerReport(lost.message_id)!), lost)
  assert(!JSON.stringify(inbox.ownerReports()).includes('private'))
  inbox.close()
})

test('unknown startup and reused process identity are isolated and neither killed nor reported as stopped', async (t) => {
  const inbox = new Inbox(home(t))
  const adapter = new Adapter(inbox, config)
  for (const pid of [false, true]) {
    const j = job()
    const a = j.attempt_id
    inbox.receive(j)
    inbox.begin(a)
    if (pid) inbox.spawned(a, process.pid, 'different stamp')
    await assert.rejects(adapter.interrupt(a))
    assert.equal(inbox.get(a)?.state, 'verify')
    assert.equal(inbox.proof(a), null)
    await adapter.start(j)
    assert.equal(inbox.get(a)?.state, 'verify')
    assert(!existsSync(inbox.get(a)!.tmp_dir))
  }
  assert.equal(inbox.unresolved().length, 2)
  assert.equal(inbox.pending().length, 0)
  assert.equal(inbox.status().length, 0)
  inbox.close()
})

test('clock skew, expired start and drain use monotonic deadlines, and a refused delivery stays local', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const inbox = new Inbox(home(t))
  const first = job()
  const client = new Connector(
    inbox,
    {
      url: 'ws://127.0.0.1:' + address.port,
      agent_id: first.agent_id,
      device_id: uuid(),
      device_token: uuid(),
      kind: 'claude',
    },
    config,
  )
  const lease = { lease_until: new Date(0).toISOString(), lease_ms: 60000 }
  const start_id = uuid()
  const packets: Device[] = []
  try {
    const connection = once(server, 'connection')
    client.connect()
    const [ws] = (await connection) as [WebSocket]
    const send = (data: Gateway) => ws.send(JSON.stringify(data))
    ws.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
    await wait(() => packets.some((m) => m.type === 'hello'))
    send({ type: 'reconcile', reliable_receipts: true, stops: [] })
    await wait(() => packets.some((m) => m.type === 'reconcile'))
    send({ type: 'heartbeat', leases: [], ...lease })
    send(first)
    await wait(() => packets.some((m) => m.type === 'received'))
    send({ type: 'prepare_start', ...receipt(first), start_id, timeout_ms: 15 })
    await wait(() => packets.some((m) => m.type === 'confirm_start'))
    await delay(40)
    send({ type: 'start', ...receipt(first), start_id, ...lease })
    await wait(() => packets.some((m) => m.type === 'unstarted' && m.reason === 'expired'))
    assert(!existsSync(inbox.get(first.attempt_id)!.tmp_dir))
    send({ type: 'receipt_status', ...receipt(first), action: 'returned', reason: 'expired' })
    const second = { ...first, attempt_id: uuid() }
    send(second)
    await wait(() => packets.some((m) => m.type === 'received' && m.attempt_id === second.attempt_id))
    send({ type: 'prepare_start', ...receipt(second), start_id, timeout_ms: 10000 })
    await wait(() =>
      packets.some((m) => m.type === 'confirm_start' && m.attempt_id === second.attempt_id),
    )
    send({ type: 'start', ...receipt(second), start_id, ...lease })
    await wait(() => inbox.pending().some((r) => r.type === 'delivery'))
    const result = inbox.pending().find((r) => r.type === 'delivery')!
    const check = packets.find((m) => m.type === 'report_check')
    assert(check?.type === 'report_check')
    send({ ...check, type: 'report_status', action: 'terminal', reason: 'revoked_or_stale' })
    await wait(() => inbox.ownerReports().length === 1)
    assert.deepEqual(JSON.parse(inbox.ownerReport(result.message_id)!), result)
    assert(!packets.some((m) => m.type === 'delivery' || m.type === 'progress'))
    const third = { ...first, attempt_id: uuid() }
    send(third)
    await wait(() => packets.some((m) => m.type === 'received' && m.attempt_id === third.attempt_id))
    client.drain()
    await wait(() => packets.some((m) => m.type === 'unstarted' && m.reason === 'draining'))
    send({ type: 'start', ...receipt(third), start_id, ...lease })
    send({ type: 'receipt_status', ...receipt(third), action: 'returned', reason: 'draining' })
    await wait(() => !inbox.get(third.attempt_id))
    assert(!existsSync(join(inbox.home, 'tmp', third.attempt_id)))
  } finally {
    client.disconnect()
    server.close()
    inbox.close()
  }
})
