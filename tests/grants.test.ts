import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { Inputs } from '../apps/connector/src/paths.ts'
import { safePath, permitted } from '@linker/contracts/disk'
import { fixture, type Fixture } from './harness.ts'
import { materials } from './files.ts'
import { grantChange } from './grants.ts'

const mount = { key: 'docs', alias: 'input', allow_download: false }
async function setup(f: Fixture) {
  const user = await f.login('owner', 749)
  const project = await user.post('/projects', { name: '资料', prefix: 'DOC' })
  const p = '/projects/' + project.id
  const { id: agent_id } = await user.post('/me/agents', { name: '审核', kind: 'codex' })
  const { code } = await user.post('/me/agents/' + agent_id + '/pair-code')
  const credentials = await pair(f.base.replace('http:', 'ws:'), code)
  const path = p + '/agents'
  const endpoint = path + '/' + agent_id
  const body = { agent_id, shared_dirs_json: [mount] }
  const current = () => user.get(endpoint + '/grant')
  const create = (title: string) =>
    user.post(p + '/tasks', { title, goal: 'review', assignee_agent_id: agent_id, dispatch: true })
  return { user, project, p, path, endpoint, body, current, credentials, create, agent_id }
}

test('same-name grants identify each agent, owner and alias without leaking device mapping keys', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const { user, p, path, body, agent_id } = await setup(f)
  const peer = await f.login('observer', 750)
  const inv = await user.post(p + '/invitations', { target_github_login: 'observer' })
  await peer.post('/invitations/' + inv.token + '/accept')
  await user.post(path, body)
  const expected = new Map<string, string>([[agent_id, 'owner']])
  for (const [member, login] of [
    [user, 'owner'],
    [peer, 'observer'],
  ] as const) {
    const { id } = await member.post('/me/agents', { name: '审核', kind: 'codex' })
    await member.post(path, { ...body, agent_id: id })
    expected.set(id, login)
  }
  for (const member of [user, peer]) {
    const { sources } = await member.get(p + '/files')
    const grants = sources.filter((s: { source_type: string }) => s.source_type === 'agent_dir')
    assert.equal(grants.length, 3)
    assert.equal(new Set(grants.map((s: { source_ref: string }) => s.source_ref)).size, 3)
    for (const g of grants) {
      assert(expected.has(g.agent_id))
      assert.equal(
        g.label,
        '审核 · @' + expected.get(g.agent_id) + ' · ' + g.agent_id.slice(0, 8) + ' / input',
      )
      assert(!JSON.stringify(g).includes(mount.key))
    }
  }
})

