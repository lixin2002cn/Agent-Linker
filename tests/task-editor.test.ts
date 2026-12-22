import { materials } from './files.ts'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { detailSchema, type Detail, type Task } from '@linker/contracts'
import { fixture, type Fixture, type Session } from './harness.ts'

let f: Fixture, lead: Session, peer: Session, outside: Session, project: string, tasks: string
const draft = { title: '核对多项选择题', goal: '对照两份数据', acceptance: '提交分项统计' }
const view = async (url: string): Promise<Detail> => detailSchema.parse(await lead.get(url))
before(async () => {
  f = await fixture(false, true)
  lead = await f.login('editor-lead', 8001)
  peer = await f.login('editor-peer', 8002)
  outside = await f.login('editor-other', 8003)
  project = (await lead.post('/projects', { name: '大模型评测', prefix: 'EDIT2' })).id
  const path = '/projects/' + project
  tasks = path + '/tasks'
  const invite = await lead.post(path + '/invitations', { target_github_login: peer.me.github_login })
  await peer.post('/invitations/' + invite.token + '/accept')
  f.ops.projects[project] = { repositories: { report: materials(f,project).gitDir }, scripts: {} }
})
after(async () => {
  if (f) await f.close()
})

test('task edits preserve roles, version checks, assignment text and task references across restart', async () => {
  const task: Task = await lead.post(tasks, draft)
  const url = tasks + '/' + task.id
  assert.equal(task.goal, draft.goal + '\n\n验收要求\n' + draft.acceptance)
  const update = {
    title: '复核推理样本',
    goal: '核对样本编号',
    acceptance: '逐类报告',
    branch: 'review/samples',
    pr_url: 'https://github.com/test-owner/test-repo/pull/118',
  }
  await peer.request('PATCH', url, update, task.version, undefined, 403)
  await lead.request('PATCH', url, { stage: 'done' }, task.version, undefined, 422)
  await lead.request('PATCH', url, { owner_id: outside.me.id }, task.version, undefined, 403)
  await lead.request('PATCH', url, { pr_url: 'https://example.org/1' }, task.version, undefined, 422)
  await lead.request('PATCH', url, update, task.version)
  await lead.request('PATCH', url, { title: '过期修改' }, task.version, undefined, 412)
  await f.restart(false)
  const modified = await view(url)
  assert.equal(modified.stage, 'todo')
  assert.equal(modified.description, update.goal)
  assert.equal(modified.acceptance, update.acceptance)
  assert.equal(modified.branch, update.branch)
  assert.equal(modified.pr_url, update.pr_url)
  await lead.request('PATCH', url, { owner_id: peer.me.id }, modified.version)
  const changed = await view(url)
  assert.equal(changed.owner_id, peer.me.id)
  assert.equal(changed.goal, update.goal + '\n\n验收要求\n' + update.acceptance)
  assert.equal(changed.pr_url, update.pr_url)
  assert.equal(changed.events.at(-1)?.payload_json.previous_owner_id, lead.me.id)
  await lead.post(url + '/dispatch', {}, changed.version, 403)
  await peer.post(url + '/dispatch', {}, changed.version)
})

test('only an unreferenced draft disappears, and repeated commands cannot bring it back', async () => {
  const original = await lead.post(tasks, draft, undefined, 201, 'draft-once')
  const url = tasks + '/' + original.id
  await peer.request('DELETE', url, {}, original.version, undefined, 403)
  await lead.request('PATCH', url, { title: '新标题' }, original.version)
  await lead.request('DELETE', url, {}, original.version, undefined, 412)
  const current = await view(url)
  assert(current.can_delete)
  for (let i = 0; i < 2; i++) await lead.request('DELETE', url, {}, current.version, 'remove-once', 200)
  await lead.post(tasks, draft, undefined, 201, 'draft-once')
  await lead.get(url, 404)
  assert(!(await lead.get(tasks)).some((t: Task) => t.id === original.id))
  assert.equal(
    (
      await f.pool.query("SELECT FROM audit_logs WHERE action='draft_deleted' AND target_id=$1", [
        original.id,
      ])
    ).rowCount,
    1,
  )

  const linked = await lead.post(tasks, draft)
  const source = await lead.post(tasks, draft)
  await peer.post(tasks + '/' + source.id + '/session/messages', {
    message: '见关联任务',
    reference: linked.id.toUpperCase(),
  })
  const input = await lead.post(tasks, draft)
  const downstream = await lead.post(tasks, { ...draft, depends_on: [input.id] })
  for (const t of [source, linked, input, downstream]) {
    const path = tasks + '/' + t.id
    const state = await view(path)
    assert.equal(state.can_delete, false)
    await lead.request('DELETE', path, {}, state.version, undefined, 422)
  }
})

