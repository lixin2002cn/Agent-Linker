import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Detail } from '@linker/contracts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { fileTools } from '../apps/server/src/mcp-files.ts'
import { projectTools } from '../apps/server/src/mcp-projects.ts'
import { fileQuery } from '../apps/web/src/file-links.ts'
import { fixture } from './harness.ts'
import { grantChange } from './grants.ts'
import { mcpClient } from './mcp-client.ts'
import { file_path, namesakes } from './membership-lifecycle.ts'
import { waitFor } from './ops-fixture.ts'

test('one live device in two projects loses only the departed membership, with fresh grants and immutable rounds after rejoin', async (t) => {
  const f = await fixture()
  const { owner, peer, a, b } = await namesakes(f)
  const agent = await peer.post('/me/agents', { name: '复核机', kind: 'claude' })
  const device = '/me/agents/' + agent.id
  const { code } = await peer.post(device + '/pair-code')
  const credentials = await pair(f.base.replace('http:', 'ws:'), code)
  const inbox = new Inbox(join(f.root, 'connector'))
  const dirs: Record<string, string> = {}
  for (const key of ['first', 'second']) {
    dirs[key] = join(f.root, key)
    mkdirSync(dirs[key])
    writeFileSync(join(dirs[key], file_path), '设备原件 ' + key)
  }
  const connector = new Connector(inbox, credentials, {
    kind: 'claude',
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs,
    slots: 2,
    graceMs: 500,
  })
  const { token } = await peer.post(device + '/mcp-token', { access: 'read' })
  const client = await mcpClient(f.base, token)
  t.after(async () => {
    await client.close()
    connector.disconnect()
    for (const row of inbox.status()) await connector.adapter.interrupt(String(row.attempt_id))
    await delay(100)
    inbox.close()
    await f.close()
  })
  connector.connect()
  const tools = { ...fileTools, ...projectTools }
  async function read<T extends keyof typeof tools>(name: T, args: Record<string, unknown> = {}) {
    const r = await client.callTool({ name, arguments: args })
    assert(!r.isError, JSON.stringify(r))
    assert.doesNotMatch(JSON.stringify(r), /仅供本人核对|离组前群聊|离组后群聊/)
    return tools[name].output.parse(r.structuredContent) as ReturnType<
      (typeof tools)[T]['output']['parse']
    >
  }
  async function deny(name: string, args: Record<string, unknown>, status: number) {
    const r = await client.callTool({ name, arguments: args })
    assert(r.isError && !r.structuredContent, name)
    const [item] = r.content as { text: string }[]
    assert.equal(JSON.parse(item.text).status, status, item.text)
  }
  const left = { project_id: a.id },
    kept = { project_id: b.id }
  const projects = async () => (await read('list_projects')).projects.map((p) => p.id).sort()
  const grant = (key: string) => ({ agent_id: agent.id, shared_dirs_json: [{ key, alias: 'reports' }] })
  const mount = async (project_id: string) =>
    (await read('list_files', { project_id })).sources!.find((s) => s.agent_id === agent.id)
  const message = (body: string) => owner.post(a.path + '/room/messages', { body })
  await message('入组前群聊')
  const invitation = await a.accept()
  await b.accept()
  const old = await peer.get(a.path + '/my-workspace')
  const untouched = await peer.get(b.path + '/my-workspace')
  const visible = await message('离组前群聊')
  assert.deepEqual(
    (await peer.get(a.path + '/room')).messages.map((m: { id: string }) => m.id),
    [visible.id],
  )
  await grantChange(peer, a.path, grant('first'))
  await grantChange(peer, b.path, grant('second'))
  const prev = await peer.get(a.path + '/agents/' + agent.id + '/grant')
  const baseline = await peer.get(b.path + '/agents/' + agent.id + '/grant')
  assert.deepEqual(await projects(), [a.id, b.id].sort())
  const members = (await read('list_members', left)).members
  assert.deepEqual(
    members.map((m) => [m.display_name, m.github_login, m.id]),
    [
      ['陈晨', 'lab-a', owner.me.id],
      ['陈晨', 'lab-b', peer.me.id],
    ],
  )
  const first = await a.spaces(peer),
    other = await a.spaces(owner)
  const file = (s: { source_ref: string; binding_id?: string; source_type: string }) => ({
    source_ref: s.source_ref,
    binding_id: s.binding_id,
    source_type: s.source_type,
    file_path,
  })
  await a.upload(peer, first.priv, '仅供本人核对')
  await a.upload(peer, first.own, '成员乙')
  await a.upload(owner, other.own, '成员甲')
  await a.upload(owner, first.shared, '项目档案')
  const collision = await a.upload(peer, first.shared, '误覆盖')
  assert(collision.conflict && collision.suggestion.includes('(2)'))
  await a.upload(peer, other.own, '误覆盖', 403)
  await deny('read_file', { ...left, ...file(first.priv) }, 403)
  await deny('read_file', { ...kept, ...file(first.shared) }, 403)
  assert(!(await read('list_files', left)).sources!.some((s) => s.source_ref === first.priv.source_ref))
  for (const [src, expected] of [
    [first.own, '成员乙'],
    [other.own, '成员甲'],
    [first.shared, '项目档案'],
  ] as const)
    assert.equal((await read('read_file', { ...left, ...file(src) })).content, expected)
  const oldMount = await waitFor(
    () => mount(a.id),
    (s) => !!s?.online,
  )
  const keepMount = await mount(b.id)
  assert(oldMount && keepMount)
  assert.notEqual(oldMount.binding_id, keepMount.binding_id)
  const source = { ...left, ...file(oldMount) }
  const independent = { ...kept, ...file(keepMount) }
  assert.equal((await read('read_file', source)).content, '设备原件 first')
  assert.equal((await read('read_file', independent)).content, '设备原件 second')
  await deny('read_file', { ...source, ...kept }, 403)
  const done = await a.completed()
  const delivered = { ...left, task_id: done.id, round: 1, file_index: 1 }
  const proof = await read('read_delivery', delivered)
  assert.equal(proof.file?.content, '首批数据 73')
  assert.equal(proof.review_decision, 'approved')
  await deny('read_delivery', { ...delivered, ...kept }, 404)
  const run = async (path: string) => {
    const task = await owner.post(path + '/tasks', {
      title: 'wait_for_gate',
      goal: path,
      assignee_agent_id: agent.id,
      dispatch: true,
    })
    const read = (): Promise<Detail> => owner.get(path + '/tasks/' + task.id)
    const detail = await waitFor(
      read,
      (d) =>
        d.attempts[0].status === 'running' &&
        existsSync(join(inbox.home, 'tmp', d.attempts[0].id, 'ready')),
    )
    return { task, attempt: detail.attempts[0], read }
  }
  const [active, survivor] = await Promise.all([run(a.path), run(b.path)])
  const path = a.path + '/members/' + peer.me.id
  const { impact, tasks } = await owner.get(path + '/impact')
  assert.deepEqual(
    tasks.map((task: { id: string }) => task.id),
    [active.task.id],
  )
  const removal = { action: 'remove', impact, replacement: owner.me.id }
  await owner.post(path + '/change', removal)
  const stopped = await waitFor(active.read, (d) => d.attempts[0].status === 'stopped')
  assert.equal(stopped.stage, 'todo')
  assert.equal(stopped.assignee_user_id, owner.me.id)
  assert.equal(stopped.pending_stops, 0)
  assert.equal(stopped.deliveries.length, 0)
  assert.equal(inbox.proof(active.attempt.id)?.remaining, 0)
  assert.equal((await survivor.read()).stage, 'in_progress')
  writeFileSync(join(inbox.home, 'release'), 'go')
  const retained = await waitFor(survivor.read, (d) => d.stage === 'in_review')
  assert.equal(retained.deliveries[0].attempt_id, survivor.attempt.id)
  assert.equal(retained.deliveries[0].summary, b.path)
  assert.deepEqual(await projects(), [b.id])
  await deny('read_delivery', delivered, 404)
  await deny('read_file', source, 404)
  await peer.post('/invitations/' + invitation + '/accept', {}, undefined, 409)
  await peer.get(a.path, 404)
  const boundary = await message('离组后群聊')
  await a.accept()
  const fresh = await peer.get(a.path + '/my-workspace')
  assert.notEqual(fresh.membership_id, old.membership_id)
  assert.notEqual(fresh.private_inbox, old.private_inbox)
  assert.equal(Number(fresh.room_start), boundary.seq)
  assert.deepEqual((await peer.get(a.path + '/room')).messages, [])
  await peer.get(a.path + '/room?around=' + visible.seq, 404)
  await peer.post(
    a.path + '/room/read',
    { membership_id: old.membership_id, through: visible.seq },
    undefined,
    403,
  )
  await owner.post(path + '/change', removal, undefined, 412)
  await peer.get(a.path + '/files/content?' + fileQuery({ ...first.priv, file_path }), 403)
  await a.upload(peer, first.own, '旧授权', 403)
  const freshSpace = await a.spaces(peer)
  assert.notEqual(freshSpace.own.source_ref, first.own.source_ref)
  assert.notEqual(freshSpace.priv.source_ref, first.priv.source_ref)
  assert.equal(freshSpace.shared.source_ref, first.shared.source_ref)
  await a.upload(peer, freshSpace.own, '重新加入')
  assert.deepEqual(await projects(), [b.id])
  await deny('get_project_context', left, 404)
  await deny('read_delivery', delivered, 404)
  await deny('read_file', source, 404)
  assert.deepEqual(await peer.get(a.path + '/agents'), [])
  await peer.post(
    a.path + '/agents',
    { ...grant('first'), intent: 'edit', grant_revision: prev.grant_revision },
    prev.auth_version,
    412,
  )
  assert.deepEqual((await peer.get(b.path + '/my-workspace')).membership_id, untouched.membership_id)
  assert.deepEqual(await peer.get(b.path + '/agents/' + agent.id + '/grant'), baseline)
  assert.equal((await read('read_file', independent)).content, '设备原件 second')
  await grantChange(peer, a.path, grant('first'))
  const renewal = await mount(a.id)
  assert(renewal && renewal.binding_id !== oldMount.binding_id)
  await deny('read_file', source, 403)
  await deny('read_file', { ...left, ...file(first.priv) }, 403)
  assert.equal((await read('read_file', { ...left, ...file(renewal) })).content, '设备原件 first')
  assert.equal((await read('read_file', { ...left, ...file(first.own) })).content, '成员乙')
  assert.equal((await read('read_file', { ...left, ...file(freshSpace.own) })).content, '重新加入')
  assert.deepEqual(await read('read_delivery', delivered), proof)
  const context = await read('get_project_context', left)
  assert(context.recent_deliveries.some((d) => d.task_id === done.id && d.round === 1))
  assert(context.active_tasks.some((d) => d.id === active.task.id && d.assignee_user_id === owner.me.id))
})
