import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './harness.ts'
import { currentMember, migrate, type Context } from '../apps/server/src/db.ts'
import { agentLabel, memberLabel } from '../apps/web/src/identity-labels.ts'
import type { Member } from '@linker/contracts'

test('first saves atomically create a single private notes project per account', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('writer', 101)
  const b = await f.login('reader', 102)
  const save = '/projects/quick-notes'
  await a.post(save, {}, undefined, 422)
  assert.deepEqual(await a.get('/projects'), [])
  const draft = { title: '复核', goal: '核对评测脚本' }
  const [x, y, z] = await Promise.all([
    a.post(save, draft, undefined, 200, 'save-x'),
    a.post(save, { ...draft, title: '排期' }),
    a.post(save, draft, undefined, 200, 'save-x'),
  ])
  assert.equal(x.project_id, y.project_id)
  assert.equal(x.id, z.id)
  assert.equal(x.stage, 'todo')
  const [p] = await a.get('/projects')
  assert.equal(p.name, '随手记')
  assert.equal(p.project_type, 'personal')
  const path = '/projects/' + p.id
  assert.equal((await a.get(path + '/tasks')).length, 2)
  await b.get(path, 404)
  assert.notEqual((await b.post(save, draft)).project_id, p.id)
  await a.post(path + '/invitations', { target_github_login: 'reader' }, undefined, 403)
  await assert.rejects(
    f.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'member')", [
      p.id,
      b.me.id,
    ]),
    { code: '23514' },
  )
  const personal = await a.post('/projects', { prefix: 'MINE', name: '草稿', project_type: 'personal' })
  assert.equal(personal.project_type, 'personal')
  assert.equal((await a.post(save, draft)).project_id, p.id)
  const group = await a.post('/projects', { prefix: 'GROUP', name: '多人' })
  assert.equal(group.project_type, 'collaborative')
  assert.equal((await a.post('/projects/' + group.id + '/tasks', draft)).project_id, group.id)
})

test('numeric invite survives rename, rejects reused login, requires explicit inviter verification', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('owner', 301)
  const b = await f.login('peer', 302)
  const project = await a.post('/projects', { prefix: 'LAB', name: '实验' })
  const base = '/projects/' + project.id + '/invitations'
  const invite = await a.post(base, { target_github_login: 'PEER' })
  assert.equal(invite.target_github_id, '302')
  const renamed = await f.login('renamed', 302)
  assert.equal(renamed.me.id, b.me.id)
  const other = await f.login('peer', 303)
  assert.deepEqual(await other.get('/me/invitations'), [])
  await other.post('/invitations/' + invite.token + '/accept', {}, undefined, 403)
  assert.equal((await renamed.get('/me/invitations'))[0].id, invite.id)
  await renamed.post('/invitations/' + invite.token + '/accept')
  const legacy = await a.post(base, { target_github_login: 'late' })
  assert.equal(legacy.target_github_id, null)
  const late = await f.login('late', 304)
  const path = '/invitations/' + legacy.token + '/accept'
  await late.post(path, {}, undefined, 403)
  await migrate(f.pool)
  assert.deepEqual(await late.get('/me/invitations'), [])
  const verify = base + '/' + legacy.id + '/verify'
  await renamed.get(verify, 403)
  const preview = await a.get(verify)
  assert.equal(preview.target_github_id, '304')
  await a.post(verify, { target_github_id: '303' }, undefined, 409)
  ;(f.context as Context).resolveGithubLogin = async () => '999'
  await a.post(verify, { target_github_id: '304' }, undefined, 409)
  ;(f.context as Context).resolveGithubLogin = async () => '304'
  await a.post(verify, { target_github_id: '304' })
  await late.post(path)
  assert.equal((await late.get('/projects'))[0].id, project.id)
})

