import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Agent, Detail } from '@linker/contracts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { fixture, type Fixture, type Session } from './harness.ts'

let f: Fixture
before(async () => {
  f = await fixture()
})
after(() => f.close())

const path = '/connector/directory'
const bearer = (token: string) => ({ authorization: 'Bearer ' + token })
function entry({ id, name, kind, mode }: Agent, paired = true, status: Agent['status'] = 'offline') {
  return { id, name, kind, mode, paired, status }
}
async function bind(user: Session, id: string) {
  const { code } = await user.post('/me/agents/' + id + '/pair-code')
  return pair(f.base.replace('http:', 'ws:'), code)
}
async function directory(token: string, query = '') {
  const res = await fetch(f.api + path + query, { headers: bearer(token) })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert(!res.headers.has('set-cookie'))
  return res.json()
}

test('only a current device token reads the owner’s directory, including unpaired and MCP Agents', async () => {
  const owner = await f.login('owner', 1)
  const other = await f.login('other', 2)
  const a = await owner.post('/me/agents', { name: 'A 工作站', kind: 'claude' })
  const b = await owner.post('/me/agents', { name: 'B 笔记本', kind: 'codex' })
  const m = await owner.post('/me/agents', { name: 'C 编辑器', kind: 'custom', mode: 'mcp' })
  const foreign = await other.post('/me/agents', { name: 'D 私有', kind: 'pi' })
  const route = '/me/agents/' + a.id
  const { device_token } = await bind(owner, a.id)
  const second = await bind(owner, b.id)
  const foreignDevice = await bind(other, foreign.id)
  const mcp = await owner.post(route + '/mcp-token', { access: 'collaborate' })
  const headers = bearer(device_token)
  await owner.get(path, 401)
  for (const h of [
    {},
    bearer(mcp.token),
    { cookie: owner.cookie, ...bearer(mcp.token) },
    { authorization: 'Basic ' + device_token },
  ]) {
    const response = await fetch(f.api + path, { headers: h })
    assert.equal(response.status, 401)
  }
  assert.equal((await fetch(f.api + path, { method: 'HEAD', headers })).status, 404)
  assert.equal(
    (await fetch(f.api + path, { headers: { ...headers, origin: f.context.origin } })).status,
    403,
  )
  assert.equal((await fetch(f.api + '/me/agents', { headers })).status, 403)
  const agents = [entry(a), entry(b), entry(m, false)]
  assert.deepEqual(await directory(device_token, '?owner_id=' + other.me.id), {
    device_agent_id: a.id,
    agents,
  })
  assert.deepEqual(await directory(second.device_token), { device_agent_id: b.id, agents })
  assert.deepEqual(await directory(foreignDevice.device_token), {
    device_agent_id: foreign.id,
    agents: [entry(foreign)],
  })

  await owner.request('PATCH', route, { name: 'A 改名后' })
  await owner.request('DELETE', '/me/agents/' + b.id + '/device')
  assert.equal((await fetch(f.api + path, { headers: bearer(second.device_token) })).status, 401)
  assert.deepEqual(await directory(device_token), {
    device_agent_id: a.id,
    agents: [{ ...entry(a), name: 'A 改名后' }, entry(b, false), entry(m, false)],
  })
  const replacement = await bind(owner, b.id)
  assert.equal((await fetch(f.api + path, { headers: bearer(second.device_token) })).status, 401)
  await owner.request('DELETE', route)
  assert.equal((await fetch(f.api + path, { headers })).status, 401)
  await owner.post('/auth/logout')
  assert.deepEqual(await directory(replacement.device_token), {
    device_agent_id: b.id,
    agents: [entry(b), entry(m, false)],
  })
  await owner.get('/me', 401)
})

async function waitFor(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await delay(50)
  }
  assert.fail('Timed out waiting for Connector')
}

test('directory reads neither replace a live socket nor wake an offline Agent with a queued resume', async () => {
  const owner = await f.login('runner', 3)
  const a = await owner.post('/me/agents', { name: 'A', kind: 'claude' })
  const b = await owner.post('/me/agents', { name: 'B', kind: 'codex' })
  const device = await bind(owner, a.id)
  const sibling = await bind(owner, b.id)
  const project = await owner.post('/projects', { prefix: 'RUN', name: 'Test' })
  const base = '/projects/' + project.id
  await owner.post(base + '/agents', { agent_id: a.id })
  const inbox = new Inbox(join(f.root, 'device'))
  const config = { kind: device.kind, executable: resolve('tests/fixtures/cli.mjs'), slots: 1, dirs: {} }
  let client = new Connector(inbox, device, config)
  try {
    client.connect()
    await waitFor(async () => client.online)
    const roster = () => owner.get('/me/agents')
    const online = await roster()
    const agents = [entry(a, true, 'online'), entry(b)]
    assert.deepEqual(await directory(device.device_token), { device_agent_id: a.id, agents })
    assert.deepEqual(await directory(sibling.device_token), { device_agent_id: b.id, agents })
    assert.deepEqual(await roster(), online)
    assert(client.online)
    const task = await owner.post(base + '/tasks', {
      title: 'clarify',
      goal: 'private task',
      assignee_agent_id: a.id,
      dispatch: true,
    })
    const url = base + '/tasks/' + task.id
    const detail = () => owner.get(url) as Promise<Detail>
    await waitFor(
      async () => (await detail()).stage === 'waiting_answer' && inbox.counts().pending === 0,
    )
    const waiting = await detail()
    const session = inbox.get(waiting.attempts[0].id)?.external_session_id
    assert(session)
    client.disconnect()
    await waitFor(async () => (await roster())[0].status === 'offline')
    await owner.post(
      url + '/questions/' + waiting.events.at(-1)!.id + '/answer',
      { answer: 'continue' },
      waiting.version,
    )
    const queued = await detail()
    assert.equal(queued.stage, 'queued')
    const offline = await roster()
    for (const credential of [device, sibling]) {
      assert.deepEqual(await directory(credential.device_token), {
        device_agent_id: credential.agent_id,
        agents: [entry(a), entry(b)],
      })
    }
    assert.deepEqual(await roster(), offline)
    assert.deepEqual(await detail(), queued)
    assert(!inbox.get(queued.attempts[1].id))
    client = new Connector(inbox, device, config)
    client.connect()
    await waitFor(async () => (await detail()).stage === 'in_review' && inbox.counts().pending === 0)
    const review = await detail()
    assert.equal(review.attempts.length, 2)
    assert.equal(inbox.get(review.attempts[1].id)?.external_session_id, session)
  } finally {
    client.disconnect()
    inbox.close()
  }
})
