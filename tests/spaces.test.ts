import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Source } from '@linker/contracts'
import { fixture, type Session } from './harness.ts'
import { migrate } from '../apps/server/src/db.ts'

async function sources(who: Session, p: string): Promise<Source[]> {
  return (await who.get(p + '/files')).sources.filter((s: Source) => s.source_type === 'space')
}
const upload = (s: Source, path: string, text: string) => ({
  space_id: s.source_ref,
  mode: 'upload',
  audience: s.scope === 'private' ? 'me' : 'project',
  file_path: path,
  content_base64: Buffer.from(text).toString('base64'),
})
const ref = (s: Source, name: string) => ({
  source_type: 'space',
  source_ref: s.source_ref,
  file_path: name,
})
const url = (s: Source, name: string) => '/files/content?' + new URLSearchParams(ref(s, name))

test('membership boundary, namesakes, backfill, departure and fresh rejoin', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const a = await f.login('aaa', 10),
    b = await f.login('bbb', 11)
  await f.pool.query("UPDATE users SET display_name='同名'")
  const { id } = await a.post('/projects', { name: '群聊', prefix: 'LLM' })
  const p = '/projects/' + id
  const owner = await a.get(p + '/my-workspace')
  assert.equal(owner.room_start, '0')
  async function join() {
    const i = await a.post(p + '/invitations', { target_github_login: 'bbb' })
    const key = randomUUID()
    await Promise.all(
      [1, 2].map(() => b.post('/invitations/' + i.token + '/accept', {}, undefined, undefined, key)),
    )
    return b.get(p + '/my-workspace')
  }
  await f.pool.query('UPDATE project_rooms SET last_seq=12 WHERE project_id=$1', [id])
  const first = await join()
  assert.equal(first.room_id, owner.room_id)
  assert.equal(first.room_start, '12')
  assert.notEqual(first.private_inbox, owner.private_inbox)
  const before = await sources(b, p)
  const [shared, priv, other, mine] = before
  assert.equal(before.length, 4)
  assert.equal(shared.scope, 'project')
  assert.equal(priv.scope, 'private')
  assert.deepEqual([other.label, mine.label], ['同名 · @aaa', '同名 · @bbb'])
  assert.deepEqual([other.writable, mine.writable], [false, true])
  await b.post(p + '/space-files', upload(other, 'x.md', 'no'), undefined, 403)
  await b.post(p + '/space-files', upload(priv, 'x.md', '个人问题'))
  await b.post(p + '/space-files', upload(mine, 'x.md', '已发布'))
  await a.post(p + '/space-files', upload(other, 'x.md', '独立文件'))
  const note = await b.post(p + '/comments', { ...ref(priv, 'x.md'), body: 'private note' })
  await b.post(
    p + '/comments',
    { ...ref(priv, 'x.md'), body: '@aaa', mentions_json: [{ type: 'member', id: a.me.id }] },
    undefined,
    403,
  )
  await b.post(p + '/comments/' + note.id + '/to-task', {}, undefined, 403)
  assert(!(await a.get(p + '/file-threads?scope=project')).some((n: { id: string }) => n.id === note.id))
  assert(!(await sources(a, p)).some((s) => s.source_ref === priv.source_ref))
  await a.get(p + url(priv, 'x.md'), 403)
  assert.equal((await a.get(p + url(mine, 'x.md'))).content, '已发布')
  await f.pool.query('UPDATE project_rooms SET last_seq=19')
  await f.pool.query('UPDATE member_workspaces SET room_read=17,drafts=$1 WHERE membership_id=$2', [
    { draft: 'test' },
    first.membership_id,
  ])
  await f.pool.query("DELETE FROM project_spaces WHERE project_id=$1 AND scope='members'", [id])
  assert.equal((await f.pool.query('SELECT * FROM workspace_gaps')).rowCount, 2)
  await migrate(f.pool)
  await migrate(f.pool)
  assert.equal((await f.pool.query('SELECT * FROM workspace_gaps')).rowCount, 0)
  assert.deepEqual(await sources(b, p), before)
  assert.equal((await b.get(p + '/my-workspace')).room_read, '17')
  const path = p + '/members/' + b.me.id
  const { impact } = await a.get(path + '/impact')
  await a.post(path + '/change', { action: 'remove', impact })
  await b.get(p + '/my-workspace', 404)
  await b.get(p + url(priv, 'x.md'), 404)
  const again = await join()
  assert.notEqual(again.membership_id, first.membership_id)
  assert.notEqual(again.private_inbox, first.private_inbox)
  assert.equal(again.room_start, '19')
  await b.get(p + url(priv, 'x.md'), 403)
  assert.equal((await b.get(p + url(mine, 'x.md'))).content, '已发布')
  await b.post(p + '/space-files', upload(mine, 'y.md', 'no'), undefined, 403)
  assert.deepEqual(
    (
      await f.pool.query('SELECT drafts FROM member_workspaces WHERE membership_id=$1', [
        again.membership_id,
      ])
    ).rows[0].drafts,
    {},
  )
})

test('saving a deliberate copy preserves bytes, avoids case, normalization and file/directory collisions', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const a = await f.login('aaa', 10)
  const { id } = await a.post('/projects', { name: '归档', prefix: 'TXT' })
  const p = '/projects/' + id
  const [shared, priv] = await sources(a, p)
  await a.post(
    p + '/space-files',
    { ...upload(priv, 't.md', 'abc'), audience: 'project' },
    undefined,
    403,
  )
  for (const name of ['../x', 'CON.txt', 'test/.env', 'A.', 'a//b'])
    await a.post(p + '/space-files', upload(priv, name, 'x'), undefined, 422)
  const post = (name: string) => a.post(p + '/space-files', upload(priv, name, '独立'))
  const both = await Promise.all([post('Café.md'), post('cafe\u0301.MD')])
  assert.equal(both.filter((b) => b.id).length, 1)
  const original = both.find((b) => b.id)
  const rename = both.find((b) => b.conflict)
  assert(rename.suggestion.includes('(2)'))
  assert((await post(rename.suggestion)).id)
  assert.equal((await post('Café.md/nested.txt')).conflict, true)
  await post('输出/评测.md')
  assert.equal((await post('输出')).conflict, true)
  const src = ref(priv, original.file_path)
  const data = {
    space_id: shared.source_ref,
    file_path: '公开.md',
    audience: 'project',
    source: src,
    mode: 'copy',
    content_sha256: original.content_sha256,
  }
  await a.post(p + '/space-files', { ...data, content_sha256: 'a'.repeat(64) }, undefined, 409)
  const key = randomUUID()
  const saved = await a.post(p + '/space-files', data, undefined, undefined, key)
  assert.equal(saved.content_sha256, original.content_sha256)
  assert.deepEqual(await a.post(p + '/space-files', data, undefined, undefined, key), saved)
  assert.equal((await a.get(p + url(shared, '公开.md'))).content, '独立')
  assert.equal((await a.get(p + '/my-workspace')).capacity.items, 4)
  await a.request('DELETE', p, { prefix: 'TXT' }, 1, undefined, 409)
  const empty = await a.post('/projects', { name: '空', prefix: 'EMPTY' })
  await a.request('DELETE', '/projects/' + empty.id, { prefix: 'EMPTY' }, 1)
  const self = await a.post('/projects', { name: '我的', prefix: 'SELF', project_type: 'personal' })
  assert.deepEqual(
    (await sources(a, '/projects/' + self.id)).map((s) => s.scope),
    ['private'],
  )
  assert.equal((await a.get('/projects/' + self.id + '/my-workspace')).room_id, null)
})
