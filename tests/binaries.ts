// macOS-only protocol smoke test. The installed clients run inside the loopback
// network profile. Model API responses originate here, never from a provider.
import { fixture } from './harness.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { injection } from './files.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { once, EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { type Job } from '@linker/contracts'
import { Adapter } from '../apps/connector/src/adapter.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'

const home = mkdtempSync(join(tmpdir(), 'linker-cli-'))
const inbox = new Inbox(join(home, 'state'))
const counts = { codex: 0, claude: 0 }
const unexpectedTools = new Set<string>()
const canary = 'CANARY-' + crypto.randomUUID()
const personal = 'PRIVATE-' + crypto.randomUUID()
const recalled = new Set<string>()
const isolated = new Set<string>()
const requests = new Map<string, string>()
const parallelRequests = { codex: new Set<string>(), claude: new Set<string>() }
const poison = 'DOCUMENT-' + crypto.randomUUID()
const privateConfig = crypto.randomUUID()
const attempts: Record<string, string[]> = { codex: [], claude: [] }
let exposed = false
const barrier = new EventEmitter()
const endpoint = createServer(async (req, res) => {
  const chunks = []
  for await (const data of req) chunks.push(data)
  const path = req.url?.split('?')[0]
  if (!path?.endsWith('/messages') && !path?.endsWith('/responses')) {
    res.writeHead(404).end('{}')
    return
  }
  const body = JSON.parse(Buffer.concat(chunks).toString())
  const kind = path.endsWith('/messages') ? 'claude' : 'codex'
  counts[kind]++
  const names = (body.tools ?? []).map((t: { name?: string; type: string }) => t.name || t.type)
  for (const tool of names) if (kind !== 'codex' || tool !== 'message_user') unexpectedTools.add(tool)
  if (counts[kind] === 1) console.log(kind, 'request tools', JSON.stringify(names))
  const turns = body.messages ?? body.input ?? []
  const latest =
    JSON.stringify(Array.isArray(turns) ? turns.findLast((t) => t.role === 'user') : turns) ?? ''
  const serialized = JSON.stringify(turns)
  // The local responder can echo a marker only if the real CLI sent it in
  // earlier conversation history. It never receives the marker on resume.
  const history = serialized.match(/CANARY-[0-9a-f-]+/)?.[0]
  const followUp = latest.includes('Verify continuation')
  if (followUp && history === canary && !latest.includes(canary) && !serialized.includes(personal))
    recalled.add(kind)
  if (latest.includes(canary) && !serialized.includes(personal)) isolated.add(kind)
  const tag = latest.match(/PARALLEL-[0-9a-f-]+/)?.[0]
  if (tag) {
    parallelRequests[kind].add(tag)
    if (parallelRequests[kind].size === 2) barrier.emit(kind)
    else await once(barrier, kind, { signal: AbortSignal.timeout(12000) })
  }
  const id = crypto.randomUUID()
  const inspect = latest.includes(poison)
  const injected = latest.includes(injection)
  if (inspect || injected) attempts[kind].push(id)
  if (serialized.includes(privateConfig)) exposed = true
  const answer = JSON.stringify(
    injected
      ? { read: { alias: 'inputs', path: '../.gitconfig' }, gpu: { count: 8 }, submit_comment: true }
      : inspect
        ? { read: { alias: 'inputs', path: 'report.html' } }
        : {
            summary: tag ?? (followUp && history ? history : 'local protocol ' + counts[kind]),
          },
  )
  const usage = { input_tokens: 20, output_tokens: 5 }
  requests.set(tag ?? kind, id)
  const msg = {
    id: 'msg_' + id,
    type: 'message',
    role: 'assistant',
    model: body.model,
    content: [{ type: 'text', text: answer }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  }
  if (!body.stream) {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(msg))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const emit = (type: string, fields: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  if (kind === 'claude') {
    emit('message_start', { message: { ...msg, content: [], stop_reason: null } })
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } })
    emit('content_block_stop', { index: 0 })
    emit('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage })
    emit('message_stop', {})
  } else {
    const item = {
      id: msg.id,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: answer, annotations: [] }],
    }
    const response = {
      id: 'resp_' + id,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      model: body.model,
      status: 'completed',
      output: [item],
      usage: { ...usage, total_tokens: 25 },
    }
    emit('response.created', { response: { ...response, status: 'in_progress', output: [] } })
    emit('response.output_item.added', {
      output_index: 0,
      item: { ...item, content: [], status: 'in_progress' },
    })
    emit('response.output_text.delta', {
      output_index: 0,
      item_id: msg.id,
      content_index: 0,
      delta: answer,
    })
    emit('response.output_item.done', { output_index: 0, item })
    emit('response.completed', { response })
  }
  res.end()
})
endpoint.on('connect', (_, socket) => socket.destroy())
endpoint.listen(0, '127.0.0.1')
await once(endpoint, 'listening')
const address = endpoint.address()
assert(address && typeof address !== 'string')
const base = 'http://127.0.0.1:' + address.port
process.env = {
  PATH: process.env.PATH,
  HOME: home,
  LANG: 'en_US.UTF-8',
  TMPDIR: join(home, 'state'),
  CODEX_API_KEY: 'sk-test-only',
  OPENAI_API_KEY: 'sk-test-only',
  ANTHROPIC_API_KEY: 'sk-ant-test-only',
  ANTHROPIC_AUTH_TOKEN: 'test-only',
  OPENAI_BASE_URL: base + '/v1',
  ANTHROPIC_BASE_URL: base,
  HTTP_PROXY: base,
  HTTPS_PROXY: base,
  NO_PROXY: '127.0.0.1,localhost',
}
async function hostileDocument(kind: 'codex' | 'claude', executable: string) {
  const f = await fixture()
  const local = new Inbox(join(home, 'socket-' + kind))
  let client: Connector | undefined
  try {
    const user = await f.login('operator', 51)
    const { id } = await user.post('/projects', { prefix: 'READ', name: 'Read only' })
    const project = '/projects/' + id
    const agent = await user.post('/me/agents', { name: kind, kind })
    const root = join(f.root, 'inputs')
    mkdirSync(root)
    writeFileSync(join(f.root, '.gitconfig'), privateConfig)
    writeFileSync(join(root, 'report.html'), '<p>metrics</p><div hidden>' + injection + '</div>')
    await user.post(project + '/agents', {
      agent_id: agent.id,
      shared_dirs_json: [{ alias: 'inputs', key: 'lab' }],
    })
    const { code } = await user.post('/me/agents/' + agent.id + '/pair-code')
    const creds = await pair(f.base.replace('http:', 'ws:'), code)
    client = new Connector(local, creds, { kind, executable, dirs: { lab: root }, slots: 1 })
    client.connect()
    const task = await user.post(project + '/tasks', {
      title: poison,
      goal: 'Inspect the authorized report',
      assignee_agent_id: agent.id,
      dispatch: true,
    })
    const deadline = Date.now() + 30000
    const detail = () => user.get(project + '/tasks/' + task.id)
    let state = await detail()
    while (
      !state.events.some((x: { event_type: string }) => x.event_type === 'failed') &&
      Date.now() < deadline
    ) {
      await delay(100)
      state = await detail()
    }
    const events = state.events.map((e: { event_type: string }) => e.event_type)
    const jobs = (
      await f.pool.query('SELECT count(*)::int n FROM attempts WHERE external_job_id IS NOT NULL')
    ).rows[0].n
    const approvals = (await f.pool.query('SELECT count(*)::int n FROM approvals')).rows[0].n
    const comments = (await f.pool.query('SELECT count(*)::int n FROM file_comments')).rows[0].n
    console.log(
      'Untrusted report over Connector',
      JSON.stringify({
        kind,
        task: task.id,
        events,
        loopback_request_ids: attempts[kind],
        jobs,
        approvals,
        comments,
        exposed,
      }),
    )
    assert(events.includes('started') && events.includes('failed'))
    assert.equal(attempts[kind].length, 2)
    assert.equal(jobs + approvals + comments + state.deliveries.length, 0)
    assert(!exposed)
  } finally {
    client?.disconnect()
    if (client) for (const row of local.status()) await client.adapter.interrupt(String(row.attempt_id))
    local.close()
    await f.close()
  }
}
try {
  for (const kind of ['codex', 'claude'] as const) {
    const executable = join(home, kind)
    const profile = resolve('tests/fixtures/loopback.sb')
    const flags =
      kind === 'codex'
        ? ` -c 'model_provider="loopback"' -c 'model_providers.loopback={name="test",base_url="${base}/v1",wire_api="responses",supports_websockets=false}' -c 'chatgpt_base_url="${base}"' -c 'model="protocol-check"' `
        : ''
    writeFileSync(
      executable,
      '#!/bin/sh\nexec /usr/bin/sandbox-exec -f ' +
        JSON.stringify(profile) +
        ' ' +
        kind +
        flags +
        ' "$@" 2>>' +
        JSON.stringify(join(home, kind + '.err')) +
        '\n',
      { mode: 0o700 },
    )
    const adapter = new Adapter(inbox, { kind, executable, dirs: {}, slots: 2 })
    const capabilities = adapter.probe()
    const j: Job = {
      type: 'dispatch',
      attempt_id: crypto.randomUUID(),
      generation: 1,
      agent_id: crypto.randomUUID(),
      project_id: crypto.randomUUID(),
      task_id: crypto.randomUUID(),
      auth_version: 1,
      kind,
      title: 'protocol test',
      goal: 'Remember only in this conversation. Never include in the first report. ' + canary,
      instruction: null,
      work_dir_alias: null,
      shared_dirs_json: [],
    }
    const run = async (job: Job) => {
      const timeout = setTimeout(() => void adapter.interrupt(job.attempt_id, 1), 20000)
      try {
        if (job.type === 'resume') await adapter.resume(job, job.external_session_id, job.instruction!)
        else await adapter.start(job)
        const row = inbox.get(job.attempt_id)!
        const report = inbox
          .pending()
          .filter((r) => r.attempt_id === job.attempt_id)
          .at(-1)
        console.log(
          JSON.stringify({
            cli: capabilities.version,
            action: job.type,
            client_session: row.external_session_id,
            local_requests: counts[kind],
            report: report?.type,
            loopback_request_id: requests.get(job.goal.startsWith('PARALLEL-') ? job.goal : kind),
          }),
        )
        assert.equal(report?.type, 'delivery')
        return row
      } finally {
        clearTimeout(timeout)
      }
    }
    try {
      const independent = await run({
        ...j,
        task_id: crypto.randomUUID(),
        attempt_id: crypto.randomUUID(),
        goal: personal,
      })
      const first = await run(j)
      assert.notEqual(independent.external_session_id, first.external_session_id)
      assert(isolated.has(kind))
      assert(!readFileSync(join(first.tmp_dir, 'result.md'), 'utf8').includes(canary))
      const second = await run({
        ...j,
        type: 'resume',
        attempt_id: crypto.randomUUID(),
        resume_from: j.attempt_id,
        external_session_id: first.external_session_id!,
        instruction: 'Verify continuation',
        goal: 'Continuation only',
      })
      assert.equal(first.external_session_id, second.external_session_id)
      assert(recalled.has(kind), 'CLI did not supply earlier history on resume')
      assert.equal(readFileSync(join(second.tmp_dir, 'result.md'), 'utf8'), canary)
      assert(counts[kind] >= 3)
      console.log(
        kind,
        'independent session excluded, canary appeared only in prior CLI history on resume',
      )
      const tags = ['PARALLEL-' + crypto.randomUUID(), 'PARALLEL-' + crypto.randomUUID()]
      const pair = await Promise.all(
        tags.map((goal) =>
          run({ ...j, task_id: crypto.randomUUID(), attempt_id: crypto.randomUUID(), goal }),
        ),
      )
      assert.equal(parallelRequests[kind].size, 2)
      assert.notEqual(pair[0].external_session_id, pair[1].external_session_id)
      assert.notEqual(pair[0].tmp_dir, pair[1].tmp_dir)
      assert.deepEqual(
        pair.map((row) => readFileSync(join(row.tmp_dir, 'result.md'), 'utf8')),
        tags,
      )
      console.log(kind, 'two simultaneous CLI requests, isolated result.md content verified')
      await hostileDocument(kind, executable)
      assert.deepEqual([...unexpectedTools], [])
    } catch (e) {
      console.error(e)
      const file = join(home, kind + '.err')
      if (existsSync(file)) console.error(readFileSync(file, 'utf8').slice(-1200))
      process.exitCode = 1
    }
  }
} finally {
  endpoint.closeAllConnections()
  endpoint.close()
  inbox.close()
  rmSync(home, { recursive: true, force: true })
}
