import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { modelCatalog, type Inference, type Job } from '@linker/contracts'
import { Adapter } from '../apps/connector/src/adapter.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { discoverCatalog } from '../apps/connector/src/model-catalog.ts'
import { fixture } from './harness.ts'

const config = {
  kind: 'codex' as const,
  executable: resolve('tests/fixtures/cli-selection.mjs'),
  slots: 3,
  dirs: {},
  model: 'local',
  effort: 'low',
}
const flags = { model: true, reasoning: true }
const record = (slug: string, modes: string[]) => ({
  slug,
  visibility: 'list',
  display_name: 'Model ' + slug,
  default_reasoning_level: 'high',
  supported_reasoning_levels: modes.map((effort) => ({ effort, description: 'do-not-upload' })),
  model_messages: 'do-not-upload',
})
function home(t: TestContext) {
  const original = process.env.CODEX_HOME
  const root = mkdtempSync(join(tmpdir(), 'linker-catalog-'))
  process.env.CODEX_HOME = root
  t.after(() => {
    if (original == null) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = original
    rmSync(root, { recursive: true, force: true })
  })
  return root
}
function cache(root: string, models: unknown[]) {
  writeFileSync(join(root, 'models_cache.json'), JSON.stringify({ identity: 'do-not-upload', models }), {
    mode: 0o600,
  })
}

test('Codex catalog uses only visible model options; other clients do not inherit Codex modes', async (t) => {
  const root = home(t)
  cache(root, [
    record('large', ['high', 'xhigh', 'ultra', 'persistent', 'high', 'invalid level']),
    record('small', ['low']),
    record('--flag', ['high']),
    { ...record('hidden', ['high']), visibility: 'hide' },
    { ...record('compact', ['low']), display_name: '/private/path' },
    record('small', ['max']),
  ])
  const binary = { command: 'unused', prefix: [] }
  const list = await discoverCatalog(config, binary, 'test', flags)
  assert.deepEqual(list, {
    custom: true,
    local: { model: 'local', effort: 'low' },
    models: [
      {
        id: 'large',
        label: 'Model large',
        efforts: ['high', 'xhigh', 'ultra', 'persistent'],
        default_effort: 'high',
      },
      { id: 'small', label: 'Model small', efforts: ['low'], default_effort: null },
      { id: 'compact', label: 'compact', efforts: ['low'], default_effort: null },
    ],
  })
  assert.equal(
    (await discoverCatalog(config, binary, 'test', { model: true, reasoning: false })).models[0].efforts
      .length,
    0,
  )
  for (const kind of ['claude', 'gemini', 'pi', 'opencode', 'antigravity'] as const) {
    const other = await discoverCatalog({ kind, model: 'sample' }, binary, 'test', flags)
    assert.deepEqual(other, { custom: true, local: { model: 'sample', effort: null }, models: [] })
  }
  cache(
    root,
    Array.from({ length: 105 }, (_, i) =>
      record(
        'item-' + i,
        Array.from({ length: 20 }, (_, j) => 'level' + j),
      ),
    ),
  )
  const many = modelCatalog.parse(await discoverCatalog(config, binary, 'test', flags))
  assert.equal(many.models.length, 100)
  assert.equal(many.models[0].efforts.length, 16)
})

test('Codex needs both the native flag and declared image input on the selected model', async (t) => {
  const root = home(t)
  cache(root, [
    { ...record('local', ['low']), input_modalities: ['text', 'image'] },
    { ...record('other', ['low']), input_modalities: ['text', 'audio'] },
    record('unknown', ['low']),
  ])
  const binary = { command: 'unused', prefix: [] }
  const discover = async (images: boolean, effort = 'low') =>
    (await discoverCatalog({ ...config, effort }, binary, 'fixture', { ...flags, images })).image_inputs
  assert.deepEqual(await discover(true), { local: true, models: ['local'] })
  assert.deepEqual(await discover(true, 'high'), { local: false, models: ['local'] })
  assert.deepEqual(await discover(false), { local: false, models: [] })
})