test('roles and renames preserve membership, a fresh stay cannot update old signatures or reuse old writes', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('owner', 401)
  const b = await f.login('reviewer', 402)
  const project = await a.post('/projects', { prefix: 'REV', name: '评审' })
  const p = '/projects/' + project.id
  async function join(login: string) {
    const invitation = await a.post(p + '/invitations', { target_github_login: login })
    await b.post('/invitations/' + invitation.token + '/accept')
    return (await b.get(p)).membership_id
  }
  const first = await join('reviewer')
  const route = p + '/members/' + b.me.id
  const action = async (action: string) => {
    const info = await a.get(route + '/impact')
    await a.post(route + '/change', { action, impact: info.impact })
  }
  await action('admin')
  const actor = { user: b.me.id }
  assert.equal((await currentMember(f.pool, actor, project.id)).membership_id, first)
  await action('member')
  const task = await a.post(p + '/tasks', { title: '更新', goal: '讨论' })
  const url = p + '/tasks/' + task.id,
    messages = url + '/session/messages'
  const note = { message: '保留原署名' }
  await b.post(messages, note, undefined, 200, 'existing-note')
  const event = (await a.get(url)).events.at(-1)
  assert.equal(event.actor_label, 'reviewer · @reviewer')
  assert.equal(event.actor_membership_id, first)
  await f.login('reviewed', 402)
  assert.equal((await b.get(p)).membership_id, first)
  const members: Member[] = await a.get(p + '/members')
  assert.equal(memberLabel(members.find((m) => m.id === b.me.id)!), 'reviewed · @reviewed')
  await action('remove')
  const second = await join('reviewed')
  assert.notEqual(second, first)
  const history = await f.pool.query(
    'SELECT id,left_at FROM project_memberships WHERE user_id=$1 ORDER BY joined_at',
    [b.me.id],
  )
  assert.equal(history.rowCount, 2)
  assert(history.rows[0].left_at)
  assert.equal(history.rows[1].left_at, null)
  await b.request('DELETE', messages + '/' + event.id, undefined, 1, undefined, 404)
  await b.post(messages, note, undefined, 409, 'existing-note')
  await f.restart(false)
  assert.equal((await b.get(p)).membership_id, second)
  assert.equal((await b.get(url)).events.at(-1).actor_label, 'reviewer · @reviewer')
  await action('owner')
  assert.equal((await b.get(p)).membership_id, second)
  assert.equal((await a.get(p)).membership_id, project.membership_id)
})

test('logout revokes one browser by default, all on request, and leaves paired agents alone', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('browser', 501)
  const b = await f.login('browser', 501)
  const c = await f.login('browser', 501)
  const agent = await a.post('/me/agents', { name: '同名', kind: 'codex' })
  const device = crypto.randomUUID()
  await f.pool.query("UPDATE agents SET device_id=$1,device_token_hash='synthetic' WHERE id=$2", [
    device,
    agent.id,
  ])
  assert.notEqual(a.me.session_id, b.me.session_id)
  assert.equal(
    (
      await fetch(f.api + '/projects', {
        headers: { cookie: b.cookie, 'X-Linker-Session': a.me.session_id },
      })
    ).status,
    401,
  )
  await a.post('/auth/logout')
  await a.get('/me', 401)
  assert.equal((await b.get('/me')).id, b.me.id)
  await b.post('/auth/logout', { scope: 'all' })
  await b.get('/me', 401)
  await c.get('/me', 401)
  const fresh = await f.login('browser', 501)
  assert.equal((await fresh.get('/me/agents'))[0].paired, true)
})

test('homonyms keep distinct identity labels even with colliding short Agent IDs', () => {
  const one = { id: '12345678-a', name: '评估', owner_id: '1', github_login: 'peer' }
  const two = { ...one, id: '12345678-b' }
  const third = { ...one, id: '12345678-c', owner_id: '2', github_login: 'other' }
  const roster = [one, two, third]
  assert.equal(new Set(roster.map((a) => agentLabel(a, roster))).size, 3)
  assert.match(agentLabel(one, roster), /评估 · @peer · #12345678-a/)
  assert.equal(agentLabel(third, roster), '评估 · @other')
})