test('changing issued requirements waits for stop and cannot alter submitted evidence', async () => {
  const t = await lead.post(tasks, { ...draft, assignee_user_id: peer.me.id, dispatch: true })
  const url = tasks + '/' + t.id
  await lead.request('DELETE', url, {}, t.version, undefined, 422)
  const revise = { acceptance: '补齐分组统计' }
  await lead.request('PATCH', url, revise, t.version, undefined, 422)
  await lead.request('PATCH', url, { ...revise, reset_dispatch: true }, t.version)
  const paused = await view(url)
  assert.equal(paused.stage, 'todo')
  assert(!paused.can_delete)
  assert.equal(paused.pending_stops, 1)
  assert.equal(paused.attempts[0].status, 'stopping')
  assert.equal(paused.generation, t.generation + 1)
  const queued = await lead.post(url + '/dispatch', {}, paused.version)
  assert.equal(queued.stage, 'queued')
  const confirm = url + '/stops/' + paused.attempts[0].id + '/confirm-manual'
  await lead.post(confirm, { note: '无效代确认' }, queued.version, 403)
  await peer.post(confirm, { note: '已停工' }, queued.version)
  const running = await view(url)
  assert.equal(running.stage, 'in_progress')
  const report = { summary: '逐项统计', files: [{ name: 'results.md', content_base64: 'YWJj' }] }
  await peer.post(url + '/deliveries', { ...report, generation: t.generation }, running.version, 412)
  await peer.post(url + '/deliveries', { ...report, generation: running.generation }, running.version)
  const ready = await view(url)
  await lead.request(
    'PATCH',
    url,
    { goal: '覆盖历史', reset_dispatch: true },
    ready.version,
    undefined,
    422,
  )
  await lead.request('PATCH', url, { branch: 'review/latest' }, ready.version)
  const final = await view(url)
  assert.equal(final.stage, 'in_review')
  assert.deepEqual(final.deliveries, ready.deliveries)
  const source =
    '/projects/' +
    project +
    '/files/content?' +
    new URLSearchParams({
      source_type: 'delivery',
      source_ref: 'deliveries',
      file_path: 'EDIT2-' + final.seq_no + '/r1/1-results.md',
    })
  const file = await peer.get(source)
  assert.equal(file.content, 'abc')
  assert.equal(file.content_sha256, final.deliveries[0].evidence_manifest_json[0].sha256)
  await outside.get(source, 404)
  await lead.post(url + '/deliveries/1/review', { decision: 'approved' }, final.version)
  const done = await view(url)
  assert.equal(done.stage, 'done')
  await lead.request('PATCH', url, { branch: 'post-review' }, done.version, undefined, 422)
})

test('editing the approved scope revokes unused write authority and respects the project switch', async () => {
  const order = { ...draft, requires_code_write: true, dispatch: true, branch: 'review/untrusted' }
  const t = await lead.post(tasks, order)
  const url = tasks + '/' + t.id
  const approval = await peer.post(
    url + '/approvals',
    {
      kind: 'code_write',
      generation: t.generation,
      scope: {
        repo: 'report',
        base_sha: 'a'.repeat(40),
        allowed_paths: ['src/'],
        summary: '修正评分',
        allow_push: false,
        allow_pr: false,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      },
    },
    t.version,
  )
  assert.notEqual(approval.scope_json.target_branch, order.branch)
  await lead.post(
    url + '/approvals/' + approval.id + '/decide',
    { decision: 'approved' },
    (await view(url)).version,
  )
  const approved = await view(url)
  assert.equal(approved.approvals[0].status, 'approved')
  await lead.request('PATCH', url, { goal: '重新核对计数', reset_dispatch: true }, approved.version)
  const revised = await view(url)
  assert.equal(revised.approvals[0].status, 'revoked')
  assert.equal(revised.stage, 'todo')
  assert.equal((await lead.post(url + '/dispatch', {}, revised.version)).stage, 'waiting_approval')
  await f.pool.query("UPDATE projects SET code_policy='off' WHERE id=$1", [project])
  await lead.post(tasks, order, undefined, 403)
})
