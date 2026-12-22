import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileRef } from '@linker/contracts'
import { checkOfficeAnchor } from '../apps/server/src/preview.ts'
import { fileQuery } from '../apps/web/src/file-links.ts'
import { fixture } from './harness.ts'
import { workbook } from './office-fixture.ts'

test('Excel anchors refer to visible worksheet coordinates and stay with the original revision', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const a = await f.login('reviewer', 8601)
  const { id } = await a.post('/projects', { name: '单元格核对', prefix: 'CELL' })
  const path = '/projects/' + id
  const base = { source_type: 'server_dir', source_ref: '资料', file_path: '报告.xlsx' } as const
  const server = join(f.root, 'shared')
  mkdirSync(server)
  const bytes = workbook(true)
  const file = join(server, base.file_path)
  writeFileSync(file, bytes)
  f.fileSources[id] = { git: {}, server: { 资料: server }, github: [] }
  await a.request('PATCH', path, { server_dirs_json: ['资料'] }, (await a.get(path)).settings_version)
  const preview = () => a.get(path + '/files/content?' + fileQuery(base) + '&page=2')
  const { binding_id, content_sha256, sheets, column_letters, row_numbers, truncated } = await preview()
  assert.deepEqual(sheets, ['初次', '复核'])
  assert.deepEqual(column_letters.slice(0, 2), ['A', 'C'])
  assert.deepEqual(row_numbers.slice(0, 2), [1, 3])
  assert(truncated)
  const ref = { ...base, binding_id, content_sha256 }
  const anchor = { type: 'xlsx', page: 2, sheet: '复核', cell: 'AA51' } as const
  const value = (cell: string) => checkOfficeAnchor(base.file_path, bytes, { ...anchor, cell }, id)
  assert.equal(await value('AA51'), '92')
  assert.equal(await value('A3'), '42')
  assert.equal(await value('C5'), '')
  assert.equal(await value('E3'), undefined)
  const comments = path + '/comments'
  const list = (ref: FileRef) => a.get(comments + '?' + fileQuery(ref))
  for (const anchor_json of [
    { type: 'text', quote: 'forged' },
    { type: 'docx', page: 2 },
    { ...anchor, value: 'forged' },
    { ...anchor, page: 3 },
    { ...anchor, page: 1 },
    { ...anchor, sheet: '内部' },
    ...['B1', 'A2', 'C3', 'A4', 'A300', 'AB51', 'AA0', 'a1', 'A1:B3'].map((cell) => ({
      ...anchor,
      cell,
    })),
  ])
    await a.post(comments, { ...ref, anchor_json }, undefined, 422)
  await a.post(comments, { ...base, anchor_json: anchor }, undefined, 422)

  const root = await a.post(comments, { ...ref, anchor_json: anchor, highlight_color: 'green' })
  const reply = { ...ref, parent_comment_id: root.id, body: '复核一下' }
  await a.post(comments, { ...reply, anchor_json: anchor }, undefined, 422)
  const child = await a.post(comments, reply)
  await a.post(comments, { ...reply, parent_comment_id: child.id })
  const rows = await list(ref)
  assert.deepEqual(
    rows.map((r: any) => r.anchor_json),
    [anchor, null, null],
  )
  assert.deepEqual(
    rows.slice(1).map((r: any) => r.root_comment_id),
    [root.id, root.id],
  )
  assert.equal(rows[0].highlight_color, 'green')
  const url = comments + '/' + root.id
  await a.request(
    'PATCH',
    url,
    { content_sha256, anchor_json: { ...anchor, cell: 'B1' } },
    root.version,
    undefined,
    422,
  )
  const deleted = await a.request('DELETE', url, undefined, root.version)
  assert.equal((await list(ref))[0].anchor_json, null)
  const restored = await a.post(url + '/restore', {}, deleted.version)
  assert.deepEqual((await list(ref))[0].anchor_json, anchor)

  writeFileSync(file, workbook())
  const latest = await preview()
  assert.notEqual(content_sha256, latest.content_sha256)
  assert.deepEqual(await list(base), [])
  await a.post(comments, { ...ref, anchor_json: anchor }, undefined, 409)
  await a.post(comments, { ...reply, content_sha256: latest.content_sha256 }, undefined, 404)
  await a.request(
    'PATCH',
    url,
    {
      content_sha256: latest.content_sha256,
      anchor_json: { ...anchor, cell: 'A1' },
    },
    restored.version,
    undefined,
    409,
  )
  const history = await a.get(comments + '/history?' + fileQuery(ref))
  assert.deepEqual(history.rows[0].anchor_json, anchor)
})
