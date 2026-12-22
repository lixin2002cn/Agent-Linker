import { assertSchema } from './schema.ts'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Detail, Task } from '@linker/contracts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { processes } from '../apps/connector/src/process.ts'
import { request, RequestError } from '../apps/web/src/common.tsx'
import { fixture, type Fixture, type Session } from './harness.ts'
import { migrate } from '../apps/server/src/db.ts'

let f: Fixture, A: Session, B: Session, C: Session, p: string, project: string
const uid = randomUUID
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const proof = (s: string) => ({
  summary: s,
  files: [{ name: 'result.md', content_base64: Buffer.from(s).toString('base64') }],
})
const route = (t: Pick<Task, 'id'>) => p + '/tasks/' + t.id
const detail = (t: Pick<Task, 'id'>): Promise<Detail> => A.get(route(t))
const create = (b: Record<string, unknown> = {}): Promise<Task> =>
  A.post(p + '/tasks', { title: 'Research', goal: 'Read only', ...b })
async function wait<T>(get: () => Promise<T>, ok: (v: T) => boolean, ms = 14000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const value = await get()
    if (ok(value)) return value
    if (Date.now() > until) assert.fail('Timeout: ' + JSON.stringify(value))
    await sleep(75)
  }
}
const stage = (t: Task, wanted: Task['stage']) =>
  wait(
    () => detail(t),
    (v) => v.stage === wanted,
  )
const deliver = (t: Task, summary = uid() as string, who = A): Promise<Task> =>
  who.post(route(t) + '/deliveries', { ...proof(summary), generation: t.generation }, t.version)
async function approve(t: Task, round = 1, key?: string): Promise<Task> {
  return A.post(
    route(t) + '/deliveries/' + round + '/review',
    { decision: 'approved' },
    t.version,
    200,
    key,
  )
}
const reject = (t: Task, round: number, comment: string, mode?: string) =>
  A.post(
    route(t) + '/deliveries/' + round + '/review',
    { decision: 'rejected', comment, rework_mode: mode },
    t.version,
  )
const wired = async (label: string, online = true, slots = 2) => {
  const agent = await B.post('/me/agents', { name: label, kind: 'claude' })
  const url = '/me/agents/' + agent.id
  const home = join(f.root, label),
    root = join(home, 'share')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'first.txt'), uid())
  writeFileSync(join(root, 'fresh.txt'), uid())
  await B.post(p + '/agents', {
    agent_id: agent.id,
    shared_dirs_json: [{ key: 'share', alias: 'input' }],
  })
  const bind = async () => pair(f.base.replace('http:', 'ws:'), (await B.post(url + '/pair-code')).code)
  const credential = await bind()
  const config = {
    kind: 'claude' as const,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs: { share: root },
    slots,
    graceMs: 300,
  }
  const inbox = new Inbox(home)
  let client = new Connector(inbox, credential, config)
  if (online) client.connect()
  const disconnect = () => client.disconnect()
  const connect = (cred = credential) => {
    client = new Connector(inbox, cred, config)
    client.connect()
  }
  const close = async () => {
    disconnect()
    for (const r of inbox.status()) await client.adapter.interrupt(String(r.attempt_id))
    await sleep(75)
    inbox.close()
  }
  const task = (title: string, extra: Record<string, unknown> = {}) =>
    create({ title, assignee_agent_id: agent.id, dispatch: true, ...extra })
  return { task, agent, url, credential, bind, config, inbox, home, root, connect, disconnect, close }
}
const invocations = (dir: string) =>
  readFileSync(join(dir, 'invocations'), 'utf8')
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row))
before(async () => {
  f = await fixture()
  A = await f.login('owner', 410)
  B = await f.login('operator', 420)
  C = await f.login('reviewer', 430)
  project = (await A.post('/projects', { prefix: 'FLOW', name: 'Flow' })).id
  p = '/projects/' + project
  for (const user of [B, C]) {
    const { token } = await A.post(p + '/invitations', { target_github_login: user.me.github_login })
    await user.post('/invitations/' + token + '/accept')
  }
})
after(async () => {
  if (!f) return
  try {
    const audit = readFileSync('scripts/export-audit.sql', 'utf8').replace(":'project_id'", '$1')
    const events = (await f.pool.query(audit, [project])).rows.map((row) => row.jsonb_build_object)
    const output = events.map((e) => JSON.stringify(e)).join('\n') + '\n'
    assert(!/CANARY-|SECRET-|device_token|work_dir_alias/.test(output))
    if (events.some((e) => e.type === 'join_resumed'))
      assert(
        events.filter((e) => e.type === 'join_resumed').every((e) => e.resume_from && e.inputs?.length),
      )
    if (process.env.STAGE2_TIMELINE) writeFileSync(process.env.STAGE2_TIMELINE, output)
    console.log('Stage 2 local audit events', events.length)
  } finally {
    await f.close()
  }
})

