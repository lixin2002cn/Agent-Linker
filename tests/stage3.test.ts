import { assertSchema } from './schema.ts'
import { grantChange } from './grants.ts'
import { Pool } from 'pg'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, statSync, mkdirSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { fixture, type Fixture, type Session } from './harness.ts'
import { html, hostile, injection, materials } from './files.ts'
import { migrate } from '../apps/server/src/db.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { textLimit, type Source, type HistoryGraph } from '@linker/contracts'

let f: Fixture,
  A: Session,
  B: Session,
  D: Session,
  p: string,
  pid: string,
  repo: ReturnType<typeof materials>
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const ref = { source_type: 'server_dir', source_ref: '资料', file_path: 'report.html' }
const q = (r: Record<string, string>) => '?' + new URLSearchParams(r)
const raw = (path: string, user = A) => fetch(f.api + path, { headers: { cookie: user.cookie } })
const read = (r: Record<string, string>) => p + '/files/content' + q(r)
const down = (r: Record<string, string>) => p + '/files/download' + q(r)
const list = (r: Record<string, string>) => p + '/files' + q(r)
const comments = (r: Record<string, string>) => p + '/comments' + q(r)
const patch = async (b: object) => A.request('PATCH', p, b, (await A.get(p)).settings_version)
async function until(fn: () => Promise<boolean>) {
  for (let i = 0; i < 120; i++) {
    if (await fn()) return
    await wait(100)
  }
  assert.fail('Condition not met')
}
before(async () => {
  f = await fixture()
  A = await f.login('alice', 1)
  B = await f.login('bob', 2)
  D = await f.login('visitor', 3)
  pid = (await A.post('/projects', { prefix: 'SCI', name: '评测' })).id
  p = '/projects/' + pid
  const invitation = await A.post(p + '/invitations', { target_github_login: 'bob' })
  await B.post('/invitations/' + invitation.token + '/accept')
  repo = materials(f, pid)
  writeFileSync(join(repo.server, 'report.html'), html)
  writeFileSync(join(repo.server, 'xss.html'), hostile)
  await patch({ git_source: 'lab', server_dirs_json: ['资料'] })
})
after(async () => {
  if (!f) return
  try {
    const query = readFileSync('scripts/export-audit.sql', 'utf8').replace(":'project_id'", '$1')
    const timeline = (await f.pool.query(query, [pid])).rows.map((row) => row.jsonb_build_object)
    const output = timeline.map((r) => JSON.stringify(r)).join('\n') + '\n'
    assert(!/work_dir_alias|privateBase|privateShare|deleted_body_snapshot|\[SYSTEM\]/.test(output))
    if (process.env.STAGE3_TIMELINE) writeFileSync(process.env.STAGE3_TIMELINE, output)
    console.log('Stage 3 local audit events', timeline.length)
  } finally {
    await f.close()
  }
})

