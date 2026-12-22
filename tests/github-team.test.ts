import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { GitHubStatus } from '@linker/contracts'
import { fixture, type Session } from './harness.ts'
import { githubFixture } from './github-service.ts'
import { fileQuery } from '../apps/web/src/file-links.ts'

async function setup(t: TestContext) {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('maintainer', 8111)
  const b = await f.login('reviewer', 8112)
  const { id } = await a.post('/projects', { name: '联动核对', prefix: 'HUB' })
  const gh = githubFixture(f, id)
  const path = '/projects/' + id
  const root = path + '/github'
  const state = async (): Promise<GitHubStatus> => a.get(root)
  const bind = async (repository = gh.first.full_name, p = path) => {
    const version = (await a.get(p + '/github')).settings_version
    const body = { action: 'connect', repository }
    const { impact_hash } = await a.post(p + '/github/preview', body, version)
    await a.post(p + '/github/bind', { ...body, impact_hash }, version)
  }
  await bind()
  const { current, settings_version } = await state()
  const account_id = '8112'
  const github = { binding_id: current!.id, settings_version, account_id }
  const grant = { target_github_login: b.me.github_login, github }
  const revoke = { ...github, invitation_id: '551' }
  const invite = (key?: string) => a.post(path + '/invitations', grant, undefined, undefined, key)
  const action = (kind: string, extra: object = {}, status?: number) =>
    a.post(
      root + '/collaborators',
      { binding_id: current!.id, account_id, action: kind, ...extra },
      settings_version,
      status,
    )
  const remove = async (sync = true) => {
    const url = path + '/members/' + b.me.id
    const { impact } = await a.get(url + '/impact')
    return a.post(url + '/change', { action: 'remove', impact, github: sync ? revoke : undefined })
  }
  const read = (user: Session, status?: number) =>
    user.get(
      path + '/files/content?source_type=github&source_ref=maintainer%2Falpha&file_path=README.md',
      status,
    )
  return { a, b, gh, f, grant, path, root, state, bind, invite, revoke, action, remove, read }
}

for (const githubFirst of [true, false])
  test(
    'Team invite verifies numeric identity, separate acceptance and revocation, GitHub first=' +
      githubFirst,
    async (t) => {
      const { a, b, gh, grant, path, state, invite, action, remove, read } = await setup(t)
      const identity = await a.get(path + '/invitations/target?target_github_login=reviewer')
      assert.equal(identity.target_github_id, '8112')
      await a.post(
        path + '/invitations',
        { ...grant, github: { ...grant.github, account_id: '8113' } },
        undefined,
        412,
      )
      const key = crypto.randomUUID()
      const [one, two] = await Promise.all([invite(key), invite(key)])
      assert.deepEqual(one, two)
      assert.equal(one.github.status, 'pending')
      assert.equal((await invite()).id, one.id)
      assert.equal(gh.permission.size, 1)
      const accept = () => b.post('/invitations/' + one.token + '/accept')
      const remote = () => gh.permission.set('31/8112', { access: 'write', invitation: '551' })
      if (githubFirst) {
        remote()
        assert.equal((await action('refresh')).status, 'granted')
        await read(b, 404)
        await accept()
      } else {
        await accept()
        await read(b, 403)
        remote()
      }
      await read(b)
      await b.get(path + '/invitations/target?target_github_login=someone', 403)
      assert.equal((await state()).members.find((m) => m.user_id === b.me.id)?.site, 'member')
      assert.equal((await remove()).github.status, 'revoked')
      assert.equal(gh.revocations(), 1)
      await read(b, 404)
      await invite(key)
      assert.equal(gh.permission.size, 0)
    },
  )

test('An independent grant is kept, and an unrecognized invitation requires a human decision', async (t) => {
  const { a, b, gh, invite, state, action, remove } = await setup(t)
  gh.permission.set('31/8112', { access: 'pending', invitation: '912' })
  const one = await invite()
  assert.equal(one.github.status, 'review')
  await action('revoke', {}, 403)
  const review_hash = (await state()).members.find((m) => m.account_id === '8112')!.review_hash
  assert.equal((await action('retain', { review_hash })).status, 'external')
  assert.equal((await action('refresh')).status, 'external')
  await a.post('/invitations/' + one.id + '/revoke')
  gh.permission.set('31/8112', { access: 'write' })
  const next = await invite()
  assert.equal(next.github.status, 'external')
  await b.post('/invitations/' + next.token + '/accept')
  await remove(false)
  assert.equal(gh.permission.get('31/8112')?.access, 'write')
  assert.equal(gh.revocations(), 0)
})

test('An interrupted invitation leaves the site invitation usable, review before retry. Revocation only reports verified results', async (t) => {
  const { a, gh, invite, revoke, root, state, action } = await setup(t)
  gh.fail(true)
  const one = await invite()
  assert.equal(one.github.status, 'failed')
  const [op] = (await state()).operations
  assert.equal(op.operation, 'invite')
  await action('grant', {}, 409)
  gh.fail(false)
  await a.post(root + '/review', { id: op.id, checked: true }, revoke.settings_version)
  assert.equal((await action('grant')).status, 'pending')
  const real = gh.service.revoke
  gh.service.revoke = async () => {}
  const result = await a.post('/invitations/' + one.id + '/revoke', { github: revoke })
  assert.equal(result.status, 'revoked')
  assert.equal(result.github.status, 'failed')
  assert.equal(gh.permission.size, 1)
  gh.service.revoke = real
  assert.equal((await action('revoke')).status, 'revoked')
  assert.equal(gh.revocations(), 1)
})