test('S1 HTTP local and HTTPS signed cookies, login and session flags, all tables after upgrade', async () => {
  assert.match(A.cookie, /^linker=/)
  const secure = await fixture(true)
  try {
    const user = await secure.login('secure', 55)
    assert.match(user.cookie, /^__Host-linker=/)
    assert.equal(
      (await fetch(secure.api + '/me', { headers: { cookie: user.cookie.replace('__Host-', '') } }))
        .status,
      401,
    )
    await user.post('/auth/logout')
    await user.get('/me', 401)
  } finally {
    await secure.close()
  }
  await migrate(f.pool)
  await assertSchema(f.pool)
})

test('S1 HTML proxy errors are typed, retry retains key on 502 and clears it on 413', async () => {
  const old = globalThis.fetch,
    keys: string[] = []
  try {
    for (const status of [502, 413, 413]) {
      globalThis.fetch = async (_, opts) => {
        keys.push(new Headers(opts?.headers).get('Idempotency-Key')!)
        return new Response('<h1>proxy</h1>', { status })
      }
      await assert.rejects(
        request('/html', 'POST', {}),
        (e) => e instanceof RequestError && e.status === status,
      )
    }
    assert.ok(keys[0])
    assert.equal(keys[0], keys[1])
    assert.notEqual(keys[1], keys[2])
  } finally {
    globalThis.fetch = old
  }
})

test('S1 three CLI turns, exactly one started and version changes only on state transitions', async () => {
  const w = await wired('multi-read')
  try {
    const t = await w.task('two reads')
    const d = await stage(t, 'in_review')
    const local = w.inbox.get(d.attempts[0].id)!
    assert.equal(invocations(local.tmp_dir).length, 3)
    assert.equal(d.events.filter((e) => e.event_type === 'started').length, 1)
    assert.equal(d.version, t.version + 2)
    assert.equal(d.deliveries[0].summary, readFileSync(join(w.root, 'fresh.txt'), 'utf8'))
  } finally {
    await w.close()
  }
})

test('slots=2 two live process groups, independent sessions, tmp directories and same-name result.md', async () => {
  const w = await wired('concurrent')
  try {
    const tags = ['A-' + uid(), 'B-' + uid()]
    const both = await Promise.all(tags.map((goal) => w.task('wait_for_gate', { goal })))
    const rows = await wait(
      async () =>
        (
          await f.pool.query(
            'SELECT id,task_id,external_session_id,tmp_dir,status FROM attempts WHERE task_id=ANY($1)',
            [both.map((t) => t.id)],
          )
        ).rows,
      (rows) =>
        rows.length === 2 &&
        rows.every(
          (r) =>
            r.status === 'running' &&
            r.external_session_id &&
            existsSync(join(w.home, r.tmp_dir, 'ready')),
        ),
    )
    const alive = processes()
    for (const k of ['tmp_dir', 'external_session_id'])
      assert.equal(new Set(rows.map((r) => r[k])).size, 2)
    for (const r of rows) {
      const rec = w.inbox.get(r.id)!
      assert.equal(rec.tmp_dir, join(w.home, 'tmp', r.id))
      assert.equal(rec.external_session_id, r.external_session_id)
      assert(alive.some((proc) => proc.pid === rec.pgid && proc.pgid === rec.pgid))
    }
    writeFileSync(join(w.home, 'release'), 'go')
    for (const r of rows) {
      const i = both.findIndex((t) => t.id === r.task_id)
      const d = await stage(both[i], 'in_review')
      assert.equal(readFileSync(join(w.home, r.tmp_dir, 'result.md'), 'utf8'), tags[i])
      assert.equal(d.deliveries[0].evidence_manifest_json[0].sha256, sha(tags[i]))
    }
    console.log('parallel evidence', JSON.stringify(rows))
  } finally {
    await w.close()
  }
})

