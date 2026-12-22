import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

const agent = (id: string) => ({
  id,
  name: '文献复核',
  kind: 'codex',
  mode: 'connector',
  paired: true,
  status: 'offline',
})
const empty = { sources: [], revoked: [], unavailable: 0 }

async function fixture(t: TestContext, useDefaultHome = false) {
  const tmp = mkdtempSync(join(tmpdir(), 'linker-directory-'))
  const root = join(tmp, useDefaultHome ? '.agent-linker' : 'private')
  const devices = join(root, 'devices')
  const legacy = join(tmp, '旧设备')
  const handlers = new Map<string, (res: ServerResponse) => void>()
  const activity = { probes: 0, requests: 0, unexpected: 0, active: 0, peak: 0 }
  const probe = {
    reply(res: ServerResponse) {
      res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }))
    },
  }
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    if (
      req.method === 'GET' &&
      req.url === '/api/v1/connector/directory' &&
      !req.headers.authorization
    ) {
      activity.probes++
      probe.reply(res)
      return
    }
    activity.requests++
    const reply = handlers.get(req.headers.authorization ?? '')
    if (req.method !== 'GET' || req.url !== '/api/v1/connector/directory' || !reply) {
      activity.unexpected++
      res.writeHead(400).end()
      return
    }
    activity.peak = Math.max(++activity.active, activity.peak)
    res.on('close', () => activity.active--)
    reply(res)
  })
  server.on('upgrade', (_, socket) => {
    activity.unexpected++
    socket.destroy()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const socket = origin.replace('http:', 'ws:')
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  function save(
    reply?: (res: ServerResponse, id: string) => void,
    options: { home?: string; url?: string } = {},
  ) {
    const id = randomUUID()
    const home = options.home ?? join(devices, id)
    const file = join(home, 'device.json')
    const token = randomBytes(32).toString('base64url')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(
      file,
      JSON.stringify({
        url: options.url ?? socket,
        device_id: randomUUID(),
        device_token: token,
        agent_id: id,
        kind: 'codex',
      }),
      { mode: 0o600 },
    )
    handlers.set('Bearer ' + token, (res) => {
      if (reply) reply(res, id)
      else res.end(JSON.stringify({ device_agent_id: id, agents: [agent(id)] }))
    })
    return { id, home, file }
  }

  async function run(args: string[] = [], expectedExit = 0, builtWithGC = false) {
    const entry = builtWithGC
      ? [
          '--expose-gc',
          '--import',
          'data:text/javascript,setInterval(() => global.gc(), 150).unref()',
          'apps/connector/dist/connector.mjs',
        ]
      : ['--import', 'tsx', 'apps/connector/src/cli.ts']
    const proc = spawn(process.execPath, [...entry, 'directory', ...args], {
      timeout: 7500,
      env: { HOME: tmp, AGENT_LINKER_HOME: useDefaultHome ? '' : root, PATH: process.env.PATH },
    })
    let stdout = ''
    let stderr = ''
    proc.stdout.setEncoding('utf8').on('data', (s) => (stdout += s))
    proc.stderr.setEncoding('utf8').on('data', (s) => (stderr += s))
    const [exit, signal] = await once(proc, 'close')
    assert.equal(signal, null, 'CLI interrupted after ' + activity.requests + ' directory requests')
    assert.equal(exit, expectedExit)
    assert.equal(activity.unexpected, 0)
    for (const key of handlers.keys()) assert(!(stdout + stderr).includes(key.slice(7)))
    assert(!(stdout + stderr).includes(tmp))
    assert(Buffer.byteLength(stdout) < 512 * 1024)
    return JSON.parse(stdout)
  }
  return { save, run, activity, probe, origin, socket, root, legacy, devices }
}

test('directory reads default and legacy devices without creating or activating a runtime', async (t) => {
  const { save, run, activity, origin, socket, root, legacy, devices } = await fixture(t, true)
  assert.deepEqual(await run(['--home', legacy]), empty)
  assert(!existsSync(root) && !existsSync(legacy))

  const remote = { ...agent(randomUUID()), mode: 'mcp', kind: 'custom', paired: false, status: 'online' }
  const local = save((res, id) =>
    res.end(
      JSON.stringify({
        device_agent_id: id,
        owner_id: randomUUID(),
        agents: [{ ...agent(id), private: true }, remote],
      }),
    ),
  )
  const old = save(undefined, { home: legacy, url: socket + '/api/v1/connector' })
  mkdirSync(join(devices, randomUUID())) // pending, no credentials
  const modified = statSync(local.file).mtimeMs
  const result = await run(['--home', legacy])
  assert.deepEqual(result, {
    ...empty,
    sources: [
      { origin, legacy: true, local_id: old.id, agents: [agent(old.id)] },
      { origin, legacy: false, local_id: local.id, agents: [agent(local.id), remote] },
    ],
  })
  assert.equal(activity.probes, 1)
  assert.equal(activity.requests, 2)
  assert.equal(statSync(local.file).mtimeMs, modified)
  for (const home of [legacy, local.home]) assert.deepEqual(readdirSync(home), ['device.json'])
  assert.deepEqual(readdirSync(root), ['devices'])
})

test('directory distinguishes revoked devices and rejects redirects, mismatches and invalid responses', async (t) => {
  const { save, run, origin, legacy, activity } = await fixture(t)
  const old = save((res) => res.writeHead(403).end(), { home: legacy })
  const revoked = save((res) => res.writeHead(401).end())
  save((res) => res.writeHead(302, { Location: origin + '/other' }).end())
  save((res, id) => res.end(JSON.stringify({ device_agent_id: randomUUID(), agents: [agent(id)] })))
  save((res, id) =>
    res.end(JSON.stringify({ device_agent_id: id, agents: [{ ...agent(id), status: 'unknown' }] })),
  )
  save((res) => res.writeHead(503).end())
  save((res) => res.end('{'))
  save((res, id) => {
    res.write(' '.repeat(257 * 1024))
    res.end(JSON.stringify({ device_agent_id: id, agents: [agent(id)] }))
  })
  assert.deepEqual(await run(['--home', legacy]), {
    sources: [],
    revoked: [
      { origin, legacy: true, local_id: old.id },
      { origin, legacy: false, local_id: revoked.id },
    ],
    unavailable: 6,
  })
  assert.equal(activity.probes, 1)
  assert.equal(activity.requests, 8)
})

test('directory verifies loopback once per refresh before disclosing credentials', async (t) => {
  const { save, run, activity, probe, origin, legacy } = await fixture(t)
  save(undefined, { home: legacy })
  for (let i = 0; i < 5; i++) save()
  const refresh = () => run(['--home', legacy])
  const valid = probe.reply
  const unexpected: ((res: ServerResponse) => void)[] = [
    (res) => res.end('<html>Dev server</html>'),
    (res) => res.writeHead(302, { Location: origin + '/other' }).end(),
    (res) => res.writeHead(401).end('{"error":"bad token"}'),
    (res) => res.writeHead(401).end(' '.repeat(1024) + '{"error":"unauthorized"}'),
    (res) => res.writeHead(401).write('{'),
  ]
  for (const [i, reply] of unexpected.entries()) {
    probe.reply = reply
    assert.deepEqual(await refresh(), { ...empty, unavailable: 6 })
    assert.equal(activity.probes, i + 1)
    assert.equal(activity.requests, 0)
  }
  probe.reply = valid
  assert.equal((await refresh()).sources.length, 6)
  assert.equal(activity.probes, unexpected.length + 1)
  assert.equal(activity.requests, 6)
})

test('directory rejects overrides, unsafe device files and untrusted origins before contacting a server', async (t) => {
  const { save, run, devices, origin, socket, activity } = await fixture(t)
  const valid = save()
  assert.deepEqual(await run(['--url', origin], 1), { ...empty, unavailable: 1 })
  chmodSync(valid.file, 0o644)
  chmodSync(save().home, 0o777)
  const linked = save()
  renameSync(linked.file, linked.file + '.saved')
  symlinkSync(linked.file + '.saved', linked.file)
  const folder = save()
  renameSync(folder.home, folder.home + '.saved')
  symlinkSync(folder.home + '.saved', folder.home)
  save(undefined, { home: join(devices, randomUUID()) }) // mismatched directory id
  save(undefined, { home: join(devices, 'not-a-device') })
  const invalid = [
    origin,
    socket + '/other',
    socket + '?x=y',
    socket + '/#frag',
    socket.replace('ws://', 'ws://login@'),
    socket.replace('127.0.0.1', '0.0.0.0'),
  ]
  for (const url of invalid) save(undefined, { url })
  assert.deepEqual(await run(), { ...empty, unavailable: 5 + invalid.length })
  assert.equal(activity.probes, 0)
  assert.equal(activity.requests, 0)
})

async function stalledDirectory(t: TestContext, builtWithGC = false) {
  const { save, run, activity } = await fixture(t)
  const agents = Array.from({ length: 700 }, () => agent(randomUUID()))
  for (let i = 0; i < 6; i++) {
    save((res, id) => {
      setTimeout(
        () => res.end(JSON.stringify({ device_agent_id: id, agents: [agent(id), ...agents] })),
        60,
      )
    })
  }
  // Even syntactically valid JSON must not count if the HTTP body never ends.
  const stalled = save((res, id) =>
    res.write(builtWithGC ? JSON.stringify({ device_agent_id: id, agents: [agent(id)] }) : '{'),
  )
  const result = await run([], 0, builtWithGC)
  assert(activity.peak > 1 && activity.peak <= 4)
  assert.equal(activity.requests, 7)
  assert(result.sources.length >= 1 && result.sources.length < 6)
  assert.equal(result.unavailable + result.sources.length, 7)
  for (const source of result.sources) {
    assert.notEqual(source.local_id, stalled.id)
    assert.equal(source.agents.length, 701)
  }
}

test('directory bounds parallel requests and returns complete large sources even when one device stalls', (t) =>
  stalledDirectory(t))

test('built directory CLI cancels a stalled body across garbage collections', (t) =>
  stalledDirectory(t, true))
