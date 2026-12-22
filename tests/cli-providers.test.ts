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
import { piKeys } from '../apps/connector/src/pi.ts'

type Kind = 'pi' | 'antigravity'
function setup(t: TestContext, kind: Kind) {
  const env = Object.fromEntries(piKeys.map((k) => [k, process.env[k]]))
  for (const key of piKeys) delete process.env[key]
  process.env.GEMINI_API_KEY = 'test-only'
  const root = mkdtempSync(join(tmpdir(), 'linker CLI & 测试-'))
  const inbox = new Inbox(join(root, 'state'))
  const grant = join(root, 'grant')
  mkdirSync(grant)
  writeFileSync(join(grant, 'metric.txt'), '@file 42/51')
  t.after(() => {
    for (const [k, v] of Object.entries(env))
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    inbox.close()
    rmSync(root, { recursive: true, force: true })
  })
  const adapter = new Adapter(inbox, {
    kind,
    executable: resolve('tests/fixtures/cli-' + kind + '.mjs'),
    dirs: { lab: grant },
    slots: 2,
    model: 'sample-model',
    effort: 'high',
  })
  const job: Job = {
    type: 'dispatch',
    attempt_id: crypto.randomUUID(),
    generation: 1,
    agent_id: crypto.randomUUID(),
    project_id: crypto.randomUUID(),
    task_id: crypto.randomUUID(),
    kind,
    title: 'read',
    goal: '@private/path',
    instruction: null,
    auth_version: 1,
    work_dir_alias: null,
    shared_dirs_json: [{ alias: 'grant', key: 'lab', allow_download: false }],
  }
  const profile = (sid: string) => {
    const parent = join(inbox.home, kind)
    const key = kind === 'pi' ? sid : readFileSync(join(parent, sid + '.binding'), 'utf8')
    return join(parent, key)
  }
  return { adapter, inbox, job, profile, root }
}

