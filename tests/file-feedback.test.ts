import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileFeed, FileRef, FileStats, FileThread } from '@linker/contracts'
import { fixture, type Fixture, type Session } from './harness.ts'
import { materials } from './files.ts'

let f: Fixture, a: Session, b: Session, third: Session, p: string, repo: ReturnType<typeof materials>
const ref = { source_type: 'server_dir', source_ref: '资料', file_path: '结果.md' } as const
const inbox = '/me/file-activity'
const query = (r: FileRef) =>
  '?' + new URLSearchParams(Object.entries(r).filter((x): x is [string, string] => !!x[1]))
const feed = (): Promise<FileFeed> => b.get(inbox)
const stats = (r: FileRef = ref): Promise<FileStats> => b.get(p + '/file-stats' + query(r))
const threads = (who = b): Promise<FileThread[]> => who.get(p + '/file-threads')
const watch = (watching: boolean, r: FileRef = ref) => b.post(p + '/file-watch', { ...r, watching })
const invite = async (who: Session) => {
  const inv = await a.post(p + '/invitations', { target_github_login: who.me.github_login })
  await who.post('/invitations/' + inv.token + '/accept')
}
before(async () => {
  f = await fixture()
  a = await f.login('file-author', 701)
  b = await f.login('file-reviewer', 702)
  third = await f.login('file-reader', 703)
  const { id } = await a.post('/projects', { prefix: 'FBR', name: '文件联动' })
  p = '/projects/' + id
  await invite(b)
  await invite(third)
  repo = materials(f, id)
  writeFileSync(join(repo.server, ref.file_path), '# 实验结果\n\n核对范围')
  await a.request('PATCH', p, { server_dirs_json: ['资料'], git_source: 'lab' }, (await a.get(p)).settings_version)
})
after(async () => {
  if (f) await f.close()
})

test('File watch, colored highlight, participant projection, resolve/reopen, preserved reply and read status', async () => {
  const item = await a.post(p + '/comments', {
    ...ref,
    body: '核对模板',
    anchor_json: { type: 'text', quote: '核对范围' },
    highlight_color: 'green',
  })
  const url = p + '/comments/' + item.id
  assert.equal((await threads()).length, 0)
  const [topic] = await b.get(p + '/file-threads?scope=project')
  assert.equal(topic.id, item.id)
  assert.equal(topic.mine, false)
  await watch(true)
  await watch(true)
  assert.equal((await threads())[0].unread_comment, null)
  assert.deepEqual((await stats()).watching, [ref.file_path])
  assert.equal((await feed()).unread, 0)
  assert.equal((await threads())[0].id, item.id)
  assert.equal((await threads(third)).length, 0)
  const done = await b.post(url + '/resolution', { resolved: true }, item.version)
  assert(done.resolved)
  assert.equal((await stats()).counts[0].open, 0)
  await a.post(url + '/resolution', { resolved: false }, item.version, 412)
  await b.request('PATCH', url, { highlight_color: 'blue' }, undefined, undefined, 403)
  const reply = await a.post(p + '/comments', { ...ref, parent_comment_id: item.id, body: '第二轮核对' })
  const children = await b.get(p + '/comments' + query(ref))
  assert.equal(children[0].highlight_color, 'green')
  assert.equal(children[1].root_comment_id, item.id)
  assert(!children[0].resolved)
  assert.equal((await stats()).counts[0].open, 1)
  await b.post(p + '/comments/' + reply.id + '/resolution', { resolved: true }, reply.version, 404)
  await b.post(url + '/resolution', { resolved: true }, children[0].version)
  await a.post(p + '/comments', { ...ref, parent_comment_id: reply.id, body: '继续比较' })
  const now = await feed()
  assert.equal(now.unread, 2)
  assert.equal(now.items[1].comment_id, reply.id)
  assert.equal((await stats()).counts[0].threads, 1)
  assert.equal((await stats()).counts[0].open, 1)
  await b.post(inbox + '/read', { event_id: now.items[0].event_id })
  assert.equal((await feed()).unread, 1)
  await b.post(inbox + '/read', { all: true })
  assert.equal((await feed()).unread, 0)
  await watch(false)
  assert.equal((await feed()).items.length, 0)
  await a.request('DELETE', url)
  assert.equal((await threads(a))[0].body, null)
  assert.equal((await threads()).length, 0)
  const agent = await b.post('/me/agents', { name: 'Reviewer', kind: 'codex' })
  await b.post(p + '/agents', { agent_id: agent.id })
  const tag = await a.post(p + '/comments', {
    ...ref,
    body: '@Reviewer 核对',
    mentions_json: [{ type: 'agent', id: agent.id }],
  })
  assert.deepEqual((await threads()).find((t) => t.id === tag.id)?.agent_ids, [agent.id])
  assert.equal((await threads()).find((t) => t.id === tag.id)?.unread_comment, tag.id)
  const comment = async () =>
    (await b.get(p + '/comments' + query(ref))).find((n: { id: string }) => n.id === tag.id)
  const received = await comment()
  assert(received.unread_event)
  await b.post(p + '/file-threads/read', { events: [received.unread_event] })
  assert.equal((await comment()).unread_event, null)
  assert.equal((await threads()).find((t) => t.id === tag.id)?.unread_comment, null)
  const another = await a.post(p + '/comments', {
    ...ref,
    parent_comment_id: tag.id,
    body: '请继续核对',
  })
  await b.post(p + '/file-threads/read', { events: [received.unread_event] })
  assert.equal((await threads()).find((t) => t.id === tag.id)?.unread_comment, another.id)
  assert.equal((await threads(third)).length, 0)
})

