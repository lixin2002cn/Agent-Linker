import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import type { CodeScope, Approval } from '@linker/contracts'
import { fixture, type Fixture, type Session } from './harness.ts'
import { lab, git, waitFor } from './ops-fixture.ts'
import { hash, canonical, tx } from '../apps/server/src/db.ts'
import { propose, saveSuggestion } from '../apps/server/src/code-proposals.ts'
import { prepare, publish } from '../apps/server/src/write.ts'

let f: Fixture, local: Awaited<ReturnType<typeof lab>>, a: Session, b: Session, p: string, id: string
const task = { title: '核对代码发布', goal: '提交限定文件', dispatch: true, requires_code_write: true }
const changes = [{ path: 'src/test.txt', content: 'version 2' }]
const repo = 'group/paper'
const scope = (allow_pr = false) => ({
  repo,
  base_sha: local.sha,
  allowed_paths: ['src/'],
  summary: '提交复核',
  allow_push: true,
  allow_pr,
  expires_at: new Date(Date.now() + 3600000).toISOString(),
})
const native = globalThis.fetch
const calls: string[] = []
let pull: object | undefined,
  unavailable = false
before(async () => {
  f = await fixture(false, true)
  a = await f.login('project-owner', 9612)
  b = await f.login('peer', 9633)
  ;({ id } = await a.post('/projects', { name: '发布核对', prefix: 'PUB' }))
  p = '/projects/' + id
  const invite = await a.post(p + '/invitations', { target_github_login: b.me.github_login })
  await b.post('/invitations/' + invite.token + '/accept')
  local = await lab(f, id)
  f.ops.projects[id].repositories[repo] = local.bare
  f.ops.githubToken = crypto.randomUUID()
  globalThis.fetch = async (input, options) => {
    if (String(input).startsWith(f.base + '/')) return native(input, options)
    assert.equal(String(input).split('?')[0], 'https://api.github.com/repos/' + repo + '/pulls')
    calls.push(options!.method!)
    if (options!.method === 'POST') throw Error('reply lost')
    return unavailable ? new Response('', { status: 503 }) : Response.json(pull ? [pull] : [])
  }
})
after(async () => {
  if (f) await f.close()
  local?.close()
  globalThis.fetch = native
})

function advanceBase() {
  const next = git(
    local.bare,
    '-c',
    'user.name=Sample',
    '-c',
    'user.email=sample@localhost',
    'commit-tree',
    'main^{tree}',
    '-p',
    'main',
    '-m',
    'new baseline',
  )
  git(local.bare, 'update-ref', 'refs/heads/main', next)
  return next
}

test('A changed baseline invalidates execution, a permitted reviewer can revoke and resubmit', async () => {
  const t = await a.post(p + '/tasks', task)
  const path = p + '/tasks/' + t.id + '/approvals'
  const body = { generation: 1, kind: 'code_write', scope: scope(), changes }
  const approval = await a.post(path, body, t.version)
  const url = path + '/' + approval.id
  await a.post(url + '/revoke', { generation: 1 }, approval.version, 409)
  const accepted = await a.post(
    url + '/decide',
    { decision: 'approved', proposal_sha256: approval.proposal_sha256 },
    approval.version,
  )
  const next = advanceBase()
  try {
    await a.post(url + '/execute', { generation: 1, scope: approval.scope_json }, accepted.version, 409)
    await b.post(url + '/revoke', { generation: 1 }, accepted.version, 403)
    const revoked = await a.post(url + '/revoke', { generation: 1 }, accepted.version)
    const fresh = await a.post(
      path,
      { ...body, scope: { ...body.scope, base_sha: next } },
      revoked.version,
    )
    assert.notEqual(fresh.id, approval.id)
    assert.notEqual(fresh.proposal_sha256, approval.proposal_sha256)
    assert.equal(fresh.status, 'pending')
  } finally {
    git(local.bare, 'update-ref', 'refs/heads/main', local.sha)
  }
})

// Seed an approved, immutable proposal so a local bare repository can exercise
// the GitHub PR flow. The public API correctly forbids PRs on local targets.
async function approved(allow_pr: boolean) {
  calls.length = 0
  unavailable = false
  pull = undefined
  const t = await a.post(p + '/tasks', task)
  const path = p + '/tasks/' + t.id
  const aid = crypto.randomUUID()
  const s: CodeScope = {
    ...scope(allow_pr),
    target_branch: 'agent-linker/PUB-' + t.seq_no + '/' + aid.slice(0, 8),
  }
  const cmd = {
    actor: { user: a.me.id },
    project: id,
    version: t.version,
    key: crypto.randomUUID(),
    path,
    body: {},
  }
  const suggestion = await propose(f.context, cmd, t.id, s, changes)
  await tx(f.pool, async (db) => {
    await db.query(
      `INSERT INTO approvals(id,project_id,task_id,generation,kind,scope_json,scope_hash,requester_id,expires_at,binding_hash,proposal_sha256,status,approver_id,decided_at)
      VALUES($1,$2,$3,1,'code_write',$4,$5,$6,$7,$8,$9,'approved',$6,clock_timestamp())`,
      [
        aid,
        id,
        t.id,
        s,
        hash(canonical({ scope: s, task_id: t.id, generation: 1, kind: 'code_write' })),
        a.me.id,
        s.expires_at,
        suggestion.binding,
        suggestion.sha,
      ],
    )
    await saveSuggestion(db, cmd, aid, suggestion)
  })
  const url = path + '/approvals/' + aid
  const operation = async () => (await a.get(path + '/operations'))[0] as Approval
  const execute = () => a.post(url + '/execute', { generation: 1, scope: s }, t.version)
  const check = async (
    action: string,
    sha: string,
    observed_sha?: string | null,
    expected?: number,
    actor = a,
  ) =>
    actor.post(
      url + '/reconcile',
      { generation: 1, commit_sha: sha, action, observed_sha },
      (await actor.get(path)).version,
      expected,
    )
  return { t, path, aid, s, operation, execute, check }
}