test('directory edits compare the saved version, separate downloads and bind confirmed impact to live work', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const { user, p, path, endpoint, body, current, create, agent_id, project } = await setup(f)
  const peer = await f.login('observer', 750)
  const inv = await user.post(p + '/invitations', { target_github_login: 'observer' })
  await peer.post('/invitations/' + inv.token + '/accept')
  await peer.get(endpoint + '/grant', 403)
  await peer.post(endpoint + '/directory-check', { mount, work_dir_alias: null }, undefined, 403)
  const initial = await current()
  assert.equal(initial.auth_version, 0)
  await user.post(path, { ...body, intent: 'join', grant_revision: initial.grant_revision })
  const first = await current()
  const task = await create('待处理')
  const details = () => user.get(p + '/tasks/' + task.id)
  const before = await details()
  const events = async () =>
    (
      await f.pool.query(
        "SELECT id FROM task_events WHERE project_id=$1 AND event_type='files.changed'",
        [project.id],
      )
    ).rowCount
  const count = await events()
  const edit = { ...body, intent: 'edit', grant_revision: first.grant_revision }
  await user.post(path, body, undefined, 412)
  await user.request('DELETE', endpoint, undefined, undefined, undefined, 412)
  const saved = await user.post(path, edit, first.auth_version)
  assert.equal(saved.change, 'unchanged')
  assert.equal(count, await events())
  const downloads = { ...edit, shared_dirs_json: [{ ...mount, allow_download: true }] }
  const changed = await user.post(path, downloads, first.auth_version)
  assert.equal(changed.change, 'downloads')
  const updated = await current()
  assert.equal(updated.auth_version, first.auth_version)
  assert.equal(updated.shared_dirs_json[0].share_id, first.shared_dirs_json[0].share_id)
  assert.notEqual(updated.grant_revision, first.grant_revision)
  await user.post(path, edit, first.auth_version, 412)
  assert.deepEqual(await details(), before)
  const replace = {
    ...edit,
    grant_revision: updated.grant_revision,
    shared_dirs_json: [{ ...mount, key: 'new' }],
  }
  const review = () => user.post(path + '/preview', replace, updated.auth_version)
  const impact = await review()
  assert.deepEqual(
    impact.tasks.map((item: { id: string }) => item.id),
    [task.id],
  )
  assert.equal(impact.attempts.length, 1)
  await user.post(path, replace, updated.auth_version, 412)
  await create('新增任务')
  await user.post(path, { ...replace, impact_hash: impact.impact_hash }, updated.auth_version, 412)
  assert.deepEqual(await details(), before)
  const fresh = await review()
  assert.equal(fresh.tasks.length, 2)
  await user.post(path, { ...replace, impact_hash: fresh.impact_hash }, updated.auth_version)
  assert.equal((await details()).stage, 'todo')
  const renewed = await current()
  assert.notEqual(renewed.shared_dirs_json[0].share_id, first.shared_dirs_json[0].share_id)
  await grantChange(user, p, { agent_id }, true)
  const disabled = await current()
  assert.equal(disabled.enabled, false)
  assert.deepEqual(disabled.shared_dirs_json, [])
  await user.post(path, { ...replace, impact_hash: fresh.impact_hash }, updated.auth_version, 412)
  await user.post(path, body, undefined, 412)
  await user.post(path, { ...edit, grant_revision: disabled.grant_revision }, disabled.auth_version, 412)
  assert.deepEqual(await current(), disabled)
  await user.post(
    path,
    { ...body, intent: 'reauthorize', grant_revision: disabled.grant_revision },
    disabled.auth_version,
  )
  assert((await current()).enabled)
})

test('directory checks and actual reads resolve only the requested mapping; errors expose the authorized alias', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const { user, p, path, endpoint, agent_id, credentials, create } = await setup(f)
  const root = join(f.root, 'docs')
  mkdirSync(root)
  writeFileSync(join(root, 'fresh.txt'), 'reviewed')
  writeFileSync(join(root, 'key.PEM'), 'not shared')
  symlinkSync(root, join(f.root, 'link'))
  const dirs = { docs: root, bad: join(f.root, 'missing'), link: join(f.root, 'link'), folder: 'docs' }
  const bad = { ...mount, alias: 'other', key: 'bad' }
  const grant = { agent_id, work_dir_alias: 'missingBase', shared_dirs_json: [mount, bad] }
  const inputs = new Inputs(grant, dirs)
  assert.deepEqual(inputs.read('input', '.'), ['fresh.txt'])
  assert.throws(() => inputs.read('other', 'fresh.txt'), { statusCode: 403 })
  assert.throws(() => inputs.read('input', 'key.PEM'), { statusCode: 403 })
  assert.throws(() => inputs.read('missingBase', 'fresh.txt'), { statusCode: 403 })
  const probe = async (key: string) =>
    (
      await user.post(endpoint + '/directory-check', {
        mount: { ...mount, key },
        work_dir_alias: 'missingBase',
      })
    ).status
  assert.equal(await probe('docs'), 'unverified')
  await user.post(path, grant)
  const inbox = new Inbox(join(f.root, 'device'))
  const client = new Connector(inbox, credentials, {
    kind: 'codex',
    slots: 1,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs,
  })
  client.connect()
  try {
    for (let i = 0; i < 80 && (await probe('docs')) !== 'available'; i++) await wait(100)
    assert.equal(await probe('docs'), 'available')
    assert.equal(await probe('bad'), 'missing')
    assert.equal(await probe('folder'), 'missing')
    assert.equal(await probe('link'), 'unreadable')
    const ref = (await user.get(p + '/files')).sources.find((s: { label: string }) =>
      s.label.endsWith('/ input'),
    )
    assert.equal(ref.label, '审核 · @owner · ' + agent_id.slice(0, 8) + ' / input')
    const q = (file_path: string) =>
      '?' + new URLSearchParams({ source_type: 'agent_dir', source_ref: ref.source_ref, file_path })
    assert.equal((await user.get(p + '/files' + q(''))).entries.length, 1)
    assert.equal((await user.get(p + '/files/content' + q('fresh.txt'))).content, 'reviewed')
    await user.get(p + '/files/content' + q('key.PEM'), 403)
    await user.request('PATCH', p, { allow_file_download: true })
    const download = p + '/files/download' + q('fresh.txt')
    await user.get(download, 403)
    await grantChange(user, p, { ...grant, shared_dirs_json: [{ ...mount, allow_download: true }, bad] })
    const bytes = await fetch(f.api + download, { headers: { cookie: user.cookie } })
    assert.equal(await bytes.text(), 'reviewed')
    await grantChange(user, p, grant)
    await user.get(download, 403)
    const finish = async (stage: string) => {
      const task = await create('inspect_alias')
      for (let i = 0; i < 90; i++) {
        const detail = await user.get(p + '/tasks/' + task.id)
        if (detail.stage === stage) return detail
        await wait(100)
      }
      assert.fail('fixture task did not reach ' + stage)
    }
    assert.equal((await finish('in_review')).deliveries[0].summary, 'reviewed')
    await grantChange(user, p, { ...grant, shared_dirs_json: [{ ...mount, key: 'bad' }] })
    const failed = await finish('todo')
    assert.equal(failed.events.at(-1).payload_json.directory_alias, 'input')
    assert(!JSON.stringify(failed).includes(f.root))
  } finally {
    client.disconnect()
    inbox.close()
  }
})