test('Canary Resume Test, private session excluded, explicit MissingSession and rebind fallback, immutable hashes', async () => {
  const w = await wired('canary')
  try {
    const privateWord = 'SECRET-' + uid(),
      word = 'CANARY-' + uid()
    writeFileSync(join(w.home, 'session-' + uid()), JSON.stringify({ goal: privateWord }))
    const t = await w.task('remember', { goal: word })
    const first = await stage(t, 'in_review')
    assert(!JSON.stringify(first.deliveries).includes(word))
    const original = w.inbox.get(first.attempts[0].id)!
    const file = first.deliveries[0].evidence_manifest_json[0]
    writeFileSync(join(original.tmp_dir, 'result.md'), 'overwritten')
    await reject(first, 1, 'recall', 'clarify_only')
    const second = await stage(t, 'in_review')
    assert.equal(second.deliveries.length, 2)
    assert.equal(second.deliveries[1].summary, word)
    assert.equal(second.deliveries[0].rework_mode, 'clarify_only')
    const rec = w.inbox.get(second.attempts[1].id)!
    assert.equal(rec.external_session_id, original.external_session_id)
    const call = invocations(rec.tmp_dir)[0]
    assert(!call.msg.includes(word))
    assert(!call.args.includes('--continue'))
    assert.equal(call.args[call.args.indexOf('--resume') + 1], original.external_session_id)
    const oldPath = join(f.evidenceDir, file.sha256)
    assert.equal(statSync(oldPath).mode & 0o777, 0o444)
    assert.equal(sha(readFileSync(oldPath, 'utf8')), file.sha256)
    assert.equal(second.deliveries[1].evidence_manifest_json[0].sha256, sha(word))
    assert.notEqual(file.sha256, sha(word))
    unlinkSync(join(w.home, 'session-' + rec.external_session_id))
    await reject(second, 2, 'recall')
    const third = await stage(t, 'in_review')
    assert.equal(third.deliveries[2].summary, 'no memory')
    assert.equal(third.deliveries[1].rework_mode, 'rerun')
    assert.equal(third.events.filter((e) => e.event_type === 'session_fallback').length, 1)
    assert.equal(third.version, second.version + 3)
    const lost = w.inbox.get(third.attempts[2].id)!
    assert.notEqual(lost.external_session_id, rec.external_session_id)
    assert.equal(invocations(lost.tmp_dir).length, 2)
    assert(!JSON.stringify(invocations(lost.tmp_dir)).includes(word))
    w.disconnect()
    await B.request('DELETE', w.url + '/device')
    const newDevice = await w.bind()
    w.connect(newDevice)
    await reject(third, 3, 'recall')
    const fourth = await stage(t, 'in_review')
    assert.equal(fourth.events.filter((e) => e.event_type === 'session_fallback').length, 2)
    assert.equal(fourth.deliveries[3].summary, 'no memory')
    const rebound = w.inbox.get(fourth.attempts[3].id)!
    assert(!rebound.job_json!.includes(word))
    assert(!invocations(rebound.tmp_dir)[0].args.includes('--resume'))
    assert(!JSON.stringify(fourth).includes(privateWord))
    await assert.rejects(
      f.pool.query("UPDATE deliveries SET evidence_manifest_json='[]' WHERE task_id=$1", [t.id]),
      { code: '23514' },
    )
    console.log(
      'canary',
      JSON.stringify({
        previous: original.external_session_id,
        resumed: rec.external_session_id,
        missing: lost.external_session_id,
        rebound: rebound.external_session_id,
        hashes: fourth.deliveries.map((d) => d.evidence_manifest_json[0].sha256),
      }),
    )
  } finally {
    await w.close()
  }
})

test('clarify_only cannot invoke file reads, failure returns to todo with a new version', async () => {
  const w = await wired('restrict')
  try {
    const t = await stage(await w.task('initial'), 'in_review')
    await reject(t, 1, 'read_forbidden', 'clarify_only')
    const failed = await stage(t, 'todo')
    assert.equal(failed.deliveries.length, 1)
    assert.equal(failed.attempts[1].status, 'failed')
    assert.equal(failed.version, t.version + 3)
    assert.equal(invocations(w.inbox.get(failed.attempts[1].id)!.tmp_dir).length, 1)
  } finally {
    await w.close()
  }
})