test('Shared access and a write grant with no matching receipt are never deleted by team removal', async (t) => {
  const { a, b, gh, invite, remove, bind, action } = await setup(t)
  const one = await invite()
  await b.post('/invitations/' + one.token + '/accept')
  const other = await a.post('/projects', { name: '共享项目', prefix: 'TWO' })
  gh.access['8111'].projects.push(other.id)
  const path = '/projects/' + other.id
  await bind(gh.first.full_name, path)
  await a.post(path + '/invitations', { target_github_login: 'reviewer' })
  const result = await remove()
  assert.equal(result.github.status, 'review')
  assert.match(result.github.last_error, /其他项目/)
  gh.permission.set('31/8112', { access: 'write' })
  assert.equal((await action('refresh')).status, 'review')
  await action('revoke', {}, 403)
  assert.equal(gh.revocations(), 0)
})

test('Historical reader pins the original repository ID, generation, commit, membership and digest. Rebinding never merges annotations', async (t) => {
  const { a, b, f, gh, path, root, bind, read } = await setup(t)
  const inv = await a.post(path + '/invitations', { target_github_login: b.me.github_login })
  await b.post('/invitations/' + inv.token + '/accept')
  const old = await read(a)
  const comment = await a.post(path + '/comments', {
    source_type: 'github',
    source_ref: old.source_ref,
    binding_id: old.binding_id,
    file_path: old.file_path,
    commit_sha: old.commit_sha,
    body: '核对旧批注',
  })
  const history = root + '/history'
  assert.deepEqual(await a.get(history), [])
  await bind(gh.second.full_name)
  const [row] = await a.get(history)
  assert.deepEqual(
    [row.repo_id, row.generation, row.binding_id, row.comments],
    ['31', 1, old.binding_id, 1],
  )
  const detail = history + '/' + row.binding_id
  const original = detail + '/' + comment.id
  assert.deepEqual(await a.get(history + '?comment=' + crypto.randomUUID()), [])
  assert.deepEqual(await a.get(history + '?comment=' + comment.id), [row])
  assert.equal((await a.get(detail)).rows[0].commit_sha, old.commit_sha)
  assert.equal((await a.get(detail)).rows[0].body, '核对旧批注')
  gh.permission.set('32/8112', { access: 'write' })
  assert.deepEqual(await b.get(history), [])
  assert.deepEqual(await b.get(history + '?comment=' + comment.id), [])
  await b.get(detail, 403)
  await b.get(original, 403)
  gh.permission.set('31/8112', { access: 'read' })
  const preview = await b.get(original)
  assert.equal(preview.content, old.content)
  assert.equal(preview.allow_download, false)
  assert.equal(preview.allow_html_scripts, false)
  assert.equal(preview.content_sha256, old.content_sha256)
  await bind()
  const current = await read(a)
  assert.notEqual(current.binding_id, row.binding_id)
  assert.deepEqual(await a.get(path + '/comments?' + fileQuery(current)), [])
  await a.get(path + '/files/content?' + fileQuery(old), 403)
  assert.equal((await a.get(original)).content, old.content)
  gh.permission.delete('31/8112')
  await b.get(original, 403)
  gh.first.id = '45'
  assert.deepEqual(await a.get(history), [])
  await a.get(original, 403)
  gh.first.id = '31'
  await f.pool.query("UPDATE file_comments SET content_sha256=repeat('8',64) WHERE id=$1", [comment.id])
  await a.get(original, 409)
})

test('Team synchronization never grants access to a public or organization repository or a replacement binding', async (t) => {
  const { a, gh, path, grant, root, state, bind } = await setup(t)
  for (const [personal, priv] of [
    [false, true],
    [true, false],
  ]) {
    Object.assign(gh.first, { personal, private: priv })
    assert.equal((await state()).can_sync, false)
    const inv = await a.post(path + '/invitations', grant)
    assert.equal(inv.github.status, 'failed')
    assert.equal(gh.permission.size, 0)
    await a.post('/invitations/' + inv.id + '/revoke')
  }
  Object.assign(gh.first, { personal: true, private: true })
  await bind(gh.second.full_name)
  await a.post(path + '/invitations', grant, undefined, 412)
  assert.equal(gh.permission.size, 0)
  assert.deepEqual((await a.get(root)).operations, [])
})

test('Losing GitHub access during render and rejoining the project both invalidate the original reader', async (t) => {
  const { a, b, gh, bind, path, root, read, remove } = await setup(t)
  const join = async () => {
    const inv = await a.post(path + '/invitations', { target_github_login: b.me.github_login })
    await b.post('/invitations/' + inv.token + '/accept')
  }
  await join()
  const old = await read(a)
  const note = await a.post(path + '/comments', {
    source_type: 'github',
    source_ref: old.source_ref,
    file_path: old.file_path,
    body: '仅验证旧绑定的读取权限',
  })
  await bind(gh.second.full_name)
  const url = root + '/history/' + old.binding_id + '/' + note.id
  gh.permission.set('31/8112', { access: 'read' })
  const git = gh.service.localGitDir!
  gh.service.localGitDir = (r) => {
    gh.permission.delete('31/8112')
    return git(r)
  }
  await b.get(url, 403)
  gh.service.localGitDir = git
  gh.permission.set('31/8112', { access: 'read' })
  await b.get(url)
  await remove(false)
  await b.get(url, 404)
  await join()
  assert.deepEqual(await b.get(root + '/history'), [])
  await b.get(url, 404)
})