test('private names stay out of Git history, server previews and historical delivery ordinals', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const { user, p, project } = await setup(f)
  const files = materials(f, project.id)
  const names = ['.env.local', 'private.P12', 'token.key', 'id_ed25519', 'cert.pem']
  for (const name of names) {
    assert(!safePath(name, true))
    assert(!safePath('notes/' + name))
    assert(!permitted({ source_type: 'delivery', file_path: 'DOC-1/r1/1-' + name }))
    files.write(name, 'secret')
    writeFileSync(join(files.server, name), 'secret')
  }
  files.write('.gitignore', 'build')
  files.commit('snapshot')
  await user.request(
    'PATCH',
    p,
    {
      git_source: 'lab',
      server_dirs_json: ['资料'],
      allow_file_download: true,
    },
    (await user.get(p)).settings_version,
  )
  assert.deepEqual((await user.get(p + '/git/graph')).commits[0].changed_files, ['.gitignore'])
  for (const [source_type, source_ref] of [
    ['github', 'lab'],
    ['server_dir', '资料'],
  ]) {
    const q = (file_path: string) => '?' + new URLSearchParams({ source_type, source_ref, file_path })
    const { entries } = await user.get(p + '/files' + q(''))
    assert(!entries.some((e: { name: string }) => names.includes(e.name)))
    for (const name of names) {
      await user.get(p + '/files/content' + q(name), 403)
      await user.get(p + '/files/download' + q(name), 403)
    }
  }
  const task = await user.post(p + '/tasks', {
    assignee_user_id: user.me.id,
    title: '附件',
    goal: '旧版',
    dispatch: true,
  })
  const route = p + '/tasks/' + task.id
  const bad = { name: 'id_rsa', content_base64: Buffer.from('private').toString('base64') }
  await user.post(
    route + '/deliveries',
    { generation: 1, summary: 'test', files: [bad] },
    task.version,
    403,
  )
  const {
    rows: [attempt],
  } = await f.pool.query('SELECT id FROM attempts WHERE task_id=$1', [task.id])
  const { snapshot } = await import('../apps/server/src/evidence.ts')
  const manifest = await snapshot(
    f.evidenceDir,
    [bad, { name: 'normal.md', content_base64: Buffer.from('ok').toString('base64') }],
    attempt.id,
  )
  await f.pool.query(
    'INSERT INTO deliveries(task_id,round,attempt_id,summary,evidence_manifest_json) VALUES($1,1,$2,$3,$4)',
    [task.id, attempt.id, '历史附件', JSON.stringify(manifest)],
  )
  const legacy = (name: string) =>
    '?' +
    new URLSearchParams({
      source_type: 'delivery',
      source_ref: 'deliveries',
      file_path: 'DOC-' + task.seq_no + '/r1' + name,
    })
  assert.deepEqual(
    (await user.get(p + '/files' + legacy(''))).entries.map((e: { name: string }) => e.name),
    ['2-normal.md'],
  )
  assert.equal((await user.get(p + '/files/content' + legacy('/2-normal.md'))).content, 'ok')
  assert.equal((await user.get(route)).deliveries[0].evidence_manifest_json.length, 1)
  await user.get(route + '/deliveries/1/evidence/' + manifest[0].sha256, 403)
  await user.get(p + '/files/content' + legacy('/1-id_rsa'), 403)
})