test('transactional DAG includes parent waits, self, transitive and racing edges, cross-project rollback, GET and DELETE', async () => {
  const x = await create(),
    y = await create({ depends_on: [x.id] }),
    z = await create({ depends_on: [y.id] })
  const deps = route(x) + '/dependencies'
  for (const upstream_task_id of [x.id, y.id, z.id]) {
    const err = await A.post(deps, { upstream_task_id }, x.version, 422)
    assert.equal(err.error, 'dependency_cycle')
    assert.equal(err.cycle[0], err.cycle.at(-1))
  }
  await B.post(deps, { upstream_task_id: z.id }, x.version, 403)
  const child = await create({ parent_task_id: x.id })
  assert.equal(child.parent_task_id, x.id)
  await A.post(route(child) + '/dependencies', { upstream_task_id: x.id }, child.version, 422)
  await B.post(
    p + '/tasks',
    { title: 'unauthorized', goal: 'test', parent_task_id: x.id },
    undefined,
    403,
  )
  const outsider = await A.post('/projects', { name: 'Isolated', prefix: 'ISO' })
  const other = await A.post('/projects/' + outsider.id + '/tasks', { title: 'elsewhere', goal: 'test' })
  await A.post(deps, { upstream_task_id: other.id }, (await detail(x)).version, 404)
  await A.post(p + '/tasks', { title: 'rollback', goal: 'test', depends_on: [other.id] }, undefined, 404)
  assert.equal((await f.pool.query("SELECT 1 FROM tasks WHERE title='rollback'")).rowCount, 0)
  const edges = await A.get(deps)
  assert.equal(edges.length, 2)
  const r = await A.request(
    'DELETE',
    deps,
    { upstream_task_id: child.id, dep_type: 'parent_child' },
    (await detail(x)).version,
  )
  assert.equal((await detail(child)).parent_task_id, null)
  assert.equal(r.dependencies.length, 0)
  const one = await create(),
    two = await create()
  const race = await Promise.all(
    [one, two].map((t, i) =>
      fetch(f.api + route(t) + '/dependencies', {
        method: 'POST',
        headers: {
          cookie: A.cookie,
          'Content-Type': 'application/json',
          'X-CSRF-Token': A.me.csrf_token,
          'If-Match': String(t.version),
          'Idempotency-Key': uid(),
        },
        body: JSON.stringify({ upstream_task_id: [two, one][i].id }),
      }).then((r) => r.status),
    ),
  )
  assert.deepEqual(race.sort(), [200, 422])
})

test('serial fan-in blocks actual device offers until both approvals, then passes only reviewed inputs to a new session', async () => {
  const w = await wired('serial', true, 1)
  try {
    const x = await create({ dispatch: true }),
      y = await create({ dispatch: true })
    const confidential = uid()
    const posted = await A.post(route(x) + '/messages', { message: confidential }, x.version)
    const blocked = await w.task('downstream', {
      depends_on: [x.id, { upstream_task_id: y.id, dep_type: 'serial' }],
    })
    const before = await detail(blocked)
    assert.equal(before.stage, 'queued')
    assert.deepEqual(before.blocked_by, [x.id, y.id])
    await approve(await deliver(posted, 'first'))
    await sleep(900)
    assert(!w.inbox.get(before.attempts[0].id))
    assert.deepEqual((await detail(blocked)).blocked_by, [y.id])
    await approve(await deliver(y, 'second'))
    const d = await stage(blocked, 'in_review')
    assert.equal(d.attempts.length, 1)
    const j = w.inbox.job(d.attempts[0].id)
    assert.equal(j.type, 'dispatch')
    assert.deepEqual(j.handoff?.map((v) => v.summary).sort(), ['first', 'second'])
    assert(!JSON.stringify(j).includes(confidential))
    assert.equal(d.events.filter((e) => e.event_type === 'unblocked').length, 1)
    assert.equal(d.events.filter((e) => e.event_type === 'join_ready').length, 0)
    const cancelled = await create()
    const manual = await create({ depends_on: [cancelled.id], dispatch: true })
    await A.post(route(cancelled) + '/cancel', {}, cancelled.version)
    await stage(cancelled, 'cancelled')
    assert.equal((await detail(manual)).stage, 'queued')
    const released = await A.request(
      'DELETE',
      route(manual) + '/dependencies',
      { upstream_task_id: cancelled.id },
      manual.version,
    )
    assert.equal(released.stage, 'in_progress')
  } finally {
    await w.close()
  }
})

