import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCanvas } from '@napi-rs/canvas'
import { acceptsImages, answerMaterial, forInference, type Capabilities } from '@linker/contracts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { geminiSession } from '../apps/connector/src/gemini.ts'
import { GeminiImages } from '../apps/connector/src/gemini-images.ts'
import { nativeInput, stageImage } from '../apps/connector/src/images.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { providerOptions } from '../apps/connector/src/provider-catalog.ts'
import { fixture } from './harness.ts'

const image = createCanvas(32, 32).toBuffer('image/png')
const base64 = image.toString('base64')
const sha256 = createHash('sha256').update(image).digest('hex')
const png = { kind: 'png' as const, name: '@other.png', base64, sha256 }

test('image input requires an explicit model capability and a valid mode, preserving legacy signals', () => {
  const caps: Capabilities = {
    kind: 'codex',
    version: 'fixture',
    slots: 1,
    resume: true,
    discussion_images: true,
    catalog: {
      local: { model: 'base', effort: null },
      custom: true,
      image_inputs: { local: false, models: ['vision'] },
      models: [{ id: 'vision', label: 'Vision', efforts: ['high'], default_effort: null }],
    },
  }
  const choice = { model: 'vision', effort: 'high' }
  assert.equal(forInference(caps, choice).discussion_images, true)
  assert.equal(forInference(caps, { ...choice, effort: 'low' }).discussion_images, false)
  assert.equal(forInference(caps, { model: 'custom', effort: null }).discussion_images, false)
  assert.equal(forInference(caps, null).discussion_images, false)
  assert.equal(acceptsImages('codex', undefined, null, true), true)
  assert.equal(acceptsImages('codex', undefined, null, false), false)
  assert(!answerMaterial.safeParse({ ...png, kind: 'audio' }).success)
})

test('provider reports are version gated and preserve real image and variant metadata only', () => {
  const list = () =>
    'provider model context max-out thinking images\nopenai vision 1M 64K yes yes\nopenai text 1M 64K no no'
  const pi = '--model --list-models @image.png'
  assert.deepEqual(
    providerOptions('pi', '1.10.0', pi, list).map((m) => [m.id, m.image]),
    [
      ['openai/vision', true],
      ['openai/text', false],
    ],
  )
  assert.deepEqual(providerOptions('pi', '1.10.0', '--model --list-models', list), [])
  assert.deepEqual(providerOptions('pi', 'unknown', pi, list), [])
  assert.deepEqual(
    providerOptions('claude', '2.1.310 (Claude Code)', '--model --output-format stream-json', list),
    [],
  )
  assert.deepEqual(providerOptions('gemini', '0.74.1', '--model --list-models', list), [])
  const openCode = () =>
    'openai/test\n' +
    JSON.stringify(
      {
        providerID: 'openai',
        id: 'test',
        status: 'active',
        headers: { token: 'private' },
        capabilities: {
          input: { image: true, text: true },
          output: { text: true },
          attachment: true,
          reasoning: true,
        },
        variants: { low: { reasoningEffort: 'low' }, high: { reasoningEffort: 'wrong' } },
      },
      null,
      2,
    )
  const options = providerOptions('opencode', '1.19.6', '--model --file --variant', openCode)
  assert.deepEqual(options, [
    { id: 'openai/test', label: 'openai/test', default_effort: null, efforts: ['low'], image: true },
  ])
  assert.deepEqual(providerOptions('opencode', '1.19.6', '--model --variant', openCode), [])
})

test('native image transports preserve bytes, ignore filenames and reject invalid or unsupported input', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'images-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  assert.throws(() => stageImage(dir, { ...png, sha256: '0'.repeat(64) }))
  assert.throws(() => stageImage(dir, { ...png, kind: 'jpeg' }))
  assert.throws(() => stageImage(dir, { ...png, base64: base64 + '!' }))
  const file = stageImage(dir, png)
  assert.deepEqual(readFileSync(file), image)
  assert(!file.includes(png.name))
  const cases = [
    ['codex', ['exec', '-'], ['exec', '--image', file, '--', '-']],
    ['opencode', ['run', '--pure'], ['run', '--pure', '--file', file]],
    ['pi', ['--no-tools'], ['--no-tools', '--', '@' + file]],
  ] as const
  for (const [kind, initial, expected] of cases) {
    const args = [...initial]
    assert.equal(nativeInput(kind, args, '@untrusted', [file]), '@untrusted')
    assert.deepEqual(args, expected)
  }
  const frame = JSON.parse(nativeInput('claude', [], 'question', [file]))
  assert.deepEqual(frame.message.content[0].source, {
    type: 'base64',
    media_type: 'image/png',
    data: base64,
  })
  assert.throws(() => nativeInput('antigravity', [], 'question', [file]))
  assert.throws(() => nativeInput('gemini', [], 'question', [file]))
})

