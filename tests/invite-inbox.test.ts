import { grantChange } from './grants.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fixture } from './harness.ts'

test('only the target can see and answer a pending invitation, with no copied tokens', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('owner', 1)
  const b = await f.login('Peer', 2)
  const c = await f.login('other', 3)
  const project = await a.post('/projects', { prefix: 'LAB', name: '模型评测' })
  const path = '/projects/' + project.id
  const inbox = '/me/invitations'
  const invite = () => a.post(path + '/invitations', { target_github_login: 'PEER' })
  const first = await invite()
  const url = (id: string) => inbox + '/' + id + '/accept'
  assert.equal((await fetch(f.api + inbox)).status, 401)
  assert.deepEqual(await a.get(inbox), [])
  assert.deepEqual(await c.get(inbox), [])
  assert.deepEqual(await b.get(inbox), [
    {
      id: first.id,
      project_id: project.id,
      project_name: project.name,
      prefix: 'LAB',
      invited_by: 'owner',
      expires_at: first.expires_at,
    },
  ])
  await c.post(url(first.id), {}, undefined, 403)
  await b.post(inbox + '/' + first.id + '/reject')
  assert.deepEqual(await b.get(inbox), [])
  await b.post('/invitations/' + first.token + '/accept', {}, undefined, 409)
  const second = await invite()
  await a.post('/invitations/' + second.id + '/revoke')
  await b.post(url(second.id), {}, undefined, 409)
  assert.deepEqual(await b.get(inbox), [])
  const expired = await invite()
  await f.pool.query("UPDATE invitations SET expires_at=now()-interval '1 minute' WHERE id=$1", [
    expired.id,
  ])
  assert.deepEqual(await b.get(inbox), [])
  await b.post(url(expired.id), {}, undefined, 409)
  const valid = await invite()
  const accept = () => b.post(url(valid.id), {}, undefined, 200, 'accept-once')
  const [one, two] = await Promise.all([accept(), accept()])
  assert.deepEqual(one, two)
  assert.deepEqual(one, { project_id: project.id, status: 'accepted' })
  assert.deepEqual(await b.get(inbox), [])
  await b.post('/invitations/' + valid.token + '/accept', {}, undefined, 409)
  assert.equal((await b.get(path + '/members')).length, 2)
  const device = await b.post('/me/agents', { name: 'Work', kind: 'codex' })
  await b.post(path + '/agents', { agent_id: device.id })
  const another = await b.post('/projects', { prefix: 'LLM', name: project.name })
  await b.post('/projects/' + another.id + '/agents', { agent_id: device.id })
  const [agent] = await b.get('/me/agents')
  assert.deepEqual(agent.project_ids, [project.id, another.id].sort())
  assert.deepEqual(agent.projects, [project.name, project.name])
  await grantChange(b, path, { agent_id: device.id }, true)
  assert.deepEqual((await b.get('/me/agents'))[0].project_ids, [another.id])
})

test('an authenticated user can run the exact downloaded standalone Connector', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const url = f.api + '/connector/download'
  assert.equal((await fetch(url)).status, 401)
  const user = await f.login('download', 11)
  const response = await fetch(url, { headers: { cookie: user.cookie } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-disposition')!, /attachment; filename="connector.mjs"/)
  assert.equal(response.headers.get('content-type'), 'application/octet-stream')
  const data = Buffer.from(await response.arrayBuffer())
  assert.deepEqual(data, await readFile('apps/connector/dist/connector.mjs'))
  const path = join(f.root, 'connector.mjs')
  await writeFile(path, data)
  const status = execFileSync(process.execPath, [path, 'status', '--home', join(f.root, 'new device')], {
    cwd: f.root,
    encoding: 'utf8',
  })
  assert.deepEqual(JSON.parse(status), {
    paired: false,
    attempts: [],
    activity: [],
    unacknowledged: 0,
    receipts: [],
    verify: [],
    owner_reports: [],
  })
})
