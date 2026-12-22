import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './harness.ts'
import { materials } from './files.ts'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileQuery } from '../apps/web/src/file-links.ts'
import type { Source } from '@linker/contracts'

test('space uploads and chat references use canonical UUIDs, including legacy message reads', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('author', 6450)
  const project = await a.post('/projects', { name: '附件标识', prefix: 'REF' })
  const p = '/projects/' + project.id
  const space = (await a.get(p + '/files')).sources.find((s: Source) => s.scope === 'project').source_ref
  const upper = space.toUpperCase()
  const file = await a.post(p + '/space-files', {
    mode: 'upload',
    space_id: upper,
    file_path: 'MixedCase.txt',
    audience: 'project',
    content_base64: 'YQ==',
  })
  assert.equal(file.source_ref, space)
  assert.equal(file.binding_id, space)
  const expected = {
    source_type: 'space',
    source_ref: space,
    binding_id: space,
    file_id: file.id,
    content_sha256: file.content_sha256,
    file_path: file.file_path,
    size: 1,
  }
  const old = { ...expected, source_ref: upper, binding_id: upper, file_id: file.id.toUpperCase() }
  const publish = (extra: object, status = 200) =>
    a.post(
      p + '/room/messages',
      { body: '核对版本', attachments: [{ ...old, ...extra }] },
      undefined,
      status,
    )
  await publish({ binding_id: crypto.randomUUID() }, 403)
  await publish({ commit_sha: 'a'.repeat(40) }, 403)
  await publish({ label: '不可公开' }, 422)
  const msg = await publish({ size: 200, commit_sha: null })
  await publish({ binding_id: space })
  const raw = (await f.pool.query('SELECT attachments FROM chat_messages WHERE id=$1', [msg.id])).rows[0]
  assert.deepEqual(raw.attachments, [expected])
  // Old rows may have noncanonical identifiers and no trustworthy size.
  await f.pool.query('UPDATE chat_messages SET attachments=$2 WHERE id=$1', [
    msg.id,
    JSON.stringify([{ ...old, size: 200, label: '不可公开' }]),
  ])
  const { messages, space_labels } = await a.get(p + '/room')
  assert.deepEqual(space_labels, { [space]: '项目共享' })
  assert.equal(messages.length, 2)
  for (const message of messages) assert.deepEqual(message.attachments, [expected])
  const open = await fetch(f.base + '/api/v1' + p + '/room/messages/' + msg.id + '/attachments/0/open', {
    headers: { cookie: a.cookie },
    redirect: 'manual',
  })
  assert.equal(open.status, 302)
  const redirect = new URLSearchParams(open.headers.get('location')!.split('/files/')[1])
  assert.equal(redirect.get('source_ref'), space)
  assert.equal(redirect.get('binding_id'), space)
  assert.equal(redirect.get('file_path'), 'MixedCase.txt')
  assert(!redirect.has('label'))
  assert.deepEqual((await a.get(p + '/room/summary')).sources[0].files, [
    { file_path: file.file_path, content_sha256: file.content_sha256 },
  ])
  const task = await a.post(p + '/tasks', { title: '复核', goal: '转存群资料', dispatch: true })
  await a.post(
    p + '/tasks/' + task.id + '/deliveries',
    { summary: '已核对', generation: task.generation, attachments: [{ ...old, message_id: msg.id }] },
    task.version,
  )
  await a.request('DELETE', p + '/space-files/' + file.id.toUpperCase(), {
    membership_id: (await a.get(p)).membership_id.toUpperCase(),
    content_sha256: file.content_sha256,
  })
  for (const message of (await a.get(p + '/room')).messages) {
    assert.deepEqual(message.attachments, [])
    assert.equal(message.unavailable_attachments, 1)
  }
  assert.deepEqual((await a.get(p + '/room')).space_labels, {})
})