test('parallel parent and shared branch return exactly once into the original agent session; no stale approval or private input', async () => {
  const w = await wired('join', true, 1)
  try {
    const parent = await stage(await w.task('main'), 'in_review')
    const x = await create({ parent_task_id: parent.id, dispatch: true })
    const y = await create({ dispatch: true })
    const t = await detail(parent)
    await A.post(route(t) + '/dependencies', { upstream_task_id: y.id, dep_type: 'parallel' }, t.version)
    const z = await create({ parent_task_id: parent.id })
    await A.post(route(z) + '/cancel', {}, z.version)
    await stage(z, 'cancelled')
    const before = await detail(parent)
    assert.equal(before.blocked_by?.length, 2)
    await A.post(route(t) + '/deliveries/1/review', { decision: 'approved' }, before.version, 422)
    const secret = uid()
    const x1 = await A.post(route(x) + '/messages', { message: secret }, x.version)
    const d1 = await deliver(x1, 'approved X'),
      d2 = await deliver(y, 'approved Y')
    const key = uid()
    await approve(d1)
    assert.equal((await detail(parent)).attempts.length, 1)
    await Promise.all(Array.from({ length: 5 }, () => approve(d2, 1, key)))
    const final = await wait(
      () => detail(t),
      (r) => r.stage === 'in_review' && r.deliveries.length === 2,
    )
    assert.equal(final.attempts.length, 2)
    const previous = w.inbox.get(final.attempts[0].id)!
    const next = w.inbox.job(final.attempts[1].id)
    assert.equal(next.type, 'resume')
    assert.equal(next.external_session_id, previous.external_session_id)
    assert.equal(next.resume_from, previous.attempt_id)
    assert(!JSON.stringify(next).includes(secret))
    assert.equal(next.handoff!.length, 2)
    for (const item of next.handoff!) assert.equal(item.evidence[0].sha256, sha(item.summary))
    assert.equal(final.events.filter((e) => e.event_type === 'join_ready').length, 1)
    assert.equal(final.events.filter((e) => e.event_type === 'join_resumed').length, 1)
    assert.deepEqual(JSON.parse(final.deliveries[1].summary).sort(), ['approved X', 'approved Y'])
    await A.post(route(t) + '/deliveries/1/review', { decision: 'approved' }, final.version, 422)
    await approve(final, 2)
    assert.equal((await detail(t)).stage, 'done')
    console.log(
      'join evidence',
      JSON.stringify({
        parent: t.id,
        session: previous.external_session_id,
        inputs: next.handoff!.map((r) => r.task_id),
        resume: next.attempt_id,
      }),
    )
  } finally {
    await w.close()
  }
})

test('busy parent checkpoints its result before a single pending join takes the same session', async () => {
  const w = await wired('busy')
  try {
    const parent = await w.task('wait_for_gate')
    await stage(parent, 'in_progress')
    const x = await create({ parent_task_id: parent.id, dispatch: true })
    await approve(await deliver(x, 'joined'))
    const pending = await detail(parent)
    assert.equal(pending.attempts.length, 1)
    assert.equal(pending.events.filter((e) => e.event_type === 'join_ready').length, 1)
    writeFileSync(join(w.home, 'release'), 'go')
    const d = await wait(
      () => detail(parent),
      (r) => r.stage === 'in_review' && r.deliveries.length === 2,
    )
    assert.equal(d.events.filter((e) => e.event_type === 'join_resumed').length, 1)
    assert.equal(
      w.inbox.get(d.attempts[0].id)!.external_session_id,
      w.inbox.get(d.attempts[1].id)!.external_session_id,
    )
  } finally {
    await w.close()
  }
})

test('MCP delegate_task parent_task_id + depends_on, add_dependency and get_task reviewed join without background execution', async () => {
  const agent = await A.post('/me/agents', { name: 'planner', kind: 'custom', mode: 'mcp' })
  await A.post(p + '/agents', { agent_id: agent.id })
  const { token } = await A.post('/me/agents/' + agent.id + '/mcp-token')
  const client = new Client({ name: 'planner', version: '2' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(f.api + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }),
  )
  const call = async (name: string, args: object) => {
    const out = await client.callTool({
      name,
      arguments: { project_id: project, idempotency_key: uid(), ...args },
    })
    assert(!out.isError, JSON.stringify(out.content))
    return out.structuredContent as unknown as Detail
  }
  try {
    const parent = await call('delegate_task', { title: 'main', goal: 'plan' })
    const x = await create({ dispatch: true })
    const y = await call('delegate_task', {
      title: 'child',
      goal: 'read',
      parent_task_id: parent.id,
      depends_on: [x.id],
    })
    assert.equal(y.stage, 'queued')
    await approve(await deliver(x))
    const ready = await detail(y)
    assert.equal(ready.stage, 'in_progress')
    await call('add_dependency', {
      task_id: parent.id,
      version: (await detail(parent)).version,
      dep_type: 'parallel',
      upstream_task_id: x.id,
    })
    await approve(await deliver(ready, 'return'))
    const joined = await call('get_task', { task_id: parent.id })
    assert.equal(joined.events.filter((e) => e.event_type === 'join_ready').length, 1)
    assert.equal(joined.attempts.length, 1)
    assert.equal(joined.handoff.length, 2)
    assert.equal(joined.attempts[0].agent_id, null)
  } finally {
    await client.close()
  }
})