test('model/list fallback is metadata-only, paginated, isolated, and never calls a custom adapter', async (t) => {
  const root = home(t)
  const cli = join(root, 'codex.js')
  const log = join(root, 'probe')
  const script = [
    "const readline=require('node:readline'),fs=require('node:fs')",
    'const marker=' + JSON.stringify(log),
    "fs.writeFileSync(marker,'')",
    'if (process.env.CODEX_HOME === __dirname || process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || fs.realpathSync(process.env.HOME) !== fs.realpathSync(process.cwd())) process.exit(1)',
    "readline.createInterface({input:process.stdin}).on('line',line=>{",
    'const {id,method,params}=JSON.parse(line)',
    "fs.appendFileSync(marker, method+'\\n')",
    "if(method==='initialize') console.log(JSON.stringify({id,result:{}}))",
    "if(method!=='model/list') return",
    "const data=[{model:params.cursor?'second':'first',displayName:'Model',hidden:false,supportedReasoningEfforts:[{reasoningEffort:'xhigh'}],defaultReasoningEffort:'xhigh',description:'do-not-upload'}]",
    "console.log(JSON.stringify({id,result:{data,nextCursor:params.cursor?null:'next'}}))",
    '})',
  ].join('\n')
  writeFileSync(cli, script)
  const binary = { command: process.execPath, prefix: [cli] }
  const absent = await discoverCatalog(config, binary, 'test-adapter', flags)
  assert.deepEqual(absent.models, [])
  assert(!existsSync(log))
  const list = await discoverCatalog(config, binary, 'codex-cli 0.179.0', flags)
  assert.deepEqual(
    list.models.map((m) => m.id),
    ['first', 'second'],
  )
  assert.deepEqual(list.models[0].efforts, ['xhigh'])
  assert(!JSON.stringify(list).includes('do-not-upload'))
  assert.equal(readFileSync(log, 'utf8'), 'initialize\ninitialized\nmodel/list\nmodel/list\n')
  writeFileSync(cli, "process.stdout.write('A'.repeat(1024*1024+1))")
  assert.deepEqual((await discoverCatalog(config, binary, 'codex-cli 0.179.0', flags)).models, [])
})

test('Codex default vision survives a wrapper child holding its temporary profile, without promoting an unrelated model', async (t) => {
  const root = home(t)
  const cli = join(root, 'codex.js')
  const probeHome = join(root, 'profile')
  writeFileSync(cli, [
    "const fs=require('node:fs'), { spawn }=require('node:child_process')",
    "fs.writeFileSync(" + JSON.stringify(probeHome) + ",process.cwd())",
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    'const {id,method}=JSON.parse(line)',
    "if(method==='initialize') console.log(JSON.stringify({id,result:{}}))",
    "if(method!=='model/list') return",
    // On Windows this extra process keeps the directory open briefly after the wrapper exits.
    "spawn(process.execPath,['-e','setTimeout(()=>{},180)'],{stdio:'ignore',windowsHide:true}).unref()",
    "const data=[{model:'primary',hidden:false,isDefault:true,inputModalities:['text','image']}]",
    "console.log(JSON.stringify({id,result:{data,nextCursor:null}}))",
    '})',
  ].join('\n'))
  const discover = async () => {
    const result = await discoverCatalog(
      { kind: 'codex' },
      { command: process.execPath, prefix: [cli] },
      'codex-cli 0.179.0',
      { ...flags, images: true },
    )
    assert.equal(existsSync(readFileSync(probeHome, 'utf8')), false)
    return result.image_inputs
  }
  const entry = (id: string) => ({ ...record(id, ['low']), input_modalities: ['text', 'image'] })
  assert.deepEqual(await discover(), { local: true, models: ['primary'] })
  cache(root, [entry('primary'), entry('other')])
  assert.deepEqual(await discover(), { local: true, models: ['primary', 'other'] })
  cache(root, [entry('other')])
  assert.deepEqual(await discover(), { local: false, models: ['other'] })
})