test('withdrawal releases capacity, stops work and invalidates old message, decision, read and delivery references', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('lead', 6512),
    b = await f.login('maker', 6541)
  const project = await a.post('/projects', { name: '附件项目', prefix: 'STORE' })
  const p = '/projects/' + project.id,
    room = p + '/room'
  const invite = await a.post(p + '/invitations', { target_github_login: b.me.github_login })
  await b.post('/invitations/' + invite.token + '/accept')
  const member = (await b.get(p)).membership_id
  const spaces = (await b.get(p + '/files')).sources as Source[]
  const own = spaces.find((s) => s.scope === 'private')!,
    team = spaces.find((s) => s.scope === 'project')!
  const upload = {
    mode: 'upload',
    file_path: 'result.txt',
    space_id: own.source_ref,
    audience: 'me',
    content_base64: 'YQ==',
  }
  const priv = await b.post(p + '/space-files', upload)
  const reference = (x: typeof priv) => ({
    source_type: 'space' as const,
    source_ref: x.source_ref,
    binding_id: x.source_ref,
    file_path: x.file_path,
    content_sha256: x.content_sha256,
  })
  const ref = reference(priv)
  await b.post(room + '/messages', { body: '私稿不可直接引用', attachments: [ref] }, undefined, 403)
  const note = await b.post(p + '/comments', { ...ref, body: '只复制这条' })
  await b.post(p + '/comments', { ...ref, body: '不要复制' })
  assert.deepEqual((await a.get(p + '/space-files')).items, [])
  await a.request(
    'DELETE',
    p + '/space-files/' + priv.id,
    { membership_id: (await a.get(p)).membership_id, content_sha256: priv.content_sha256 },
    undefined,
    undefined,
    404,
  )
  const copy = {
    mode: 'copy',
    source: ref,
    content_sha256: ref.content_sha256,
    space_id: team.source_ref,
    file_path: 'shared.txt',
    audience: 'project',
    comments: [{ id: note.id, version: note.version }],
  }
  const saved = await b.post(p + '/space-files', copy)
  const shared = reference(saved)
  const comments = await a.get(p + '/comments?' + fileQuery(shared))
  assert.equal(comments.length, 1)
  assert.equal(comments[0].body, '只复制这条')
  const posted = await b.post(room + '/messages', { body: '群内引用', attachments: [shared] })
  const [attachment] = (await a.get(room)).messages[0].attachments
  assert.equal(attachment.file_id, saved.id)
  assert.equal(attachment.size, 1)
  const decision = await b.post(p + '/decisions', {
    message_id: posted.id,
    version: 1,
    body: '这份附件为准',
  })
  await a.post(p + '/decisions/' + decision.id + '/confirm')
  const agent = await b.post('/me/agents', { name: '核对', kind: 'codex' })
  await b.post(p + '/agents', { agent_id: agent.id })
  const device = crypto.randomUUID()
  await f.pool.query(
    `INSERT INTO answer_runs(origin,project_id,room_id,message_id,agent_id,device_id,requester_membership_id,owner_membership_id,
    auth_version,access_revision,cutoff,question,context)
    VALUES ('file',$1,$2,$2,$3,$4,$5,$5,1,$5,1,'待回答','原文')`,
    [project.id, comments[0].id, agent.id, device, member],
  )
  const usage = async () => (await b.get(p + '/my-workspace')).capacity
  assert.equal((await usage()).used, 2)
  await b.request('DELETE', p + '/space-files/' + saved.id, {
    membership_id: member,
    content_sha256: saved.content_sha256,
  })
  assert.equal((await usage()).used, 1)
  const fresh = (await a.get(room)).messages[0]
  assert.equal(fresh.attachments.length, 0)
  assert.equal(fresh.unavailable_attachments, 1)
  assert(!JSON.stringify(fresh).includes('shared.txt'))
  assert.deepEqual((await a.get(p + '/room/summary')).decisions, [])
  assert.deepEqual(await a.get(p + '/file-threads?scope=project'), [])
  assert.deepEqual(await a.get(p + '/members/' + member + '/shared-files'), [])
  await a.get(p + '/files/content?' + fileQuery(shared), 404)
  await b.post(room + '/messages', { body: '不可重发', attachments: [shared] }, undefined, 403)
  assert((await b.post(p + '/space-files', copy)).conflict)
  const [run] = (
    await f.pool.query(
      "SELECT status,question,context,stop_requested_at FROM answer_runs WHERE origin='file'",
    )
  ).rows
  assert.equal(run.status, 'stopped')
  assert.equal(run.context, '')
  assert.equal(run.question, '')
  assert(run.stop_requested_at)
  const task = await a.post(p + '/tasks', { title: '转存', goal: '不可使用撤回原件', dispatch: true })
  await a.post(
    p + '/tasks/' + task.id + '/deliveries',
    {
      summary: '附件无效',
      generation: task.generation,
      attachments: [{ message_id: posted.id, ...shared }],
    },
    task.version,
    404,
  )
})

