import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, type Fixture, type Session } from './harness.ts'
import { lab, git } from './ops-fixture.ts'
import { mcpClient } from './mcp-client.ts'
import type { Approval } from '@linker/contracts'
import { grantChange } from './grants.ts'
let f: Fixture,
  a: Session,
  b: Session,
  p: string,
  id: string,
  local: Awaited<ReturnType<typeof lab>>,
  agent: string,
  client: Awaited<ReturnType<typeof mcpClient>>
const changes = [
  { path: 'src/value.txt', content: 'proposal-' + crypto.randomUUID() },
  { path: 'README.md', content: null },
]
const task = { title: '代码变更', goal: '按基线复核', dispatch: true, requires_code_write: true }
const ready = () => a.get(p + '/write-readiness')
const request = (t: { id: string; version: number }, files: typeof changes | undefined) =>
  client.callTool({
    name: 'request_approval',
    arguments: {
      project_id: id,
      task_id: t.id,
      idempotency_key: crypto.randomUUID(),
      version: t.version,
      generation: 1,
      kind: 'code_write',
      scope: {
        repo: 'paper',
        base_sha: local.sha,
        allowed_paths: ['src/', 'README.md'],
        summary: '提交复核',
        allow_push: true,
        allow_pr: false,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      },
      changes: files,
    },
  })
before(async () => {
  f = await fixture(false, true)
  a = await f.login('project-admin', 9001)
  b = await f.login('author', 9002)
  ;({ id } = await a.post('/projects', { name: '代码审阅', prefix: 'CR' }))
  p = '/projects/' + id
  const inv = await a.post(p + '/invitations', { target_github_login: b.me.github_login })
  await b.post('/invitations/' + inv.token + '/accept')
  ;({ id: agent } = await b.post('/me/agents', { kind: 'codex', name: '协作工具', mode: 'mcp' }))
  await b.post(p + '/agents', { agent_id: agent })
  const { token } = await b.post('/me/agents/' + agent + '/mcp-token', { access: 'collaborate' })
  client = await mcpClient(f.base, token)
})
after(async () => {
  await client?.close()
  local?.close()
  if (f) await f.close()
})

test('Unavailable targets block creation and dispatch, restored configuration unblocks existing work', async () => {
  assert.equal((await ready()).ready, false)
  await a.post(p + '/tasks', task, undefined, 403)
  local = await lab(f, id)
  assert.equal((await ready()).ready, true)
  const t = await a.post(p + '/tasks', { ...task, dispatch: false })
  f.ops.projects[id].repositories.paper = f.root
  assert.equal((await ready()).ready, false)
  await a.post(p + '/tasks/' + t.id + '/dispatch', {}, t.version, 403)
  f.ops.projects[id].repositories.paper = local.bare
  await a.post(p + '/tasks/' + t.id + '/dispatch', {}, t.version)
})

test('MCP proposes per-file changes, only the approved baseline and contents reach a new branch', async () => {
  const t = await a.post(p + '/tasks', task)
  assert((await request(t, undefined)).isError)
  const response = await request(t, changes)
  assert(!response.isError, JSON.stringify(response))
  const approval = response.structuredContent as unknown as Approval
  const path = p + '/tasks/' + t.id,
    url = path + '/approvals/' + approval.id
  assert(!JSON.stringify(response).includes(changes[0].content!))
  await b.get(url + '/proposal', 403)
  const proposal = await a.get(url + '/proposal')
  assert.equal(proposal.proposal_sha256, approval.proposal_sha256)
  assert.equal(proposal.patches.length, 2)
  assert(proposal.patches.some((p: { diff: string }) => p.diff.includes('+' + changes[0].content)))
  assert(proposal.patches.some((p: { diff: string }) => p.diff.includes('deleted file')))
  await assert.rejects(
    f.pool.query("UPDATE code_proposals SET changes='[]' WHERE approval_id=$1", [approval.id]),
    { code: '23514' },
  )
  const version = (await a.get(path)).version
  await a.post(url + '/decide', { decision: 'approved' }, version, 403)
  await a.post(url + '/decide', { decision: 'approved', proposal_sha256: '1'.repeat(64) }, version, 403)
  const accepted = await a.post(
    url + '/decide',
    { decision: 'approved', proposal_sha256: proposal.proposal_sha256 },
    version,
  )
  const payload = { generation: 1, scope: approval.scope_json }
  await a.post(
    url + '/execute',
    { ...payload, changes: [{ ...changes[0], content: 'substitute' }] },
    accepted.version,
    403,
  )
  assert.equal(git(local.bare, 'branch', '--list', 'agent-linker/*'), '')
  await a.post(url + '/execute', payload, accepted.version)
  const [op] = await a.get(path + '/operations')
  assert.equal(op.op_result_json.diff_sha256, proposal.diff_sha256)
  assert.equal(git(local.bare, 'show', op.op_result_json.branch + ':src/value.txt'), changes[0].content)
  assert.equal(git(local.bare, 'rev-parse', 'main'), local.sha)
})

test('Revoking a proposing Agent stops a later decision from approving that proposal', async () => {
  const t = await a.post(p + '/tasks', task)
  const approval = (await request(t, changes)).structuredContent as unknown as Approval
  await grantChange(b, p, { agent_id: agent }, true)
  await grantChange(b, p, { agent_id: agent })
  const path = p + '/tasks/' + t.id
  await a.post(
    path + '/approvals/' + approval.id + '/decide',
    { decision: 'approved', proposal_sha256: approval.proposal_sha256 },
    (await a.get(path)).version,
    403,
  )
})