test('five simultaneous curl creates, one durable effect and 409 for changed intent', async () => {
  const k = uid(),
    title = uid()
  const curl = async (goal: string) => {
    const { stdout } = await promisify(execFile)('curl', [
      '-sS',
      '--noproxy',
      '*',
      '-w',
      '\n%{http_code}',
      '-H',
      'Cookie: ' + A.cookie,
      '-H',
      'X-CSRF-Token: ' + A.me.csrf_token,
      '-H',
      'Idempotency-Key: ' + k,
      '-H',
      'Content-Type: application/json',
      '-d',
      JSON.stringify({ title, goal }),
      f.api + p + '/tasks',
    ])
    const [data, code] = stdout.split('\n')
    return { id: JSON.parse(data).id, code }
  }
  const results = await Promise.all(Array.from({ length: 5 }, () => curl('same')))
  assert(results.every((r) => r.code === '201' && r.id === results[0].id))
  assert.equal((await f.pool.query('SELECT id FROM tasks WHERE title=$1', [title])).rowCount, 1)
  assert.equal((await curl('changed')).code, '409')
  console.log('curl', JSON.stringify(results))
})

test('human reassign needs owner, version, key, rejects old generation and verifies old executor stop before new work', async () => {
  const t = await create({ dispatch: true, assignee_user_id: B.me.id })
  const url = route(t) + '/reassign',
    body = { assignee_user_id: C.me.id }
  await B.post(url, body, t.version, 403)
  await A.post(url, body, undefined, 412)
  await A.post(url, body, t.version, 422, '')
  await A.post(url, { ...body, assignee_agent_id: uid() }, t.version, 422)
  const key = uid()
  const r = await A.post(url, body, t.version, 200, key)
  assert.equal(r.generation, 2)
  assert.equal(r.version, t.version + 1)
  assert.equal(r.stage, 'queued')
  assert.equal(r.pending_stops, 1)
  assert.deepEqual(await A.post(url, body, t.version, 200, key), r)
  await A.post(url, { ...body, dispatch: false }, t.version, 409, key)
  const d = await detail(t)
  assert.equal(d.attempts[0].status, 'stopping')
  for (const user of [A, B])
    assert((await user.get('/workspace')).pending.some((i: Task) => i.id === t.id))
  for (const [suffix, payload] of [
    ['/questions', { question: 'late' }],
    ['/deliveries', proof('late')],
  ] as const) {
    const stale = await B.post(
      route(t) + suffix,
      { ...payload, generation: t.generation },
      t.version,
      412,
    )
    assert.equal(stale.error, 'stale_generation')
  }
  await C.post(route(t) + '/deliveries', { ...proof('too early'), generation: 2 }, r.version, 422)
  const confirm = route(t) + '/stops/' + d.attempts[0].id + '/confirm-manual'
  await C.post(confirm, { note: 'wrong' }, r.version, 403)
  await B.post(confirm, { note: 'done' }, r.version)
  const newWork = await detail(t)
  assert.equal(newWork.stage, 'in_progress')
  assert.equal(newWork.assignee_user_id, C.me.id)
  assert.equal(newWork.deliveries.length, 0)
  const done = await approve(await deliver(newWork, 'new result', C))
  await A.post(url, { assignee_user_id: A.me.id }, done.version, 422)
  const draft = await create()
  const stopping = await A.post(route(draft) + '/cancel', {}, draft.version)
  await A.post(route(draft) + '/reassign', body, stopping.version, 422)
  const cancelled = await stage(draft, 'cancelled')
  await A.post(route(draft) + '/reassign', body, cancelled.version, 422)
})