test('directory version stays in place, protected links recheck current access, listing consumes metadata only', async (t) => {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('lead', 6734)
  const project = await a.post('/projects', { name: '留存', prefix: 'LARGE' })
  const p = '/projects/' + project.id
  const dir = materials(f, project.id)
  const file_path = 'dataset.txt'
  writeFileSync(join(dir.server, file_path), 'dataset\n')
  await a.request('PATCH', p, { server_dirs_json: ['资料'] })
  const src = (await a.get(p + '/files')).sources.find((s: Source) => s.source_type === 'server_dir')
  const preview = await a.get(p + '/files/content?' + fileQuery({ ...src, file_path }))
  const ref = {
    source_type: src.source_type,
    source_ref: src.source_ref,
    binding_id: src.binding_id,
    file_path,
    content_sha256: preview.content_sha256,
  }
  const msg = await a.post(p + '/room/messages', { body: '只发版本', attachments: [ref] })
  const open = p + '/room/messages/' + msg.id + '/attachments/0/open'
  const retrieve = () =>
    fetch(f.base + '/api/v1' + open, { headers: { cookie: a.cookie }, redirect: 'manual' })
  assert.equal((await retrieve()).status, 302)
  const chat = await a.get(p + '/room')
  assert.deepEqual(chat.messages[0].protected_attachments, [0])
  assert(!JSON.stringify(chat).includes(file_path))
  assert.equal((await a.get(p + '/my-workspace')).capacity.used, 0)
  const mirror = join(f.context.mirrorDir, project.id)
  mkdirSync(mirror, { recursive: true })
  writeFileSync(join(mirror, 'metadata'), 'dataset')
  assert.equal((await a.get(p + '/space-files')).cache, 7)
  writeFileSync(join(dir.server, file_path), 'changed')
  assert.equal((await retrieve()).status, 409)
  await a.request('PATCH', p, { server_dirs_json: [] })
  assert.equal((await retrieve()).status, 403)
  assert.equal((await a.get(p + '/room')).messages[0].unavailable_attachments, 1)
  // No current repository identity can be verified from a legacy allowlist.
  // Bind to our local fixture too, so even a regression never goes online.
  const legacy = 'lab/old'
  f.fileSources[project.id].github.push(legacy)
  f.fileSources[project.id].git[legacy] = dir.gitDir
  const version = (await a.get(p + '/files')).settings.settings_version
  await a.request('PATCH', p, { repo_full_name: legacy }, version)
  const cached = await a.get(
    p + '/files/content?source_type=github&source_ref=lab%2Fold&file_path=README.md',
  )
  const { source_type, source_ref, binding_id, commit_sha, content_sha256 } = cached
  await a.post(
    p + '/room/messages',
    {
      body: '旧镜像不能代替授权',
      attachments: [
        { source_type, source_ref, binding_id, commit_sha, content_sha256, file_path: 'README.md' },
      ],
    },
    undefined,
    403,
  )
})

test('private repository needs the whole current audience to read and checks each open without querying GitHub for the transcript', async (t) => {
  const { githubFixture } = await import('./github-service.ts')
  const f = await fixture(false, true)
  t.after(() => f.close())
  const a = await f.login('maintainer', 8111),
    peer = await f.login('reviewer', 8112)
  const project = await a.post('/projects', { name: '仓库', prefix: 'GIT' })
  const gh = githubFixture(f, project.id),
    p = '/projects/' + project.id
  const connect = { action: 'connect', repository: 'maintainer/alpha' }
  const plan = await a.post(p + '/github/preview', connect, 1)
  await a.post(p + '/github/bind', { ...connect, impact_hash: plan.impact_hash }, 1)
  const invite = await a.post(p + '/invitations', { target_github_login: peer.me.github_login })
  await peer.post('/invitations/' + invite.token + '/accept')
  const { source_type, source_ref, file_path, commit_sha, binding_id, content_sha256 } = await a.get(
    p + '/files/content?source_type=github&source_ref=maintainer%2Falpha&file_path=README.md',
  )
  const body = {
    body: '引用仓库',
    attachments: [{ source_type, source_ref, file_path, commit_sha, binding_id, content_sha256 }],
  }
  await a.post(p + '/room/messages', body, undefined, 403)
  assert.deepEqual((await a.get(p + '/room')).messages, [])
  gh.permission.set('31/8112', { access: 'read' })
  const msg = await a.post(p + '/room/messages', body)
  const open = () =>
    fetch(f.base + '/api/v1' + p + '/room/messages/' + msg.id + '/attachments/0/open', {
      headers: { cookie: peer.cookie },
      redirect: 'manual',
    })
  assert.equal((await open()).status, 302)
  const original = gh.service.identity
  let calls = 0
  gh.service.identity = async () => {
    calls++
    return original()
  }
  gh.permission.delete('31/8112')
  const page = await peer.get(p + '/room')
  assert.equal(calls, 0)
  assert(!JSON.stringify(page).includes(file_path))
  assert.equal((await open()).status, 403)
  assert(calls > 0)
  const late = await f.login('late', 8113)
  gh.permission.set('31/8113', { access: 'read' })
  const laterInvite = await a.post(p + '/invitations', { target_github_login: late.me.github_login })
  await late.post('/invitations/' + laterInvite.token + '/accept')
  assert.deepEqual((await late.get(p + '/room')).messages, [])
  calls = 0
  await late.get(p + '/room/messages/' + msg.id + '/attachments/0/open', 404)
  assert.equal(calls, 0)
})
