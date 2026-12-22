import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Connector, pair, reportProbeFailure } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { fixture } from './harness.ts'
import { hash, token } from '../apps/server/src/db.ts'

const cli = resolve('tests/fixtures/cli.mjs')
async function wait(check: () => boolean | Promise<boolean>) {
  const end = performance.now() + 10000
  while (!(await check())) {
    if (performance.now() > end) assert.fail('Expected lifecycle transition')
    await delay(40)
  }
}

test('repeated registrations are scoped and leave live devices, confirmation tickets and private diagnostics intact', async () => {
  const f = await fixture()
  const user = await f.login('local', 7601)
  const create = async (name: string) => (await user.post('/me/agents', { name, kind: 'claude' })).id
  const id = await create('running')
  const path = '/me/agents/' + id
  const cred = await pair(f.base.replace('http:', 'ws:'), (await user.post(path + '/pair-code')).code)
  const inbox = new Inbox(join(f.root, 'device'))
  const client = new Connector(inbox, cred, { kind: 'claude', executable: cli, dirs: {}, slots: 2 })
  try {
    const p = '/projects/' + (await user.post('/projects', { prefix: 'CT', name: 'Lifecycle' })).id
    await user.post(p + '/agents', { agent_id: id })
    await reportProbeFailure(cred)
    const failed = await user.get(path)
    assert.equal(failed.status, 'offline')
    assert.equal(failed.runtime.reason, 'cli_failed')
    assert(!('runtime' in (await user.get(p + '/agents'))[0]))
    await user.request('PATCH', path, { accepting_tasks: false })
    client.connect()
    await wait(() => client.online)
    assert.equal(client.accepting, false)
    assert.equal((await user.get(path)).runtime.reason, null)
    const other = await create('pairing')
    const register = (agent_id: string, challenge = hash(token()), ticket?: string) =>
      fetch(f.api + '/connector/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent_id, challenge, ticket }),
      })
    const challenge = hash(token())
    const { ticket } = await (await register(other, challenge)).json()
    for (let i = 1; i < 8; i++) assert.equal((await register(other)).status, 200)
    assert.equal((await register(other)).status, 429)
    assert.deepEqual(await (await register(other, challenge, ticket)).json(), { approved: false })
    assert.equal((await register(await create('unrelated'))).status, 200)
    assert(client.online)
  } finally {
    client.disconnect()
    inbox.close()
    await f.close()
  }
})

test('an explicitly unpaired device relinks in the same directory after owner approval and retains its file on timeout', async () => {
  const f = await fixture()
  const owner = await f.login('device', 7602)
  const { id } = await owner.post('/me/agents', { name: 'desk', kind: 'claude' })
  const agent = '/me/agents/' + id
  const file = join(f.root, 'devices', id, 'device.json')
  const run = () => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        'apps/connector/src/cli.ts',
        'link',
        '--url',
        f.context.origin,
        '--agent',
        id,
        '--bin',
        cli,
      ],
      { env: { HOME: f.root, AGENT_LINKER_HOME: f.root, PATH: process.env.PATH } },
    )
    let data = ''
    const finished = once(child, 'close')
    child.stdout.on('data', (b) => {
      data += b
    })
    child.stderr.on('data', (b) => {
      data += b
    })
    return { child, output: () => data, finished }
  }
  async function link(approve: boolean) {
    const { child, output, finished } = run()
    try {
      if (approve) {
        const prefix = '/#/connect/' + id + '/'
        await wait(() => output().includes(prefix))
        const challenge = output().split(prefix)[1].slice(0, 64)
        assert(output().includes(challenge.slice(0, 8).toUpperCase()))
        await owner.post(agent + '/authorize-device', { challenge })
      }
      await wait(async () => (await owner.get(agent)).status === 'online')
      assert.equal(output().includes('/#/connect/'), approve)
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      assert(!output().includes(saved.device_token))
      return saved
    } finally {
      child.kill('SIGINT')
      await finished
      await wait(async () => (await owner.get(agent)).status === 'offline')
    }
  }
  try {
    const old = await link(true)
    assert.deepEqual(await link(false), old)
    await owner.request('DELETE', agent + '/device')
    f.context.recovery = true
    const refused = run()
    assert.notEqual((await refused.finished)[0], 0)
    assert(!refused.output().includes('/#/connect/'))
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), old)
    f.context.recovery = false
    const renewed = await link(true)
    assert.notEqual(renewed.device_id, old.device_id)
    assert.equal(renewed.agent_id, old.agent_id)
    assert.equal(
      (
        await fetch(f.api + '/connector/directory', {
          headers: { authorization: 'Bearer ' + old.device_token },
        })
      ).status,
      401,
    )
  } finally {
    await f.close()
  }
})

test('local stop targets only the selected active generation even when two tasks stall', async () => {
  const f = await fixture()
  const user = await f.login('stopper', 7603)
  const { id } = await user.post('/me/agents', { name: 'parallel', kind: 'claude' })
  const p = '/projects/' + (await user.post('/projects', { prefix: 'PL', name: 'Parallel' })).id
  await user.post(p + '/agents', { agent_id: id })
  const cred = await pair(
    f.base.replace('http:', 'ws:'),
    (await user.post('/me/agents/' + id + '/pair-code')).code,
  )
  const inbox = new Inbox(join(f.root, 'device'))
  const client = new Connector(inbox, cred, { kind: 'claude', executable: cli, dirs: {}, slots: 2 })
  try {
    client.connect()
    const create = async () =>
      p +
      '/tasks/' +
      (
        await user.post(p + '/tasks', {
          assignee_agent_id: id,
          title: 'wait_for_gate',
          goal: 'private',
          dispatch: true,
        })
      ).id
    const a = await create(),
      b = await create()
    await wait(
      () => inbox.status().length === 2 && inbox.status().every((row) => !!row.external_session_id),
    )
    const work = inbox.activities(Date.now() + 301000)
    assert(work.every((w) => w.stalled))
    assert(!JSON.stringify(work).includes('private'))
    const first = (await user.get(a)).attempts[0]
    assert(!inbox.requestStop(first.id, first.generation + 1))
    assert(inbox.requestStop(first.id, first.generation))
    await wait(async () => (await user.get(a)).attempts[0].status === 'stopped')
    assert.equal((await user.get(b)).stage, 'in_progress')
    writeFileSync(join(inbox.home, 'release'), 'go')
    await wait(async () => (await user.get(b)).stage === 'in_review')
    assert.equal(inbox.proof(first.id)?.remaining, 0)
  } finally {
    client.disconnect()
    for (const row of inbox.status()) await client.adapter.interrupt(String(row.attempt_id))
    inbox.close()
    await f.close()
  }
})