test('Gemini requires a confirmed image handshake, model and session, and rejects tool requests', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gemini-acp-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const path = stageImage(root, png)
  const rpc = (id: number, result: unknown) => ({ id, jsonrpc: '2.0', result })
  const start = () => {
    const profile = geminiSession(root, undefined, true)
    const stream = new GeminiImages(profile, 'vision', '@private', [path])
    const stdin = new PassThrough()
    stream.start(stdin)
    return { stream, stdin, profile }
  }
  const hello = rpc(1, {
    protocolVersion: 1,
    agentInfo: { name: 'gemini-cli' },
    agentCapabilities: { promptCapabilities: { image: true } },
  })
  const sessionId = randomUUID()
  const ready = { sessionId, modes: { currentModeId: 'default' }, models: { currentModelId: 'vision' } }
  const a = start()
  assert.throws(() => a.stream.push(rpc(1, { protocolVersion: 1 })))
  assert(!a.stdin.read().includes(base64))
  const b = start()
  b.stream.push(hello)
  assert.throws(() => b.stream.push(rpc(2, { ...ready, models: { currentModelId: 'other' } })))
  assert(!b.stdin.read().includes(base64))
  for (const bad of [
    { id: 4, method: 'session/request_permission' },
    { method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call' } } },
    {
      method: 'session/update',
      params: { sessionId: randomUUID(), update: { sessionUpdate: 'usage_update' } },
    },
  ]) {
    const { stream, profile, stdin } = start()
    stream.push(hello)
    assert.equal(stream.push(rpc(2, ready)), profile.session)
    const frames = stdin.read().toString().trim().split('\n')
    assert.equal(JSON.parse(frames[2]).params.prompt[1].data, base64)
    assert(!frames[2].includes('@private'))
    assert.throws(() => stream.push({ jsonrpc: '2.0', ...bad }))
    assert(!stream.done)
  }
})

test('switching the owner model changes actual image eligibility and the next delivered prompt', async () => {
  const f = await fixture()
  const inbox = new Inbox(join(f.root, 'images'))
  let connector: Connector | undefined
  try {
    const executable = join(f.root, 'claude.mjs')
    writeFileSync(
      executable,
      `
import assert from 'node:assert/strict'
const args=process.argv.slice(2)
if(args.includes('--version'))console.log('2.1.310 (Claude Code)')
else if(args.includes('--help')) console.log('--model --session-id --resume --safe-mode --restricted --tools --strict-mcp-config --output-format --input-format stream-json')
else{
 const arg=k=>args[args.indexOf(k)+1]
 assert.equal(arg('--tools'),'')
 assert.equal(arg('--permission-mode'),'dontAsk')
 assert.equal(arg('--input-format'),'stream-json')
 let raw=''
 for await(const chunk of process.stdin)raw+=chunk
 const blocks=JSON.parse(raw).message.content
 assert.equal(blocks[0].type,'image')
 assert.equal(blocks[0].source.data,${JSON.stringify(base64)})
 console.log(JSON.stringify({type:'result',session_id:arg('--session-id'),is_error:false,result:JSON.stringify({answer:arg('--model')})}))
}
`,
    )
    const owner = await f.login('test-image', 99312)
    const project = await owner.post('/projects', { name: 'Image switch', prefix: 'IMG' })
    const p = '/projects/' + project.id
    const { id } = await owner.post('/me/agents', { name: 'A', kind: 'claude' })
    const path = '/me/agents/' + id
    await owner.post(p + '/agents', { agent_id: id })
    const device = await pair(
      f.base.replace('http:', 'ws:'),
      (await owner.post(path + '/pair-code')).code,
    )
    connector = new Connector(inbox, device, {
      kind: 'claude',
      executable,
      dirs: {},
      slots: 1,
      model: 'custom-text',
    })
    connector.connect()
    const wait = async (test: () => Promise<boolean>) => {
      const until = performance.now() + 14000
      while (!(await test())) {
        assert(performance.now() < until, 'Image dispatch timeout')
        await delay(35)
      }
    }
    await wait(async () => !!connector?.online)
    assert.equal((await owner.get(path)).capabilities_json.discussion_images, false)
    await owner.request('PATCH', p, { allow_file_download: true }, (await owner.get(p)).settings_version)
    for (const action of ['allow', 'add']) {
      const { revision } = (await owner.get(p + '/room')).agents.find((a: { id: string }) => a.id === id)
      await owner.post(p + '/room/agents/' + id, { action, revision })
    }
    const sendImage = async (model: string) => {
      const upload = (await owner.post(p + '/attachment-uploads', { name: 'test.png', base64 })).id
      await owner.post(p + '/attachment-uploads/' + upload + '/prepare', {})
      const post = (status: number) =>
        owner.post(
          p + '/room/messages',
          {
            body: '@A inspect',
            targets: [id],
            mentions: [{ type: 'agent', id, start: 0, end: 2 }],
            upload_ids: [upload],
            model_uploads: [upload],
            model_recipients: { [upload]: [id] },
          },
          undefined,
          status,
        )
      assert.equal((await post(422)).error, 'material_unsupported')
      await owner.request('PATCH', path, { inference: { model, effort: null } })
      const publicView = (await owner.get(p + '/agents')).find((a: { id: string }) => a.id === id)
      assert.equal(publicView.capabilities_json.discussion_images, true)
      assert(!JSON.stringify(publicView).includes('image_inputs'))
      assert(!JSON.stringify(publicView).includes('claude-sonnet'))
      const msg = await post(200)
      await wait(
        async () =>
          (await f.pool.query('SELECT body FROM chat_messages WHERE reply_to=$1', [msg.id])).rows[0]
            ?.body === model,
      )
      await owner.request('PATCH', path, { inference: null })
      assert.equal((await owner.get(path)).capabilities_json.discussion_images, false)
    }
    await sendImage('claude-sonnet-4-6')
    await sendImage('claude-opus-4-6')
  } finally {
    connector?.disconnect()
    inbox.close()
    await f.close()
  }
})
