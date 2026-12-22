import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { grantChange } from './grants.ts'
import type { Source } from '@linker/contracts'
import { fileQuery } from '../apps/web/src/file-links.ts'
import { fixture, type Session } from './harness.ts'

const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const MiB = 1024 * 1024

async function setup(t: TestContext) {
  const f = await fixture()
  t.after(() => f.close())
  const owner = await f.login('lead', 73101)
  const peer = await f.login('author', 73102)
  const { id } = await owner.post('/projects', { name: '模型实验', prefix: 'STORE' })
  const p = '/projects/' + id
  const invite = await owner.post(p + '/invitations', { target_github_login: 'author' })
  await peer.post('/invitations/' + invite.token + '/accept')
  const membership_id = (await owner.get(p)).membership_id
  const directory = join(f.root, 'research')
  mkdirSync(directory)
  f.fileSources[id] = { git: {}, github: [], server: { data: directory } }
  await owner.request('PATCH', p, { server_dirs_json: ['data'] })
  const sources: Source[] = (await owner.get(p + '/files')).sources
  const server = sources.find((s) => s.source_type === 'server_dir')!
  const space = sources.find((s) => s.scope === 'project')!
  const agent = await peer.post('/me/agents', { name: '私聊', kind: 'codex' })
  await peer.post(p + '/agents', { agent_id: agent.id })
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true}' WHERE id=$1`,
    [agent.id],
  )
  const start = {
    membership_id: (await peer.get(p)).membership_id,
    agent_id: agent.id,
    body: '本轮记录',
  }
  return { f, owner, peer, id, p, membership_id, directory, server, space, start }
}

test('directory versions across group, private, file and both task entry points are exact, permission checked and zero-copy', async (t) => {
  const { f, owner, peer, p, directory, server, start } = await setup(t)
  const file_path = 'weights.bin'
  const buffer = Buffer.alloc(5 * MiB + 1, 0x38)
  const full = join(directory, file_path)
  writeFileSync(full, buffer)
  writeFileSync(join(directory, 'report.md'), 'report')
  const version = await owner.get(p + '/files/reference?' + fileQuery({ ...server, file_path }))
  const { size, ...ref } = version
  assert.equal(size, buffer.length)
  assert.equal(ref.content_sha256, hash(buffer))
  assert.deepEqual(Object.keys(ref).sort(), [
    'binding_id',
    'content_sha256',
    'file_path',
    'source_ref',
    'source_type',
  ])
  const input = { body: '', directory_refs: [ref] }
  await owner.post(
    p + '/attachment-uploads',
    { name: file_path, base64: buffer.toString('base64') },
    undefined,
    413,
  )
  await owner.post(p + '/room/messages', { ...input, directory_refs: [ref, ref] }, undefined, 422)
  await owner.post(
    p + '/room/messages',
    { ...input, directory_refs: [{ ...ref, binding_id: crypto.randomUUID() }] },
    undefined,
    403,
  )
  await owner.post(
    p + '/room/messages',
    { ...input, directory_refs: [{ ...ref, file_path: '../secret' }] },
    undefined,
    403,
  )
  await owner.post(
    p + '/room/messages',
    { ...input, directory_refs: [{ ...ref, size: 1 }] },
    undefined,
    422,
  )
  const group = await owner.post(p + '/room/messages', input)
  const groupPath = p + '/room/messages/' + group.id + '/attachments/0/open?format=json'
  const room = await peer.get(p + '/room')
  assert(!JSON.stringify(room).includes(file_path))
  assert.equal((await peer.get(groupPath)).content_sha256, hash(buffer))
  const task = await owner.post(p + '/tasks', { title: '核验', goal: '模型记录' })
  const taskPath = p + '/tasks/' + task.id
  const data = { message: '', directory_refs: [ref] }
  await owner.post(taskPath + '/messages', data, task.version)
  await owner.post(taskPath + '/session/messages', data)
  const events = (await owner.get(taskPath)).events.filter(
    (e: { event_type: string }) => e.event_type === 'message',
  )
  assert.equal(events.length, 2)
  assert(!JSON.stringify(events).includes(file_path))
  const annotation = await peer.post(p + '/comments', {
    ...input,
    source_type: 'server_dir',
    source_ref: 'data',
    binding_id: server.binding_id,
    file_path: 'report.md',
  })
  const privateMessage = await peer.post(p + '/private-threads', { ...start, ...input })
  const packet = (
    await f.pool.query('SELECT question,context FROM answer_runs WHERE message_id=$1', [
      privateMessage.id,
    ])
  ).rows
  assert.equal(packet.length, 1)
  assert(!JSON.stringify(packet).includes(file_path))
  async function resolve(user: Session, kind: string, parent: string) {
    const list = await user.get(p + '/attachments?parent_type=' + kind + '&ids=' + parent)
    assert(!JSON.stringify(list).includes(file_path))
    assert.equal(list.references.length, 1)
    const url = p + '/attachments/references/' + kind + '/' + parent + '/' + list.references[0].id
    assert.deepEqual(await user.get(url), version)
    return url
  }
  const privatePath = await resolve(peer, 'chat', privateMessage.id)
  await owner.get(privatePath, 404)
  const notePath = await resolve(owner, 'comment', annotation.id)
  const first = await resolve(peer, 'event', events[0].id)
  const second = await resolve(peer, 'event', events[1].id)
  const rows = await f.pool.query('SELECT size::float8 FROM directory_references')
  assert.deepEqual(rows.rows, Array(4).fill({ size: buffer.length }))
  const { usage } = await owner.get(p + '/space-files')
  assert.deepEqual([usage.items, usage.used], [0, 0])
  assert.equal(
    (await f.pool.query('SELECT FROM discussion_files UNION ALL SELECT FROM space_files')).rowCount,
    0,
  )
  await owner.request('DELETE', taskPath + '/session/messages/' + events[0].id, undefined, 1)
  await peer.get(first, 404)
  assert.deepEqual(await peer.get(second), version)
  writeFileSync(full, 'new version')
  await owner.post(taskPath + '/session/messages', data, undefined, 409)
  for (const path of [second, groupPath, privatePath, notePath]) await peer.get(path, 409)
  writeFileSync(full, buffer)
  await owner.request('PATCH', p, { server_dirs_json: [] })
  for (const path of [second, groupPath, privatePath, notePath]) await peer.get(path, 403)
})

