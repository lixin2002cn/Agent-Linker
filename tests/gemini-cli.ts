// Optional. Pass the installed Gemini JavaScript entry, never an API key.
// Route the real CLI to a loopback model stub using an isolated home.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Adapter } from '../apps/connector/src/adapter.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import type { Job } from '@linker/contracts'

const entry = realpathSync(process.argv[2])
assert(/\.[cm]?js$/i.test(entry), 'Pass the full path to the Gemini CLI JavaScript entry')
const inputs: string[] = []
const unexpected: string[] = []
const stub = createServer(async (req, res) => {
  let data = ''
  for await (const chunk of req) data += chunk
  const body = JSON.parse(data)
  const stream = req.url?.includes(':streamGenerateContent')
  if (stream) {
    inputs.push(JSON.stringify(body.contents))
    for (const tool of body.tools ?? []) {
      for (const key of Object.keys(tool)) {
        if (key !== 'functionDeclarations' || tool[key]?.length) unexpected.push(key)
      }
    }
  }
  const text = JSON.stringify(
    stream
      ? { summary: 'loopback ' + inputs.length }
      : { complexity_reasoning: 'test', complexity_score: 1 },
  )
  const response = JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12, totalTokenCount: 112 },
  })
  res.setHeader('Content-Type', stream ? 'text/event-stream' : 'application/json')
  res.end(stream ? 'data: ' + response + '\n\n' : response)
})
stub.listen(0, '127.0.0.1')
await once(stub, 'listening')
const address = stub.address()
assert(address && typeof address !== 'string')
const folder = mkdtempSync(join(tmpdir(), 'linker-gemini-cli-'))
const inbox = new Inbox(join(folder, 'device'))
try {
  const executable = join(folder, 'entry.mjs')
  writeFileSync(
    executable,
    [
      "import {spawnSync} from 'node:child_process'",
      "process.env.GOOGLE_GEMINI_BASE_URL = 'http://127.0.0.1:" + address.port + "'",
      "process.env.NO_PROXY = '127.0.0.1,localhost'",
      "process.env.HTTPS_PROXY = process.env.HTTP_PROXY = 'http://127.0.0.1:1'",
      'const run = spawnSync(process.execPath, [' +
        JSON.stringify(entry) +
        ", ...process.argv.slice(2)], { stdio:'inherit', timeout: 30000 })",
      'process.exitCode = run.status ?? 1',
    ].join('\n'),
  )
  process.env.GEMINI_API_KEY = 'test-only'
  const adapter = new Adapter(inbox, { kind: 'gemini', executable, dirs: {}, slots: 1 })
  const caps = adapter.probe()
  assert(caps.resume)
  const marker = randomUUID()
  const job: Job = {
    type: 'dispatch',
    attempt_id: randomUUID(),
    generation: 1,
    task_id: randomUUID(),
    agent_id: randomUUID(),
    project_id: randomUUID(),
    auth_version: 1,
    kind: 'gemini',
    title: 'offline test',
    goal: marker,
    instruction: null,
    work_dir_alias: null,
    shared_dirs_json: [],
  }
  await adapter.start(job)
  const first = inbox.pending().at(-1)
  assert(first?.type === 'delivery' && first.summary === 'loopback 1')
  const next: Job = {
    ...job,
    type: 'resume',
    resume_from: job.attempt_id,
    external_session_id: first.external_session_id,
    instruction: 'continue',
    attempt_id: randomUUID(),
  }
  await adapter.resume(next, next.external_session_id, 'continue')
  const last = inbox.pending().at(-1)
  assert(last?.type === 'delivery' && last.summary === 'loopback 2')
  assert.equal(first.external_session_id, last.external_session_id)
  assert.equal(inputs.length, 2)
  assert(inputs.every((value) => value.includes(marker)))
  assert(inputs[1].includes('loopback 1'))
  assert.deepEqual(unexpected, [])
  console.log(
    'Gemini CLI',
    caps.version,
    'loopback delivery and exact-session resume passed. No callable tools or live model.',
  )
} finally {
  stub.closeAllConnections()
  stub.close()
  inbox.close()
  rmSync(folder, { recursive: true, force: true })
}
