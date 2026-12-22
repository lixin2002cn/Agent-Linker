import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileRef, FileComment } from '@linker/contracts'
import { migrate } from '../apps/server/src/db.ts'
import { fileQuery } from '../apps/web/src/file-links.ts'
import { fixture, type Fixture, type Session } from './harness.ts'
import { materials } from './files.ts'

let f: Fixture, a: Session, id: string, p: string, repo: ReturnType<typeof materials>
const dir = { source_type: 'server_dir', source_ref: '资料', file_path: 'report.txt' } as const
const git = { source_type: 'github', source_ref: 'lab', file_path: 'README.md' } as const
const query = (path: string, r: FileRef) => p + path + '?' + fileQuery(r)
const load = (r: FileRef) => a.get(query('/files/content', r))
const active = (r: FileRef) => a.get(query('/comments', r))
const history = (r: FileRef) => a.get(query('/comments/history', r))
const reference = (cid: string) => a.get(p + '/comments/' + cid + '/reference')
const configure = async (settings: object) => a.request('PATCH', p, settings, (await a.get(p)).settings_version)
before(async () => {
  f = await fixture()
  a = await f.login('source-reviewer', 742)
  ;({ id } = await a.post('/projects', { prefix: 'BND', name: '引用定位' }))
  p = '/projects/' + id
  repo = materials(f, id)
  writeFileSync(join(repo.server, dir.file_path), 'A test report')
  await configure({ server_dirs_json: ['资料'], git_source: 'lab' })
})
after(async () => {
  if (f) await f.close()
})

test('Live content changes never substitute new bytes for a pinned version', async () => {
  const old = await load(dir)
  const anchor = {
    type: 'text',
    quote: 'test',
    prefix: 'A ',
    suffix: ' report',
    offset: 2,
    view: 'source',
  }
  const n = await a.post(p + '/comments', {
    ...dir,
    binding_id: old.binding_id,
    body: 'Inspect original',
    anchor_json: anchor,
  })
  const resolved = await reference(n.id)
  assert.equal(resolved.status, 'bound')
  assert.equal(resolved.ref.content_sha256, old.content_sha256)
  assert.equal(resolved.ref.binding_id, old.binding_id)
  writeFileSync(join(repo.server, dir.file_path), 'Revised report')
  const current = await load(dir)
  assert.equal(current.binding_id, old.binding_id)
  assert.notEqual(current.content_sha256, old.content_sha256)
  assert.deepEqual(await active(current), [])
  // The preview was already open when the live bytes changed. A refresh of
  // discussions must be able to group the old selection by its displayed hash.
  const view = await history({ ...dir, binding_id: old.binding_id })
  assert.deepEqual(view.rows.map((r: FileComment) => [r.id, r.content_sha256]), [[n.id, old.content_sha256]])
  assert.deepEqual(await active(dir), [])
  assert.equal((await history(old)).rows[0].id, n.id)
  assert.deepEqual((await history(old)).rows[0].anchor_json, anchor)
  assert.deepEqual((await history(current)).rows, [])
  await a.get(query('/files/content', old), 409)
  await a.post(
    p + '/comments',
    { ...dir, parent_comment_id: n.id, body: 'cross-version reply' },
    undefined,
    404,
  )
  await a.post(
    p + '/comments',
    { ...dir, content_sha256: old.content_sha256, body: 'stale version' },
    undefined,
    409,
  )
  await a.request(
    'PATCH',
    p + '/comments/' + n.id,
    { content_sha256: current.content_sha256, anchor_json: { type: 'text', quote: 'Revised' } },
    n.version,
  )
  assert.equal((await active(current))[0].anchor_json.quote, 'Revised')
  assert.equal((await reference(n.id)).ref.content_sha256, old.content_sha256)
  assert.deepEqual((await history(old)).rows[0].anchor_json, anchor)
})

test('Removing and re-adding a Git alias retires its identity even if commit SHA is identical', async () => {
  const old = await load(git)
  assert.equal(old.commit_sha, repo.initial)
  const n = await a.post(p + '/comments', { ...git, body: 'Original Git comment' })
  assert.equal((await reference(n.id)).ref.commit_sha, repo.initial)
  await configure({ git_source: null })
  await configure({ git_source: 'lab' })
  const next = await load(git)
  assert.equal(old.content_sha256, next.content_sha256)
  assert.notEqual(old.binding_id, next.binding_id)
  assert.deepEqual(await active(next), [])
  assert.deepEqual((await history(next)).rows, [])
  assert.deepEqual(await reference(n.id), { status: 'unresolved' })
  await a.get(query('/files/content', old), 403)
  await a.get(query('/comments/history', old), 403)
  await a.get(p + '/git/graph?source_ref=lab&binding_id=' + old.binding_id, 403)
})

test('A remapped server mount isolates historical comments and never backfills an alias-only record', async () => {
  const old = await load(dir)
  const n = await a.post(p + '/comments', { ...dir, body: 'Before remap' })
  const other = join(f.root, 'replacement')
  mkdirSync(other)
  writeFileSync(join(other, dir.file_path), old.content)
  f.fileSources[id].server['资料'] = other
  const next = await load(dir)
  assert.notEqual(old.binding_id, next.binding_id)
  assert.equal(old.content_sha256, next.content_sha256)
  await a.get(query('/files/content', old), 403)
  assert.deepEqual(await reference(n.id), { status: 'unresolved' })
  assert.deepEqual(await active(next), [])
  const {
    rows: [legacy],
  } = await f.pool.query(
    "INSERT INTO file_comments(project_id,author_id,source_type,source_ref,file_path,body,content_sha256) VALUES ($1,$2,'server_dir','资料',$3,'Legacy',$4) RETURNING id",
    [id, a.me.id, dir.file_path, next.content_sha256],
  )
  await migrate(f.pool)
  await migrate(f.pool)
  assert.deepEqual(await reference(legacy.id), { status: 'unresolved' })
  assert.deepEqual(await history(next), { rows: [], unresolved: 1 })
  assert.deepEqual(await active(next), [])
  assert.equal((await load(dir)).binding_id, next.binding_id)
})