test('usage counts private transfers once and separates caches, quota charges and unique evidence, cleanup only touches reviewed expired drafts', async (t) => {
  const { f, owner, peer, id, p, membership_id, space, start } = await setup(t)
  const text = 'same data',
    bytes = Buffer.from(text),
    digest = hash(text)
  const file = { name: 'sample.txt', content_base64: bytes.toString('base64') }
  const upload = async (user = owner) =>
    (await user.post(p + '/attachment-uploads', { name: file.name, base64: file.content_base64 })).id
  const draft = await upload()
  await owner.post(p + '/attachment-uploads/' + draft + '/prepare', {})
  const sent = await upload()
  await owner.post(p + '/room/messages', { body: '保留', upload_ids: [sent] })
  const subject = await owner.post(p + '/space-files', {
    mode: 'upload',
    space_id: space.source_ref,
    file_path: 'sample.txt',
    audience: 'project',
    content_base64: file.content_base64,
  })
  await owner.post(p + '/comments', { ...subject, body: '保留', upload_ids: [await upload()] })
  await peer.post(p + '/private-threads', { ...start, upload_ids: [await upload(peer)] })
  for (let i = 0; i < 2; i++) {
    const task = await owner.post(p + '/tasks', { title: '正式记录', goal: '保留原件', dispatch: true })
    const path = p + '/tasks/' + task.id
    if (i === 0)
      await owner.post(path + '/session/messages', { message: '保留', upload_ids: [await upload()] })
    await owner.post(
      path + '/deliveries',
      { summary: '完成', generation: task.generation, files: [file] },
      task.version,
    )
  }
  const stageExpired = async (project = id, member = membership_id) =>
    (
      await f.pool.query(
        `INSERT INTO discussion_files(project_id,created_by,name,size,content_sha256,bytes,expires_at)
     VALUES($1,$2,'expired.txt',$3,$4,$5,clock_timestamp()-interval '1 second') RETURNING id`,
        [project, member, bytes.length, digest, bytes],
      )
    ).rows[0].id
  const expired = await stageExpired()
  await f.pool.query(
    `INSERT INTO discussion_preparations(file_id,digest,kind,extracted) VALUES($1,$2,'text',$3)`,
    [expired, digest, text],
  )
  const other = await owner.post('/projects', { name: '独立空间', prefix: 'OTHER' })
  const unrelated = await stageExpired(
    other.id,
    (await owner.get('/projects/' + other.id)).membership_id,
  )
  const usage = async () => (await owner.get(p + '/space-files')).usage
  const before = await usage()
  assert.equal(before.per_file, 4 * MiB)
  assert.equal(before.quota, 128 * MiB)
  assert.equal(before.reserve, 64 * MiB)
  assert.equal(before.used, 6 * bytes.length)
  assert.equal(before.items, 6)
  for (const kind of ['chat', 'comment', 'task', 'draft'])
    assert.deepEqual(before.categories[kind], { items: 1, bytes: bytes.length })
  assert.deepEqual(before.categories.space, { items: 2, bytes: 2 * bytes.length })
  assert.equal(before.deliveries, 2 * bytes.length)
  assert.equal(before.evidence_bytes, bytes.length)
  assert.equal(before.prepared, 2 * bytes.length)
  assert.deepEqual(before.expired, { items: 1, bytes: bytes.length, prepared: bytes.length })
  assert.equal((await peer.get(p + '/space-files')).usage.categories, undefined)
  const cleanup = p + '/space-files/cleanup',
    review = { membership_id, until: before.measured_at }
  await peer.post(cleanup, { ...review, membership_id: start.membership_id }, undefined, 403)
  await owner.post(cleanup, { ...review, membership_id: start.membership_id }, undefined, 403)
  const receipt = await owner.post(cleanup, review, undefined, 200, 'cleanup-checked')
  assert.deepEqual(receipt, { items: 1, bytes: 2 * bytes.length })
  assert.deepEqual(await owner.post(cleanup, review, undefined, 200, 'cleanup-checked'), receipt)
  assert.deepEqual(await owner.post(cleanup, review), { items: 0, bytes: 0 })
  const after = await usage()
  assert.deepEqual(after.categories, before.categories)
  assert.equal(after.prepared, bytes.length)
  assert.equal(after.deliveries, before.deliveries)
  assert.equal(after.expired.items, 0)
  assert.equal((await owner.get(p + '/attachments/' + sent + '/preview')).content, text)
  assert.equal(
    (await owner.post(p + '/attachment-uploads/' + draft + '/prepare', {})).characters,
    text.length,
  )
  assert.deepEqual(readFileSync(join(f.evidenceDir, digest)), bytes)
  const available = async (id: string) =>
    (await f.pool.query('SELECT bytes FROM discussion_files WHERE id=$1', [id])).rows[0].bytes
  assert.equal(await available(expired), null)
  assert.deepEqual(await available(unrelated), bytes)
  await f.restart(true)
  assert.deepEqual(await available(unrelated), bytes)
  await owner.post(cleanup, review, undefined, 503)
  await f.restart(false)
  assert.equal(await available(unrelated), null)
  assert.deepEqual(await available(sent), bytes)
})

