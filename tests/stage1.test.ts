import { assertSchema } from './schema.ts'
import { grantChange } from './grants.ts'
import { once } from 'node:events'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { writeFileSync, readFileSync, statSync, existsSync, symlinkSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fixture, type Fixture, type Session } from './harness.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { Inputs, readAllowed } from '../apps/connector/src/paths.ts'
import { Adapter } from '../apps/connector/src/adapter.ts'
import { processes } from '../apps/connector/src/process.ts'
import type { Job } from '@linker/contracts'
let f: Fixture, A: Session, B: Session, D: Session
let project: string, p: string
const agentRoute = '/me/agents'
const config = {
  kind: 'claude' as const,
  executable: resolve('tests/fixtures/cli.mjs'),
  slots: 1,
  dirs: {},
  graceMs: 500,
}
const file = (name: string, content: string) => ({
  name,
  content_base64: Buffer.from(content).toString('base64'),
})
const eventually = async <T>(run: () => Promise<T>, ok: (v: T) => boolean, timeout = 14000) => {
  const end = Date.now() + timeout
  for (;;) {
    const v = await run()
    if (ok(v)) return v
    if (Date.now() > end) assert.fail('Timed out ' + JSON.stringify(v))
    await sleep(100)
  }
}
before(async () => {
  f = await fixture()
  A = await f.login('lead', 101)
  B = await f.login('peer', 202)
  D = await f.login('other', 303)
  project = (await A.post('/projects', { name: 'Lab', prefix: 'lab', owner_id: D.me.id })).id
  p = '/projects/' + project
})
after(async () => {
  if (f) await f.close()
})
test('full schema, constraints, append-only audit and signed cookie/CSRF/revocation', async () => {
  await assertSchema(f.pool)
  await assert.rejects(f.pool.query("UPDATE audit_logs SET action='erased'"), { code: '23514' })
  await A.post('/projects', { prefix: 'LAB', name: 'duplicate' }, undefined, 409)
  assert.equal((await fetch(f.api + '/me')).status, 401)
  assert.equal((await fetch(f.api + '/me', { headers: { cookie: A.cookie + 'bad' } })).status, 401)
  assert.equal(
    (await fetch(f.api + '/projects', { method: 'POST', headers: { cookie: A.cookie } })).status,
    403,
  )
  const temp = await f.login('temp', 404)
  await temp.post('/auth/logout')
  await temp.get('/me', 401)
})
test('targeted 7-day invitation, hash-only storage, reject/revoke/expire, single acceptance', async () => {
  const invite = () => A.post(p + '/invitations', { target_github_login: 'PEER' })
  const first = await invite()
  assert.equal(first.token, (await invite()).token)
  const {
    rows: [row],
    rowCount,
  } = await f.pool.query(
    "SELECT *,extract(epoch FROM expires_at-created_at) ttl FROM invitations WHERE status='pending'",
  )
  assert.equal(rowCount, 1)
  assert.equal(Number(row.ttl), 604800)
  assert.equal(row.token_hash, createHash('sha256').update(first.token).digest('hex'))
  assert.equal(
    (
      await f.pool.query('SELECT 1 FROM task_events WHERE response_json::text LIKE $1', [
        '%' + first.token + '%',
      ])
    ).rowCount,
    0,
  )
  const link = '/invitations/' + first.token
  const preview = await B.get(link)
  assert.deepEqual(preview, {
    id: first.id,
    project_id: project,
    project_name: 'Lab',
    prefix: 'LAB',
    invited_by: 'lead',
    expires_at: first.expires_at,
  })
  await A.get(link, 404)
  await D.get(link, 404)
  await B.get('/invitations/not-a-link', 404)
  await D.post(link + '/accept', {}, undefined, 403)
  await B.get(p + '/tasks', 404)
  await B.post(link + '/reject')
  await B.get(link, 404)
  await B.post(link + '/accept', {}, undefined, 409)
  const next = await invite()
  await A.post('/invitations/' + next.token + '/revoke')
  await B.get('/invitations/' + next.token, 404)
  await B.post('/invitations/' + next.token + '/accept', {}, undefined, 409)
  const stale = await invite()
  await f.pool.query("UPDATE invitations SET expires_at=now()-interval '1 minute' WHERE id=$1", [
    stale.id,
  ])
  await B.get('/invitations/' + stale.token, 404)
  await B.post('/invitations/' + stale.token + '/accept', {}, undefined, 409)
  const valid = await invite()
  await B.post('/invitations/' + valid.token + '/accept')
  await B.get('/invitations/' + valid.token, 404)
  await B.post('/invitations/' + valid.token + '/accept', {}, undefined, 409)
  assert.equal((await B.get(p + '/members')).length, 2)
  await B.post(p + '/invitations', { target_github_login: 'other' }, undefined, 403)
})
test('private agent isolation, project allowlist, grant redaction and revocation', async () => {
  const agent = await A.post(agentRoute, {
    name: 'Individual',
    kind: 'codex',
    owner_id: B.me.id,
    actor_id: B.me.id,
  })
  assert.equal(agent.owner_id, A.me.id)
  const route = agentRoute + '/' + agent.id
  for (const method of ['PATCH', 'DELETE'])
    await B.request(method, route, { owner_id: A.me.id, name: 'forged' }, undefined, undefined, 403)
  await B.post(route + '/pair-code', {}, undefined, 403)
  await B.post(p + '/agents', { agent_id: agent.id }, undefined, 403)
  await D.get(p + '/tasks', 404)
  await D.get(p + '/agents', 404)
  assert.equal((await B.get(p + '/agents')).length, 0)
  await A.post(p + '/agents', {
    agent_id: agent.id,
    work_dir_alias: 'privateRoot',
    shared_dirs_json: [{ key: 'privateKey', alias: 'visible' }],
  })
  const [publicAgent] = await B.get(p + '/agents')
  assert.equal(publicAgent.work_dir_alias, undefined)
  assert.equal(publicAgent.shared_dirs_json[0].key, undefined)
  assert.equal(publicAgent.shared_dirs_json[0].alias, 'visible')
  assert.equal((await A.get(p + '/agents'))[0].work_dir_alias, 'privateRoot')
  const removed = await grantChange(A, p, { agent_id: agent.id }, true)
  assert.equal(removed.auth_version, 2)
  await B.post(
    p + '/tasks',
    { assignee_agent_id: agent.id, title: 'denied', goal: 'read', dispatch: true },
    undefined,
    403,
  )
  await A.request('DELETE', route)
})
test('5 parallel creations, request hash mismatch, forged identity, forbidden jumps and stale generation', async () => {
  const key = randomUUID(),
    body = {
      title: 'parallel',
      goal: 'read only',
      owner_id: B.me.id,
      user_id: B.me.id,
      actor_id: B.me.id,
      assignee_user_id: B.me.id,
    }
  const results = await Promise.all(
    Array.from({ length: 5 }, () => A.post(p + '/tasks', body, undefined, 201, key)),
  )
  assert.equal(new Set(results.map((t) => t.id)).size, 1)
  assert.equal((await f.pool.query('SELECT id FROM tasks WHERE title=$1', ['parallel'])).rowCount, 1)
  const t = results[0],
    url = p + '/tasks/' + t.id
  assert.equal(t.owner_id, A.me.id)
  assert.equal(t.creator_id, A.me.id)
  assert.equal((await A.get(url)).events[0].actor_user_id, A.me.id)
  await A.post(p + '/tasks', { ...body, goal: 'changed' }, undefined, 409, key)
  await B.request('PATCH', url, { stage: 'done' }, undefined, undefined, 422)
  await A.post(p + '/tasks', { ...body, requires_gpu: true }, undefined, 422)
  await A.post(p + '/tasks', { ...body, requires_code_write: true }, undefined, 422)
  await A.post(url + '/dispatch', {}, 99, 412)
  const dispatched = await A.post(url + '/dispatch', {}, 1)
  const payload = { generation: 1, summary: 'evidence', files: [file('a', 'abc')] }
  await A.post(url + '/deliveries', payload, dispatched.version, 403)
  await B.post(url + '/deliveries', { ...payload, generation: 0 }, dispatched.version, 412)
  await B.post(url + '/deliveries', { ...payload, files: [] }, dispatched.version, 422)
})
test('Q&A by event, immutable 0444 evidence across rounds, exactly one review wins', async () => {
  const t = await A.post(p + '/tasks', {
    title: 'report',
    goal: 'look',
    assignee_user_id: B.me.id,
    dispatch: true,
  })
  const url = p + '/tasks/' + t.id
  await B.post(url + '/questions', { question: 'Which baseline?', generation: 1 }, t.version)
  const waiting = await A.get(url)
  assert.equal(waiting.stage, 'waiting_answer')
  const q = waiting.events.at(-1)
  await A.post(url + '/questions/' + randomUUID() + '/answer', { answer: 'v1' }, waiting.version, 409)
  const again = await A.post(url + '/questions/' + q.id + '/answer', { answer: 'v1' }, waiting.version)
  const original = randomUUID(),
    source = join(f.root, 'report.html')
  writeFileSync(source, original)
  const deliver = (version: number) =>
    B.post(
      url + '/deliveries',
      { generation: 1, summary: 'report', files: [file('report.html', readFileSync(source, 'utf8'))] },
      version,
    )
  const first = await deliver(again.version)
  const hash = createHash('sha256').update(original).digest('hex')
  const path = join(f.evidenceDir, hash)
  assert.equal(statSync(path).mode & 0o777, 0o444)
  const review = url + '/deliveries/1/review'
  await B.post(review, { decision: 'approved' }, first.version, 403)
  const rejected = await A.post(review, { decision: 'rejected', comment: 'More detail' }, first.version)
  writeFileSync(source, 'OVERWRITTEN')
  const second = await deliver(rejected.version)
  const evidence = url + '/deliveries/1/evidence/' + hash
  const response = await fetch(f.api + evidence, { headers: { cookie: A.cookie } })
  assert.equal(await response.text(), original)
  await D.get(evidence, 404)
  await A.get(url + '/deliveries/2/evidence/' + hash, 404)
  const statuses = await Promise.all(
    ['approved', 'rejected'].map((decision) =>
      fetch(f.api + url + '/deliveries/2/review', {
        method: 'POST',
        headers: {
          cookie: A.cookie,
          'x-csrf-token': A.me.csrf_token,
          'idempotency-key': randomUUID(),
          'if-match': String(second.version),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ decision, comment: 'review' }),
      }).then((r) => r.status),
    ),
  )
  assert.deepEqual(statuses.sort(), [200, 409])
  const final = await A.get(url)
  assert.equal(final.deliveries.length, 2)
  assert.equal(final.deliveries[0].evidence_manifest_json[0].sha256, hash)
  assert.equal(final.stage, final.deliveries[1].review_decision === 'approved' ? 'done' : 'in_progress')
  await assert.rejects(
    f.pool.query("UPDATE deliveries SET summary='rewritten' WHERE task_id=$1", [t.id]),
    { code: '23514' },
  )
})
test('human cancellation remains pending until the actual assignee confirms', async () => {
  const t = await A.post(p + '/tasks', {
    title: 'manual',
    goal: 'read',
    assignee_user_id: B.me.id,
    dispatch: true,
  })
  const url = p + '/tasks/' + t.id
  const preview = await A.get(url + '/cancel-preview')
  const cancel = await A.post(url + '/cancel', { attempts: [] }, preview.version, 202)
  const stop = url + '/stops/' + preview.attempts[0].id + '/confirm-manual'
  await sleep(750)
  assert.equal((await A.get(url)).stage, 'cancelling')
  await A.post(stop, { note: 'forged' }, cancel.version, 403)
  await B.post(stop, { note: 'work stopped' }, cancel.version)
  await eventually(
    () => A.get(url),
    (t) => t.stage === 'cancelled',
  )
})
test('MCP Streamable HTTP, original seven schemas plus dependencies, authenticated delegation and SSE replay', async () => {
  const a = await A.post(agentRoute, { kind: 'codex', mode: 'mcp', name: 'source' })
  await A.post(p + '/agents', { agent_id: a.id })
  const credential = await A.post(agentRoute + '/' + a.id + '/mcp-token')
  const client = new Client({ name: 'audit', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(f.api + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + credential.token } },
  })
  await client.connect(transport)
  try {
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
      'add_dependency',
      'answer_question',
      'ask_question',
      'cancel_task',
      'delegate_task',
      'get_task',
      'list_project_agents',
      'submit_delivery',
    ])
    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        project_id: project,
        idempotency_key: randomUUID(),
        title: 'from MCP',
        goal: 'read',
        assignee_user_id: B.me.id,
      },
    })
    assert(!result.isError, JSON.stringify(result))
    assert.equal((result.structuredContent as { stage: string }).stage, 'in_progress')
    const tid = (result.structuredContent as { id: string }).id
    const read = await client.callTool({
      name: 'get_task',
      arguments: { project_id: project, task_id: tid },
    })
    assert.equal((read.structuredContent as { id: string }).id, tid)
    const stream = await fetch(f.api + '/events?project_id=' + project + '&after_seq=0', {
      headers: { cookie: B.cookie },
    })
    assert.equal(stream.status, 200)
    const reader = stream.body!.getReader()
    let data = ''
    for (let i = 0; i < 8 && !data.includes(String(tid)); i++)
      data += new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    assert(data.includes(String(tid)))
    assert(!data.includes(credential.token))
    await grantChange(A, p, { agent_id: a.id }, true)
    const denied = await client.callTool({
      name: 'get_task',
      arguments: { project_id: project, task_id: tid },
    })
    assert.equal(denied.isError, true)
  } finally {
    await client.close()
  }
})
test('realpath denies traversal, sibling prefixes, absolute paths and escaping symlinks', () => {
  const root = join(f.root, 'root'),
    outside = root + '2'
  mkdirSync(root)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret'), 'X')
  writeFileSync(join(root, 'allowed'), 'ok')
  symlinkSync(outside, join(root, 'escape'))
  assert.equal(readAllowed(root, 'allowed').toString(), 'ok')
  for (const path of ['../root2/secret', 'escape/secret', '/etc/passwd', 'a/../allowed', '..\\secret'])
    assert.throws(() => readAllowed(root, path), { statusCode: 403 })
  const inputs = new Inputs({ work_dir_alias: 'work', shared_dirs_json: [] } as unknown as Job, {
    work: root,
  })
  assert.throws(() => inputs.read('work', 'allowed'), { statusCode: 403 })
})
async function paired(label: string) {
  const b = await B.post(agentRoute, { name: label, kind: 'claude' })
  const route = agentRoute + '/' + b.id
  const grant = await B.post(p + '/agents', { agent_id: b.id })
  const pairCode = await B.post(route + '/pair-code')
  const endpoint = f.base.replace('http:', 'ws:')
  const credentials = await pair(endpoint, pairCode.code)
  await assert.rejects(pair(endpoint, pairCode.code))
  const stored = (await f.pool.query('SELECT * FROM agents WHERE id=$1', [b.id])).rows[0]
  assert.equal(stored.pairing_code_hash, null)
  assert.equal(
    stored.device_token_hash,
    createHash('sha256').update(credentials.device_token).digest('hex'),
  )
  const inbox = new Inbox(join(f.root, label))
  const client = new Connector(inbox, credentials, config)
  client.connect()
  return { b, route, grant, credentials, inbox, client }
}
test('outbound socket pairing, exact Claude session on answer and rejection, independent attempt directories', async () => {
  const { b, inbox, client, route } = await paired('questions')
  try {
    const t = await A.post(p + '/tasks', {
      title: 'clarify',
      goal: 'read',
      assignee_agent_id: b.id,
      dispatch: true,
    })
    const url = p + '/tasks/' + t.id
    const waiting = await eventually(
      () => A.get(url),
      (r) => r.stage === 'waiting_answer',
    )
    const q = waiting.events.at(-1)
    await A.post(url + '/questions/' + q.id + '/answer', { answer: 'first' }, waiting.version)
    const review = await eventually(
      () => A.get(url),
      (r) => r.stage === 'in_review',
    )
    await A.post(
      url + '/deliveries/1/review',
      { decision: 'rejected', comment: 'more detail' },
      review.version,
    )
    const next = await eventually(
      () => A.get(url),
      (r) => r.deliveries.length === 2,
    )
    const local = next.attempts.map((x: { id: string }) => inbox.get(x.id))
    assert.equal(local.length, 3)
    assert.equal(new Set(local.map((r: any) => r.tmp_dir)).size, 3)
    assert.equal(new Set(local.map((r: any) => r.external_session_id)).size, 1)
    for (const row of local.slice(1)) {
      const { args } = JSON.parse(readFileSync(join(row.tmp_dir, 'invocations'), 'utf8'))
      assert.equal(args[args.indexOf('--resume') + 1], local[0].external_session_id)
      assert(!args.includes('--continue'))
    }
    await A.post(url + '/deliveries/2/review', { decision: 'approved' }, next.version)
    await B.request('DELETE', route + '/device')
    assert.equal(
      (await f.pool.query('SELECT device_token_hash FROM agents WHERE id=$1', [b.id])).rows[0]
        .device_token_hash,
      null,
    )
  } finally {
    client.disconnect()
    inbox.close()
  }
})
test('Codex CLI contract, explicit grant read, bound resume, dedup and SQLite restart', async () => {
  const home = join(f.root, 'codex'),
    root = join(f.root, 'inputs')
  mkdirSync(root)
  const value = randomUUID()
  writeFileSync(join(root, 'fresh.txt'), value)
  const inbox = new Inbox(home)
  const adapter = new Adapter(inbox, { ...config, kind: 'codex', dirs: { share: root } })
  adapter.probe()
  const j: Job = {
    type: 'dispatch',
    attempt_id: randomUUID(),
    generation: 1,
    task_id: randomUUID(),
    project_id: project,
    agent_id: randomUUID(),
    auth_version: 1,
    kind: 'codex',
    title: 'inspect_alias',
    goal: 'read',
    work_dir_alias: null,
    shared_dirs_json: [{ alias: 'input', key: 'share', allow_download: false }],
    instruction: null,
  }
  await adapter.start(j)
  await adapter.start(j)
  const record = inbox.get(j.attempt_id)!
  const cmds = readFileSync(join(record.tmp_dir, 'invocations'), 'utf8')
    .trim()
    .split('\n')
    .map((r) => JSON.parse(r))
  assert.equal(cmds.length, 2)
  assert(cmds[0].args.includes('read-only'))
  assert.equal(cmds[1].args[cmds[1].args.indexOf('resume') + 1], record.external_session_id)
  const last = inbox.pending().at(-1)
  assert(last?.type === 'delivery')
  assert.equal(last.summary, value)
  inbox.close()
  const reopened = new Inbox(home)
  assert.equal(reopened.get(j.attempt_id)?.pgid, record.pgid)
  assert.equal(reopened.get(j.attempt_id)?.external_session_id, record.external_session_id)
  assert.equal(reopened.pending().at(-1)?.message_id, last.message_id)
  reopened.close()
})
for (const offline of [false, true])
  test(
    'real process group SIGTERM → SIGKILL and zero writers ' +
      (offline ? 'after offline cancellation' : 'while online'),
    async () => {
      const { b, inbox, client, credentials } = await paired(offline ? 'offline' : 'online')
      let reconnect: Connector | undefined
      const t = await A.post(p + '/tasks', {
        title: 'process tree',
        goal: 'check',
        assignee_agent_id: b.id,
        dispatch: true,
      })
      const url = p + '/tasks/' + t.id
      const a = (await A.get(url)).attempts[0].id
      try {
        await eventually(
          async () => inbox.get(a),
          (r) => !!r && existsSync(join(r.tmp_dir, 'heartbeat')),
        )
        const row = inbox.get(a)!,
          stamp = join(row.tmp_dir, 'heartbeat'),
          pid = Number(readFileSync(join(row.tmp_dir, 'pid'), 'utf8'))
        assert.equal(processes().find((x) => x.pid === pid)?.pgid, row.pgid)
        const initial = statSync(stamp).size
        await sleep(1100)
        assert(statSync(stamp).size > initial)
        if (offline) {
          client.disconnect()
          await eventually(
            () => B.get(agentRoute),
            (list) => list.find((r: any) => r.id === b.id).status === 'offline',
          )
        }
        const before = await A.get(url + '/cancel-preview')
        const cancel = await A.post(url + '/cancel', { attempts: [] }, before.version, 202)
        assert.equal(cancel.stage, 'cancelling')
        assert.equal((await A.get(url)).stage, 'cancelling')
        await B.post(
          url + '/stops/' + a + '/confirm-manual',
          { note: 'not a device proof' },
          cancel.version,
          403,
        )
        if (offline) {
          await sleep(1300)
          assert.equal((await A.get(url)).stage, 'cancelling')
          assert(processes().some((x) => x.pid === pid))
          reconnect = new Connector(inbox, credentials, config)
          reconnect.connect()
        }
        await eventually(
          () => A.get(url),
          (r) => r.stage === 'cancelled',
        )
        const proof = (await f.pool.query('SELECT stop_proof_json FROM attempts WHERE id=$1', [a]))
          .rows[0].stop_proof_json
        assert.equal(proof.signal, 'SIGKILL')
        assert.equal(proof.remaining, 0)
        assert(proof.observed_pids.includes(pid))
        assert.equal(proof.pgid, row.pgid)
        assert(!processes().some((x) => x.pid === pid || x.pgid === row.pgid))
        const bytes = statSync(stamp).size
        await sleep(1100)
        assert.equal(statSync(stamp).size, bytes)
        console.log(
          JSON.stringify({
            offline,
            attempt: a,
            proof,
            writer_pid: pid,
            bytes_after_stop: bytes,
            bytes_after_1100ms: statSync(stamp).size,
          }),
        )
      } finally {
        if (inbox.get(a)?.pgid && !inbox.proof(a)) await client.adapter.interrupt(a)
        client.disconnect()
        reconnect?.disconnect()
        inbox.close()
      }
    },
  )
