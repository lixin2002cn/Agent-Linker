import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pair } from '../apps/connector/src/client.ts'
import { linkDevice } from '../apps/connector/src/link.ts'
import { hash, token } from '../apps/server/src/db.ts'
import { fixture, type Fixture, type Session } from './harness.ts'

let f: Fixture, owner: Session, other: Session
before(async () => {
  f = await fixture()
  owner = await f.login('owner', 1)
  other = await f.login('other', 2)
})
after(async () => f.close())

const create = async (name: string): Promise<string> =>
  (await owner.post('/me/agents', { name, kind: 'codex' })).id
async function register(agent_id: string, challenge: string, ticket?: string, expected = 200) {
  const result = await fetch(f.api + '/connector/link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_id, challenge, ticket }),
  })
  assert.equal(result.status, expected)
  return result.json()
}

test('only the owner can approve an issued, agent-specific link for one WebSocket exchange', async () => {
  const a = await create('Air')
  const b = await create('Mini')
  const code = token(),
    challenge = hash(code)
  const path = '/me/agents/' + a
  const approval = path + '/authorize-device'
  const preview = path + '/link/' + challenge
  const socket = f.base.replace('http:', 'ws:')
  await owner.post(approval, { challenge }, undefined, 404)
  await owner.post(approval, { challenge: 'X'.repeat(64) }, undefined, 422)
  const { ticket, expires_at } = await register(a, challenge)
  await register(b, challenge, undefined, 409)
  await register(a, challenge, token(), 403)
  assert.deepEqual(await register(a, challenge, ticket), { approved: false })
  assert.equal((await fetch(f.api + preview)).status, 401)
  const noCsrf = await fetch(f.api + approval, {
    method: 'POST',
    headers: { cookie: owner.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ challenge }),
  })
  assert.equal(noCsrf.status, 403)
  await other.get(preview, 403)
  await other.post(approval, { challenge }, undefined, 403)
  await owner.post('/me/agents/' + b + '/authorize-device', { challenge }, undefined, 404)
  assert.deepEqual(await owner.get(preview), { expires_at, approved: false })
  await assert.rejects(pair(socket, code))
  const concurrent = hash(token())
  await register(a, concurrent)
  assert.deepEqual(await owner.post(approval, { challenge }), { expires_at })
  assert.deepEqual(await owner.get(preview), { expires_at, approved: true })
  await owner.post(approval, { challenge: concurrent }, undefined, 409)
  await owner.post(approval, { challenge }, undefined, 409)
  assert.deepEqual(await register(a, challenge, ticket), { approved: true })
  assert.equal((await pair(socket, code)).agent_id, a)
  await assert.rejects(pair(socket, code))
  await register(a, challenge, ticket, 409)
  await owner.get(preview, 409)
  await owner.post(approval, { challenge }, undefined, 409)
  await owner.request('DELETE', path + '/device')
  await owner.post(approval, { challenge }, undefined, 409)
  await assert.rejects(pair(socket, code))
  const replacement = token()
  const next = await register(a, hash(replacement))
  await owner.post(approval, { challenge: hash(replacement) })
  const legacy = await owner.post(path + '/pair-code')
  await register(a, hash(replacement), next.ticket, 409)
  await assert.rejects(pair(socket, replacement))
  assert.equal((await pair(socket, legacy.code)).agent_id, a)
})

test('expired links cannot be previewed, authorized or polled', async (t) => {
  const a = await create('Expired')
  const challenge = hash(token())
  const { ticket, expires_at } = await register(a, challenge)
  const clock = t.mock.method(Date, 'now', () => Date.parse(expires_at) + 1)
  try {
    await owner.get('/me/agents/' + a + '/link/' + challenge, 404)
    await owner.post('/me/agents/' + a + '/authorize-device', { challenge }, undefined, 404)
    await register(a, challenge, ticket, 404)
  } finally {
    clock.mock.restore()
  }
})

async function waitFor(condition: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return
    await delay(50)
  }
  assert.fail('Timed out waiting for Connector')
}

test('link CLI pairs, connects, stops, and reconnects with the same isolated credential', async () => {
  const agent = await create('CLI')
  const path = '/me/agents/' + agent
  const origin = f.context.origin
  const file = join(f.root, '.agent-linker', 'devices', agent, 'device.json')
  let entry = ['--import', 'tsx', 'apps/connector/src/cli.ts']
  if (existsSync('apps/connector/dist/connector.mjs')) {
    const download = await fetch(f.api + '/connector/download', { headers: { cookie: owner.cookie } })
    assert.equal(download.status, 200)
    const bundle = join(f.root, 'connector.mjs')
    writeFileSync(bundle, new Uint8Array(await download.arrayBuffer()))
    entry = [bundle]
  }
  for (const url of ['http://example.org', 'http://localhost@other.org', origin + '/elsewhere'])
    await assert.rejects(linkDevice(url, agent), /HTTPS origin/)
  for (const first of [true, false]) {
    const child = spawn(
      process.execPath,
      [...entry, 'link', '--url', origin, '--agent', agent, '--bin', resolve('tests/fixtures/cli.mjs')],
      { env: { ...process.env, HOME: f.root, AGENT_LINKER_HOME: '' } },
    )
    const closed = once(child, 'close')
    let output = ''
    child.stdout.on('data', (s) => {
      output += s
    })
    child.stderr.on('data', (s) => {
      output += s
    })
    try {
      if (first) {
        const url = origin + '/#/connect/' + agent + '/'
        await waitFor(async () => output.includes(url))
        const challenge = output.split(url)[1].slice(0, 64)
        assert.match(challenge, /^[a-f0-9]{64}$/)
        assert(output.includes(challenge.slice(0, 8).toUpperCase()))
        await owner.post(path + '/authorize-device', { challenge })
      }
      await waitFor(async () => (await owner.get(path)).status === 'online')
      assert.equal(output.includes('/#/connect/'), first)
      assert.equal(statSync(file).mode & 0o777, 0o600)
      const credential = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(credential.agent_id, agent)
      assert(!output.includes(credential.device_token))
      assert(!/[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/.test(output.replace(/[0-9a-f]{64}/g, '')))
      await assert.rejects(linkDevice(origin, crypto.randomUUID(), credential), /another Agent/)
      await assert.rejects(linkDevice('https://example.org', agent, credential), /another Agent/)
    } finally {
      child.kill('SIGINT')
      await closed
    }
    await waitFor(async () => (await owner.get(path)).status === 'offline')
  }
})