test('A changed baseline at final preflight is a proven non-write', async () => {
  const { s, aid } = await approved(false)
  const work = await prepare(f.context, id, s, changes)
  try {
    advanceBase()
    const result = await publish(f.context, id, s, work.result, { root: work.root, approval: aid })
    assert.equal(result.phase, 'no_write')
    assert.equal(result.reason, 'baseline_changed')
    assert.equal(git(local.bare, 'branch', '--list', s.target_branch), '')
  } finally {
    git(local.bare, 'update-ref', 'refs/heads/main', local.sha)
    await work.clean()
  }
})

test('A lost PR reply is recovered by exact SHA and PR, without resending', async () => {
  const { operation, s, execute, check } = await approved(true)
  await execute()
  const first = await operation()
  const r = first.op_result_json
  assert.equal(first.op_state, 'uncertain')
  assert.equal(r.phase, 'pr_pending')
  assert.equal(r.pr_checked, true)
  assert.equal(git(local.bare, 'rev-parse', s.target_branch), r.commit_sha)
  assert.equal(first.stop_proof_json, null)
  await check('check', r.commit_sha!, undefined, 403, b)
  pull = {
    html_url: 'https://github.com/' + repo + '/pull/42',
    head: { sha: local.sha, ref: s.target_branch },
    base: { ref: 'main' },
  }
  await check('check', r.commit_sha!)
  assert.equal((await operation()).stop_proof_json, null)
  pull = {
    html_url: 'https://github.com/' + repo + '/pull/42',
    head: { sha: r.commit_sha, ref: s.target_branch },
    base: { ref: 'main' },
  }
  const completed = await waitFor(operation, (x) => x.op_state === 'completed')
  assert.equal(completed.op_result_json.pr_url, 'https://github.com/' + repo + '/pull/42')
  assert.equal(calls.filter((x) => x === 'POST').length, 1)
})

test('An incomplete PR can only close after a fresh, affirmative check, preserving the pushed branch', async () => {
  const { operation, s, execute, check, path } = await approved(true)
  await execute()
  const { commit_sha } = (await operation()).op_result_json
  unavailable = true
  await check('close_incomplete', commit_sha!, commit_sha, 409)
  assert.equal((await operation()).stop_proof_json, null)
  unavailable = false
  await check('check', commit_sha!)
  await check('close_incomplete', commit_sha!, null, 409)
  await check('close_incomplete', commit_sha!, commit_sha)
  const partial = await operation()
  assert.equal(partial.op_state, 'failed')
  assert.equal(partial.stop_proof_json?.incomplete, true)
  assert.equal(partial.stop_proof_json?.pushed, true)
  assert.equal((await a.get(path)).stage, 'waiting_approval')
  assert.equal(git(local.bare, 'rev-parse', s.target_branch), commit_sha)
  assert.equal(calls.filter((x) => x === 'POST').length, 1)
})

test('A stranded prepared reservation closes without writing, an attempted push requires review', async () => {
  for (const phase of ['prepared', 'push_sent']) {
    const { operation, s, aid, check } = await approved(false)
    const work = await prepare(f.context, id, s, changes)
    await work.clean()
    await f.pool.query(
      `UPDATE approvals SET status='used',used_at=clock_timestamp()-interval '3 minutes',
      batch_id=gen_random_uuid(),external_op_id=gen_random_uuid(),executor_kind='git',op_state='submitting',op_result_json=$2 WHERE id=$1`,
      [aid, { ...work.result, phase }],
    )
    const result = await waitFor(operation, (v) => v.op_state !== 'submitting')
    if (phase === 'prepared') {
      assert.equal(result.stop_proof_json?.never_submitted, true)
      assert.equal(result.op_state, 'failed')
    } else {
      assert.equal(result.op_state, 'uncertain')
      assert.equal(result.op_result_json.observed_sha, null)
      assert.equal(result.stop_proof_json, null)
      await check('close_incomplete', work.result.commit_sha, null)
      assert.equal((await operation()).stop_proof_json?.incomplete, true)
    }
    assert.equal(git(local.bare, 'branch', '--list', s.target_branch), '')
  }
})
