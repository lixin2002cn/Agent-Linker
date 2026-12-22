import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { fixture, type Session, type Fixture } from './harness.ts'
import { githubFixture } from './github-service.ts'
import { migrate } from '../apps/server/src/db.ts'

let f: Fixture,
  owner: Session,
  peer: Session,
  guest: Session,
  p: string,
  id: string,
  gh: ReturnType<typeof githubFixture>
const status = () => owner.get(p + '/github')
const read = (a: Session, code?: number) =>
  a.get(p + '/files/content?source_type=github&source_ref=maintainer%2Falpha&file_path=README.md', code)
const call = async (route: string, b: object, expected?: number, v?: number) =>
  owner.post(p + '/github/' + route, b, v ?? (await status()).settings_version, expected)
const preview = (b: object, expected?: number) => call('preview', b, expected)
const bind = async (b: object) => call('bind', { ...b, impact_hash: (await preview(b)).impact_hash })
const alpha = { action: 'connect', repository: 'https://github.com/maintainer/alpha.git' }
const beta = { action: 'connect', repository: 'maintainer/beta' }
before(async () => {
  f = await fixture(false, true)
  owner = await f.login('maintainer', 8111)
  peer = await f.login('reviewer', 8112)
  guest = await f.login('reader', 8113)
  ;({ id } = await owner.post('/projects', { name: '仓库更换', prefix: 'GIT' }))
  p = '/projects/' + id
  gh = githubFixture(f, id)
})
after(async () => {
  if (f) await f.close()
})

test('A project grant is independent of GitHub login, scoped to account, project and numeric repository', async () => {
  const other = await owner.post('/projects', { name: '未登记', prefix: 'PVT' })
  await owner.post('/projects/' + other.id + '/github/preview', alpha, 1, 403)
  await preview({ ...alpha, repository: 'https://github.com.evil.invalid/maintainer/alpha' }, 422)
  gh.identity('8110')
  await preview(alpha, 403)
  gh.identity('8111')
  const snapshot = await preview(alpha)
  assert.equal(snapshot.after.repo_id, '31')
  assert.equal(snapshot.after.private, true)
  await call('bind', { ...alpha, impact_hash: snapshot.impact_hash }, 412, 3)
  await bind(alpha)
  assert.equal((await status()).current.generation, 1)
  assert.match((await read(owner)).content, /实验复核/)
  const invitation = await owner.post(p + '/invitations', { target_github_login: 'reviewer' })
  await peer.post('/invitations/' + invitation.token + '/accept')
  await read(peer, 403)
  gh.permission.set('31/8112', { access: 'read' })
  await read(peer)
  await peer.post(p + '/github/preview', beta, 2, 403)
  await owner.request('PATCH', p, { git_source: 'lab' }, undefined, undefined, 412)
  await owner.request('PATCH', p, { git_source: 'lab' }, 2, undefined, 403)
  gh.first.id = '91'
  await read(owner, 403)
  gh.first.id = '31'
  await migrate(f.pool)
  assert.equal((await status()).current.repo_id, '31')
})

test('Manual site and external sync reconcile failed invites, independent rights and revocation', async () => {
  const binding_id = (await status()).current.id
  const sync = (account_id: string, action: string, expected?: number) =>
    call('collaborators', { binding_id, account_id, action }, expected)
  assert.equal((await sync('8112', 'grant')).status, 'external')
  await sync('8112', 'revoke', 403)
  const inv = await owner.post(p + '/invitations', { target_github_login: 'reader' })
  const pendingState = async () =>
    (await owner.get(p + '/invitations')).find((i: { id: string }) => i.id === inv.id).github_status
  assert.equal(await pendingState(), 'none')
  gh.fail(true)
  assert.equal((await sync('8113', 'grant')).status, 'failed')
  assert.equal(await pendingState(), 'failed')
  const { operations } = await status()
  assert.equal(operations.length, 1)
  await call('review', { id: operations[0].id, checked: true })
  gh.fail(false)
  assert.equal((await sync('8113', 'grant')).status, 'pending')
  assert.equal(await pendingState(), 'pending')
  await guest.post('/invitations/' + inv.token + '/accept')
  gh.permission.set('31/8113', { access: 'write', invitation: '551' })
  assert.equal((await sync('8113', 'refresh')).status, 'granted')
  await read(guest)
  const proposal = await preview(beta)
  assert.equal(proposal.grants.filter((x: { owned: boolean }) => x.owned).length, 1)
  await call('bind', { ...beta, impact_hash: proposal.impact_hash }, 409)
  const remove = p + '/members/' + guest.me.id
  await owner.post(remove + '/change', {
    action: 'remove',
    impact: (await owner.get(remove + '/impact')).impact,
  })
  await read(guest, 404)
  assert.equal((await sync('8113', 'revoke')).status, 'revoked')
  assert.equal(gh.revocations(), 1)
  assert.equal(gh.permission.get('31/8112')?.access, 'read')
})

