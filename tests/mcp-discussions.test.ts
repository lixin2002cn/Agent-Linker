import { grantChange } from './grants.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { Detail, FileComment, TaskThread } from '@linker/contracts'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { z } from 'zod'
import { discussionTools } from '../apps/server/src/mcp-discussions.ts'
import { fixture, type Fixture, type Session } from './harness.ts'
import { materials, legacyPrivateComment } from './files.ts'
import { mcpClient } from './mcp-client.ts'

let f: Fixture,
  owner: Session,
  peer: Session,
  pid: string,
  project: string,
  agent: string,
  client: Client,
  reader: Client
let repo: ReturnType<typeof materials>
const file = { source_type: 'server_dir', source_ref: '资料', file_path: '校验.md' } as const
const query = '?' + new URLSearchParams(file)
type Tools = typeof discussionTools
async function run<K extends keyof Tools>(name: K, args: Record<string, unknown>, who = client) {
  const r = await who.callTool({ name, arguments: { project_id: pid, ...args } })
  assert(!r.isError, JSON.stringify(r))
  return discussionTools[name].output.parse(r.structuredContent) as z.output<Tools[K]['output']>
}
async function denied(name: keyof Tools, args: Record<string, unknown>, who = client) {
  const r = await who.callTool({ name, arguments: { project_id: pid, ...args } })
  assert(r.isError, 'Expected ' + name + ' to fail')
  assert(!JSON.stringify(r).includes('private-canary'))
}
const comments = (): Promise<FileComment[]> => owner.get(project + '/comments' + query)
before(async () => {
  f = await fixture()
  owner = await f.login('leader', 8151)
  peer = await f.login('helper', 8152)
  pid = (await owner.post('/projects', { prefix: 'LLM', name: '语言模型评估' })).id
  project = '/projects/' + pid
  const inv = await owner.post(project + '/invitations', { target_github_login: peer.me.github_login })
  await peer.post('/invitations/' + inv.token + '/accept')
  repo = materials(f, pid)
  writeFileSync(join(repo.server, file.file_path), '模板对照')
  await owner.request('PATCH', project, { server_dirs_json: ['资料'], git_source: 'lab' }, (await owner.get(project)).settings_version)
  for (const access of ['read', 'collaborate'] as const) {
    const a = await peer.post('/me/agents', { name: '复核-' + access, kind: 'codex', mode: 'mcp' })
    await peer.post(project + '/agents', { agent_id: a.id })
    const token = await peer.post('/me/agents/' + a.id + '/mcp-token', { access })
    const sdk = await mcpClient(f.base, token.token)
    if (access === 'collaborate') {
      client = sdk
      agent = a.id
    } else reader = sdk
  }
})
after(async () => {
  await Promise.all([client?.close(), reader?.close()])
  await f?.close()
})
test('MCP project conversations retain real authors, chronology and approvals without consuming owner unreads or resuming work', async () => {
  const task = await owner.post(project + '/tasks', {
    title: '核对评测范围',
    goal: '比较两种模板',
    dispatch: true,
    assignee_user_id: peer.me.id,
  })
  const taskPath = project + '/tasks/' + task.id
  await peer.post(taskPath + '/questions', { generation: 1, question: '固定随机种子吗？' }, task.version)
  const before: Detail = await owner.get(taskPath)
  const question = before.events.at(-1)!
  const feedback = {
    task_id: task.id,
    body: '@leader 建议固定',
    mentions: [{ type: 'member', id: owner.me.id }],
    reply_to: question.id,
    idempotency_key: randomUUID(),
  }
  await denied('post_comment', feedback, reader)
  await denied('post_comment', { ...feedback, actor_user_id: owner.me.id })
  const sent = await Promise.all([run('post_comment', feedback), run('post_comment', feedback)])
  assert.deepEqual(sent[0], sent[1])
  assert.equal(sent[0].actor_agent_id, agent)
  await denied('post_comment', { ...feedback, body: '修改留言' })
  const after: Detail = await owner.get(taskPath)
  assert.equal(after.events.length, before.events.length + 1)
  assert.equal(after.stage, 'waiting_answer')
  assert.equal(after.version, before.version)
  assert.equal(after.events.at(-1)?.actor_agent_id, agent)
  const personal = ((await peer.get('/me/threads')) as TaskThread[]).find((x) => x.id === task.id)!
  assert(personal.agent_ids.includes(agent) && personal.unread)
  const list = await run('list_sessions', { scope: 'agent', kind: 'task', query: '评测范围' })
  assert.equal(list.sessions[0].id, task.id)
  const args = { kind: 'task', session_id: task.id }
  const first = await run('read_session', { ...args, limit: 1 }, reader)
  assert.equal(first.next_offset, 1)
  assert.equal(first.messages[0].body, '比较两种模板')
  const page = await run('read_session', { ...args, offset: first.next_offset }, reader)
  const reply = page.messages.at(-1)!
  assert.equal(reply.body, feedback.body)
  assert.equal(reply.reply_to, question.id)
  assert.equal(reply.author, 'helper')
  assert.equal(reply.agent_name, '复核-collaborate')
  assert.equal(reply.id, sent[0].id)
  assert.equal((await peer.get('/me/threads'))[0].unread, true)
  await peer.request('DELETE', taskPath + '/session/messages/' + reply.id, undefined, 1, undefined, 404)
  await owner.post(
    taskPath + '/questions/' + question.id + '/answer',
    { answer: '固定为 42' },
    after.version,
  )
  const active = await peer.get(taskPath)
  await peer.post(
    taskPath + '/deliveries',
    {
      generation: active.generation,
      summary: '结果已对齐',
      files: [{ name: '报告.md', content_base64: 'YQ==' }],
    },
    active.version,
  )
  const review = await run('read_session', args)
  assert.equal(review.stage, 'in_review')
  assert.equal(review.messages.at(-1)?.body, '结果已对齐')
  assert.equal(review.messages.at(-1)?.round, 1)
})
test('MCP comments and nested file discussions round-trip with the web, preserve attribution and reopen resolved roots', async () => {
  const taskCount = (await owner.get(project + '/tasks')).length
  const original = await owner.post(project + '/comments', {
    ...file,
    body: '复核这里',
    anchor_json: { type: 'text', quote: '对照' },
  })
  const target = { file_session_id: original.id, body: '已复核', idempotency_key: randomUUID() }
  await owner.post(
    project + '/comments/' + original.id + '/resolution',
    { resolved: true },
    original.version,
  )
  await denied('post_comment', target, reader)
  await denied('post_comment', { ...target, author_id: owner.me.id })
  const posted = await run('post_comment', target)
  assert.deepEqual(posted, await run('post_comment', target))
  assert.equal(posted.session_id, original.id)
  const [root, reply] = await comments()
  assert(!root.resolved)
  assert.equal(reply.author_agent_id, agent)
  assert.equal(reply.author_agent_name, '复核-collaborate')
  assert.equal(reply.author, 'helper')
  assert.equal(reply.id, posted.id)
  assert(reply.unread_event)
  assert((await peer.get(project + '/comments' + query))[1].unread_event)
  await peer.request(
    'PATCH',
    project + '/comments/' + reply.id,
    { body: '本人修改' },
    reply.version,
    undefined,
    403,
  )
  const nested = await owner.post(project + '/comments', {
    ...file,
    parent_comment_id: reply.id,
    body: '问题解决',
  })
  const more = await run('post_comment', {
    ...target,
    body: '收到',
    reply_to: nested.id,
    idempotency_key: randomUUID(),
  })
  const other = await run('post_comment', { file, body: '另一个问题', idempotency_key: randomUUID() })
  await denied('post_comment', { ...target, reply_to: other.id, idempotency_key: randomUUID() })
  await denied('post_comment', { ...target, task_id: randomUUID() })
  await denied('post_comment', {
    file,
    body: '内容已过期',
    content_sha256: '0'.repeat(64),
    idempotency_key: randomUUID(),
  })
  const threads = await run('list_sessions', { kind: 'file', scope: 'agent' })
  assert.equal(threads.total, 2)
  assert.equal(threads.sessions.find((s) => s.id === original.id)?.preview, '收到')
  const session = await run('read_session', { kind: 'file', session_id: original.id }, reader)
  assert.equal(session.messages.length, 4)
  assert.equal(session.messages[1].agent_name, '复核-collaborate')
  assert.equal(session.messages.at(-1)?.id, more.id)
  assert.equal(session.messages.at(-1)?.reply_to, nested.id)
  const list = await run('list_comments', { ...file, limit: 2 }, reader)
  assert.equal(list.next_offset, 2)
  assert.equal(list.comments[0].anchor_json?.type, 'text')
  assert((await comments())[1].unread_event)
  await peer.request('DELETE', project + '/comments/' + reply.id)
  const deleted = await run('read_session', { kind: 'file', session_id: original.id })
  assert.equal(deleted.messages[1].body, null)
  assert(deleted.messages[1].deleted)
  assert.equal(deleted.messages[2].reply_to, reply.id)
  assert(!JSON.stringify(deleted).includes('已复核'))
  assert.equal((await owner.get(project + '/tasks')).length, taskCount)
})
test('MCP pins Git discussions, filters sensitive paths and loses file access immediately when the source is removed', async () => {
  const git = {
    source_type: 'github',
    source_ref: 'lab',
    file_path: 'notes/计划.md',
    commit_sha: repo.initial,
  }
  const item = await run('post_comment', { file: git, body: '原版', idempotency_key: randomUUID() })
  repo.write('notes/计划.md', '已更新')
  const latest = repo.commit('切换版本')
  assert.equal((await run('list_comments', { ...git, commit_sha: latest })).comments.length, 0)
  assert.equal(
    (await run('read_session', { kind: 'file', session_id: item.id })).file?.commit_sha,
    repo.initial,
  )
  await denied('post_comment', {
    file: { ...git, commit_sha: latest },
    body: '版本不匹配',
    reply_to: item.id,
    idempotency_key: randomUUID(),
  })
  const secret = { ...file, file_path: 'private.pem' }
  writeFileSync(join(repo.server, 'private.pem'), 'private-canary')
  await owner.post(project + '/comments', { ...secret, body: 'private-canary' }, undefined, 403)
  const personal = await legacyPrivateComment(f, pid, owner.me.id, secret.file_path, 'private-canary')
  await denied('read_session', { kind: 'file', session_id: personal.id })
  await denied('list_comments', secret)
  await denied('post_comment', { file: secret, body: '不可评论', idempotency_key: randomUUID() })
  assert(!JSON.stringify(await run('list_sessions', {})).includes('private-canary'))
  const data = { file, body: '已确认', idempotency_key: randomUUID() }
  const web = await run('post_comment', data)
  await owner.request('PATCH', project, { server_dirs_json: [] })
  await denied('list_comments', file)
  await denied('read_session', { kind: 'file', session_id: web.id })
  await denied('post_comment', data)
  const list = await run('list_sessions', { kind: 'file' })
  assert.deepEqual(
    list.sessions.map((s) => s.id),
    [item.id],
  )
})
test('MCP does not inherit an owner’s other projects, and removal revokes replayed writes and current reads', async () => {
  const other = await peer.post('/projects', { prefix: 'PRIVATE', name: '未授权' })
  const sibling = await peer.post('/projects/' + other.id + '/tasks', {
    title: 'private-canary',
    goal: 'private-canary',
    dispatch: true,
  })
  await denied('list_sessions', { project_id: other.id })
  await denied('read_session', { kind: 'task', session_id: sibling.id })
  await denied('post_comment', { task_id: sibling.id, body: '越权', idempotency_key: randomUUID() })
  const task = await owner.post(project + '/tasks', {
    title: '最后一项',
    goal: '验证撤权',
    dispatch: true,
  })
  const feedback = { task_id: task.id, body: '一次性反馈', idempotency_key: randomUUID() }
  await run('post_comment', feedback)
  await grantChange(peer, project, { agent_id: agent }, true)
  await denied('list_sessions', {})
  await denied('read_session', { kind: 'task', session_id: task.id })
  await denied('post_comment', feedback)
  assert.equal(
    (await run('read_session', { kind: 'task', session_id: task.id }, reader)).title,
    '最后一项',
  )
})
