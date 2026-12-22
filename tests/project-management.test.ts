import { materials } from './files.ts'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, type Fixture, type Session } from './harness.ts'
import { migrate } from '../apps/server/src/db.ts'
import { waitFor } from './ops-fixture.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'

let lab: Fixture, owner: Session, peer: Session, other: Session
before(async () => {
  lab = await fixture(false, true)
  owner = await lab.login('manager', 611)
  peer = await lab.login('researcher', 612)
  other = await lab.login('reviewer', 613)
})
after(async () => {
  await lab?.close()
})

async function project(prefix: string, ...members: Session[]) {
  const p = await owner.post('/projects', { prefix, name: prefix + ' 评测' })
  const path = '/projects/' + p.id
  for (const u of members) {
    const invite = await owner.post(path + '/invitations', { target_github_login: u.me.github_login })
    const detail = await owner.get(path + '/invitations/' + invite.id)
    assert.equal(detail.url, invite.url)
    assert.equal(detail.token_hash, undefined)
    await u.post('/invitations/' + invite.token + '/accept')
    await owner.get(path + '/invitations/' + invite.id, 404)
  }
  const role = async (
    actor: Session,
    person: Session,
    action: string,
    replacement?: Session,
    status?: number,
  ) => {
    const base = path + '/members/' + person.me.id
    const { impact } = await actor.get(base + '/impact')
    return actor.post(
      base + '/change',
      { impact, action, replacement: replacement?.me.id },
      undefined,
      status,
    )
  }
  return { path, p, role }
}

const settings = {
  name: 'LLM 基准集',
  color: 'teal',
  description: '检查汇总方式',
  repository: null,
  default_branch: null,
  code_policy: 'standard',
  code_repository: null,
}
test('settings validate role, revision and repository allowlist and stay in sync with file sources', async () => {
  const { path, p } = await project('LLM2', peer)
  const info = await owner.get(path)
  assert.equal(info.member_preview[0].github_login, owner.me.github_login)
  assert.equal(info.member_count, 2)
  assert.equal(info.code_policy, 'standard')
  const url = path + '/settings'
  await peer.request('PATCH', url, settings, info.settings_version, undefined, 403)
  const binding = { ...settings, repository: 'research/synthetic' }
  await owner.request('PATCH', url, binding, info.settings_version, undefined, 403)
  lab.fileSources[p.id] = { git: {}, github: [binding.repository], server: {} }
  const saved = await owner.request('PATCH', url, binding, info.settings_version)
  await owner.request('PATCH', url, settings, info.settings_version, undefined, 412)
  assert.equal((await peer.get(path + '/files')).sources[0].source_ref, binding.repository)
  await owner.request(
    'PATCH',
    url,
    { ...binding, default_branch: '../private' },
    saved.settings_version,
    undefined,
    422,
  )
  await owner.request('PATCH', url, { ...binding, default_branch: 'eval/llm2' }, saved.settings_version)
  await migrate(lab.pool)
  const changed = await peer.get(path)
  assert.equal(changed.default_branch, 'eval/llm2')
  assert.equal(changed.color, 'teal')
  assert.equal(changed.description, settings.description)
  await owner.request('PATCH', path, { repo_full_name: null }, (await owner.get(path)).settings_version)
  const unbound = await owner.get(path)
  assert.equal(unbound.default_branch, null)
  assert.equal(unbound.repo_full_name, null)
  assert(unbound.settings_version > changed.settings_version)
})