for (const kind of ['pi', 'antigravity'] as const) {
  test(kind + ' reads authorized text and resumes only the bound private history', async (t) => {
    const { adapter, inbox, job, profile } = setup(t, kind)
    assert.deepEqual(adapter.probe(), { kind, version: kind + '-fixture', resume: true, slots: 2 })
    await adapter.start(job)
    const first = inbox.pending().at(-1)
    assert(first?.type === 'delivery')
    assert.equal(first.summary, '@file 42/51')
    assert.deepEqual(first.usage, { input_tokens: 10, output_tokens: 6 })
    const sid = first.external_session_id
    const next: Job = {
      ...job,
      type: 'resume',
      resume_from: job.attempt_id,
      external_session_id: sid,
      instruction: 'follow up',
      attempt_id: crypto.randomUUID(),
    }
    await adapter.resume(next, sid, 'follow up')
    const second = inbox.pending().at(-1)
    assert(second?.type === 'delivery')
    assert.equal(second.summary, job.goal)
    assert.equal(second.external_session_id, sid)
    assert.deepEqual(second.usage, { input_tokens: 5, output_tokens: 3 })
    const other = { ...next, task_id: crypto.randomUUID(), attempt_id: crypto.randomUUID() }
    await adapter.resume(other, sid, 'follow up')
    assert.equal(inbox.get(other.attempt_id)?.state, 'failed')
    const config =
      kind === 'pi'
        ? join(profile(sid), 'sessions', 'test_' + sid + '.jsonl')
        : join(profile(sid), '.gemini', 'config', 'agents', 'linker.md')
    writeFileSync(
      config,
      kind === 'pi'
        ? JSON.stringify({ type: 'session', id: crypto.randomUUID() })
        : 'tools: [run_command]',
    )
    const tampered = { ...next, attempt_id: crypto.randomUUID() }
    await adapter.resume(tampered, sid, 'follow up')
    assert.equal(inbox.get(tampered.attempt_id)?.state, 'failed')
    rmSync(profile(sid), { recursive: true })
    await adapter.resume({ ...next, attempt_id: crypto.randomUUID() }, sid, 'follow up')
    const last = inbox.pending().at(-1)
    assert(last?.type === 'delivery')
    assert.equal(last.summary, 'follow up')
    assert.notEqual(last.external_session_id, sid)
    assert(inbox.pending().some((r) => r.type === 'progress' && r.event === 'session_fallback'))
  })
  test(kind + ' handles model selection, questions and isolated parallel jobs', async (t) => {
    const { adapter, inbox, job } = setup(t, kind)
    adapter.probe()
    const other = {
      ...job,
      task_id: crypto.randomUUID(),
      attempt_id: crypto.randomUUID(),
      title: 'question',
    }
    await Promise.all([adapter.start({ ...job, title: 'selection' }), adapter.start(other)])
    assert.notEqual(
      inbox.get(job.attempt_id)?.external_session_id,
      inbox.get(other.attempt_id)?.external_session_id,
    )
    assert(inbox.pending().some((r) => r.type === 'delivery' && r.summary === job.goal))
    assert(inbox.pending().some((r) => r.type === 'question' && r.question === 'How many?'))
  })
  test(kind + ' refuses unsafe, incomplete, mismatched or unauthenticated operations', async (t) => {
    const { adapter, inbox, job } = setup(t, kind)
    adapter.probe()
    for (const title of ['unsafe', 'tool', 'failure', 'partial', 'wrong-id']) {
      const task = { ...job, title, attempt_id: crypto.randomUUID() }
      await adapter.start(task)
      assert.equal(inbox.get(task.attempt_id)?.state, 'failed', title)
    }
    assert(!inbox.pending().some((r) => r.type === 'delivery'))
    delete process.env.GEMINI_API_KEY
    assert.throws(() => adapter.probe(), /API key|GEMINI_API_KEY/)
  })
  test(kind + ' interrupt stops the whole tree and suppresses late delivery', async (t) => {
    const { adapter, inbox, job, profile } = setup(t, kind)
    adapter.probe()
    const running = adapter.start({ ...job, title: 'wait' })
    try {
      let childPath = ''
      const until = Date.now() + 20000
      while (Date.now() < until) {
        const sid = inbox.get(job.attempt_id)?.external_session_id
        if (sid) {
          childPath = join(profile(sid), 'work', 'child')
          if (existsSync(childPath)) break
        }
        await delay(50)
      }
      const child = Number(readFileSync(childPath, 'utf8'))
      const proof = await adapter.interrupt(job.attempt_id)
      assert.equal(proof.remaining, 0)
      assert(proof.observed_pids.includes(child))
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
}

test('Windows resolves Pi from the official npm shim and Antigravity as a native executable', (t) => {
  const { root } = setup(t, 'pi')
  const dir = join(root, 'node_modules', '@earendil-works', 'pi-coding-agent')
  mkdirSync(dir, { recursive: true })
  const shim = join(root, 'pi.cmd')
  const entry = join(dir, 'main.js')
  writeFileSync(shim, '')
  writeFileSync(entry, '')
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: 'main.js' } }),
  )
  assert.deepEqual(executableFor('pi', shim, true), { command: process.execPath, prefix: [entry] })
  const native = join(root, 'agy.exe')
  writeFileSync(native, '')
  assert.deepEqual(executableFor('antigravity', native, true), { command: native, prefix: [] })
  assert.throws(() => executableFor('antigravity', shim, true), /native/)
})
test('unsupported effort and malformed model fail before accepting jobs', (t) => {
  const { adapter, inbox } = setup(t, 'pi')
  for (const kind of ['gemini', 'claude'] as const)
    assert.throws(() => new Adapter(inbox, { ...adapter.config, kind }).probe(), /effort/)
  assert.throws(() => new Adapter(inbox, { ...adapter.config, model: '--no-policy' }).probe(), /model/)
})

test('existing clients keep their defaults and receive only supported model options', async (t) => {
  const { inbox, job } = setup(t, 'pi')
  for (const kind of ['codex', 'claude', 'gemini'] as const) {
    for (const configured of [false, true]) {
      const model = configured ? 'sample-model' : undefined
      const effort = configured && kind === 'codex' ? 'medium' : undefined
      const adapter = new Adapter(inbox, {
        kind,
        model,
        effort,
        slots: 1,
        dirs: {},
        executable: resolve('tests/fixtures/cli-selection.mjs'),
      })
      adapter.probe()
      await adapter.start({ ...job, kind, attempt_id: crypto.randomUUID(), shared_dirs_json: [] })
      const delivery = inbox.pending().at(-1)
      assert(delivery?.type === 'delivery', kind)
      const expected = JSON.stringify({
        model,
        effort: effort ? 'model_reasoning_effort="medium"' : undefined,
      })
      assert.equal(delivery.summary, expected, kind)
    }
  }
})