test('Default branch, SHA-specific unresolved counts and path following across commits', async () => {
  const { removed, merged } = repo.branch()
  const [project] = await a.get('/projects')
  await a.request(
    'PATCH',
    p + '/settings',
    {
      name: project.name,
      color: project.color,
      description: '',
      repository: 'lab',
      default_branch: 'review',
      code_policy: 'standard',
      code_repository: null,
    },
    project.settings_version,
  )
  const git = { source_type: 'github', source_ref: 'lab', file_path: 'notes/计划.md' } as const
  assert.equal((await a.get(p + '/files/content' + query(git))).commit_sha, removed)
  await watch(true, git)
  for (const commit_sha of [merged, removed])
    await a.post(p + '/comments', { ...git, commit_sha, body: commit_sha })
  const counts = (await stats(git)).counts
  assert.equal(counts.length, 2)
  assert(counts.every((x) => x.open === 1 && x.threads === 1))
  assert.deepEqual(
    (await feed()).items.map((n) => n.commit_sha),
    [removed, merged],
  )
  await watch(false, git)
})

test('Linked delivery feedback, browsing and annotating immutable evidence across rounds', async () => {
  await watch(true)
  const item = await a.post(p + '/comments', { ...ref, body: '生成报告' })
  const task = await a.post(p + '/comments/' + item.id + '/to-task', {
    title: '检查报告',
    goal: '结果归档',
    assignee_user_id: a.me.id,
    dispatch: true,
  })
  const taskPath = p + '/tasks/' + task.id
  const deliver = (version: number, text: string) =>
    a.post(
      taskPath + '/deliveries',
      {
        generation: 1,
        summary: text,
        files: [{ name: '结果.md', content_base64: Buffer.from(text).toString('base64') }],
      },
      version,
    )
  const first = await deliver(task.version, '首轮')
  const rework = await a.post(
    taskPath + '/deliveries/1/review',
    { decision: 'rejected', comment: '重新检查' },
    first.version,
  )
  const second = await deliver(rework.version, '次轮')
  await a.post(taskPath + '/deliveries/2/review', { decision: 'approved' }, second.version)
  assert.deepEqual(
    (await feed()).items.slice(0, 4).map((n) => n.event_type),
    ['approved', 'delivered', 'rejected', 'delivered'],
  )
  const output = { source_type: 'delivery', source_ref: 'deliveries', file_path: '' } as const
  const list = (path: string) => b.get(p + '/files' + query({ ...output, file_path: path }))
  const taskDir: string = (await list('')).entries[0].name
  assert.equal(taskDir, 'FBR-' + task.seq_no)
  assert.equal((await list(taskDir)).entries[0].name, 'r2')
  for (const [idx, text] of ['首轮', '次轮'].entries()) {
    const dir = taskDir + '/r' + (idx + 1)
    const files = await list(dir)
    assert.equal(files.delivery.summary, text)
    const path: FileRef = { ...output, file_path: dir + '/' + files.entries[0].name }
    const preview = await b.get(p + '/files/content' + query(path))
    assert.equal(preview.content, text)
    await b.get(p + '/files/download' + query(path), 403)
    await a.post(p + '/comments', { ...path, body: '检查' + text })
    assert.equal((await b.get(p + '/comments' + query(path)))[0].body, '检查' + text)
  }
  await b.get(p + '/files/content' + query({ ...output, file_path: taskDir + '/r1/missing.txt' }), 404)
  const other = await a.post('/projects', { prefix: 'FBX', name: '独立项目' })
  await a.get(
    '/projects/' +
      other.id +
      '/files/content' +
      query({ ...output, file_path: taskDir + '/r1/1-结果.md' }),
    403,
  )
})

test('Withdrawing a source hides its discussions and alerts. Rejoining does not restore subscriptions.', async () => {
  await watch(true)
  await a.request('PATCH', p, { server_dirs_json: [] })
  assert.equal((await feed()).watching, 0)
  assert.deepEqual(await threads(), [])
  await b.get(p + '/file-stats' + query(ref), 403)
  await b.post(p + '/file-watch', { ...ref, watching: true }, undefined, 403)
  await a.request('PATCH', p, { server_dirs_json: ['资料'] })
  assert.equal((await feed()).watching, 0)
  assert.deepEqual(await threads(), [])
  await watch(true)
  assert.equal((await feed()).watching, 1)
  const url = p + '/members/' + b.me.id
  const { impact } = await a.get(url + '/impact')
  await a.post(url + '/change', { action: 'remove', impact })
  await b.get(p + '/file-threads', 404)
  await b.get(p + '/file-threads?scope=project', 404)
  assert.equal((await feed()).watching, 0)
  await invite(b)
  assert.equal((await feed()).watching, 0)
})