test('changing the code policy restricts reviewers and revokes unconsumed approvals', async () => {
  const { path, p } = await project('RULE', peer)
  lab.ops.projects[p.id] = { repositories: { paper: materials(lab,p.id).gitDir, other: lab.root }, scripts: {} }
  const restrict = { ...settings, code_policy: 'managers', code_repository: 'paper' }
  await owner.request('PATCH', path + '/settings', restrict, 1)
  const body = { title: '更新校验逻辑', goal: '仅修正导出', dispatch: true, requires_code_write: true }
  const task = await peer.post(path + '/tasks', body)
  const url = path + '/tasks/' + task.id
  const scope = {
    repo: 'paper',
    base_sha: '1'.repeat(40),
    allowed_paths: ['src/'],
    summary: '修正评分',
    allow_push: false,
    allow_pr: false,
    expires_at: new Date(Date.now() + 3600000).toISOString(),
  }
  const req = { generation: task.generation, kind: 'code_write', scope }
  await peer.post(url + '/approvals', { ...req, scope: { ...scope, repo: 'other' } }, task.version, 403)
  const approval = await peer.post(url + '/approvals', req, task.version)
  const decide = url + '/approvals/' + approval.id + '/decide'
  await peer.post(decide, { decision: 'approved' }, approval.version, 403)
  assert(!(await peer.get('/workspace')).pending.some((r: { id: string }) => r.id === task.id))
  assert((await owner.get('/workspace')).pending.some((r: { id: string }) => r.id === task.id))
  await owner.post(decide, { decision: 'approved' }, approval.version)
  await owner.request('PATCH', path + '/settings', { ...restrict, code_policy: 'off' }, 2)
  assert.equal((await owner.get(url)).approvals[0].status, 'revoked')
  await peer.post(path + '/tasks', body, undefined, 403)
  await peer.post(url + '/approvals', req, (await peer.get(url)).version, 403)
})

test('role management limits admins, transfers ownership, revokes invitations and checks impact freshness', async () => {
  const { path, role } = await project('ROLE', peer, other)
  await role(owner, peer, 'admin')
  await peer.get(path + '/members/' + owner.me.id + '/impact', 403)
  await role(peer, other, 'owner', undefined, 403)
  const invite = await peer.post(path + '/invitations', { target_github_login: 'late' })
  const endpoint = path + '/members/' + other.me.id
  const preview = await peer.get(endpoint + '/impact')
  await other.post(path + '/tasks', { title: '追加评审', goal: '核对改动' })
  await peer.post(endpoint + '/change', { action: 'remove', impact: preview.impact }, undefined, 412)
  await role(owner, peer, 'member')
  await owner.get(path + '/invitations/' + invite.id, 404)
  await peer.get(endpoint + '/impact', 403)
  await role(owner, other, 'owner')
  assert.equal((await other.get(path)).role, 'owner')
  assert.equal((await owner.get(path)).role, 'admin')
  await other.get(path + '/members/' + other.me.id + '/impact', 403)
  await role(peer, peer, 'leave')
  await peer.get(path, 404)
})

