import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Job } from '@linker/contracts'
import { Adapter } from '../apps/connector/src/adapter.ts'
import { executableFor } from '../apps/connector/src/executable.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { parseWindowsProcesses, windowsTree } from '../apps/connector/src/windows.ts'

const cli = resolve('tests/fixtures/connector-gemini.mjs')
function temp(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'linker CLI & 测试-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function setup(t: TestContext) {
  const original = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'test-only'
  const root = mkdtempSync(join(tmpdir(), 'linker CI 测试-'))
  const inbox = new Inbox(join(root, 'state'))
  const dir = join(root, 'grant')
  mkdirSync(dir)
  writeFileSync(join(dir, 'metric.txt'), '@file 测试 42/51')
  const adapter = new Adapter(inbox, { kind: 'gemini', executable: cli, dirs: { lab: dir }, slots: 2 })
  t.after(() => {
    if (original === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = original
    inbox.close()
    rmSync(root, { recursive: true, force: true })
  })
  const job: Job = {
    type: 'dispatch',
    attempt_id: crypto.randomUUID(),
    generation: 1,
    task_id: crypto.randomUUID(),
    agent_id: crypto.randomUUID(),
    project_id: crypto.randomUUID(),
    auth_version: 1,
    kind: 'gemini',
    title: 'read',
    goal: '@private/path',
    instruction: null,
    work_dir_alias: null,
    shared_dirs_json: [{ alias: 'grant', key: 'lab', allow_download: false }],
  }
  return { adapter, inbox, job }
}
test('Gemini CLI uses scoped tools, streamed replies, scoped resume and a handoff when memory is missing', async (t) => {
  const { adapter, inbox, job } = setup(t)
  assert.deepEqual(adapter.probe(), {
    kind: 'gemini',
    version: 'gemini-fixture',
    slots: 2,
    resume: true,
  })
  await adapter.start(job)
  const first = inbox.pending().at(-1)
  assert(first?.type === 'delivery')
  assert.equal(first.summary, '@file 测试 42/51')
  assert.deepEqual(first.usage, { input_tokens: 16, output_tokens: 6 })
  const resumed: Job = {
    ...job,
    type: 'resume',
    resume_from: job.attempt_id,
    external_session_id: first.external_session_id,
    instruction: 'follow up',
    attempt_id: crypto.randomUUID(),
  }
  await adapter.resume(resumed, resumed.external_session_id, 'follow up')
  const second = inbox.pending().at(-1)
  assert(second?.type === 'delivery')
  assert.equal(second.summary, job.goal)
  assert.equal(second.external_session_id, first.external_session_id)
  const other = { ...resumed, task_id: crypto.randomUUID(), attempt_id: crypto.randomUUID() }
  await adapter.resume(other, resumed.external_session_id, 'follow up')
  assert.equal(inbox.get(other.attempt_id)?.state, 'failed')
  rmSync(join(inbox.home, 'gemini', first.external_session_id), { recursive: true })
  const fallback = { ...resumed, attempt_id: crypto.randomUUID() }
  await adapter.resume(fallback, resumed.external_session_id, 'follow up')
  const last = inbox.pending().at(-1)
  assert(last?.type === 'delivery')
  assert.equal(last.summary, 'follow up')
  assert.notEqual(last.external_session_id, first.external_session_id)
  assert(inbox.pending().some((r) => r.type === 'progress' && r.event === 'session_fallback'))
})
test('Gemini CLI rejects tools, incomplete and error responses, foreign sessions, and missing credentials', async (t) => {
  const { adapter, inbox, job } = setup(t)
  adapter.probe()
  for (const title of ['tool', 'partial', 'failure', 'wrong-id']) {
    const task = { ...job, title, attempt_id: crypto.randomUUID() }
    await adapter.start(task)
    assert.equal(inbox.get(task.attempt_id)?.state, 'failed', title)
  }
  assert(!inbox.pending().some((r) => r.type === 'delivery'))
  delete process.env.GEMINI_API_KEY
  assert.throws(() => adapter.probe(), /GEMINI_API_KEY/)
})
test('Windows npm shim resolution avoids cmd.exe and refuses other packages and directory traversal', (t) => {
  const bin = temp(t)
  const shim = join(bin, 'gemini.cmd')
  const pkg = join(bin, 'node_modules', '@google', 'gemini-cli')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(shim, 'not executable')
  const entry = join(pkg, 'main.js')
  writeFileSync(entry, '')
  function manifest(name: string, bin: string) {
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, bin: { gemini: bin } }))
  }
  manifest('@google/gemini-cli', 'main.js')
  assert.deepEqual(executableFor('gemini', shim, true), { command: process.execPath, prefix: [entry] })
  manifest('other', 'main.js')
  assert.throws(() => executableFor('gemini', shim, true))
  writeFileSync(join(pkg, '..', 'else.js'), '')
  manifest('@google/gemini-cli', '../else.js')
  assert.throws(() => executableFor('gemini', shim, true))
})
test('Windows process reconciliation preserves creation precision and refuses PID reuse and missing evidence', () => {
  const time = '133915034169276750'
  const all = parseWindowsProcesses(
    '32 12 ' +
      time +
      '\r\n33 32 133915034169276760\r\n34 33 133915034169276770\r\n35 32 133915034169276740',
  )
  const ids = (rows: typeof all) => rows.map((p) => p.pid)
  assert.deepEqual(ids(windowsTree(all, 32, time, new Map())), [32, 33, 34])
  assert.deepEqual(ids(windowsTree(all.slice(2), 32, time, new Map([[33, all[1].stamp]]))), [34])
  assert.throws(() => windowsTree(all, 32, '133915034169276751', new Map()), /reused/)
  assert.throws(() => windowsTree(all, 32, null, new Map()))
  assert.throws(() => parseWindowsProcesses('malformed'))
})
test('Connector stops Gemini plus its child and retains one stop receipt', async (t) => {
  const { adapter, inbox, job } = setup(t)
  adapter.probe()
  const running = adapter.start({ ...job, title: 'wait' })
  const until = Date.now() + 20000
  try {
    let child = ''
    while (Date.now() < until) {
      const sid = inbox.get(job.attempt_id)?.external_session_id
      if (sid) {
        child = join(inbox.home, 'gemini', sid, 'work', 'child')
        if (existsSync(child)) break
      }
      await delay(50)
    }
    const pid = Number(readFileSync(child, 'utf8'))
    const proof = await adapter.interrupt(job.attempt_id)
    assert.equal(proof.remaining, 0)
    assert(proof.observed_pids.includes(pid))
    assert.deepEqual(await adapter.interrupt(job.attempt_id), proof)
    assert.deepEqual(
      inbox.pending().map((r) => r.type),
      ['stopped'],
    )
  } finally {
    if (!inbox.proof(job.attempt_id)) await adapter.interrupt(job.attempt_id)
    await running
  }
})