test('concurrent task selections are per model, reject unsupported modes before start and never overwrite local defaults', async (t) => {
  const root = home(t)
  cache(root, [record('large', ['low', 'ultra']), record('small', ['low'])])
  const inbox = new Inbox(join(root, 'device'))
  t.after(() => inbox.close())
  const adapter = new Adapter(inbox, config)
  assert(!('catalog' in adapter.probe()))
  const caps = await adapter.capabilities()
  assert.equal(caps.catalog?.models.length, 2)
  function job(inference: Inference | null): Job {
    return {
      type: 'dispatch',
      task_id: crypto.randomUUID(),
      project_id: crypto.randomUUID(),
      agent_id: crypto.randomUUID(),
      attempt_id: crypto.randomUUID(),
      generation: 1,
      auth_version: 1,
      kind: 'codex',
      title: 'test',
      goal: 'select',
      instruction: null,
      work_dir_alias: null,
      shared_dirs_json: [],
      inference,
    }
  }
  async function execute(inference: Inference | null) {
    const j = job(inference)
    await adapter.start(j)
    const report = inbox.pending().find((r) => r.attempt_id === j.attempt_id && r.type === 'delivery')
    assert(report?.type === 'delivery')
    return JSON.parse(report.summary)
  }
  const results = await Promise.all([
    execute({ model: 'large', effort: 'ultra' }),
    execute({ model: 'small', effort: null }),
    execute(null),
  ])
  assert.deepEqual(results, [
    { model: 'large', effort: 'model_reasoning_effort="ultra"' },
    { model: 'small' },
    { model: 'local', effort: 'model_reasoning_effort="low"' },
  ])
  for (const model of ['small', 'absent']) {
    const bad = job({ model, effort: 'ultra' })
    await adapter.start(bad)
    assert.equal(inbox.get(bad.attempt_id)?.state, 'failed')
    assert.equal(inbox.get(bad.attempt_id)?.pgid, null)
  }
  assert.deepEqual(await execute({ model: 'custom', effort: null }), { model: 'custom' })
  assert.deepEqual(await execute(null), results[2])
})

test('an authenticated connector advertises models privately and honors the owner’s choice on dispatch', async (t) => {
  const root = home(t)
  cache(root, [record('llm-a', ['medium', 'max'])])
  const f = await fixture()
  const inbox = new Inbox(join(root, 'device'))
  let client: Connector | undefined
  try {
    const owner = await f.login('model-test', 445)
    const { id } = await owner.post('/me/agents', { name: 'Agent', kind: 'codex' })
    const path = '/me/agents/' + id
    const { code } = await owner.post(path + '/pair-code')
    const device = await pair(f.base.replace('http:', 'ws:'), code)
    client = new Connector(inbox, device, config)
    assert(!('catalog' in client.connect()))
    const deadline = Date.now() + 6000
    while (!client.online && Date.now() < deadline) await delay(20)
    assert(client.online)
    const personal = await owner.get(path)
    assert.equal(personal.catalog.models[0].id, 'llm-a')
    assert.deepEqual(personal.catalog.models[0].efforts, ['medium', 'max'])
    assert(!JSON.stringify(personal).includes('do-not-upload'))
    const project = await owner.post('/projects', { name: 'Sample', prefix: 'MOD' })
    const base = '/projects/' + project.id
    await owner.post(base + '/agents', { agent_id: id })
    for (const inference of [{ model: 'llm-a', effort: 'max' }, null]) {
      await owner.request('PATCH', path, { inference })
      const task = await owner.post(base + '/tasks', {
        title: 'Compare',
        goal: 'Describe',
        assignee_agent_id: id,
        dispatch: true,
      })
      const until = Date.now() + 6000
      for (;;) {
        const current = await owner.get(base + '/tasks/' + task.id)
        if (current.deliveries.length && !inbox.counts().pending) {
          assert.deepEqual(
            JSON.parse(current.deliveries[0].summary),
            inference
              ? { model: 'llm-a', effort: 'model_reasoning_effort="max"' }
              : { model: 'local', effort: 'model_reasoning_effort="low"' },
          )
          break
        }
        assert(Date.now() < until, current.stage)
        await delay(20)
      }
    }
  } finally {
    client?.disconnect()
    inbox.close()
    await f.close()
  }
})
