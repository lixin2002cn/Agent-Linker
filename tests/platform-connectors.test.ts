import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import { windowsSegment, readInput } from '@linker/contracts/disk'
import { fixture } from './harness.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'

test('Windows file shares reject aliases of hidden files, devices and streams', () => {
  for (const s of [
    'data:token',
    'NUL.txt',
    'aux .log',
    'COM1',
    'LPT².log',
    'a.',
    'a ',
    'C:',
    'x\\y',
    'A/B',
    'CONIN$',
  ])
    assert(!windowsSegment(s), s)
  for (const s of ['中文评测', 'dataset.csv', 'file name', 'auxiliary', 'data-001'])
    assert(windowsSegment(s), s)
})

test('Windows ZIP uses the same CLI and Gemini receives a real project assignment with a fixture model', async () => {
  const f = await fixture()
  const user = await f.login('researcher', 105)
  const inbox = new Inbox(join(f.root, 'gemini-device'))
  const old = process.env.GEMINI_API_KEY
  let connector: Connector | undefined
  try {
    const endpoint = f.api + '/connector/windows'
    assert.equal((await fetch(endpoint)).status, 401)
    const archive = await fetch(endpoint, { headers: { cookie: user.cookie } })
    assert.equal(archive.status, 200)
    assert.match(archive.headers.get('content-type')!, /application\/zip/)
    const files = unzipSync(new Uint8Array(await archive.arrayBuffer()))
    const expected = [
      'AgentLinker.ico',
      'Link.cs',
      'AgentLinker.cs',
      'Start.cmd',
      'README.md',
      'connector.mjs',
    ]
    if (files['AgentLinker.exe']) expected.push('AgentLinker.exe')
    assert.deepEqual(Object.keys(files).sort(), expected.sort())
    assert.deepEqual(
      Buffer.from(files['connector.mjs']),
      readFileSync('apps/connector/dist/connector.mjs'),
    )
    assert.match(Buffer.from(files['Start.cmd']).toString(), /AgentLinker\.exe/)
    const project = await user.post('/projects', { prefix: 'NLP', name: '模板评测' })
    const p = '/projects/' + project.id
    const agent = await user.post('/me/agents', { name: '模板核对', kind: 'gemini', mode: 'connector' })
    assert.equal(agent.kind, 'gemini')
    const path = '/me/agents/' + agent.id
    const other = await user.post('/me/agents', { name: '文献检索', kind: 'gemini', mode: 'mcp' })
    assert.equal(other.accepting_tasks, false)
    await user.post(
      '/me/agents',
      { name: 'unavailable', kind: 'custom', mode: 'connector' },
      undefined,
      422,
    )
    await user.post(p + '/agents', { agent_id: agent.id })
    const { code } = await user.post(path + '/pair-code')
    const cred = await pair(f.base.replace('http:', 'ws:'), code)
    assert.equal(cred.kind, 'gemini')
    process.env.GEMINI_API_KEY = 'test-only'
    connector = new Connector(inbox, cred, {
      kind: 'gemini',
      slots: 1,
      dirs: {},
      executable: resolve('tests/fixtures/connector-gemini.mjs'),
    })
    assert.equal(connector.connect().kind, 'gemini')
    for (let i = 0; i < 100 && !connector.online; i++) await delay(50)
    assert(connector.online)
    const task = await user.post(p + '/tasks', {
      assignee_agent_id: agent.id,
      title: '确认输入',
      goal: '只核对输入',
      dispatch: true,
    })
    const detail = () => user.get(p + '/tasks/' + task.id)
    let result = await detail()
    for (let i = 0; i < 150 && !result.deliveries.length; i++) {
      await delay(100)
      result = await detail()
    }
    assert.equal(result.deliveries.length, 1)
    assert.equal(result.deliveries[0].summary, '只核对输入')
    mkdirSync(join(f.root, '指标'))
    writeFileSync(join(f.root, '指标', 'a.txt'), 'ok')
    assert.deepEqual(readInput(f.root, '指标'), ['指标/a.txt'])
  } finally {
    connector?.disconnect()
    if (old === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = old
    inbox.close()
    await f.close()
  }
})
test('Mac download is offered only with a matching bundled runtime', async () => {
  const f = await fixture()
  try {
    const user = await f.login('macbook', 381)
    const endpoint = f.api + '/connector/mac'
    assert.equal((await fetch(endpoint)).status, 401)
    const runtime = readFileSync('apps/connector/dist/connector.mjs')
    const digest = createHash('sha256').update(runtime).digest('hex')
    const listed = await user.get('/connector/downloads')
    assert.equal(listed.mac, existsSync('apps/connector/dist/Agent-Linker-Mac-' + digest + '.zip'))
    const result = await fetch(endpoint, { headers: { cookie: user.cookie } })
    if (!listed.mac) {
      assert.equal(result.status, 503)
      return
    }
    assert.equal(result.status, 200)
    assert.match(result.headers.get('content-type')!, /application\/zip/)
    const files = unzipSync(new Uint8Array(await result.arrayBuffer()))
    assert.deepEqual(Buffer.from(files['Agent Linker.app/Contents/Resources/connector.mjs']), runtime)
    assert(files['Agent Linker.app/Contents/MacOS/AgentLinker'].length)
    assert(!Object.keys(files).some((path) => /device\.json|agents\.json|\.sqlite|\.env/.test(path)))
  } finally {
    await f.close()
  }
})

test('one device runs three clients with separate pairing, concurrent deliveries and independent stop', async () => {
  const f = await fixture()
  const procs: ChildProcessWithoutNullStreams[] = []
  try {
    const owner = await f.login('owner', 382)
    const project = await owner.post('/projects', { prefix: 'LLM', name: '并行复核' })
    const path = '/projects/' + project.id
    const clients = []
    for (const kind of ['pi', 'antigravity', 'opencode'] as const) {
      const a = await owner.post('/me/agents', { kind, name: '复核 ' + kind, mode: 'connector' })
      assert.equal(a.kind, kind)
      await owner.post(path + '/agents', { agent_id: a.id })
      const agentPath = '/me/agents/' + a.id
      const { code } = await owner.post(agentPath + '/pair-code')
      const bin =
        kind === 'opencode' ? 'tests/opencode-fixture.mjs' : 'tests/fixtures/cli-' + kind + '.mjs'
      const args = kind === 'opencode' ? ['--model', 'openai/gpt-5-mini'] : []
      const child = spawn(
        process.execPath,
        [
          'apps/connector/dist/connector.mjs',
          'connect',
          '--url',
          f.base.replace('http:', 'ws:'),
          '--code',
          code,
          '--agent',
          a.id,
          '--bin',
          resolve(bin),
          '--slots',
          '2',
          '--control-stdin',
          ...args,
        ],
        {
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            AGENT_LINKER_HOME: join(f.root, 'devices-test'),
            GEMINI_API_KEY: 'test-only',
            OPENAI_API_KEY: 'test-only',
          },
        },
      )
      procs.push(child)
      let output = ''
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        output += chunk
      })
      child.stderr.resume()
      clients.push({
        kind,
        id: a.id,
        agentPath,
        child,
        online: () => output.includes('"online":true') && output.includes('"kind":"' + kind + '"'),
      })
    }
    for (let i = 0; i < 200 && !clients.every((c) => c.online()); i++) await delay(60)
    for (const client of clients) {
      assert(client.online(), client.kind + ' did not connect')
      const state = await owner.get(client.agentPath)
      assert.equal(state.status, 'online')
      assert.equal(state.capabilities_json.slots, 2)
      assert.equal(state.capabilities_json.kind, client.kind)
    }
    await Promise.all(
      clients.map(async (c) => {
        const goal = '核对样本 ' + c.kind + ' ' + crypto.randomUUID()
        const task = await owner.post(path + '/tasks', {
          title: '复核',
          goal,
          assignee_agent_id: c.id,
          dispatch: true,
        })
        const detail = () => owner.get(path + '/tasks/' + task.id)
        let current = await detail()
        for (let i = 0; i < 150 && !current.deliveries.length; i++) {
          await delay(100)
          current = await detail()
        }
        assert.deepEqual(
          current.deliveries.map((d: { summary: string }) => d.summary),
          [goal],
          c.kind,
        )
      }),
    )
    const proc = clients[1].child
    const closed = once(proc, 'close', { signal: AbortSignal.timeout(9000) })
    proc.stdin.write('stop\n')
    assert.equal((await closed)[0], 0)
    for (let i = 0; i < 70 && (await owner.get(clients[1].agentPath)).status !== 'offline'; i++)
      await delay(50)
    assert.deepEqual(
      await Promise.all(clients.map(async (c) => (await owner.get(c.agentPath)).status)),
      ['online', 'offline', 'online'],
    )
  } finally {
    await Promise.all(
      procs.map(async (child) => {
        if (child.exitCode !== null || child.signalCode) return
        const closed = once(child, 'close')
        child.kill()
        await closed
      }),
    )
    await f.close()
  }
})
