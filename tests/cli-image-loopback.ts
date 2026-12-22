// Offline only. Pass a provider, absolute binary/JS entry and optional exact
// --version string. Reproduction commands are in docs/development.md.
// A temporary launcher injects only loopback endpoints and dummy keys. Nothing
// in the production adapter accepts a task-supplied API endpoint.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createCanvas } from '@napi-rs/canvas'
import { Adapter } from '../apps/connector/src/adapter.ts'
import { agySession, agySettings } from '../apps/connector/src/antigravity.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { renderOutputs } from '../apps/server/src/answer-outputs.ts'
import type { AnswerFile, Capabilities } from '@linker/contracts'

const kind = process.argv[2] as Capabilities['kind']
const bin = process.argv[3]
assert.equal(process.platform, 'darwin', 'This smoke test requires the macOS loopback network sandbox')
assert(bin && isAbsolute(bin) && statSync(bin, { throwIfNoEntry: false })?.isFile(), 'Missing local CLI')
const model = {
  codex: 'gpt-5.5',
  claude: 'claude-sonnet-4-6',
  pi: 'openai/gpt-5-mini',
  opencode: 'openai/gpt-5-mini',
  gemini: 'gemini-2.5-pro',
  antigravity: 'gemini-3.8-flash',
}[kind]
assert(model)
const root = mkdtempSync(join(tmpdir(), 'linker loopback-'))
const inbox = new Inbox(join(root, 'device'))
const marker = randomUUID()
const materials = ['#204080', '#158362'].map((color, i) => {
  const canvas = createCanvas(64, 64)
  const context = canvas.getContext('2d')
  context.fillStyle = color
  context.fillRect(0, 0, 64, 64)
  const bytes = canvas.toBuffer('image/png')
  return {
    name: 'test-' + i + '.png',
    kind: 'png' as const,
    base64: bytes.toString('base64'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
})
const calls: { url: string; body: any }[] = []
let text = '{"summary":"received"}'
const server = createServer(async (req, res) => {
  let data = ''
  for await (const chunk of req) data += chunk
  const body = JSON.parse(data || '{}')
  const url = req.url?.split('?')[0] ?? ''
  calls.push({ url, body })
  const event = (type: string, fields: object = {}) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  if (url.includes('GenerateContent') || url.includes('generateContent')) {
    const streaming = url.includes('streamGenerateContent')
    const response = JSON.stringify({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: streaming ? text : '{"complexity_reasoning":"test","complexity_score":1}' }],
          },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12, totalTokenCount: 112 },
    })
    res.writeHead(200, { 'Content-Type': streaming ? 'text/event-stream' : 'application/json' })
    res.end(streaming ? 'data: ' + response + '\n\n' : response)
    return
  }
  if (url.endsWith('/messages')) {
    const message = {
      id: 'msg_001',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 3 },
    }
    if (!body.stream) {
      res.end(JSON.stringify({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    event('message_start', { message })
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    event('content_block_stop', { index: 0 })
    event('message_delta', {
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 3 },
    })
    event('message_stop')
    res.end()
    return
  }
  if (!url.endsWith('/responses')) {
    res.writeHead(404)
    res.end('{}')
    return
  }
  const output = { type: 'output_text', text, annotations: [] }
  const item = {
    id: 'msg_001',
    type: 'message',
    role: 'assistant',
    content: [output],
    status: 'completed',
  }
  const response = { id: 'resp_001', object: 'response', model: body.model, created_at: 1700000000 }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  event('response.created', { response: { ...response, status: 'in_progress', output: [] } })
  event('response.output_item.added', {
    output_index: 0,
    item: { ...item, status: 'in_progress', content: [] },
  })
  event('response.content_part.added', {
    output_index: 0,
    content_index: 0,
    item_id: item.id,
    part: { ...output, text: '' },
  })
  event('response.output_text.delta', {
    output_index: 0,
    item_id: item.id,
    content_index: 0,
    delta: output.text,
  })
  event('response.output_text.done', { output_index: 0, item_id: item.id, content_index: 0, text })
  event('response.content_part.done', {
    output_index: 0,
    content_index: 0,
    item_id: item.id,
    part: output,
  })
  event('response.output_item.done', { output_index: 0, item })
  event('response.completed', {
    response: {
      ...response,
      status: 'completed',
      output: [item],
      usage: { input_tokens: 6, output_tokens: 2, total_tokens: 8 },
    },
  })
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const address = server.address()
assert(address && typeof address !== 'string')
const base = 'http://127.0.0.1:' + address.port
try {
  for (const key of Object.keys(process.env))
    if (!['PATH', 'SystemRoot', 'WINDIR', 'LANG'].includes(key)) delete process.env[key]
  Object.assign(process.env, {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: root,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
    ...(kind === 'gemini' || kind === 'antigravity'
      ? { GEMINI_API_KEY: 'test-only' }
      : kind === 'claude'
        ? { ANTHROPIC_API_KEY: 'test-only' }
        : { OPENAI_API_KEY: 'test-only' }),
  })
  const executable = join(root, kind === 'codex' ? 'codex.js' : 'launcher.mjs')
  writeFileSync(
    executable,
    `
import {spawnSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
const args=process.argv.slice(2), env=process.env
const base=${JSON.stringify(base)},bin=${JSON.stringify(bin)}
env.GEMINI_BASE_URL=env.GEMINI_API_BASE_URL=env.GOOGLE_GEMINI_BASE_URL=env.ANTHROPIC_BASE_URL=base
env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1'
env.OPENAI_BASE_URL=base+'/v1'
if(args.includes('--agent-dir')){
 const dir=args[args.indexOf('--agent-dir')+1]
 writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{openai:{baseUrl:base+'/v1'}}}))
}
if(env.OPENCODE_CONFIG_CONTENT) {
 const conf=JSON.parse(env.OPENCODE_CONFIG_CONTENT)
 conf.provider={openai:{options:{baseURL:base+'/v1'}}}
 env.OPENCODE_CONFIG_CONTENT=JSON.stringify(conf)
}
if(args[0]==='exec') args.unshift('-c','model_provider="loopback"','-c','model_providers.loopback={name="test",base_url="'+base+'/v1",wire_api="responses",supports_websockets=false}','-c','chatgpt_base_url="'+base+'"')
const js=/\\.[cm]?js$/i.test(bin)
const cmd=js?[process.execPath,bin,...args]:[bin,...args]
cmd.unshift('/usr/bin/sandbox-exec','-f',${JSON.stringify(resolve('tests/fixtures/loopback.sb'))})
const result=spawnSync(cmd[0],cmd.slice(1),{stdio:'inherit',timeout:35000})
process.exitCode=result.status??1
`,
  )
  process.env.OPENAI_BASE_URL = base + '/v1'
  if (kind === 'codex') process.env.CODEX_API_KEY = 'test-only'
  const local = kind === 'claude' ? 'claude-opus-4-6' : model
  const adapter = new Adapter(inbox, { kind, slots: 1, dirs: {}, model: local, executable })
  const probe = adapter.probe()
  if (process.argv[4]) assert.equal(probe.version, process.argv[4], 'CLI version mismatch')
  const caps = await adapter.capabilities()
  console.log(
    kind,
    probe.version,
    'models',
    caps.catalog?.models.length,
    'image inputs',
    caps.catalog?.image_inputs?.models.length,
  )
  assert.equal(caps.discussion_images, kind !== 'antigravity')
  const attempt_id = randomUUID()
  const agent_id = randomUUID()
  const effort = ['codex', 'opencode', 'antigravity'].includes(kind) ? 'low' : null
  const checkTargets = (start: number, selected = model) => {
    for (const call of calls.slice(start)) {
      const payload = JSON.stringify(call.body)
      if (!materials.some((m) => payload.includes(m.base64))) continue
      if (kind === 'gemini') assert(call.url.includes('/' + selected + ':'), 'Unexpected Gemini target')
      else assert.equal(call.body.model, selected.split('/').pop())
    }
  }
  const mainRequest = (start: number, value: string) => {
    const request = calls
      .slice(start)
      .find(
        ({ url, body }) =>
          /(?:\/responses|\/messages|:streamGenerateContent)$/.test(url) &&
          JSON.stringify(body).includes(value),
      )
    assert(request, 'Expected the selected provider to receive the synthetic marker')
    if (kind === 'gemini' || kind === 'antigravity')
      assert(request.url.endsWith('/' + model + ':streamGenerateContent'))
    else assert.equal(request.body.model, model.split('/').pop())
    if (kind === 'antigravity')
      assert.equal(request.body.generationConfig.thinkingConfig.thinkingLevel, 'LOW')
    else if (effort) assert.equal(request.body.reasoning.effort, effort)
    return request
  }
  await adapter.start(
    {
      type: 'answer_dispatch',
      attempt_id,
      agent_id,
      generation: 1,
      auth_version: 1,
      kind,
      question: marker + ' @linker.toml',
      context: '@../private',
      inference: { model, effort },
    },
    materials,
  )
  const result = inbox.pending().at(-1)
  if (kind === 'antigravity') {
    assert.equal(inbox.get(attempt_id)?.state, 'failed')
    assert.equal(inbox.get(attempt_id)?.pgid, null)
    assert.equal(calls.length, 0)
    await adapter.start({
      type: 'answer_dispatch',
      attempt_id: randomUUID(),
      agent_id: randomUUID(),
      generation: 1,
      auth_version: 1,
      kind,
      question: marker,
      context: '',
      inference: { model, effort },
    })
    const response = inbox.pending().at(-1)
    assert(response?.type === 'answered' && response.answer === 'received')
    mainRequest(0, marker)
    assert(!JSON.stringify(calls).includes(materials[0].base64))
    console.log('Rejected image before launch. Verified native text dispatch and thinking level.')
    // Verify why neither of agy's 1.6.1 interfaces can safely supply the
    // selected model with an image. Run both directly against the local stub.
    if (probe.version === '1.6.1') {
      const profile = agySession(root)
      const run = (args: string[]) =>
        spawn(process.execPath, [executable, ...args], {
          cwd: profile.cwd,
          env: { ...process.env, ...profile.env },
          timeout: 40000,
        })
      const image = { type: 'image', mimeType: 'image/png', data: materials[0].base64 }
      const content = [{ type: 'text', text: marker }, image]
      const print = run([...profile.args, '--model', model])
      let output = ''
      for (const source of [print.stdout, print.stderr])
        source.on('data', (s) => (output += s.toString()))
      print.stdin.end(JSON.stringify({ event: 'user', message: { content } }) + '\n')
      await once(print, 'close')
      assert.match(output, /block type .*image.* is not supported/)
      assert(!JSON.stringify(calls).includes(image.data))
      // A text reference must not be mistaken for transport of image bytes.
      const reference = randomUUID()
      const before = calls.length
      writeFileSync(join(profile.cwd, 'sample.png'), Buffer.from(image.data, 'base64'))
      const named = run([...profile.args, '--model', model, '--effort', 'low'])
      named.stdout.resume()
      named.stderr.resume()
      named.stdin.end(
        JSON.stringify({ event: 'user', message: { content: reference + ' @sample.png' } }) + '\n',
      )
      await once(named, 'close')
      const plain = mainRequest(before, reference)
      assert(JSON.stringify(plain.body).includes('@sample.png'))
      assert(!JSON.stringify(calls).includes(image.data))
      writeFileSync(join(profile.env.HOME, '.gemini/config/settings.json'), agySettings)
      const acp = run([
        '--no-server',
        '--settings',
        agySettings,
        '--disable-slash-commands',
        '--model',
        model + '-high',
        'acp',
        '--agent',
        'linker',
        '--disable-telemetry',
        '--include-default-customizations=false',
      ])
      const closed = once(acp, 'close')
      const send = (id: number, method: string, params: object) =>
        acp.stdin.write(JSON.stringify({ id, jsonrpc: '2.0', method, params }) + '\n')
      acp.stderr.resume()
      send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
      let sessionId = ''
      for await (const line of createInterface({ input: acp.stdout })) {
        const { id, result, error } = JSON.parse(line)
        if (error) acp.stdin.end()
        else if (id === 1) send(2, 'authenticate', { methodId: 'gemini-api-key' })
        else if (id === 2) send(3, 'session/new', { cwd: profile.cwd, mcpServers: [], title: 'Linker' })
        else if (id === 3) {
          sessionId = result.sessionId
          const options = (result.configOptions ?? []).map((o: { id: string }) => o.id)
          console.log('Native ACP session configuration keys:', options)
          assert(!options.some((key: string) => /title/i.test(key)), 'Recheck native title controls')
          send(4, 'session/set_model', { sessionId, modelId: model + '-high' })
        } else if (id === 4) send(5, 'session/prompt', { sessionId, prompt: content })
        else if (id === 5) acp.stdin.end()
      }
      await closed
      const targets = calls.filter((c) => JSON.stringify(c.body).includes(image.data))
      assert(targets.some((c) => c.url.endsWith('/' + model + ':streamGenerateContent')))
      assert(
        targets.some(
          (c) =>
            !c.url.includes('/' + model + ':') &&
            JSON.stringify(c.body.systemInstruction)?.includes('title generator'),
        ),
      )
      console.log(
        'Verified stream-json rejects images. ACP image targets:',
        targets.map((c) => c.url),
      )
    }
  } else {
    const request = mainRequest(0, marker)
    checkTargets(0)
    const body = JSON.stringify(request.body)
    const parts = request.body.input ?? request.body.messages ?? request.body.contents
    const images = parts
      .flatMap((m: any) => m.content ?? m.parts ?? [])
      .flatMap((part: any) => {
        if (part.type === 'input_image') return [part.image_url]
        if (part.type === 'image')
          return ['data:' + part.source.media_type + ';base64,' + part.source.data]
        if (part.inlineData)
          return ['data:' + part.inlineData.mimeType + ';base64,' + part.inlineData.data]
        return []
      })
    assert.deepEqual(
      images,
      materials.map((m) => 'data:image/png;base64,' + m.base64),
    )
    assert(!body.includes('priority = 999'))
    if (kind === 'codex')
      for (const tool of request.body.tools ?? [])
        assert(['apply_patch', 'tool_search', 'message_user'].includes(tool.name ?? tool.type))
    if (kind !== 'codex')
      for (const tool of request.body.tools ?? []) assert.deepEqual(tool, { functionDeclarations: [] })
    assert(result?.type === 'answered' && result.answer === 'received')
    console.log('Verified model, ordered images and response through Adapter.')
    if (kind === 'claude') {
      const before = calls.length
      const restore = randomUUID()
      await adapter.start(
        {
          type: 'answer_dispatch',
          attempt_id: randomUUID(),
          agent_id,
          generation: 1,
          auth_version: 1,
          kind,
          question: restore,
          context: '',
          inference: null,
        },
        materials,
      )
      const latest = inbox.pending().at(-1)
      assert(latest?.type === 'answered' && latest.answer === 'received')
      const restored = calls
        .slice(before)
        .filter((c) => JSON.stringify(c.body).includes(materials[0].base64))
      assert(restored.some((c) => JSON.stringify(c.body).includes(restore)))
      checkTargets(before, local)
      console.log('Verified explicit model override and restored local model on the next image request.')
    }
  }
  // The CLI returns structured data. Exercise the same renderer as a real
  // discussion reply, then check the task outbox separately.
  assert(caps.discussion_files && caps.discussion_documents && caps.task_documents && caps.resume)
  const article = { title: 'Loopback', sections: [{ text: 'Synthetic report' }] }
  const docs: AnswerFile[] = [
    { name: 'test.docx', ...article },
    { name: 'test.pdf', ...article },
    {
      name: 'test.xlsx',
      sheets: [
        {
          name: 'Counts',
          rows: [
            ['A', 'B'],
            [10, 20],
          ],
        },
      ],
    },
    { name: 'test.pptx', slides: [{ title: 'Results', points: ['Synthetic slide'] }] },
    { name: 'test.png', chart: { type: 'bar', title: 'Counts', labels: ['A', 'B'], values: [10, 20] } },
  ]
  const excerpt = { kind: 'text' as const, name: 'excerpt.txt', text: randomUUID() }
  const start = calls.length
  text = JSON.stringify({ answer: 'reply', files: docs })
  await adapter.start(
    {
      type: 'answer_dispatch',
      attempt_id: randomUUID(),
      agent_id,
      generation: 1,
      auth_version: 1,
      kind,
      question: 'Return the requested documents',
      context: '',
      file_reply: true,
      document_reply: true,
      inference: { model, effort },
    },
    [excerpt],
  )
  const request = mainRequest(start, excerpt.text)
  assert(JSON.stringify(request.body).includes('report.docx'))
  assert(!materials.some((m) => JSON.stringify(request.body).includes(m.base64)))
  const reply = inbox.pending().at(-1)
  assert(reply?.type === 'answered' && reply.answer === 'reply' && reply.files)
  assert.deepEqual(reply.files, docs)
  const rendered = await renderOutputs(reply.files)
  assert.deepEqual(
    rendered.map((f) => f.name),
    docs.map((f) => f.name),
  )
  assert(rendered.every((f) => f.bytes.length > 100))
  console.log('Verified text input and rendered DOCX, PDF, XLSX, PPTX and PNG from the reply.')

  const firstCall = calls.length
  const taskMarker = randomUUID()
  const job = {
    type: 'dispatch' as const,
    attempt_id: randomUUID(),
    task_id: randomUUID(),
    agent_id,
    project_id: randomUUID(),
    auth_version: 1,
    generation: 1,
    kind,
    title: 'test',
    goal: taskMarker,
    instruction: null,
    work_dir_alias: null,
    shared_dirs_json: [],
    inference: { model, effort },
    task_documents: true as const,
  }
  text = JSON.stringify({ summary: 'received', files: docs })
  await adapter.start(job, kind === 'antigravity' ? [excerpt] : materials)
  const first = inbox.pending().at(-1)
  const task = mainRequest(firstCall, taskMarker)
  assert(first?.type === 'delivery' && first.summary === 'received')
  assert.deepEqual(first.files, docs)
  if (kind === 'antigravity') assert(JSON.stringify(task.body).includes(excerpt.text))
  else for (const image of materials) assert(JSON.stringify(task.body).includes(image.base64))
  console.log('Verified task input and five structured delivery files.')
  const next = {
    ...job,
    type: 'resume' as const,
    resume_from: job.attempt_id,
    attempt_id: randomUUID(),
    external_session_id: first.external_session_id,
    instruction: randomUUID(),
  }
  const resumeCall = calls.length
  text = '{"summary":"continued"}'
  await adapter.resume(next, next.external_session_id, next.instruction)
  const last = inbox.pending().at(-1)
  const continuation = mainRequest(resumeCall, next.instruction)
  assert(
    last?.type === 'delivery' &&
      last.summary === 'continued' &&
      last.external_session_id === first.external_session_id,
  )
  assert(JSON.stringify(continuation.body).includes(taskMarker), 'Missing original task context')
  checkTargets(firstCall)
  console.log('Verified exact session resume and previous task context.')
  if (kind === 'pi') {
    // Pi's catalog only gives a yes/no thinking flag. Verify the local
    // startup option separately without advertising unreported web modes.
    const explicit = new Adapter(inbox, { kind, slots: 1, dirs: {}, model, effort: 'low', executable })
    explicit.probe()
    const options = await explicit.capabilities()
    assert.equal(options.discussion_images, false)
    const question = randomUUID()
    const before = calls.length
    await explicit.start({
      type: 'answer_dispatch',
      attempt_id: randomUUID(),
      agent_id,
      generation: 1,
      auth_version: 1,
      kind,
      question,
      context: '',
      inference: null,
    })
    const last = inbox.pending().at(-1)
    assert(last?.type === 'answered' && last.answer === 'continued')
    assert.equal(mainRequest(before, question).body.reasoning.effort, 'low')
    console.log('Verified Pi local --thinking low on a text-only request.')
  }
} finally {
  server.closeAllConnections()
  server.close()
  inbox.close()
  rmSync(root, { recursive: true, force: true })
}