test('paired Connector resolves a version above the download ceiling without transferring or storing it and a new grant never revives the old link', async (t) => {
  const { f, owner, peer, p } = await setup(t)
  const agent = await peer.post('/me/agents', { name: '授权设备', kind: 'claude' })
  const { code } = await peer.post('/me/agents/' + agent.id + '/pair-code')
  const credentials = await pair(f.base.replace('http:', 'ws:'), code)
  const root = join(f.root, 'device')
  mkdirSync(join(root, 'allowed'), { recursive: true })
  const file_path = 'run-37.bin'
  const block = Buffer.alloc(MiB, 0x21)
  const digest = createHash('sha256')
  for (let i = 0; i < 65; i++) {
    writeFileSync(join(root, 'allowed', file_path), block, { flag: 'a' })
    digest.update(block)
  }
  const grant = (enabled: boolean) =>
    grantChange(peer, p, {
      agent_id: agent.id,
      work_dir_alias: 'deviceRoot',
      shared_dirs_json: enabled ? [{ key: 'privateShare', alias: 'export', allow_download: true }] : [],
    })
  await grant(true)
  await owner.request('PATCH', p, { allow_file_download: true })
  const source = async () =>
    ((await owner.get(p + '/files')).sources as Source[]).find((s) => s.agent_id === agent.id)!
  const ref = { ...(await source()), file_path }
  const url = p + '/files/reference?' + fileQuery(ref)
  await owner.get(url, 503)
  const inbox = new Inbox(join(f.root, 'inbox'))
  const client = new Connector(inbox, credentials, {
    kind: 'claude',
    slots: 1,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs: { deviceRoot: root, privateShare: 'allowed' },
  })
  client.connect()
  try {
    for (let n = 0; n < 100 && !(await source())?.online; n++) await delay(60)
    assert((await source()).online)
    const { size, ...identity } = await owner.get(url)
    assert.equal(size, 65 * MiB)
    assert.equal(identity.content_sha256, digest.digest('hex'))
    assert(!JSON.stringify(identity).includes('privateShare'))
    await owner.get(p + '/files/download?' + fileQuery(identity), 413)
    const msg = await owner.post(p + '/room/messages', { body: '设备数据', directory_refs: [identity] })
    const open = p + '/room/messages/' + msg.id + '/attachments/0/open?format=json'
    assert.equal((await peer.get(open)).content_sha256, identity.content_sha256)
    assert.equal((await owner.get(p + '/my-workspace')).capacity.used, 0)
    await grant(false)
    await grant(true)
    assert.notEqual((await source()).binding_id, identity.binding_id)
    await owner.get(open, 403)
    await peer.get(url, 403)
  } finally {
    client.disconnect()
    inbox.close()
  }
})