test('Visibility requires the owner and exact name, switch previews stale changes, create is private and unlink leaves remote intact', async () => {
  const current = (await status()).current
  const publish = { binding_id: current.id, private: false, confirm_name: current.full_name }
  await call('visibility', { ...publish, confirm_name: 'maintainer/beta' }, 403)
  await call('visibility', publish)
  assert.equal((await status()).current.private, false)
  const plan = await preview(beta)
  await owner.post(p + '/invitations', { target_github_login: 'reader' })
  await call('bind', { ...beta, impact_hash: plan.impact_hash }, 412)
  await bind(beta)
  assert.equal((await status()).current.generation, 2)
  await bind({ action: 'create', repository: 'reports' })
  const created = (await status()).current
  assert.equal(created.private, true)
  assert.equal(gh.creates(), 1)
  await bind({ action: 'disconnect' })
  assert.equal((await status()).connected, false)
  assert.equal((await gh.service.inspect(created.full_name)).id, created.repo_id)
})

test('A split write destination must be confirmed and switching revokes unused approvals', async () => {
  f.ops.projects[id] = { repositories: { paper: f.fileSources[id].git.lab }, scripts: {} }
  const proposal = { ...alpha, write_repository: 'paper' }
  const plan = await preview(proposal)
  assert.equal(plan.after.write, 'paper')
  await call('bind', { ...proposal, impact_hash: plan.impact_hash }, 403)
  await call('bind', { ...proposal, impact_hash: plan.impact_hash, confirm_write: true })
  const task = await owner.post(p + '/tasks', {
    title: '生成报告',
    goal: '核对导出',
    dispatch: true,
    requires_code_write: true,
  })
  const path = p + '/tasks/' + task.id
  const body = {
    generation: task.generation,
    kind: 'code_write',
    scope: {
      repo: 'paper',
      base_sha: '1'.repeat(40),
      allowed_paths: ['src/'],
      summary: '复核',
      allow_push: false,
      allow_pr: false,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    },
  }
  const approval = await owner.post(path + '/approvals', body, task.version)
  const pending = await preview(beta)
  assert.equal(pending.tasks[0].title, '生成报告')
  assert.equal(pending.approvals[0].id, approval.id)
  await owner.post(
    path + '/approvals/' + approval.id + '/decide',
    { decision: 'approved' },
    approval.version,
  )
  await call('bind', { ...beta, impact_hash: pending.impact_hash }, 412)
  await bind(beta)
  assert.equal((await owner.get(path)).approvals[0].status, 'revoked')
  assert.equal((await owner.get(p)).code_policy, 'off')
  assert.equal((await owner.get(p)).code_repository, null)
})

test('An expired invitation and an independent write permission require a separate attribution check', async () => {
  await bind(alpha)
  const binding_id = (await status()).current.id
  const account_id = '8112'
  const sync = (action: string, body: object = {}, expected?: number) =>
    call('collaborators', { binding_id, account_id, action, ...body }, expected)
  gh.permission.delete('31/8112')
  assert.equal((await sync('grant')).status, 'pending')
  gh.permission.set('31/8112', { access: 'write' })
  const count = gh.revocations()
  const result = await sync('revoke')
  assert.equal(result.status, 'review')
  assert.equal(result.owned, false)
  assert.equal(gh.revocations(), count)
  const plan = await preview(beta)
  await call('bind', { ...beta, impact_hash: plan.impact_hash }, 409)
  const review_hash = plan.grants.find(
    (m: { account_id: string }) => m.account_id === account_id,
  ).review_hash
  gh.permission.set('31/8112', { access: 'pending', invitation: '557' })
  await sync('retain', { review_hash }, 412)
  gh.permission.set('31/8112', { access: 'write' })
  assert.equal((await sync('retain', { review_hash })).status, 'external')
  await sync('revoke', {}, 403)
  assert.equal(gh.revocations(), count)
  assert.equal(gh.permission.get('31/8112')?.access, 'write')
})

test('A named branch is retained only when verified against the replacement repository', async () => {
  await bind({ ...alpha, branch: 'main' })
  const checked: string[] = []
  const branch = gh.service.branch
  gh.service.branch = async (r, name) => {
    checked.push(r.id + '/' + name)
  }
  try {
    await bind({ ...beta, branch: 'main' })
    assert.deepEqual(checked, ['32/main', '32/main'])
    assert.equal((await owner.get(p)).default_branch, 'main')
    await bind(alpha)
    assert.equal((await owner.get(p)).default_branch, null)
  } finally {
    gh.service.branch = branch
  }
})

