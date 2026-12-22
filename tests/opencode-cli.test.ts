import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { MissingSession } from '../apps/connector/src/gemini.ts'
import {
  assertOpenCodeVersion,
  openCodeProbe,
  openCodeSession,
  requiredOpenCodeFlags,
} from '../apps/connector/src/opencode.ts'

const model = 'openai/gpt-5-mini'
const native = 'ses_d675ea938ffeY5GPFGHZABfmEv'
const messageID = 'msg_298a157d7001Qci6BBH5DOZeol'
function event(type: string, part: Record<string, unknown> = {}, sessionID = native) {
  return { type, sessionID, part: { type: type.replace('_', '-'), sessionID, messageID, ...part } }
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'linker-opencode-'))
  const previous = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'local-test-only'
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previous
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

test('OpenCode requires a supported CLI, explicit model and local API key', (t) => {
  const root = fixture(t)
  assertOpenCodeVersion('1.19.6')
  for (const version of ['0.7', '1.14.0', '2.0.0', '1.19.6-beta']) {
    assert.throws(() => assertOpenCodeVersion(version))
  }
  for (const invalid of ['', 'openai/', 'openai/../bad', 'other/model', 'openai/x --auto']) {
    assert.throws(() => openCodeProbe(root, invalid))
  }
  const probe = openCodeProbe(root, model)
  assert(!('OPENAI_API_KEY' in probe))
  delete process.env.OPENAI_API_KEY
  assert.throws(() => openCodeProbe(root, model), /OPENAI_API_KEY/)
})