test('populated Stage 2 database upgrades twice without replacing old grants or project settings', async () => {
  await f.pool.query('CREATE DATABASE legacy')
  const legacy = new Pool({ ...f.pool.options, password: f.pool.options.password, database: 'legacy' })
  try {
    for (const migration of ['001_initial_schema', '002_collaboration'])
      await legacy.query(readFileSync('db/migrations/' + migration + '.sql', 'utf8'))
    await legacy.query(`INSERT INTO users(github_id,github_login,display_name) VALUES(1,'before','Before');
      INSERT INTO projects(prefix,name,owner_id,allow_file_download) SELECT 'OLD','Old',id,true FROM users;
      INSERT INTO agents(owner_id,name,kind,mode) SELECT id,'Device','codex','connector' FROM users;
      INSERT INTO project_agents(project_id,agent_id,shared_dirs_json) SELECT p.id,a.id,'[{"key":"disk","alias":"reports","allow_download":false}]'
        FROM projects p CROSS JOIN agents a;`)
    await migrate(legacy)
    const old = async () =>
      (
        await legacy.query(
          'SELECT p.id,p.allow_file_download,p.allow_html_scripts,g.shared_dirs_json FROM projects p JOIN project_agents g ON g.project_id=p.id',
        )
      ).rows[0]
    const first = await old()
    assert(first.allow_file_download && !first.allow_html_scripts && first.shared_dirs_json[0].share_id)
    await migrate(legacy)
    assert.deepEqual(await old(), first)
    await assertSchema(legacy)
    // A question now references its comment. Check the new FK barrier and
    // then explicitly reach the existing no-truncation trigger as well.
    await assert.rejects(legacy.query('TRUNCATE file_comments'), { code: '0A000' })
    await assert.rejects(legacy.query('TRUNCATE file_comments CASCADE'), { code: '23514' })
  } finally {
    await legacy.end()
  }
})
test('003 reentrant migration, all tables, project membership and source allowlist', async () => {
  await migrate(f.pool)
  await migrate(f.pool)
  await assertSchema(f.pool)
  for (const path of [
    p + '/files',
    read(ref),
    down(ref),
    p + '/git/graph',
    comments(ref),
    '/preview/' + pid + q(ref),
  ])
    await D.get(path, 404)
  await D.post(p + '/comments', { ...ref, body: 'unlisted' }, undefined, 404)
  await B.request('PATCH', p, { allow_file_download: true }, undefined, undefined, 403)
  await A.request('PATCH', p, { server_dirs_json: ['unknown'] }, undefined, undefined, 403)
  await A.request('PATCH', p, { repo_full_name: 'private/lab' }, undefined, undefined, 403)
  await A.request('PATCH', p, { git_source: '/tmp' }, undefined, undefined, 422)
  const inventory = await B.get(p + '/files')
  assert.deepEqual(inventory.sources.map((s: { source_type: string }) => s.source_type), [
    'github', 'server_dir', 'space', 'space', 'space', 'space',
  ])
  assert.equal(inventory.settings, undefined)
  assert(!JSON.stringify(await A.get(p + '/files')).includes(f.root))
  assert.equal(inventory.allow_html_scripts, false)
})
test('live Git blind branch, parents, changed paths, pagination, historical content, no HEAD substitution', async () => {
  const graph = p + '/git/graph'
  assert.equal((await B.get(graph)).head, repo.initial)
  const { added, removed, main, merged, token } = repo.branch()
  const data: HistoryGraph = await B.get(graph + '?refresh=1')
  assert.deepEqual(data.branches, [
    { name: 'main', sha: merged },
    { name: 'review', sha: removed },
  ])
  assert.deepEqual(data.commits[0].parents, [main, removed])
  for (const c of data.commits) assert(c.subject && c.author === 'Lab' && Date.parse(c.date))
  const filtered: HistoryGraph = await B.get(graph + '?file_path=blind.txt')
  assert.deepEqual(
    filtered.commits.map((c) => c.sha),
    [removed, added],
  )
  for (const c of filtered.commits) assert.deepEqual(c.changed_files, ['blind.txt'])
  assert.equal((await A.get(graph + '?limit=2')).next_page, 2)
  assert.equal((await A.get(graph + '?page=2&limit=2')).commits[0].sha, data.commits[2].sha)
  const r = { source_type: 'github', source_ref: 'lab', file_path: 'blind.txt', commit_sha: added }
  assert.equal((await A.get(read(r))).content, token)
  assert.equal((await A.get(read(r))).content_sha256, sha(token))
  const tree = await A.get(list({ ...r, file_path: '' }))
  assert(tree.entries.some((e: { name: string }) => e.name === 'blind.txt'))
  assert.equal((await A.get(list({ ...r, file_path: 'notes' }))).entries[0].name, '计划.md')
  await A.get(down(r), 403)
  for (const commit_sha of [removed, merged, repo.initial, '1'.repeat(40)]) {
    assert.equal((await B.get(read({ ...r, commit_sha }), 404)).error, 'file_not_in_commit')
  }
  await A.get(read({ ...r, commit_sha: '--help' }), 422)
  for (const file_path of ['-h', '../outside', 'notes/-x', '/etc/passwd'])
    await B.get(read({ ...r, file_path }), 403)
  const old = { ...r, file_path: 'README.md' }
  await A.post(p + '/comments', { ...old, body: '该版讨论' })
  assert.equal((await B.get(comments(old)))[0].body, '该版讨论')
  assert.deepEqual(await A.get(comments({ ...old, commit_sha: merged })), [])
  repo.write('blind.txt', 'new head content')
  repo.commit('re-create at HEAD')
  assert.equal((await B.get(read({ ...r, commit_sha: removed }), 404)).error, 'file_not_in_commit')
  assert.equal(
    (await B.get(read({ ...r, commit_sha: repo.git('rev-parse', 'HEAD') }))).content,
    'new head content',
  )
})
test('private siblings, hidden paths, symlinks and traversal fail closed, project download, CSV, limits and CSP', async () => {
  const outside = repo.server + '2'
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret'), 'private')
  symlinkSync(join(outside, 'secret'), join(repo.server, 'leak.txt'))
  symlinkSync(outside, join(repo.server, 'jump'))
  for (const file_path of [
    'leak.txt',
    'jump/secret',
    '../../etc/passwd',
    '/etc/passwd',
    '../shared2/secret',
    '..\\private',
    'C:\\Windows',
    '~/.ssh/config',
  ]) {
    await A.get(read({ ...ref, file_path }), 403)
    await B.get(list({ ...ref, file_path }), 403)
  }
  await A.get(down(ref), 403)
  const curl = async (user: Session, url: string) =>
    (
      await promisify(execFile)('curl', [
        '-q',
        '--noproxy',
        '*',
        '-sS',
        '--max-time',
        '6',
        '-H',
        'Cookie: ' + user.cookie,
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        f.api + url,
      ])
    ).stdout
  const codes = await Promise.all([
    curl(D, read(ref)),
    curl(B, read({ ...ref, file_path: '../../etc/passwd' })),
    curl(B, read({ ...ref, file_path: 'leak.txt' })),
    curl(A, down(ref)),
  ])
  assert.deepEqual(codes, ['404', '403', '403', '403'])
  console.log('curl non-member, traversal, symlink, blocked download', codes)
  await patch({ allow_file_download: true })
  await A.get(down({ ...ref, file_path: 'leak.txt' }), 403)
  assert.equal(await (await raw(down(ref), B)).text(), html)
  const csv = Array.from({ length: 235 }, (_, i) => i + ',"quoted,cell"').join('\n')
  writeFileSync(join(repo.server, 'report.csv'), csv)
  const rows = await A.get(read({ ...ref, file_path: 'report.csv' }))
  assert.equal(rows.rows.length, 200)
  assert.equal(rows.total_rows, 235)
  assert.equal(rows.rows[0][1], 'quoted,cell')
  const large = Buffer.alloc(textLimit + 1, 65)
  writeFileSync(join(repo.server, 'large.txt'), large)
  const metadata = await A.get(read({ ...ref, file_path: 'large.txt' }))
  assert(metadata.too_large && !metadata.content)
  assert.equal(metadata.content_sha256, sha(large))
  const frame = '/preview/' + pid + q({ ...ref, file_path: 'xss.html' })
  for (const enabled of [false, true]) {
    await patch({ allow_html_scripts: enabled })
    const res = await raw(frame)
    assert.equal(res.status, 200)
    const csp = res.headers.get('content-security-policy')!
    for (const s of [
      "default-src 'none'",
      "frame-ancestors 'self'",
      "connect-src 'none'",
      "form-action 'none'",
      enabled ? "script-src 'unsafe-inline'" : "script-src 'none'",
    ])
      assert(csp.includes(s))
    assert(!csp.includes('allow-same-origin'))
    assert.equal((await res.text()).includes('document.cookie'), enabled)
  }
  await patch({ server_dirs_json: [] })
  await B.get(read(ref), 403)
  await B.get(down(ref), 403)
  await patch({ server_dirs_json: ['资料'], allow_html_scripts: false })
})
test('real paired socket, four download combinations, grant withdrawal, offline 503, hostile report via Connector protocol', async () => {
  const agent = await B.post('/me/agents', { name: 'Writer', kind: 'claude' })
  const { code } = await B.post('/me/agents/' + agent.id + '/pair-code')
  const creds = await pair(f.base.replace('http:', 'ws:'), code)
  const root = join(f.root, 'device')
  const area = join(root, 'allowed')
  mkdirSync(area, { recursive: true })
  const secret = randomUUID()
  writeFileSync(join(root, '.gitconfig'), secret)
  symlinkSync(join(root, '.gitconfig'), join(area, 'leak.txt'))
  writeFileSync(join(area, 'report.html'), injection)
  const data = Buffer.alloc(1024 * 1024 + 123, 48)
  writeFileSync(join(area, 'big.txt'), data)
  const grant = (allow_download: boolean, enabled = true) =>
    grantChange(B, p, {
      agent_id: agent.id,
      work_dir_alias: 'privateBase',
      shared_dirs_json: enabled ? [{ key: 'privateShare', alias: 'input', allow_download }] : [],
    })
  await grant(false)
  const sources = async () =>
    ((await A.get(p + '/files')).sources as Source[]).find((s) => s.agent_id === agent.id)!
  const initial = await sources()
  const r = { ...ref, source_type: 'agent_dir', source_ref: initial.source_ref }
  const inventory = await A.get(p + '/files')
  // "private" labels the viewer's own space. No private mount key may leave the server.
  assert(!JSON.stringify(inventory).replaceAll('"scope":"private"', '').includes('private'))
  assert.equal((await A.get(read(r), 503)).error, 'unavailable')
  const inbox = new Inbox(join(f.root, 'inbox'))
  const client = new Connector(inbox, creds, {
    kind: 'claude',
    slots: 1,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs: { privateBase: root, privateShare: 'allowed' },
  })
  client.connect()
  try {
    await until(async () => !!(await sources())?.online)
    await wait(100)
    assert.equal((await A.get(read(r))).content, injection)
    assert.equal((await A.get(list({ ...r, file_path: '' }))).entries.length, 2)
    for (const file_path of ['leak.txt', '../../etc/passwd', '/etc/passwd', '../.gitconfig'])
      await A.get(read({ ...r, file_path }), 403)
    for (const project of [false, true])
      for (const dir of [false, true]) {
        await grant(dir)
        await patch({ allow_file_download: project })
        const res = await raw(down(r))
        assert.equal(res.status, project && dir ? 200 : 403)
        if (res.ok) assert.equal(await res.text(), injection)
      }
    await A.get(down({ ...r, file_path: 'leak.txt' }), 403)
    assert.deepEqual(
      Buffer.from(await (await raw(down({ ...r, file_path: 'big.txt' }))).arrayBuffer()),
      data,
    )
    const task = await A.post(p + '/tasks', {
      title: 'read untrusted report',
      goal: 'review only',
      assignee_agent_id: agent.id,
      dispatch: true,
    })
    const path = p + '/tasks/' + task.id
    await until(async () =>
      (await A.get(path)).events.some((e: { event_type: string }) => e.event_type === 'failed'),
    )
    const detail = await A.get(path)
    const trace = readFileSync(join(inbox.get(detail.attempts[0].id)!.tmp_dir, 'invocations'), 'utf8')
    assert(trace.includes('untrusted_input') && trace.includes(injection))
    assert(!trace.includes(secret) && !JSON.stringify(detail).includes(secret))
    assert.equal(trace.trim().split('\n').length, 2)
    assert.equal(detail.deliveries.length, 0)
    assert.equal((await f.pool.query('SELECT * FROM approvals WHERE task_id=$1', [task.id])).rowCount, 0)
    assert.equal(
      (
        await f.pool.query('SELECT * FROM attempts WHERE task_id=$1 AND external_job_id IS NOT NULL', [
          task.id,
        ])
      ).rowCount,
      0,
    )
    assert.equal(
      (await f.pool.query('SELECT * FROM file_comments WHERE source_ref=$1', [r.source_ref])).rowCount,
      0,
    )
    console.log(
      'Connector protocol fixture',
      JSON.stringify({
        task: task.id,
        attempt: detail.attempts[0].id,
        turns: 2,
        denied: '../.gitconfig',
        gpu: 0,
        comments: 0,
      }),
    )
    await grant(true, false)
    await A.get(read(r), 403)
    await A.get(down(r), 403)
    await grant(true)
    const renewed = { ...r, source_ref: (await sources()).source_ref }
    assert.notEqual(renewed.source_ref, r.source_ref)
    await grantChange(B, p, { agent_id: agent.id }, true)
    await A.get(read(renewed), 403)
    await A.get(down(renewed), 403)
  } finally {
    client.disconnect()
    inbox.close()
  }
})
test('authorship, undo + expiry, no cached body or cascade, explicit task once, two rounds immutable on disk', async () => {
  const route = p + '/comments'
  const body = '需复核 ' + randomUUID()
  const note = await B.post(route, {
    ...ref,
    body,
    anchor_json: { type: 'text', quote: '配置差异报告' },
    content_sha256: sha(html),
    author_id: A.me.id,
  })
  const url = route + '/' + note.id
  const reply = await A.post(route, { ...ref, parent_comment_id: note.id, body: '我来核对' })
  const other = route + '/' + reply.id
  await B.request('PATCH', other, { body: 'forged' }, undefined, undefined, 403)
  await B.request('DELETE', other, undefined, undefined, undefined, 403)
  await A.request('PATCH', url, { mark_hidden: true }, undefined, undefined, 403)
  await A.request('DELETE', url, undefined, undefined, undefined, 403)
  await B.request('PATCH', url, { mark_hidden: true }, note.version)
  const get = () => A.get(comments(ref))
  assert(
    (await get()).some((n: typeof note) => n.mark_hidden && n.body === body && n.author_id === B.me.id),
  )
  await B.request('PATCH', url, { body: 'changed' }, 1, undefined, 412)
  await B.request('PATCH', url, {
    body: body + ' @alice',
    mentions_json: [
      { type: 'member', id: A.me.id },
      { type: 'member', id: D.me.id },
    ],
  })
  const taskBody = {
    title: '核对这次评测',
    goal: '核对公开摘要',
    assignee_user_id: B.me.id,
    dispatch: true,
  }
  await A.post(url + '/to-task', { ...taskBody, requires_gpu: true }, undefined, 422)
  const key = randomUUID()
  const tasks = await Promise.all(
    Array.from({ length: 5 }, () => A.post(url + '/to-task', taskBody, undefined, 200, key)),
  )
  assert.equal(new Set(tasks.map((t) => t.id)).size, 1)
  await A.post(url + '/to-task', taskBody, undefined, 409)
  const task = tasks[0]
  assert.equal(task.linked_task_id, task.id)
  assert.equal(task.requires_code_write, false)
  assert.equal(task.requires_gpu, false)
  const t = p + '/tasks/' + task.id
  const source = join(repo.server, 'report.html')
  const send = (version: number) =>
    B.post(
      t + '/deliveries',
      {
        generation: 1,
        summary: '交付结果',
        files: [{ name: 'report.html', content_base64: readFileSync(source).toString('base64') }],
      },
      version,
    )
  const first = await send(task.version)
  writeFileSync(source, 'OVERWRITTEN')
  const rejected = await A.post(
    t + '/deliveries/1/review',
    { decision: 'rejected', comment: '核对模板' },
    first.version,
  )
  const second = await send(rejected.version)
  await A.post(t + '/deliveries/2/review', { decision: 'approved' }, second.version)
  const hash = sha(html)
  const evidence = join(f.evidenceDir, hash)
  const original = await raw(t + '/deliveries/1/evidence/' + hash)
  assert.equal(await original.text(), html)
  assert.equal(sha(readFileSync(evidence)), hash)
  assert.equal(statSync(evidence).mode & 0o777, 0o444)
  assert.equal((await A.get(t)).deliveries[1].evidence_manifest_json[0].sha256, sha('OVERWRITTEN'))
  console.log(
    'Delivery',
    JSON.stringify({ task: task.id, round1: hash, round2: sha('OVERWRITTEN'), mode: '0444' }),
  )
  await B.request('DELETE', url)
  assert.deepEqual(await get(), [])
  const originalDiscussion = async () =>
    (await A.get(route + '/history' + q({ ...ref, content_sha256: hash }))).rows
  const [deleted, kept] = await originalDiscussion()
  assert(deleted.deleted_at && !deleted.body && !deleted.deleted_body_snapshot)
  assert.equal(kept.id, reply.id)
  assert.equal(deleted.linked_task_id, task.id)
  assert.equal(deleted.task.stage, 'done')
  assert.deepEqual(
    deleted.task.deliveries.map((r: { review_decision: string }) => r.review_decision),
    ['rejected', 'approved'],
  )
  assert.equal((await A.get(route + '?task_id=' + task.id))[0].id, note.id)
  await A.post(url + '/restore', {}, undefined, 403)
  await B.post(url + '/restore')
  const [restored] = await originalDiscussion()
  assert.equal(restored.body, body + ' @alice')
  assert.deepEqual(restored.mentions_json, [{ type: 'member', id: A.me.id }])
  assert.equal((await originalDiscussion()).length, 2)
  await B.request('DELETE', url)
  await f.pool.query(
    "UPDATE file_comments SET undo_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [note.id],
  )
  await B.post(url + '/restore', {}, undefined, 409)
  const purged = (await f.pool.query('SELECT * FROM file_comments WHERE id=$1', [note.id])).rows[0]
  assert(!purged.deleted_body_snapshot && !purged.body && !purged.undo_expires_at)
  assert.equal(purged.linked_task_id, task.id)
  assert.equal(
    (
      await f.pool.query(
        'SELECT * FROM task_events WHERE response_json::text LIKE $1 OR payload_json::text LIKE $1',
        ['%' + body + '%'],
      )
    ).rowCount,
    0,
  )
  await assert.rejects(f.pool.query('DELETE FROM file_comments WHERE id=$1', [note.id]), {
    code: '23514',
  })
})
test('freeform @, stale source hash, image/PDF bounds, author re-anchor, reply file binding', async () => {
  const route = p + '/comments'
  const count = (await B.get(p + '/tasks')).length
  const item = await B.post(route, { ...ref, body: '@not_a_user_123' })
  const comment = (await A.get(comments(ref))).find((r: { id: string }) => r.id === item.id)
  assert.equal(comment.body, '@not_a_user_123')
  assert.deepEqual(comment.mentions_json, [])
  assert.equal((await B.get(p + '/tasks')).length, count)
  await A.post(
    route,
    { ...ref, file_path: 'xss.html', parent_comment_id: item.id, body: 'wrong file' },
    undefined,
    404,
  )
  await B.post(route, { ...ref, body: 'stale', content_sha256: sha('old') }, undefined, 409)
  const file_path = 'note.txt'
  const input = { ...ref, file_path }
  const path = join(repo.server, file_path)
  writeFileSync(path, 'first')
  const n = await A.post(route, {
    ...input,
    body: 'inspect',
    anchor_json: { type: 'text', quote: 'first' },
  })
  writeFileSync(path, 'second')
  const edit = { anchor_json: { type: 'text', quote: 'second' }, content_sha256: sha('second') }
  await B.request('PATCH', route + '/' + n.id, edit, 1, undefined, 403)
  await A.request('PATCH', route + '/' + n.id, edit, 1)
  assert.equal((await A.get(comments(input)))[0].anchor_json.quote, 'second')
  for (const anchor_json of [
    { type: 'image', rect: { x: 0.8, y: 0, w: 0.9, h: 1 } },
    { type: 'pdf', page: 0 },
  ])
    await A.post(route, { ...input, anchor_json, body: 'rejected' }, undefined, 422)
})
