import { assertSchema } from './schema.ts'
import { grantChange } from './grants.ts'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { readFile, stat, writeFile, rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fixture, type Session, type Fixture } from './harness.ts'
import { mcpClient } from './mcp-client.ts'
import { fileTools } from '../apps/server/src/mcp-files.ts'
import { git, lab, waitFor } from './ops-fixture.ts'
import { canonical, hash, migrate } from '../apps/server/src/db.ts'
import type { Approval, Detail } from '@linker/contracts'

let f: Fixture,
  A: Session,
  B: Session,
  D: Session,
  P: string,
  p: string,
  L: Awaited<ReturnType<typeof lab>>
const title = 'GPU 核对',
  goal = 'PRIVATE_PROMPT /local/private-model checkpoint'
const code = () => ({
  repo: 'paper',
  base_sha: L.sha,
  allowed_paths: ['src/', 'escape/'],
  summary: '修正评分',
  allow_push: true,
  allow_pr: false,
  expires_at: new Date(Date.now() + 3600000).toISOString(),
})
const gpu = (script_key = 'score') => ({
  script_key,
  code_ref: L.sha,
  config_hash: hash('config'),
  gpu_count: 1,
  gpu_type: 'A100',
  queue: 'lab',
  max_minutes: 60,
  expires_at: new Date(Date.now() + 3600000).toISOString(),
})
const changes = [{ path: 'src/score.txt', content: randomUUID() }]
const create = async (w = false, g = true, session = A) =>
  P +
  '/tasks/' +
  (
    await session.post(P + '/tasks', {
      title,
      goal,
      dispatch: true,
      requires_gpu: g,
      requires_code_write: w,
    })
  ).id
const detail = async (t: string): Promise<Detail> => A.get(t)
const post = async (t: string, suffix: string, b: unknown, status?: number, user = A) =>
  user.post(t + suffix, b, (await detail(t)).version, status)
const request = async (t: string, scope: any, user = A, status?: number) =>
  post(
    t,
    '/approvals',
    { kind: scope.repo ? 'code_write' : 'gpu', scope, generation: (await detail(t)).generation,changes:scope.repo?changes:undefined },
    status,
    user,
  )
const decide = async (t: string, a: Approval, user = A, status?: number) =>
  post(t, '/approvals/' + a.id + '/decide', { decision: 'approved',proposal_sha256:a.proposal_sha256??undefined }, status, user)
const execute = async (t: string, a: Approval, extra: Record<string, unknown> = {}, status?: number) =>
  post(
    t,
    '/approvals/' + a.id + '/execute',
    { scope: a.scope_json, generation: a.generation, ...extra },
    status,
  )
const ops = async (t: string): Promise<Approval[]> => A.get(t + '/operations')
const terminal = async (t: string) =>
  waitFor(
    () => ops(t),
    (x) => x.length > 0 && x.every((a) => !!a.stop_confirmed_at),
  )
const submit = async (t: string, count = 1) =>
  post(t, '/deliveries', {
    generation: (await detail(t)).generation,
    summary: 'PRIVATE_REPORT',
    files: Array.from({ length: count }, (_, i) => ({
      name: i ? 'score-' + i + '.txt' : 'score.txt',
      content_base64: Buffer.from('PRIVATE_FILE').toString('base64'),
    })),
  })
const review = async (t: string, round: number, mode?: string) =>
  post(t, '/deliveries/' + round + '/review', {
    decision: mode ? 'rejected' : 'approved',
    rework_mode: mode,
    comment: 'PRIVATE_COMMENT',
  })