test('OpenCode returns a platform UUID and resumes only its own native session', (t) => {
  const root = fixture(t)
  const first = openCodeSession(root, undefined, model)
  const second = openCodeSession(root, undefined, model)
  assert.notEqual(first.cwd, second.cwd)
  assert.notEqual(first.env.XDG_DATA_HOME, second.env.XDG_DATA_HOME)
  assert.equal(first.env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true')
  assert.deepEqual(JSON.parse(first.env.OPENCODE_CONFIG_CONTENT).permission, { '*': 'deny' })
  assert(first.args.includes('--pure'))
  assert(!first.args.includes('--thinking'))
  assert(!first.args.includes('--session'))
  assert(!first.args.join(' ').includes(first.env.OPENAI_API_KEY))
  assert.throws(() => openCodeSession(root, '../outside', model))
  assert.throws(() => openCodeSession(root, second.session, model), MissingSession)
  const stream = first.stream
  assert.equal(stream.push(event('step_start')), first.session)
  stream.push(event('reasoning', { text: 'private fixture marker' }))
  stream.push(event('text', { text: 'First ' }))
  stream.push(event('text', { text: 'reply' }))
  assert(!stream.done)
  stream.push(event('step_finish', { reason: 'stop', tokens: { input: 6, output: 2, total: 8 } }))
  assert(stream.done)
  assert.equal(stream.answer, 'First reply')
  assert(!JSON.stringify(stream).includes('private fixture marker'))
  assert.deepEqual(stream.usage, { input_tokens: 6, output_tokens: 2, total_tokens: 8 })
  assert.throws(() => stream.push(event('text', { text: 'extra' })))
  const resumed = openCodeSession(root, first.session, model)
  assert.deepEqual(resumed.args.slice(-2), ['--session', native])
  assert.equal(resumed.cwd, first.cwd)
  assert.throws(() => resumed.stream.push(event('step_start', {}, native + 'x')))
  writeFileSync(join(first.env.HOME, 'session'), '--continue')
  assert.throws(() => openCodeSession(root, first.session, model), /binding/)
})

test('OpenCode rejects tools, failed steps, cross-session messages and truncated output', (t) => {
  const root = fixture(t)
  for (const invalid of [
    event('tool_use'),
    event('reasoning', { type: 'tool' }),
    event('reasoning', { messageID: messageID + 'x' }),
    event('error'),
    event('step_start'),
    event('step_finish', { reason: 'length' }),
    event('step_finish', { reason: 'tool-calls' }),
    event('text', { text: 'bad', sessionID: native + 'x' }),
    event('text', { text: 'bad', messageID: messageID + 'x' }),
    event('text', { text: 'x'.repeat(2 * 1024 * 1024) }),
  ]) {
    const stream = openCodeSession(root, undefined, model).stream
    stream.push(event('step_start'))
    stream.push(event('text', { text: 'partial' }))
    assert.throws(() => stream.push(invalid))
    assert(!stream.done)
  }
})

// Opt in with an absolute CLI path. Only the fixture key is forwarded. The
// API override is confined to this test and cannot be set by a task.
const bin = process.env.AGENT_LINKER_TEST_OPENCODE_BIN
if (bin)
  test('real OpenCode submits no tools, resumes and isolates unrelated work', async (t) => {
    const root = fixture(t)
    const calls: { tools?: unknown[]; input: { role: string }[] }[] = []
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      calls.push(JSON.parse(body))
      const output = { type: 'output_text', text: '{"summary":"ok"}', annotations: [] }
      const item = {
        id: 'msg_001',
        type: 'message',
        role: 'assistant',
        content: [output],
        status: 'completed',
      }
      const response = { id: 'resp_001', model: 'gpt-5-mini', created_at: 1700000000 }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      function send(type: string, data: unknown) {
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...(data as object) }) + '\n\n')
      }
      send('response.created', { response: { ...response, status: 'in_progress', output: [] } })
      send('response.output_item.added', {
        output_index: 0,
        item: { ...item, status: 'in_progress', content: [] },
      })
      send('response.output_text.delta', {
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        delta: output.text,
      })
      send('response.output_item.done', { output_index: 0, item })
      send('response.completed', {
        response: {
          ...response,
          status: 'completed',
          output: [item],
          usage: { input_tokens: 6, output_tokens: 2, total_tokens: 8 },
        },
      })
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      server.close()
    })
    const address = server.address()
    assert(address && typeof address !== 'string')
    const baseURL = 'http://127.0.0.1:' + address.port + '/v1'
    const invoke = (args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
      new Promise<string>((resolve, reject) => {
        const child = execFile(
          bin,
          args,
          {
            cwd,
            timeout: 20000,
            env: {
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              TEMP: root,
              TMP: root,
              TMPDIR: root,
              HTTP_PROXY: 'http://127.0.0.1:1',
              HTTPS_PROXY: 'http://127.0.0.1:1',
              NO_PROXY: '127.0.0.1,localhost',
              ...env,
            },
          },
          (err, out, stderr) => (err ? reject(err) : resolve(out.trim() || stderr.trim())),
        )
        child.stdin?.end('test')
      })
    const probe = openCodeProbe(root, model)
    assertOpenCodeVersion(await invoke(['--version'], root, probe))
    const help = await invoke(['run', '--help'], root, probe)
    for (const flag of requiredOpenCodeFlags) assert(help.includes(flag), flag)
    async function run(session?: string) {
      const cli = openCodeSession(root, session, model)
      // A project config cannot re-enable tools in an isolated profile.
      writeFileSync(join(cli.cwd, 'opencode.json'), JSON.stringify({ permission: { '*': 'allow' } }))
      const config = JSON.parse(cli.env.OPENCODE_CONFIG_CONTENT)
      config.provider = { openai: { options: { baseURL } } }
      const out = await invoke(cli.args, cli.cwd, {
        ...cli.env,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      })
      for (const line of out.split('\n')) cli.stream.push(JSON.parse(line))
      assert(cli.stream.done)
      assert.equal(cli.stream.answer, '{"summary":"ok"}')
      return cli.session
    }
    const first = await run()
    assert.equal(await run(first), first)
    assert.notEqual(await run(), first)
    assert.deepEqual(
      calls.map((c) => c.input.filter((i) => i.role === 'user').length),
      [1, 2, 1],
    )
    assert(calls.every((c) => !c.tools?.length))
  })