test('offline reassignment kills a live process tree before either device takes a new offer, old submissions cannot modify the successor', async () => {
  const old = await wired('old-worker'),
    next = await wired('next-worker', false)
  try {
    const t = await old.task('process tree')
    const first = await stage(t, 'in_progress')
    const aid = first.attempts[0].id
    const local = await wait(
      async () => old.inbox.get(aid)!,
      (v) => v && existsSync(join(v.tmp_dir, 'heartbeat')),
    )
    const pid = Number(readFileSync(join(local.tmp_dir, 'pid'), 'utf8'))
    old.disconnect()
    await wait(
      () => B.get(old.url),
      (v) => v.status === 'offline',
    )
    const change = await A.post(
      route(t) + '/reassign',
      { assignee_agent_id: next.agent.id },
      first.version,
    )
    assert.equal(change.pending_stops, 1)
    assert.equal(change.stage, 'queued')
    const unrelated = await old.task('after stop')
    const second = await detail(t)
    const replacement = second.attempts[1]
    assert.equal(second.attempts[0].status, 'stopping')
    assert.equal(replacement.generation, 2)
    assert.equal(replacement.status, 'queued')
    writeFileSync(join(next.home, 'finish'), 'new executor')
    next.connect()
    await sleep(850)
    assert(!next.inbox.get(replacement.id))
    assert(processes().some((p) => p.pid === pid))
    const early = await B.post(
      route(t) + '/deliveries',
      { ...proof('stale'), generation: 1 },
      change.version,
      412,
    )
    assert.equal(early.error, 'stale_generation')
    assert.equal((await detail(t)).deliveries.length, 0)
    old.connect()
    const done = await stage(t, 'in_review')
    const later = await stage(unrelated, 'in_review')
    const stop = old.inbox.proof(aid)!
    assert.equal(stop.remaining, 0)
    assert.equal(stop.signal, 'SIGKILL')
    assert(stop.observed_pids.includes(pid))
    assert(!processes().some((p) => p.pid === pid || p.pgid === local.pgid))
    assert.equal(done.pending_stops, 0)
    assert.equal(done.deliveries.length, 1)
    assert.equal(done.deliveries[0].attempt_id, replacement.id)
    assert.equal(next.inbox.job(replacement.id).type, 'dispatch')
    const events = (
      await f.pool.query(
        `SELECT event_type,task_id,stream_seq FROM task_events WHERE task_id=ANY($1)
      AND event_type IN ('received','stopped') ORDER BY stream_seq`,
        [[t.id, later.id]],
      )
    ).rows
    assert.deepEqual(
      events.map((r) => r.event_type),
      ['received', 'stopped', 'received', 'received'],
    )
    console.log('reconcile evidence', JSON.stringify({ pid, stop, events }))
    const toHuman = await A.post(
      route(t) + '/reassign',
      { assignee_user_id: C.me.id, dispatch: false },
      done.version,
    )
    assert.equal(toHuman.stage, 'todo')
    const dispatched = await A.post(route(t) + '/dispatch', {}, toHuman.version)
    await approve(await deliver(dispatched, 'C', C), 2)
  } finally {
    await old.close()
    await next.close()
  }
})

test('WSS old-generation progress, delivery and question rejected with 412, only genuine stop accepted; human → Agent works', async () => {
  const w = await wired('ws-replay', false)
  const socket = new WebSocket(w.credential.url + '/api/v1/connector')
  const packets: Record<string, any>[] = []
  socket.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
  const receive = (type: string) =>
    wait(async () => packets.find((msg) => msg.type === type)!, Boolean, 5000)
  const send = (body: object) => socket.send(JSON.stringify(body))
  try {
    await once(socket, 'open')
    send({
      type: 'hello',
      device_token: w.credential.device_token,
      capabilities: { kind: 'claude', version: 'protocol', slots: 1, resume: true },
    })
    await receive('reconcile')
    send({ type: 'reconcile', active: [] })
    const t = await w.task('hold')
    const offer = await receive('dispatch')
    const ref = { attempt_id: offer.attempt_id, generation: offer.generation }
    send({ type: 'received', ...ref, auth_version: offer.auth_version })
    await receive('start')
    const active = await detail(t)
    await A.post(route(t) + '/reassign', { assignee_user_id: A.me.id }, active.version)
    await receive('interrupt')
    for (const report of [
      { type: 'progress', event: 'started' },
      { type: 'question', question: 'late' },
      { type: 'delivery', ...proof('late') },
    ]) {
      const message_id = uid()
      send({ ...ref, ...report, message_id, external_session_id: uid() })
      const ack = await wait(async () => packets.find((msg) => msg.message_id === message_id)!, Boolean)
      assert.equal(ack.status, 412)
      assert.equal(ack.code, 'stale_generation')
      assert(!ack.accepted)
    }
    const d = await detail(t)
    assert.equal(d.deliveries.length, 0)
    assert.equal(d.pending_stops, 1)
    assert(!d.events.some((e) => ['question', 'started', 'delivered'].includes(e.event_type)))
    socket.terminate()
    w.connect()
    const human = await stage(t, 'in_progress')
    assert.equal(human.assignee_user_id, A.me.id)
    const changed = await A.post(
      route(t) + '/reassign',
      { assignee_agent_id: w.agent.id },
      human.version,
    )
    const aid = human.attempts.at(-1)!.id
    await A.post(route(t) + '/stops/' + aid + '/confirm-manual', { note: 'stopped' }, changed.version)
    const result = await stage(t, 'in_review')
    assert.equal(result.generation, 3)
    assert.equal(result.deliveries[0].attempt_id, result.attempts[2].id)
  } finally {
    socket.terminate()
    await w.close()
  }
})

