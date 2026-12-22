import { grantChange } from './grants.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, type Fixture, type Session } from './harness.ts'
import { mcpClient } from './mcp-client.ts'
import { materials, legacyPrivateComment } from './files.ts'
import { projectTools } from '../apps/server/src/mcp-projects.ts'
import { fileTools } from '../apps/server/src/mcp-files.ts'
import { taskSchema } from '@linker/contracts'
import { migrate } from '../apps/server/src/db.ts'
import type { z } from 'zod'

type Client = Awaited<ReturnType<typeof mcpClient>>
type Tools = typeof projectTools
async function read<T extends keyof Tools>(client: Client, name: T, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args })
  assert(!r.isError, JSON.stringify(r))
  assert(!JSON.stringify(r).includes('do-not-share'))
  return projectTools[name].output.parse(r.structuredContent) as z.output<Tools[T]['output']>
}
async function deny(client: Client, name: string, args: Record<string, unknown>, status: number) {
  const r = await client.callTool({ name, arguments: args })
  assert(r.isError, name)
  assert.equal(r.structuredContent, undefined)
  const [error] = r.content as { text: string }[]
  assert.equal(JSON.parse(error.text).status, status, error.text)
}
async function setup(f: Fixture) {
  const owner = await f.login('lead', 991),
    peer = await f.login('researcher', 992)
  const project = await owner.post('/projects', { name: '长上下文评估', prefix: 'EVAL' })
  const pid = project.id as string,
    p = '/projects/' + pid
  const invite = await owner.post(p + '/invitations', { target_github_login: 'researcher' })
  await peer.post('/invitations/' + invite.token + '/accept')
  const privateId = (await peer.post('/projects', { name: 'do-not-share', prefix: 'HIDE' })).id
  const a = await peer.post('/me/agents', { name: '我的设备', kind: 'codex', mode: 'connector' })
  await peer.post(p + '/agents', {
    agent_id: a.id,
    work_dir_alias: 'privateBase',
    shared_dirs_json: [{ alias: 'reports', key: 'hiddenKey' }],
  })
  const path = '/me/agents/' + a.id
  return { owner, peer, privateId, pid, p, a, path }
}
async function connect(f: Fixture, user: Session, path: string, access?: 'read' | 'collaborate') {
  const { token } = await user.post(path + '/mcp-token', access ? { access } : {})
  return { client: await mcpClient(f.base, token), token }
}
test('a new MCP session discovers a project by prefix, searches board tasks and follows the briefing to a file and delivery', async (t) => {
  const f = await fixture()
  const { owner, peer, privateId, pid, p, a, path } = await setup(f)
  const { client } = await connect(f, peer, path, 'read')
  t.after(async () => {
    await client.close()
    await f.close()
  })
  const { projects, agent_id } = await read(client, 'list_projects')
  assert.equal(agent_id, a.id)
  assert.deepEqual(
    projects.map((x) => x.id),
    [pid],
  )
  assert.equal((await read(client, 'list_projects', { query: 'eval' })).projects[0].name, '长上下文评估')
  assert.equal((await read(client, 'list_projects', { query: 'HIDE' })).projects.length, 0)
  for (const name of [
    'list_members',
    'list_tasks',
    'get_project',
    'get_project_context',
    'list_sessions',
    'list_project_agents',
  ])
    await deny(client, name, { project_id: privateId }, 404)
  const ref = { project_id: pid }
  const one = await read(client, 'list_members', { ...ref, limit: 1 })
  assert.equal(one.members[0].id, owner.me.id)
  assert.equal(one.next_offset, 1)
  assert.equal(
    (await read(client, 'list_members', { ...ref, offset: one.next_offset })).members[0].id,
    peer.me.id,
  )
  const agents = await client.callTool({ name: 'list_project_agents', arguments: ref })
  assert(!agents.isError)
  assert(!/hiddenKey|privateBase|mcp_access|mcp_enabled/.test(JSON.stringify(agents)))
  const material = materials(f, pid)
  await owner.request('PATCH', p, { server_dirs_json: ['资料'], git_source: 'lab' }, (await owner.get(p)).settings_version)
  const file = { source_type: 'server_dir', source_ref: '资料', file_path: '对照.md' }
  writeFileSync(join(material.server, file.file_path), '基线 0.72')
  writeFileSync(join(material.server, 'do-not-share.pem'), 'do-not-share')
  const root = await owner.post(p + '/comments', { ...file, body: '请说明分母' })
  await owner.post(
    p + '/comments',
    { ...file, file_path: 'do-not-share.pem', body: 'do-not-share' },
    undefined,
    403,
  )
  await legacyPrivateComment(f, pid, owner.me.id, 'do-not-share.pem', 'do-not-share')
  const task = await owner.post(p + '/tasks', {
    title: '评分结果',
    goal: '汇总按题计分',
    acceptance: '提供分组数',
    assignee_user_id: peer.me.id,
    dispatch: true,
  })
  await peer.post(
    p + '/tasks/' + task.id + '/deliveries',
    {
      generation: 1,
      summary: '准确率 72%',
      files: [{ name: '分组.csv', content_base64: Buffer.from('总计,72').toString('base64') }],
    },
    task.version,
  )
  await owner.post(p + '/tasks', { title: '预备', goal: '选择模板', dispatch: false })
  const info = await read(client, 'get_project', ref)
  assert.deepEqual(
    info.stages.map((i) => i.stage),
    ['in_review', 'todo'],
  )
  const page = await read(client, 'list_tasks', { ...ref, limit: 1 })
  assert.equal(page.next_offset, 1)
  assert.notEqual(
    (await read(client, 'list_tasks', { ...ref, offset: 1 })).tasks[0].id,
    page.tasks[0].id,
  )
  for (const query of ['eval-1', '评分', '分组数', 'researcher']) {
    const { tasks } = await read(client, 'search_tasks', {
      ...ref,
      query,
      stage: 'in_review',
      assignee_user_id: peer.me.id,
    })
    assert.equal(tasks[0].id, task.id)
    assert.equal(tasks[0].round_count, 1)
  }
  assert.equal((await read(client, 'search_tasks', { ...ref, query: '%' })).tasks.length, 0)
  await deny(client, 'list_tasks', { ...ref, limit: 1000 }, 422)
  const ctx = await read(client, 'get_project_context', ref)
  assert.equal(ctx.project.role, 'member')
  assert.equal(ctx.recent_deliveries[0].summary, '准确率 72%')
  assert.equal(ctx.active_tasks.length, 2)
  assert(ctx.recent_activity.some((r) => r.event_type === 'delivered'))
  assert(ctx.discussions.some((r) => r.preview === '请说明分母'))
  assert.equal(ctx.discussed_files[0].file_path, file.file_path)
  assert.equal(ctx.discussed_files[0].open_discussions, 1)
  assert(!JSON.stringify(ctx).includes(material.server))
  const { source_type, source_ref, file_path } = ctx.discussed_files[0]
  const result = await client.callTool({
    name: 'read_file',
    arguments: { ...ref, source_type, source_ref, file_path },
  })
  assert.equal(fileTools.read_file.output.parse(result.structuredContent).content, '基线 0.72')
  const d = await client.callTool({
    name: 'read_delivery',
    arguments: { ...ref, task_id: ctx.recent_deliveries[0].task_id, round: 1, file_index: 1 },
  })
  assert.equal(fileTools.read_delivery.output.parse(d.structuredContent).file?.content, '总计,72')
  const reply = await peer.post(p + '/comments', {
    ...file,
    parent_comment_id: root.id,
    body: '按有效样本数',
  })
  await owner.request('DELETE', p + '/comments/' + root.id)
  const kept = await read(client, 'get_project_context', ref)
  assert.equal(kept.discussed_files[0].open_discussions, 1)
  assert(kept.discussions.some((r) => r.preview === '按有效样本数'))
  assert(!JSON.stringify(kept).includes('请说明分母'))
  await peer.request('DELETE', p + '/comments/' + reply.id)
  assert.equal((await read(client, 'get_project_context', ref)).discussed_files.length, 0)
  await owner.post(p + '/comments', { ...file, body: '请说明分母' })
  await owner.request('PATCH', p, { server_dirs_json: [] })
  const restricted = await read(client, 'get_project_context', ref)
  assert.equal(restricted.discussed_files.length, 0)
  assert(!JSON.stringify(restricted).includes('请说明分母'))
  await grantChange(peer, p, { agent_id: a.id }, true)
  assert.deepEqual((await read(client, 'list_projects')).projects, [])
  await deny(client, 'get_project_context', ref, 404)
})