test('two MCP identities exercise all seven tools, including precise question and cancellation permissions', async () => {
  async function connect(user: Session) {
    const agent = await user.post('/me/agents', { name: 'Research', mode: 'mcp', kind: 'custom' })
    await user.post(p + '/agents', { agent_id: agent.id })
    const { token } = await user.post('/me/agents/' + agent.id + '/mcp-token')
    const client = new Client({ name: 'integration', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(f.api + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }),
    )
    async function call(name: string, args: Record<string, unknown>, status?: number) {
      const response = await client.callTool({ name, arguments: { project_id: project, ...args } })
      if (status) {
        assert(response.isError)
        assert(JSON.stringify(response.content).includes(String(status)))
        return
      }
      assert(!response.isError, JSON.stringify(response))
      return response.structuredContent as any
    }
    return { client, call }
  }
  const a = await connect(A),
    b = await connect(B)
  try {
    const participants = await a.call('list_project_agents', {})
    assert(participants.agents.length >= 2)
    const t = await a.call('delegate_task', {
      idempotency_key: randomUUID(),
      title: 'Compare',
      goal: 'Check',
      assignee_user_id: B.me.id,
    })
    const ref = { task_id: t.id }
    const ask = await b.call('ask_question', {
      ...ref,
      idempotency_key: randomUUID(),
      version: t.version,
      question: 'Which revision?',
      generation: t.generation,
    })
    const item = await a.call('get_task', ref)
    assert.equal(ask.stage, 'waiting_answer')
    const answer = await a.call('answer_question', {
      ...ref,
      idempotency_key: randomUUID(),
      version: item.version,
      question_id: item.events.at(-1).id,
      answer: 'release',
    })
    const review = await b.call('submit_delivery', {
      ...ref,
      idempotency_key: randomUUID(),
      version: answer.version,
      generation: t.generation,
      summary: 'checked',
      files: [file('revision.txt', 'release')],
    })
    assert.equal(review.stage, 'in_review')
    await b.call('cancel_task', { ...ref, version: review.version, idempotency_key: randomUUID() }, 403)
    const cancel = await a.call('cancel_task', {
      ...ref,
      version: review.version,
      idempotency_key: randomUUID(),
    })
    assert.equal(cancel.stage, 'cancelling')
  } finally {
    await a.client.close()
    await b.client.close()
  }
})
test('lost start after a committed receipt resumes once, with a fresh auth and lease check', async () => {
  const { WebSocket } = await import('ws')

  const b = await B.post(agentRoute, { name: 'lost start', kind: 'claude' })
  await B.post(p + '/agents', { agent_id: b.id })
  const { code } = await B.post(agentRoute + '/' + b.id + '/pair-code')
  const url = f.api.replace('http:', 'ws:') + '/connector'
  const credential = await pair(url, code)
  const t = await A.post(p + '/tasks', {
    title: 'before disconnect',
    goal: 'check once',
    assignee_agent_id: b.id,
    dispatch: true,
  })
  const inbox = new Inbox(join(f.root, 'before-start'))
  const socket = new WebSocket(url)
  const packets: any[] = []
  socket.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
  const next = (type: string) =>
    eventually(
      async () => packets.find((m) => m.type === type),
      (m) => !!m,
      5000,
    )
  await once(socket, 'open')
  socket.send(
    JSON.stringify({
      type: 'hello',
      device_token: credential.device_token,
      capabilities: { kind: 'claude', version: 'fixture', resume: true, slots: 1 },
    }),
  )
  await next('reconcile')
  socket.send(JSON.stringify({ type: 'reconcile', active: [] }))
  const msg = await next('dispatch')
  inbox.receive(msg)
  socket.send(
    JSON.stringify({
      type: 'received',
      attempt_id: msg.attempt_id,
      generation: msg.generation,
      auth_version: msg.auth_version,
    }),
  )
  await next('start')
  socket.terminate()
  assert.equal(inbox.get(msg.attempt_id)?.state, 'received')
  const connector = new Connector(inbox, credential, config)
  connector.connect()
  try {
    const task = await eventually(
      () => A.get(p + '/tasks/' + t.id),
      (r) => r.stage === 'in_review',
    )
    assert.equal(task.attempts.length, 1)
    assert.equal(task.events.filter((e: any) => e.event_type === 'received').length, 1)
    assert.equal(
      readFileSync(join(inbox.get(msg.attempt_id)!.tmp_dir, 'invocations'), 'utf8')
        .trim()
        .split('\n').length,
      1,
    )
  } finally {
    connector.disconnect()
    inbox.close()
  }
})
test('an older positive generation is rejected before permission or evidence writes', async () => {
  const t = await A.post(p + '/tasks', {
    title: 'generation',
    goal: 'check',
    assignee_user_id: B.me.id,
    dispatch: true,
  })
  // Simulate an already committed reassignment. No reassignment endpoint is needed in Stage 1.
  await f.pool.query('UPDATE tasks SET generation=generation+1,assignee_user_id=$2 WHERE id=$1', [
    t.id,
    A.me.id,
  ])
  const path = p + '/tasks/' + t.id
  await B.post(
    path + '/deliveries',
    { generation: t.generation, summary: 'old', files: [file('older.txt', 'discard')] },
    t.version,
    412,
  )
  assert.equal((await A.get(path)).deliveries.length, 0)
})
test('pair-code expiry and a revoked offline grant cannot restart queued work', async () => {
  const a = await B.post(agentRoute, { name: 'revocation', kind: 'claude' })
  const route = agentRoute + '/' + a.id + '/pair-code'
  const url = f.base.replace('http:', 'ws:')
  const first = await B.post(route)
  const stored = (
    await f.pool.query(
      'SELECT pairing_code_hash,extract(epoch FROM pairing_expires_at-clock_timestamp()) AS ttl FROM agents WHERE id=$1',
      [a.id],
    )
  ).rows[0]
  assert(Number(stored.ttl) > 590 && Number(stored.ttl) <= 600)
  assert.equal(stored.pairing_code_hash, createHash('sha256').update(first.code).digest('hex'))
  await f.pool.query("UPDATE agents SET pairing_expires_at=now()-interval '1 hour' WHERE id=$1", [a.id])
  await assert.rejects(pair(url, first.code))
  const credentials = await pair(url, (await B.post(route)).code)
  await B.post(p + '/agents', { agent_id: a.id })
  const t = await A.post(p + '/tasks', {
    title: 'blocked',
    goal: 'never execute',
    assignee_agent_id: a.id,
    dispatch: true,
  })
  const path = p + '/tasks/' + t.id
  await grantChange(B, p, { agent_id: a.id }, true)
  assert.equal((await A.get(path)).attempts[0].status, 'stopping')
  const inbox = new Inbox(join(f.root, 'no-execution'))
  const connector = new Connector(inbox, credentials, config)
  connector.connect()
  try {
    const done = await eventually(
      () => A.get(path),
      (t) => t.attempts[0].status === 'stopped',
    )
    assert.equal(done.stage, 'todo')
    const record = inbox.get(done.attempts[0].id)!
    assert.equal(record.pgid, null)
    assert.equal(record.job_json, null)
    assert.equal(inbox.proof(record.attempt_id)?.signal, 'never_started')
  } finally {
    connector.disconnect()
    inbox.close()
  }
})
test('MCP to a paired WSS device over verified TLS, randomized input and authorized evidence', async () => {
  const tls = await import('node:tls')
  const net = await import('node:net')
  const child = await import('node:child_process')
  const key = join(f.root, 'key.pem'),
    cert = join(f.root, 'cert.pem')
  child.execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  )
  const original = tls.getCACertificates()
  const pem = readFileSync(cert, 'utf8')
  tls.setDefaultCACertificates([...original, pem])
  const proxy = tls.createServer({ key: readFileSync(key), cert: pem }, (socket) => {
    const upstream = net.connect(Number(new URL(f.base).port), '127.0.0.1')
    socket.pipe(upstream).pipe(socket)
    socket.on('close', () => upstream.destroy())
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const address = proxy.address()
  assert(address && typeof address !== 'string')
  const inbox = new Inbox(join(f.root, 'TLS'))
  const client = new Client({ name: 'initiator', version: '1' })
  let connector: Connector | undefined
  try {
    const root = join(f.root, 'tls-input')
    mkdirSync(root)
    const marker = randomUUID()
    writeFileSync(join(root, 'fresh.txt'), marker)
    const b = await B.post(agentRoute, { name: 'peer', kind: 'claude' })
    const { code } = await B.post(agentRoute + '/' + b.id + '/pair-code')
    const credentials = await pair('wss://127.0.0.1:' + address.port, code)
    await B.post(p + '/agents', {
      agent_id: b.id,
      shared_dirs_json: [{ alias: 'input', key: 'readonly' }],
    })
    connector = new Connector(inbox, credentials, { ...config, dirs: { readonly: root } })
    connector.connect()
    const a = await A.post(agentRoute, { name: 'Initiator', kind: 'codex', mode: 'mcp' })
    await A.post(p + '/agents', { agent_id: a.id })
    const { token } = await A.post(agentRoute + '/' + a.id + '/mcp-token')
    await client.connect(
      new StreamableHTTPClientTransport(new URL(f.api + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }),
    )
    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        project_id: project,
        assignee_agent_id: b.id,
        idempotency_key: randomUUID(),
        title: 'inspect_alias',
        goal: 'read new input',
      },
    })
    assert(!result.isError, JSON.stringify(result))
    const url = p + '/tasks/' + (result.structuredContent as { id: string }).id
    const done = await eventually(
      () => A.get(url),
      (v) => v.stage === 'in_review',
    )
    assert.equal(done.deliveries[0].summary, marker)
    const manifest = done.deliveries[0].evidence_manifest_json[0]
    assert.equal(manifest.sha256, createHash('sha256').update(marker).digest('hex'))
    const audit = readFileSync('scripts/export-audit.sql', 'utf8').replace(":'project_id'", '$1')
    assert((await f.pool.query(audit, [project])).rows.length > 0)
  } finally {
    connector?.disconnect()
    await client.close()
    inbox.close()
    tls.setDefaultCACertificates(original)
    proxy.close()
  }
})