test('cancelling a parent preserves accepted results and waits for its human child', async () => {
  const root = await create(),
    a = await create({ parent_task_id: root.id, dispatch: true }),
    b = await create({ parent_task_id: root.id, dispatch: true, assignee_user_id: B.me.id })
  await approve(await deliver(a))
  const preview = await A.get(route(root) + '/cancel-preview')
  assert.equal(preview.tasks.length, 2)
  await A.post(route(root) + '/cancel', { reason: 'end' }, preview.version)
  const child = await detail(b)
  assert.equal(child.stage, 'cancelling')
  const dependent = await create()
  const endpoint = route(dependent) + '/dependencies'
  const blocked = { upstream_task_id: b.id, dep_type: 'serial' }
  assert.equal((await A.post(endpoint, blocked, dependent.version, 422)).error, 'invalid_transition')
  await sleep(700)
  assert.equal((await detail(root)).stage, 'cancelling')
  await B.post(
    route(b) + '/stops/' + child.attempts[0].id + '/confirm-manual',
    { note: 'stopped' },
    child.version,
  )
  await stage(root, 'cancelled')
  assert.equal((await detail(a)).stage, 'done')
  assert.equal((await A.post(endpoint, blocked, dependent.version, 422)).error, 'invalid_transition')
  await A.post(
    p + '/tasks',
    { title: 'invalid upstream', goal: 'wait', depends_on: [b.id] },
    undefined,
    422,
  )
  const linked = await A.post(
    endpoint,
    { upstream_task_id: a.id, dep_type: 'serial' },
    dependent.version,
  )
  assert.equal(linked.dependencies[0].upstream_task_id, a.id)
})

test('cancellation previews retain shared branches, reject stale impact and keep external dependents viable', async () => {
  const root = await create(),
    child = await create({ parent_task_id: root.id, dispatch: true })
  const preview = await A.get(route(root) + '/cancel-preview')
  const external = await create({ depends_on: [child.id], dispatch: true })
  await A.post(route(root) + '/cancel', { impact_hash: preview.impact_hash }, preview.version, 412)
  const updated = await A.get(route(root) + '/cancel-preview')
  assert.equal(updated.tasks.length, 1)
  assert.equal(updated.retained[0].id, child.id)
  await A.post(route(root) + '/cancel', {}, updated.version, 409)
  await A.post(
    route(root) + '/cancel',
    { preserve_shared: true, impact_hash: updated.impact_hash },
    updated.version,
  )
  await stage(root, 'cancelled')
  const kept = await detail(child)
  assert.equal(kept.parent_task_id, null)
  assert.equal(kept.stage, 'in_progress')
  await approve(await deliver(kept))
  assert.equal((await detail(external)).stage, 'in_progress')
})

test('queued reassignment tombstones an offline offer, project owner may reassign a member task', async () => {
  const w = await wired('queued-old', false)
  try {
    const original = await B.post(p + '/tasks', {
      title: 'pending',
      goal: 'offline',
      assignee_agent_id: w.agent.id,
      dispatch: true,
    })
    const old = await detail(original)
    assert.equal(old.stage, 'queued')
    // Record the point after the server committed an offer but before receiving
    // its acknowledgement. A missing ACK can never prove non-delivery.
    await f.pool.query('UPDATE attempts SET offered_at=clock_timestamp() WHERE id=$1', [
      old.attempts[0].id,
    ])
    await C.post(route(old) + '/reassign', { assignee_user_id: C.me.id }, old.version, 403)
    const next = await A.post(route(old) + '/reassign', { assignee_user_id: C.me.id }, old.version)
    assert.equal(next.pending_stops, 1)
    assert.equal(next.owner_id, B.me.id)
    w.connect()
    const ready = await stage(next, 'in_progress')
    assert.equal(w.inbox.proof(old.attempts[0].id)?.signal, 'never_started')
    assert.equal(w.inbox.get(old.attempts[0].id)?.job_json, null)
    assert.equal(ready.assignee_user_id, C.me.id)
  } finally {
    await w.close()
  }
})

test('same-key late ask cannot replay success after waiting assignment changes', async () => {
  const t = await create({ assignee_user_id: B.me.id, dispatch: true })
  const question = { question: 'Confirm target?', generation: 1 },
    key = uid()
  const waiting = await B.post(route(t) + '/questions', question, t.version, 200, key)
  const r = await A.post(route(t) + '/reassign', { assignee_user_id: C.me.id }, waiting.version)
  const replay = await B.post(route(t) + '/questions', question, t.version, 412, key)
  assert.equal(replay.error, 'stale_generation')
  assert.equal((await detail(t)).version, r.version)
  const old = (await detail(t)).attempts[0]
  assert.equal(old.status, 'stopping')
  await B.post(route(t) + '/stops/' + old.id + '/confirm-manual', { note: 'no pending work' }, r.version)
  const next = await stage(t, 'in_progress')
  assert.equal(next.events.filter((e) => e.event_type === 'question').length, 1)
  assert.equal(next.assignee_user_id, C.me.id)
})