test('A lost invitation receipt is reconciled by numeric account and repository, never by name only', async () => {
  const binding_id = (await status()).current.id
  const account_id = '8112'
  const invite = gh.service.invite
  gh.permission.delete('31/8112')
  gh.service.invite = async (r, _name, key) => {
    gh.permission.set(r.id + '/' + key, { access: 'pending', invitation: '888' })
    throw Error('lost reply')
  }
  try {
    assert.equal(
      (await call('collaborators', { binding_id, account_id, action: 'grant' })).status,
      'failed',
    )
    const {
      operations: [op],
    } = await status()
    assert.equal(op.account_id, account_id)
    gh.first.id = '54'
    await call('review', { id: op.id, checked: true }, 403)
    gh.first.id = '31'
    assert.equal((await status()).operations.length, 1)
    const result = await call('review', { id: op.id, checked: true })
    assert.equal(result.evidence.invitation_id, '888')
    assert.equal(result.evidence.status, 'review')
    const plan = await preview(beta)
    await call('bind', { ...beta, impact_hash: plan.impact_hash }, 409)
    await call('collaborators', { binding_id, account_id, action: 'revoke' }, 403)
    gh.permission.delete('31/8112')
    assert.equal(
      (await call('collaborators', { binding_id, account_id, action: 'refresh' })).status,
      'revoked',
    )
  } finally {
    gh.first.id = '31'
    gh.service.invite = invite
  }
})

test('Archive requires resolution of lost receipts, project invitations and uncertain ownership', async () => {
  const prefix = 'ARC'
  const project = await owner.post('/projects', { name: '归档检查', prefix })
  const path = '/projects/' + project.id
  gh.access['8111'].projects.push(project.id)
  const state = () => owner.get(path + '/github')
  const post = async (route: string, body: object) =>
    owner.post(path + '/github/' + route, body, (await state()).settings_version)
  const plan = await post('preview', beta)
  await post('bind', { ...beta, impact_hash: plan.impact_hash })
  const { current } = await state()
  const invitation = await owner.post(path + '/invitations', { target_github_login: 'reader' })
  const sync = (action: string) =>
    post('collaborators', { action, account_id: '8113', binding_id: current.id })
  const archive = async (status?: number) =>
    owner.request('DELETE', path, { prefix }, (await state()).settings_version, undefined, status)
  await sync('grant')
  await owner.post('/invitations/' + invitation.id + '/revoke')
  await archive(409)
  const revoke = gh.service.revoke
  gh.service.revoke = async () => {
    throw Error('lost reply')
  }
  try {
    assert.equal((await sync('revoke')).status, 'failed')
    const {
      operations: [op],
    } = await state()
    assert.equal(op.invitation_id, '551')
    await archive(409)
    gh.permission.set('32/8113', { access: 'pending', invitation: '552' })
    assert.equal((await post('review', { id: op.id, checked: true })).evidence.status, 'review')
    await archive(409)
    gh.permission.delete('32/8113')
    assert.equal((await sync('refresh')).status, 'revoked')
    await archive()
  } finally {
    gh.service.revoke = revoke
  }
})

test('Migrating legacy grant records preserves identity but requires fresh attribution', async () => {
  const { current } = await status()
  await f.pool.query(
    `UPDATE repository_collaborators SET status='granted',owned=true,invitation_id=551,observed_access=NULL
    WHERE binding_id=$1 AND account_id=8112`,
    [current.id],
  )
  await f.pool.query(
    `INSERT INTO repository_operations(project_id,binding_id,actor_id,operation,target)
    VALUES($1,$2,$3,'revoke','reviewer')`,
    [id, current.id, owner.me.id],
  )
  gh.permission.set('31/8112', { access: 'write' })
  await migrate(f.pool)
  const {
    members,
    operations: [op],
  } = await status()
  const m = members.find((x: { account_id: string }) => x.account_id === '8112')
  assert.equal(m.status, 'review')
  assert.equal(m.owned, false)
  assert.equal(op.account_id, '8112')
  assert.equal(op.repo_id, '31')
  assert.equal(op.invitation_id, null)
  const evidence = await call('review', { id: op.id, checked: true })
  assert.equal(evidence.evidence.status, 'review')
  await call('collaborators', { binding_id: current.id, account_id: '8112', action: 'revoke' }, 403)
})