test('Server declarations verify only an owned share, expire and never change assignment or file access', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const { user, p, path, body, agent_id, credentials, endpoint, project } = await setup(f)
  await user.post(path, body)
  const peer = await f.login('server-reviewer', 791)
  const invitation = await user.post(p + '/invitations', { target_github_login: peer.me.github_login })
  await peer.post('/invitations/' + invitation.token + '/accept')
  const url = endpoint + '/server-scopes'
  const state = () => user.get(url)
  const scopes = async () => (await peer.get(path))[0].server_scopes
  const initial = await state()
  assert.equal(initial.options[0].alias, 'input')
  assert(!JSON.stringify(initial).includes('docs'))
  const share_id = initial.options[0].share_id
  const declare = { share_id, revision: initial.revision, action: 'declare' }
  await peer.get(url, 403)
  await peer.post(url, declare, undefined, 403)
  await user.post(url, { ...declare, host: 'test.invalid', port: 22 }, undefined, 422)
  await user.post(url, { ...declare, share_id: crypto.randomUUID() }, undefined, 403)
  await user.post(url, declare)
  await user.post(url, declare, undefined, 412)
  const verify = async () =>
    user.post(url, { action: 'verify', share_id, revision: (await state()).revision })
  assert.equal((await verify()).status, 'unverified')
  const root = join(f.root, 'server-share')
  mkdirSync(root)
  const inbox = new Inbox(join(f.root, 'device'))
  const connector = new Connector(inbox, credentials, {
    kind: 'codex',
    slots: 1,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs: { docs: root },
  })
  try {
    connector.connect()
    for (let i = 0; i < 80 && (await user.get(path))[0].status !== 'online'; i++) await wait(100)
    assert.equal((await verify()).status, 'available')
    const [scope] = await scopes()
    assert.equal(scope.status, 'available')
    assert.equal(scope.allow_download, false)
    assert(!JSON.stringify(scope).includes(f.root))
    assert.equal(
      (await f.pool.query('SELECT count(*)::int n FROM tasks WHERE project_id=$1', [project.id])).rows[0]
        .n,
      0,
    )
    await f.pool.query(
      "UPDATE agent_server_scopes SET checked_at=now()-interval '11 minutes' WHERE project_id=$1",
      [project.id],
    )
    assert.equal((await scopes())[0].status, 'unverified')
    await user.post(url, { action: 'remove', share_id, revision: (await state()).revision })
    assert.equal(await scopes(), undefined)
    await user.post(url, { ...declare, revision: (await state()).revision })
    await grantChange(user, p, { agent_id, shared_dirs_json: [{ ...mount, key: 'another' }] })
    assert.equal(await scopes(), undefined)
    await user.post(
      url,
      { action: 'verify', share_id, revision: (await state()).revision },
      undefined,
      403,
    )
  } finally {
    connector.disconnect()
    inbox.close()
  }
})