before(async () => {
  f = await fixture(false, true)
  A = await f.login('lead', 51)
  B = await f.login('member', 52)
  D = await f.login('outside', 53)
  p = (await A.post('/projects', { prefix: 'LAB', name: '评测组' })).id
  P = '/projects/' + p
  const inv = await A.post(P + '/invitations', { target_github_login: 'member' })
  await B.post('/invitations/' + inv.token + '/accept')
  L = await lab(f, p)
})
after(async () => {
  if (f && process.env.STAGE4_ARTIFACTS) {
    const timeline = (
      await f.pool.query(
        `SELECT e.created_at,e.stream_seq,e.task_id,e.event_type,e.payload_json->>'approval_id' approval_id,
    e.payload_json->>'state' state,e.payload_json->>'job_id' job_id,e.notice_attempts,e.notice_sent_at FROM task_events e
    WHERE e.project_id=$1 ORDER BY e.stream_seq`,
        [p],
      )
    ).rows
    await writeFile(
      join(process.env.STAGE4_ARTIFACTS, 'operations.jsonl'),
      timeline.map((row) => JSON.stringify(row)).join('\n') + '\n',
    )
  }
  L?.close()
  await f?.close()
})

test('004 upgrades a populated project database twice and keeps the project and dependency view', async () => {
  await migrate(f.pool)
  await migrate(f.pool)
  await assertSchema(f.pool)
  const t = await create()
  const first = await detail(t)
  assert.equal(first.stage, 'waiting_approval')
  assert.equal(first.pending_approvals, 0)
  assert.equal(first.attempts.length, 0)
  await D.get(t + '/approvals', 404)
  await D.get(t + '/operations', 404)
  f.ops.gpu = false
  await A.post(P + '/tasks', { title, goal, requires_gpu: true }, undefined, 422)
  f.ops.gpu = true
  f.ops.code = false
  await A.post(P + '/tasks', { title, goal, requires_code_write: true }, undefined, 422)
  f.ops.code = true
  await request(t, gpu('unlisted'), A, 403)
  await request(t, { ...gpu(), gpu_count: 9 }, A, 403)
  await request(t, { ...gpu(), command: 'date' }, A, 422)
})
test('human authorization, denial reason, new scope, canonical digest and 5-way request idempotency', async () => {
  const t = await create(),
    scope = gpu(),
    version = (await detail(t)).version,
    key = randomUUID()
  const b = { kind: 'gpu', scope, generation: 1 }
  const results = await Promise.all(
    Array.from({ length: 5 }, () => B.post(t + '/approvals', b, version, undefined, key)),
  )
  const a = results[0]
  assert(results.every((x) => x.id === a.id))
  assert.equal((await A.get(t + '/approvals')).length, 1)
  assert.equal(a.scope_hash, hash(canonical({ kind: 'gpu', scope, task_id: a.task_id, generation: 1 })))
  await B.post(t + '/approvals', { ...b, scope: { ...scope, gpu_count: 2 } }, version, 409, key)
  const path = '/approvals/' + a.id + '/decide'
  await decide(t, a, B, 403)
  await post(t, path, { decision: 'approved', actor_id: A.me.id }, 403, B)
  const { stdout: status } = await promisify(execFile)(
    'curl',
    [
      '-q',
      '--max-time',
      '6',
      '--noproxy',
      '*',
      '--silent',
      '--output',
      '/dev/null',
      '--write-out',
      '%{http_code}',
      '-X',
      'POST',
      f.api + t + path,
      '-H',
      'Cookie: ' + B.cookie,
      '-H',
      'X-CSRF-Token: ' + B.me.csrf_token,
      '-H',
      'Content-Type: application/json',
      '-H',
      'Idempotency-Key: ' + randomUUID(),
      '-H',
      'If-Match: ' + a.version,
      '--data',
      '{"decision":"approved"}',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(status, '403')
  assert(
    (await A.get('/workspace')).pending.some((x: any) => x.id === a.task_id && x.action === 'approval'),
  )
  assert(!(await B.get('/workspace')).pending.some((x: any) => x.id === a.task_id))
  await post(t, path, { decision: 'denied', reason: ' ' }, 422)
  await post(t, path, { decision: 'denied', reason: '改用短作业' })
  await decide(t, a, A, 409)
  assert.equal((await detail(t)).approvals[0].decision_reason, '改用短作业')
  const next = await request(t, { ...gpu(), max_minutes: 10 }, B)
  await decide(t, next)
  assert.equal((await detail(t)).pending_approvals, 0)
  const own = await create(false, true, B)
  await decide(own, await request(own, gpu(), B), B)
  console.log(
    'curl ordinary project member /decide',
    status,
    'request rows',
    new Set(results.map((x) => x.id)).size,
  )
})
test('MCP can request and query but cannot decide or execute, even with owner credentials', async () => {
  const agent = await A.post('/me/agents', { mode: 'mcp', kind: 'custom', name: 'Planner' })
  await A.post(P + '/agents', { agent_id: agent.id })
  const { token } = await A.post('/me/agents/' + agent.id + '/mcp-token')
  const m = new Client({ name: 'ops-audit', version: '1' })
  await m.connect(
    new StreamableHTTPClientTransport(new URL(f.api + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }),
  )
  try {
    const names = (await m.listTools()).tools.map((t) => t.name)
    assert(names.includes('request_approval') && names.includes('get_operations'))
    assert(!names.some((n) => /decide|execute|merge|shell/.test(n)))
    async function call(name: string, body: Record<string, unknown>) {
      const out = await m.callTool({
        name,
        arguments: { project_id: p, idempotency_key: randomUUID(), ...body },
      })
      assert(!out.isError, JSON.stringify(out))
      return out.structuredContent as any
    }
    const t = await call('delegate_task', { title, goal, requires_gpu: true, requires_code_write: true })
    const a = await call('request_approval', {
      task_id: t.id,
      generation: 1,
      kind: 'gpu',
      scope: gpu(),
      version: t.version,
    })
    assert.equal((await call('get_operations', { task_id: t.id })).operations[0].id, a.id)
    for (const credential of [token, randomUUID()]) {
      const r = await fetch(f.api + P + '/tasks/' + t.id + '/approvals/' + a.id + '/decide', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + credential,
          Cookie: A.cookie,
          'X-CSRF-Token': A.me.csrf_token,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: '{"decision":"approved"}',
      })
      assert.equal(r.status, 403)
    }
    assert.equal((await detail(P + '/tasks/' + t.id)).approvals[0].status, 'pending')
  } finally {
    await m.close()
  }
})
test('dual gates in both directions, drift, atomic one-shot consumption, actual bare push and immutable operation evidence', async () => {
  const t = await create(true),
    u = await create(true)
  const c = await request(t, code()),
    g = await request(t, gpu())
  const pair = { changes, companion: { approval_id: g.id, scope: g.scope_json } }
  const c2 = await request(u, code()),
    g2 = await request(u, gpu())
  const count = await L.count()
  await decide(t, c)
  await execute(t, c, pair, 403)
  await execute(t, g, {}, 409)
  await decide(u, g2)
  await execute(u, g2, { changes, companion: { approval_id: c2.id, scope: c2.scope_json } }, 403)
  assert.equal(await L.count(), count)
  assert.equal(git(L.bare, 'branch', '--list', 'agent-linker/*'), '')
  assert.equal((await ops(t)).length + (await ops(u)).length, 0)
  await decide(t, g)
  await execute(t, c, { ...pair, scope: { ...c.scope_json, target_branch: 'main' } }, 403)
  await execute(
    t,
    c,
    { ...pair, companion: { approval_id: g.id, scope: { ...g.scope_json, gpu_count: 2 } } },
    403,
  )
  for (const path of ['other', 'src/../x', 'escape/leak', '/tmp/escape', 'src/.git/config'])
    await execute(t, c, { ...pair, changes: [{ path, content: 'blocked' }] }, 403)
  assert.equal(git(L.bare, 'branch', '--list', 'agent-linker/*'), '')
  assert.equal((await ops(t)).length, 0)
  const version = (await detail(t)).version,
    key = randomUUID(),
    payload = { scope: c.scope_json, generation: 1, ...pair }
  const url = t + '/approvals/' + c.id + '/execute'
  const responses = await Promise.all(
    Array.from({ length: 5 }, () => A.post(url, payload, version, undefined, key)),
  )
  assert.equal(new Set(responses.map((r) => r.batch_id)).size, 1)
  await A.post(url, { ...payload, changes: [] }, version, 403, key)
  await A.post(url, { ...payload, changes: [{ ...changes[0], content: 'other' }] }, version, 409, key)
  await execute(t, c, pair, 409)
  const results = await terminal(t)
  assert.equal(results.length, 2)
  assert(results.every((x) => x.status === 'used' && x.op_state === 'completed'))
  assert.equal(await L.count(), count + 1)
  const result = results.find((x) => x.kind === 'code_write')!.op_result_json
  assert.equal(result.branch, 'agent-linker/LAB-' + (await detail(t)).seq_no + '/' + c.id.slice(0, 8))
  assert.equal(git(L.bare, 'rev-parse', 'main'), L.sha)
  assert.equal(git(L.bare, 'rev-parse', result.branch!), result.commit_sha)
  assert.equal(git(L.bare, 'show', result.commit_sha + ':src/score.txt'), changes[0].content)
  assert.deepEqual(result.changed_files, ['src/score.txt'])
  assert.equal(hash(await readFile(join(f.evidenceDir, result.diff_sha256!))), result.diff_sha256)
  await submit(t, 8)
  const delivered = await detail(t)
  const manifest = delivered.deliveries[0].evidence_manifest_json
  const proof = manifest.find((x) => x.name === 'operations.json')!
  assert.equal(manifest.length, 10)
  const reader = await B.post('/me/agents', { mode: 'mcp', kind: 'custom', name: 'Evidence reader' })
  await B.post(P + '/agents', { agent_id: reader.id })
  const { token } = await B.post('/me/agents/' + reader.id + '/mcp-token', { access: 'read' })
  const client = await mcpClient(f.base, token)
  try {
    for (const file_index of [9, 10]) {
      const out = await client.callTool({
        name: 'read_delivery',
        arguments: { project_id: p, task_id: delivered.id, round: 1, file_index },
      })
      assert(!out.isError, JSON.stringify(out))
      const file = fileTools.read_delivery.output.parse(out.structuredContent).file!
      assert(file.content)
      assert.equal(hash(file.content), manifest[file_index - 1].sha256)
    }
  } finally {
    await client.close()
  }
  const locked = await readFile(join(f.evidenceDir, proof.sha256))
  assert(locked.toString().includes(result.commit_sha!))
  assert.equal(hash(locked), proof.sha256)
  await assert.rejects(f.pool.query("UPDATE approvals SET status='approved' WHERE id=$1", [c.id]), {
    code: '23514',
  })
  console.log(
    'dual partial grants: Git 0, GPU 0; both: one each',
    JSON.stringify(result),
    'evidence',
    proof.sha256,
  )
})
test('GPU scope cannot drift, used survives rerun, clarification has no write or GPU authority', async () => {
  const t = await create(),
    a = await request(t, gpu())
  await decide(t, a)
  const count = await L.count()
  await execute(t, a, { scope: { ...a.scope_json, gpu_count: 2 } }, 403)
  await execute(t, a, { scope: { ...a.scope_json, max_minutes: 61 } }, 403)
  await execute(t, a, { command: 'date' }, 403)
  assert.equal(await L.count(), count)
  await execute(t, a)
  await terminal(t)
  await submit(t)
  await review(t, 1, 'rerun')
  let state = await detail(t)
  assert.equal(state.generation, 2)
  assert.equal(state.approvals[0].status, 'used')
  assert.equal(state.stage, 'waiting_approval')
  await execute(t, a, {}, 412)
  await post(
    t,
    '/deliveries',
    { summary: 'blocked', generation: 2, files: [{ name: 'a', content_base64: 'YQ==' }] },
    422,
  )
  const second = await request(t, gpu())
  await execute(t, second, {}, 409)
  await decide(t, second)
  await execute(t, second)
  await terminal(t)
  await submit(t)
  await review(t, 2, 'clarify_only')
  state = await detail(t)
  assert.equal(state.attempts.at(-1)?.rework_mode, 'clarify_only')
  await request(t, gpu(), A, 403)
  await execute(t, second, {}, 409)
  assert.equal(await L.count(), count + 2)
  await submit(t)
  await review(t, 3)
  assert.equal((await detail(t)).stage, 'done')
})
test('expired and reassigned scope, disabled execution and changed deployment policy are rejected', async () => {
  const t = await create()
  const expired = await request(t, { ...gpu(), expires_at: new Date(Date.now() + 650).toISOString() })
  await decide(t, expired)
  await delay(720)
  await execute(t, expired, {}, 409)
  const a = await request(t, gpu())
  await decide(t, a)
  f.ops.gpu = false
  await execute(t, a, {}, 422)
  f.ops.gpu = true
  const script = f.ops.projects[p].scripts.score
  script.max_minutes++
  await execute(t, a, {}, 403)
  script.max_minutes--
  await post(t, '/reassign', { assignee_user_id: B.me.id })
  const state = await detail(t)
  assert.deepEqual(
    state.approvals.map((x) => x.status),
    ['expired', 'revoked'],
  )
  await execute(t, a, {}, 412)
  await execute(t, a, { generation: 2 }, 409)
})
test('Slurm command protocol: PD → R → CG, unavailable accounting and step rows cannot close cancellation', async () => {
  const t = await create(),
    a = await request(t, gpu('cluster'))
  await decide(t, a)
  await execute(t, a)
  const state = join(L.slurm, 'state')
  const status = async () => (await ops(t))[0].op_result_json.state
  await waitFor(status, (x) => x === 'PD')
  await writeFile(state, 'R')
  await waitFor(status, (x) => x === 'R')
  const preview = await A.get(t + '/cancel-preview')
  assert.equal(preview.operations[0].external_job_id, '31415')
  await post(t, '/cancel', { impact_hash: preview.impact_hash }, 202)
  await waitFor(status, (x) => x === 'CG')
  for (const value of ['CG', 'ERROR', 'END-WAIT']) {
    await writeFile(state, value)
    await delay(1150)
    const d = await detail(t)
    assert.equal(d.stage, 'cancelling')
    assert.equal(d.pending_stops, 1)
    assert.equal(d.approvals[0].stop_confirmed_at, null)
  }
  await writeFile(state, 'END')
  const end = await waitFor(
    () => detail(t),
    (x) => x.stage === 'cancelled',
  )
  const time = await readFile(join(L.slurm, 'terminal'), 'utf8')
  const receipt = end.approvals[0]
  assert.equal(receipt.stop_proof_json!.state, 'CANCELLED')
  assert(Date.parse(end.updated_at) > Date.parse(time))
  assert(Date.parse(receipt.stop_confirmed_at!) >= Date.parse(time))
  assert.equal((await L.calls()).filter((x) => x[0] === 'sbatch').length, 1)
  assert((await L.calls()).some((x) => x[0] === 'scancel' && x.includes('31415')))
  console.log(
    'Slurm protocol fixture',
    JSON.stringify({
      request: receipt.stop_requested_at,
      sacct: time,
      confirmed: receipt.stop_confirmed_at,
      cancelled: end.updated_at,
      proof: receipt.stop_proof_json,
    }),
  )
})
test('lost sbatch response is reconciled by submission name, never resubmitted', async () => {
  const t = await create(),
    a = await request(t, gpu('cluster'))
  await writeFile(join(L.slurm, 'lost'), '')
  await decide(t, a)
  await execute(t, a)
  await waitFor(
    () => ops(t),
    (x) => x[0].external_job_id === '31415',
  )
  await post(t, '/cancel', {})
  await waitFor(
    () => ops(t),
    (x) => x[0].op_result_json.state === 'CG',
  )
  await writeFile(join(L.slurm, 'state'), 'END')
  await waitFor(
    () => detail(t),
    (x) => x.stage === 'cancelled',
  )
  assert.equal((await L.calls()).filter((x) => x[0] === 'sbatch').length, 2)
  await rm(join(L.slurm, 'lost'))
})
test('detached local script, stubborn writer, restart into safe recovery, real PGID zero before cancelled', async () => {
  const count = await L.count()
  const t = await create(),
    a = await request(t, gpu('train'))
  await decide(t, a)
  await execute(t, a)
  const [run] = await waitFor(
    () => ops(t),
    (x) => !!x[0].pgid,
  )
  // The supervisor reports its PGID before the training script starts the writer.
  const writer = await waitFor(
    async () =>
      Number(
        await readFile(L.marker + '.pid', 'utf8').catch((error) => {
          if (error.code !== 'ENOENT') throw error
          return ''
        }),
      ),
    (pid) => pid > 1,
  )
  assert(writer > 1)
  assert((await A.get(t + '/operations/' + a.id + '/log')).text.includes('training ' + L.sha))
  await B.get(t + '/operations/' + a.id + '/log', 403)
  await f.restart(true)
  try {
    assert((await A.get(P)).controls.recovery)
    await A.post(P + '/tasks', { title, goal }, undefined, 503)
    await execute(t, a, {}, 503)
    await request(t, gpu(), A, 503)
    assert.equal((await ops(t))[0].pgid, run.pgid)
    const start = (await stat(L.marker)).size
    await delay(1100)
    assert((await stat(L.marker)).size > start)
    assert.equal(await L.count(), count + 1)
    await post(t, '/cancel', {}, 202)
    await delay(600)
    assert.equal((await detail(t)).stage, 'cancelling')
    process.kill(writer, 0)
    const end = await waitFor(
      () => detail(t),
      (x) => x.stage === 'cancelled',
    )
    const receipt = end.approvals[0]
    assert.equal(receipt.stop_proof_json!.remaining, 0)
    assert.equal(receipt.stop_proof_json!.stop_signal, 'SIGKILL')
    assert.throws(() => process.kill(-run.pgid!, 0), { code: 'ESRCH' })
    assert.throws(() => process.kill(writer, 0), { code: 'ESRCH' })
    const size = (await stat(L.marker)).size
    await delay(1100)
    assert.equal((await stat(L.marker)).size, size)
    assert.equal(await L.count(), count + 1)
    console.log(
      'safe restart, no resubmissions',
      JSON.stringify({ writer, bytes: size, cancelled: end.updated_at, proof: receipt.stop_proof_json }),
    )
  } finally {
    await f.restart(false)
  }
})
test('signed Feishu HTTP, exact allowlist, encrypted settings, no private content, 500/disconnect isolated', async () => {
  const secret = randomUUID(),
    body = { feishu_webhook_url: L.url, feishu_signing_secret: secret }
  await B.request('PATCH', P, body, undefined, undefined, 403)
  for (const url of [
    'http://127.0.0.1:8000/x',
    'https://open.feishu.cn@elsewhere.net/open-apis/bot/v2/hook/abc',
    'https://open.feishu.cn/open-apis/bot/v2/hook/abc?url=http://169.254.169.254',
    L.url + '/extra',
  ])
    await A.request('PATCH', P, { feishu_webhook_url: url }, undefined, undefined, 403)
  const saved = await A.request('PATCH', P, body)
  assert(saved.feishu_configured && saved.feishu_signed)
  for (const data of [
    saved,
    await A.get(P),
    await B.get('/projects'),
    (await f.pool.query('SELECT * FROM projects WHERE id=$1', [p])).rows,
    (await f.pool.query('SELECT response_json FROM task_events')).rows,
  ]) {
    assert(!JSON.stringify(data).includes(L.url) && !JSON.stringify(data).includes(secret))
  }
  await B.post(P + '/feishu/test', {}, undefined, 403)
  await A.post(P + '/feishu/test')
  await waitFor(
    async () => L.messages.length,
    (n) => n === 1,
  )
  const t = await create(),
    a = await request(t, gpu())
  const d = await detail(t)
  await waitFor(
    async () => L.messages.length,
    (n) => n >= 2,
  )
  const msg = L.messages[1]
  assert.deepEqual(Object.keys(msg).sort(), ['content', 'msg_type', 'sign', 'timestamp'])
  assert.equal(
    msg.content.text,
    [
      '评测组',
      'LAB-' + d.seq_no,
      '待审批 · GPU',
      f.base.replace('127.0.0.1', 'localhost') + '/#/p/' + p + '/tasks/' + d.id,
    ].join('\n'),
  )
  assert.equal(msg.sign, createHmac('sha256', msg.timestamp + '\n' + secret).digest('base64'))
  L.http.status = 500
  await decide(t, a)
  await execute(t, a)
  await terminal(t)
  await submit(t)
  await waitFor(
    async () =>
      L.messages.some((x) => x.content.text.includes('待验收') && x.content.text.includes(d.id)),
    Boolean,
  )
  assert(!L.messages.some((x) => x.content.text.includes('任务阻塞') && x.content.text.includes(d.id)))
  await review(t, 1)
  assert.equal((await detail(t)).stage, 'done')
  L.http.status = 0
  const u = await create(true, false),
    c = await request(u, code())
  await waitFor(async () => L.messages.some((x) => x.content.text.includes('代码写入')), Boolean)
  await decide(u, c)
  await execute(u, c, { changes })
  await terminal(u)
  await submit(u)
  await review(u, 1)
  assert.equal((await detail(u)).stage, 'done')
  const v = await create()
  await post(v, '/cancel', {})
  await waitFor(async () => L.messages.some((x) => x.content.text.includes('停工未确认')), Boolean)
  for (const item of L.messages)
    for (const term of ['PRIVATE_', goal, title, '/local/', secret, L.url, 'score.txt', 'src/'])
      assert(!JSON.stringify(item).includes(term))
  console.log('captured HTTP payload (signature omitted)', msg.content, '500, disconnect: done, done')
  const cleared = await A.request('PATCH', P, { feishu_webhook_url: null })
  assert(!cleared.feishu_configured && !cleared.feishu_signed && !cleared.feishu_enabled)
  await A.post(P + '/feishu/test', {}, undefined, 409)
})

test('GitHub PR response loss: exact branch lookup finds the committed PR, retries issue no second POST', async () => {
  const { ensurePullRequest } = await import('../apps/server/src/write.ts')
  const branch = 'agent-linker/LAB-22/' + randomUUID().slice(0, 8)
  const scope = { ...code(), repo: 'group/metrics', allow_pr: true, target_branch: branch }
  const receipt = {
    branch,
    commit_sha: L.sha,
    base: 'main',
    changed_files: ['src/score.txt'],
    diff_sha256: hash('test'),
    pushed: true,
    pr_url: null,
  }
  const endpoint = 'https://api.github.com/repos/group/metrics/pulls'
  const pr = {
    html_url: 'https://github.com/group/metrics/pull/42',
    head: { sha: L.sha, ref: branch },
    base: { ref: 'main' },
  }
  const native = globalThis.fetch,
    calls: string[] = []
  f.ops.githubToken = randomUUID()
  globalThis.fetch = async (input, options) => {
    if (!String(input).startsWith(endpoint)) return native(input, options)
    calls.push(options!.method!)
    assert.equal(
      (options!.headers as Record<string, string>).Authorization,
      'Bearer ' + f.ops.githubToken,
    )
    if (options!.method === 'POST') {
      assert.equal(String(input), endpoint)
      assert.deepEqual(JSON.parse(String(options!.body)), {
        title: scope.summary,
        head: branch,
        base: 'main',
      })
      throw new DOMException('reply lost after create', 'TimeoutError')
    }
    const params = new URL(String(input)).searchParams
    assert.equal(params.get('head'), 'group:' + branch)
    assert.equal(params.get('state'), 'all')
    return Response.json(calls.includes('POST') ? [pr] : [])
  }
  try {
    assert.equal(await ensurePullRequest(f.context, scope, receipt, true), pr.html_url)
    assert.equal(await ensurePullRequest(f.context, scope, receipt, false), pr.html_url)
    assert.deepEqual(calls, ['GET', 'POST', 'GET', 'GET'])
    await assert.rejects(ensurePullRequest(f.context, { ...scope, allow_pr: false }, receipt, true))
    console.log('GitHub API contract, lost creation reply', calls, 'merge calls 0')
  } finally {
    globalThis.fetch = native
    delete f.ops.githubToken
  }
})
test('approved codes cannot be reused for clarification, branch drift or writes to a changed default ref', async () => {
  const t = await create(true, false)
  await request(t, { ...code(), target_branch: 'master' }, A, 403)
  const a = await request(t, code())
  await decide(t, a)
  const s = a.scope_json
  await execute(t, a, { scope: { ...s, target_branch: 'master' }, changes }, 403)
  await execute(t, a, { scope: { ...s, allowed_paths: ['other/'] }, changes }, 403)
  const before = git(L.bare, 'rev-parse', 'main')
  const ref = 'refs/heads/' + s.target_branch
  git(L.bare, 'update-ref', ref, L.sha)
  git(L.bare, 'symbolic-ref', 'HEAD', ref)
  try {
    await execute(t, a, { changes }, 403)
  } finally {
    git(L.bare, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(L.bare, 'update-ref', '-d', ref)
  }
  await execute(t, a, { changes })
  const [r] = await terminal(t)
  assert.equal(git(L.bare, 'rev-parse', 'main'), before)
  const { publish } = await import('../apps/server/src/write.ts')
  const reread = await publish(f.context, p, s, r.op_result_json as any)
  assert.equal(reread.commit_sha, r.op_result_json.commit_sha)
  await submit(t)
  await review(t, 1, 'clarify_only')
  const refs = git(L.bare, 'show-ref')
  await request(t, code(), A, 403)
  await execute(t, a, { changes }, 409)
  assert.equal(git(L.bare, 'show-ref'), refs)
  await submit(t)
  await review(t, 2)
})
test('withdrawal of the assigned project Agent stops its active server job and preserves the used receipt', async () => {
  const agent = await B.post('/me/agents', { kind: 'codex', name: 'Review desk' })
  await B.post(P + '/agents', { agent_id: agent.id })
  const task = await A.post(P + '/tasks', {
    title,
    goal,
    assignee_agent_id: agent.id,
    requires_gpu: true,
    dispatch: true,
  })
  const t = P + '/tasks/' + task.id
  const a = await request(t, gpu('train'))
  await decide(t, a)
  await execute(t, a)
  const [running] = await waitFor(
    () => ops(t),
    (x) => !!x[0].pgid,
  )
  await grantChange(B, P, { agent_id: agent.id }, true)
  const stopping = await detail(t)
  assert.equal(stopping.stage, 'cancelling')
  assert(stopping.approvals[0].stop_requested_at && !stopping.approvals[0].stop_confirmed_at)
  const stopped = await waitFor(
    () => detail(t),
    (x) => x.stage === 'cancelled',
  )
  assert.equal(stopped.approvals[0].status, 'used')
  assert.equal(stopped.approvals[0].stop_proof_json?.remaining, 0)
  assert.throws(() => process.kill(-running.pgid!, 0), { code: 'ESRCH' })
})
test('admin approval and five simultaneous fresh execution keys reserve exactly one real local process', async () => {
  const t = await create(),
    a = await request(t, gpu())
  await f.pool.query("UPDATE project_members SET role='admin' WHERE user_id=$1 AND project_id=$2", [
    B.me.id,
    p,
  ])
  try {
    await decide(t, a, B)
  } finally {
    await f.pool.query("UPDATE project_members SET role='member' WHERE user_id=$1 AND project_id=$2", [
      B.me.id,
      p,
    ])
  }
  const count = await L.count(),
    v = (await detail(t)).version
  const statuses = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const res = await fetch(f.api + t + '/approvals/' + a.id + '/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: A.cookie,
          'X-CSRF-Token': A.me.csrf_token,
          'Idempotency-Key': randomUUID(),
          'If-Match': String(v),
        },
        body: JSON.stringify({ generation: 1, scope: a.scope_json }),
      })
      await res.text()
      return res.status
    }),
  )
  assert.deepEqual(statuses.sort(), [200, 409, 409, 409, 409])
  const [done] = await terminal(t)
  assert.equal(done.stop_proof_json!.code, 0)
  assert.equal(await L.count(), count + 1)
  console.log(
    'distinct keys, single approval',
    statuses,
    'job',
    done.external_job_id,
    'exit',
    done.stop_proof_json!.code,
  )
})