test('leaving stops manual work, preserves review rounds and clears only the named project grants', async () => {
  const { path, role } = await project('HAND', peer)
  const second = await project('KEEP', peer)
  const device = await peer.post('/me/agents', { name: 'Coder', kind: 'codex' })
  const grant = { agent_id: device.id, shared_dirs_json: [{ alias: 'outputs', key: 'work' }] }
  await peer.post(path + '/agents', grant)
  await peer.post(second.path + '/agents', grant)
  const { code } = await peer.post('/me/agents/' + device.id + '/pair-code')
  const credentials = await pair(lab.base.replace('http:', 'ws:'), code)
  const queued = await owner.post(path + '/tasks', {
    title: '待接单',
    goal: '离组后不应启动',
    assignee_agent_id: device.id,
    dispatch: true,
  })
  assert.equal(queued.stage, 'queued')
  const work = { title: '核对评测结论', goal: '准确率', dispatch: true }
  const running = await peer.post(path + '/tasks', work)
  const submitted = await peer.post(path + '/tasks', work)
  const review = path + '/tasks/' + submitted.id
  await peer.post(
    review + '/deliveries',
    {
      generation: submitted.generation,
      summary: '已核对',
      files: [{ name: 'result.md', content_base64: 'eA==' }],
    },
    submitted.version,
  )
  await role(owner, peer, 'remove', owner)
  const task = await owner.get(path + '/tasks/' + running.id)
  assert.equal(task.owner_id, owner.me.id)
  assert.equal(task.assignee_user_id, owner.me.id)
  assert.equal(task.stage, 'todo')
  assert.equal(task.pending_stops, 1)
  await peer.get(path + '/files', 404)
  assert.deepEqual(await owner.get(path + '/agents'), [])
  assert.equal((await peer.get(second.path + '/agents')).length, 1)
  const queuedUrl = path + '/tasks/' + queued.id
  const retired = await owner.get(queuedUrl)
  assert.equal(retired.stage, 'todo')
  assert.equal(retired.assignee_user_id, owner.me.id)
  assert.equal(retired.attempts[0].status, 'stopping')
  const inbox = new Inbox(join(lab.root, 'retired-agent'))
  const connector = new Connector(inbox, credentials, {
    kind: 'codex',
    executable: resolve('tests/fixtures/cli.mjs'),
    slots: 1,
    dirs: {},
    graceMs: 500,
  })
  connector.connect()
  try {
    await waitFor(
      () => owner.get(queuedUrl),
      (t) => t.attempts[0].status === 'stopped',
    )
    assert.equal(inbox.proof(retired.attempts[0].id)?.signal, 'never_started')
  } finally {
    connector.disconnect()
    inbox.close()
  }
  const [stop] = await peer.get('/me/stops')
  assert.equal(stop.seq_no, running.seq_no)
  const confirm = '/me/stops/' + stop.id + '/confirm-manual'
  await other.post(confirm, { note: 'stop' }, undefined, 403)
  await peer.post(confirm, { note: '已确认停工' })
  assert.deepEqual(await peer.get('/me/stops'), [])
  assert.equal((await owner.get(path + '/tasks/' + running.id)).pending_stops, 0)
  const delivery = await owner.get(review)
  assert.equal(delivery.stage, 'in_review')
  assert.equal(delivery.generation, submitted.generation)
  await owner.post(review + '/deliveries/1/review', { decision: 'approved' }, delivery.version)
  assert.equal((await owner.get(review)).stage, 'done')
  const fresh = await owner.post(path + '/invitations', { target_github_login: peer.me.github_login })
  await peer.post('/invitations/' + fresh.token + '/accept')
  assert.equal((await peer.get(path)).role, 'member')
  assert.deepEqual(await peer.get(path + '/agents'), [])
})

test('only an empty project can be archived and its prefix reused', async () => {
  const { path } = await project('TEMP')
  await owner.request('DELETE', path, { prefix: 'NO' }, 1, undefined, 409)
  await owner.request('DELETE', path, { prefix: 'TEMP' }, 1)
  await owner.get(path, 404)
  const again = await project('TEMP', peer)
  await peer.request('DELETE', again.path, { prefix: 'TEMP' }, 1, undefined, 403)
  await owner.request('DELETE', again.path, { prefix: 'TEMP' }, 1, undefined, 409)
})

test('Feishu can pause, resume and show a local webhook receipt without exposing credentials', async () => {
  const { path } = await project('HOOK')
  const server = createServer((req, res) => {
    req.resume()
    res.end('{"code":0}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert(address && typeof address !== 'string')
    const callback = 'http://127.0.0.1:' + address.port + '/test'
    lab.ops.feishuEndpoints.push(callback)
    await owner.request('PATCH', path, { feishu_webhook_url: callback })
    await owner.request('PATCH', path, { feishu_enabled: false })
    await owner.post(path + '/feishu/test', {}, undefined, 409)
    await owner.request('PATCH', path, { feishu_enabled: true })
    await owner.post(path + '/feishu/test')
    const received = await waitFor(
      () => owner.get(path),
      (result) => result.feishu_test?.status === 'sent',
    )
    assert.equal(received.feishu_webhook_url, undefined)
  } finally {
    server.close()
  }
})
