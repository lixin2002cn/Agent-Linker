import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import type { Job } from '@linker/contracts'
import { Inbox } from '../apps/connector/src/inbox.ts'

async function wait(check: () => boolean) {
  const end = Date.now() + 25000
  while (!check() && Date.now() < end) await delay(30)
  assert(check(), 'No matching Connector response')
}

async function fixture(t: TestContext, link = false) {
  const home = mkdtempSync(join(tmpdir(), 'linker-tray-'))
  const gateway = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ ticket: 'a'.repeat(43), approved: false }))
  })
  const server = new WebSocketServer({ server: gateway })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const address = gateway.address()
  assert(address && typeof address !== 'string')
  const agent = crypto.randomUUID()
  const file = join(home, 'device.json')
  const deviceToken = crypto.randomUUID()
  const agentOptions = link
    ? ['link', '--url', 'http://localhost:' + address.port, '--agent', agent]
    : ['connect']
  if (!link)
    writeFileSync(
      file,
      JSON.stringify({
        url: 'ws://127.0.0.1:' + address.port,
        agent_id: agent,
        device_id: crypto.randomUUID(),
        device_token: deviceToken,
        kind: 'gemini',
      }),
    )
  const proc = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      'apps/connector/src/cli.ts',
      ...agentOptions,
      '--home',
      home,
      '--bin',
      resolve('tests/fixtures/connector-gemini.mjs'),
      '--control-stdin',
    ],
    { env: { ...process.env, GEMINI_API_KEY: 'test-only', NO_PROXY: 'localhost,127.0.0.1' } },
  )
  const finished = once(proc, 'close')
  let text = ''
  proc.stdout.setEncoding('utf8').on('data', (data) => {
    text += data
  })
  proc.stderr.resume()
  t.after(async () => {
    if (proc.exitCode === null) proc.kill()
    await finished
    for (const client of server.clients) client.terminate()
    server.close()
    gateway.closeAllConnections()
    gateway.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { server, home, agent, file, deviceToken, proc, finished, output: () => text }
}

test('tray stop during device confirmation cancels the request without pairing', async (t) => {
  const { proc, file, output, finished } = await fixture(t, true)
  await wait(() => output().includes('/#/connect/'))
  proc.stdin.write('stop\r\n')
  await wait(() => proc.exitCode !== null)
  assert.equal((await finished)[0], 0)
  assert(!existsSync(file))
})

test('a second launcher cannot take over the same Agent and a crash releases its lock', async (t) => {
  const { proc, home, output, finished } = await fixture(t, true)
  await wait(() => output().includes('/#/connect/'))
  const cli = (action: string) =>
    spawnSync(process.execPath, ['apps/connector/dist/connector.mjs', action, '--home', home], {
      encoding: 'utf8',
      timeout: 8000,
    })
  assert.equal(cli('status').status, 0)
  assert.match(cli('connect').stderr, /Connector already running/)
  proc.kill('SIGKILL')
  await finished
  // No pairing was completed. The next launcher reaches the credential check.
  assert.match(cli('connect').stderr, /ENOENT.*device\.json/)
})

for (const eof of [false, true])
  test(
    'tray ' + (eof ? 'EOF drains' : 'stop rejects') + ' pending results and exits when idle',
    async (t) => {
      const { server, agent, deviceToken, home, proc, output, finished } = await fixture(t)
      const job: Job = {
        type: 'dispatch',
        attempt_id: crypto.randomUUID(),
        agent_id: agent,
        generation: 1,
        project_id: crypto.randomUUID(),
        task_id: crypto.randomUUID(),
        auth_version: 1,
        kind: 'gemini',
        title: 'tray',
        goal: 'private-test-input',
        shared_dirs_json: [],
        work_dir_alias: null,
        instruction: null,
      }
      let release: (() => void) | undefined
      let received = 0
      server.on('connection', (socket) => {
        const send = (value: object) => socket.send(JSON.stringify(value))
        const lease_until = new Date(Date.now() + 90000).toISOString()
        socket.on('message', (data) => {
          const msg = JSON.parse(data.toString())
          if (msg.type === 'hello') send({ type: 'reconcile', stops: [] })
          if (msg.type === 'reconcile') {
            send({ type: 'heartbeat', leases: [], lease_until })
            send(job)
          }
          if (msg.type === 'received') {
            received++
            send({ type: 'start', attempt_id: job.attempt_id, generation: 1, lease_until })
          }
          if (msg.type === 'progress') send({ type: 'ack', message_id: msg.message_id, accepted: true })
          if (msg.type === 'delivery')
            release = () => {
              if (eof) send({ ...job, attempt_id: crypto.randomUUID() })
              send({ type: 'ack', message_id: msg.message_id, accepted: true })
            }
        })
      })
      await wait(
        () =>
          !!release &&
          /LINKER_STATUS .*"online":true,"active":0,"pending":1,"kind":"gemini"/.test(output()),
      )
      proc.stdin.write('stop\r\n')
      await wait(() => output().includes('LINKER_BUSY'))
      assert.equal(proc.exitCode, null)
      assert(!output().includes(deviceToken) && !output().includes(job.goal))
      if (eof) {
        proc.stdin.end()
        await delay(150)
      }
      release!()
      if (!eof) {
        await wait(() => /LINKER_STATUS .*"online":true,"active":0,"pending":0/.test(output()))
        proc.stdin.write('stop\n')
      }
      await wait(() => proc.exitCode !== null)
      assert.equal((await finished)[0], 0)
      assert.equal(received, 1)
      const inbox = new Inbox(home)
      try {
        assert.deepEqual({ ...inbox.counts() }, { active: 0, pending: 0 })
      } finally {
        inbox.close()
      }
    },
  )