test('read, collaborative and historical credentials are enforced at invocation and survive schema upgrades without widening access', async (t) => {
  const f = await fixture()
  const { peer, owner, pid, p, path } = await setup(f)
  const old = await connect(f, peer, path)
  t.after(async () => {
    await old.client.close()
    await f.close()
  })
  await migrate(f.pool)
  const ref = { project_id: pid }
  await deny(old.client, 'list_projects', {}, 403)
  assert.equal((await peer.get(path)).mcp_access, 'legacy')
  await peer.post(path + '/mcp-token', { access: 'admin' }, undefined, 422)
  await owner.post(path + '/mcp-token', { access: 'collaborate' }, undefined, 403)
  const reader = await connect(f, peer, path, 'read')
  await assert.rejects(() => mcpClient(f.base, old.token))
  try {
    const tools = (await reader.client.listTools()).tools
    assert(tools.every((t) => t.annotations?.readOnlyHint === true))
    for (const name of [
      'post_comment',
      'delegate_task',
      'cancel_task',
      'request_approval',
      'answer_question',
      'add_dependency',
      'submit_delivery',
    ]) {
      assert(!tools.some((t) => t.name === name))
      await deny(
        reader.client,
        name,
        { ...ref, title: '不应创建', goal: '测试', idempotency_key: randomUUID() },
        403,
      )
    }
    assert.equal((await owner.get(p + '/tasks')).length, 0)
    const response = await fetch(f.api + '/mcp', {
      method: 'POST',
      headers: { cookie: peer.cookie, 'X-CSRF-Token': peer.me.csrf_token },
    })
    assert.equal(response.status, 401)
    const web = await fetch(f.api + '/projects', {
      headers: { Authorization: 'Bearer ' + reader.token },
    })
    assert.equal(web.status, 403)
  } finally {
    await reader.client.close()
  }
  const writer = await connect(f, peer, path, 'collaborate')
  try {
    await assert.rejects(() => mcpClient(f.base, reader.token))
    const work = {
      name: 'delegate_task',
      arguments: {
        ...ref,
        title: '复核',
        goal: '统计结果',
        assignee_user_id: owner.me.id,
        idempotency_key: randomUUID(),
      },
    }
    const created = await writer.client.callTool(work)
    assert(!created.isError, JSON.stringify(created))
    const task_id = taskSchema.parse(created.structuredContent).id
    assert.equal(taskSchema.parse((await writer.client.callTool(work)).structuredContent).id, task_id)
    assert.equal((await owner.get(p + '/tasks')).length, 1)
    const message = {
      name: 'post_comment',
      arguments: { ...ref, task_id, body: '请附上样本数', idempotency_key: randomUUID() },
    }
    assert(!(await writer.client.callTool(message)).isError)
    f.context.recovery = true
    await deny(writer.client, message.name, message.arguments, 403)
    await deny(writer.client, work.name, work.arguments, 403)
    assert.equal((await read(writer.client, 'list_tasks', ref)).tasks.length, 1)
    f.context.recovery = false
    const member = p + '/members/' + peer.me.id
    const { impact } = await owner.get(member + '/impact')
    await owner.post(member + '/change', { action: 'remove', impact, replacement: owner.me.id })
    assert.deepEqual((await read(writer.client, 'list_projects')).projects, [])
    await deny(writer.client, work.name, work.arguments, 404)
    await deny(writer.client, 'get_task', { ...ref, task_id }, 404)
    await peer.request('DELETE', path + '/mcp-token')
    await assert.rejects(() => mcpClient(f.base, writer.token))
  } finally {
    await writer.client.close()
  }
})
