import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import {
  approvalDecision,
  approvalRequest,
  codeScope,
  gpuScope,
  executionInput,
  id,
  type Approval,
  type Task,
  type CodeScope,
  type GpuScope,
} from '@linker/contracts'
import {
  check,
  tx,
  hash,
  canonical,
  command,
  member,
  type Db,
  type Actor,
  type Command,
  type Context,
} from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { checkWritePolicy } from './project-management.ts'
import { advance, locked, reportReady, enqueue } from './tasks.ts'
import { overview, readiness } from './graph.ts'
import { destination, enabled, template } from './controls.ts'
import { writeTarget, writeReadiness } from './write-target.ts'
import {
  propose,
  receiptExists,
  saveSuggestion,
  prepareApproved,
  verifyAuthors,
  type Suggestion,
} from './code-proposals.ts'
import { publish, validatePath, type Commit } from './write.ts'
import { launch, poll, logTail, type Observation } from './gpu.ts'

type Entry = Approval & { binding_hash: string }
type Prepared = Awaited<ReturnType<typeof prepareApproved>>
const digest = (t: Task, kind: string, scope: unknown) =>
  hash(canonical({ scope, task_id: t.id, generation: t.generation, kind }))
const approver = (actor: Actor, role: string, t: Task) =>
  !actor.agent && !actor.device && (role === 'owner' || role === 'admin' || t.owner_id === actor.user)
function normalized(scope: CodeScope | GpuScope) {
  const expires_at = new Date(scope.expires_at).toISOString()
  return 'repo' in scope
    ? { ...scope, allowed_paths: [...new Set(scope.allowed_paths)].sort(), expires_at }
    : { ...scope, expires_at }
}
async function eligible(db: Db, t: Task) {
  check(['waiting_approval', 'todo'].includes(t.stage) && !(await reportReady(db, t)), 'forbidden')
  if (t.assignee_agent_id)
    check(
      (
        await db.query(
          `SELECT 1 FROM project_agents pa JOIN agents a ON a.id=pa.agent_id
   WHERE project_id=$1 AND agent_id=$2 AND enabled AND a.deleted_at IS NULL`,
          [t.project_id, t.assignee_agent_id],
        )
      ).rowCount,
      'forbidden',
    )
}
export async function listOperations(c: Context, actor: Actor, p: string, tid: string, used = false) {
  await member(c.pool, actor, p)
  await overview(c.pool, p, tid)
  const { rows } = await c.pool.query(
    `SELECT * FROM approvals WHERE project_id=$1 AND task_id=$2 AND (NOT $3 OR status='used') ORDER BY created_at`,
    [p, tid, used],
  )
  return rows.map(({ binding_hash, ...a }) => a)
}
export async function requestApproval(c: Context, cmd: Command, tid: string) {
  const p = cmd.project!,
    b = approvalRequest.parse(cmd.body)
  const aid = crypto.randomUUID()
  let suggestion: Suggestion | undefined
  if (b.kind === 'code_write') {
    check(!cmd.actor.agent || b.changes, 'forbidden')
    if (b.changes && !(await receiptExists(c, cmd))) {
      await member(c.pool, cmd.actor, p)
      const {
        rows: [project],
      } = await c.pool.query('SELECT prefix FROM projects WHERE id=$1', [p])
      const task = await overview(c.pool, p, tid)
      const input = codeScope.partial({ target_branch: true }).parse(b.scope)
      check(!input.target_branch, 'forbidden')
      const branch = 'agent-linker/' + project.prefix + '-' + task.seq_no + '/' + aid.slice(0, 8)
      suggestion = await propose(
        c,
        cmd,
        tid,
        normalized({ ...input, target_branch: branch }) as CodeScope,
        b.changes,
      )
    }
  } else check(!b.changes, 'invalid')
  return command(c, { ...cmd, generationCheck: { task: tid, generation: b.generation } }, async (db) => {
    const t = await locked(db, p, tid)
    enabled(c, t)
    check(cmd.version === t.version, 'stale_version', t.version)
    await eligible(db, t)
    const { kind } = b
    let scope: CodeScope | GpuScope, binding: string
    if (kind === 'code_write') {
      check(t.requires_code_write, 'forbidden')
      const { prefix } = (await db.query('SELECT prefix FROM projects WHERE id=$1', [p])).rows[0]
      const branch = 'agent-linker/' + prefix + '-' + t.seq_no + '/' + aid.slice(0, 8)
      const input = codeScope.partial({ target_branch: true }).parse(b.scope)
      check(input.target_branch === undefined || input.target_branch === branch, 'forbidden')
      scope = normalized({ ...input, target_branch: branch })
      check('repo' in scope, 'invalid')
      await checkWritePolicy(db, p, scope.repo)
      for (const path of scope.allowed_paths) validatePath(path)
      const remote = destination(c, p, scope.repo)
      check(
        !scope.allow_pr || (scope.allow_push && remote.startsWith('https://github.com/')),
        'forbidden',
      )
      binding = await writeTarget(c, db, p, scope.repo)
      if (b.changes) check(suggestion && binding === suggestion.binding, 'forbidden')
    } else {
      check(t.requires_gpu, 'forbidden')
      scope = normalized(gpuScope.parse(b.scope))
      binding = (await template(c, p, scope as GpuScope)).binding
    }
    check(Date.parse(scope.expires_at) > Date.now(), 'forbidden')
    if (suggestion)
      await db.query(
        "UPDATE approvals SET status='revoked' WHERE task_id=$1 AND kind='code_write' AND status IN ('approved','pending') AND proposal_sha256 IS NULL",
        [tid],
      )
    await db.query(
      "UPDATE approvals SET status='expired' WHERE task_id=$1 AND status IN ('pending','approved') AND expires_at<=clock_timestamp()",
      [tid],
    )
    const {
      rows: [a],
    } = await db.query(
      `INSERT INTO approvals(id,project_id,task_id,generation,kind,scope_json,scope_hash,requester_id,expires_at,binding_hash,proposal_sha256)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        aid,
        p,
        tid,
        t.generation,
        kind,
        scope,
        digest(t, kind, scope),
        cmd.actor.user,
        scope.expires_at,
        binding,
        suggestion?.sha,
      ],
    )
    if (suggestion) await saveSuggestion(db, cmd, aid, suggestion)
    const next = await advance(db, cmd.actor, t, 'waiting_approval', 'approval_requested', {
      approval_id: aid,
      kind,
    })
    delete a.binding_hash
    return { ...a, version: next.version }
  })
}
async function decide(c: Context, cmd: Command, tid: string, aid: string) {
  const p = cmd.project!
  return command(c, cmd, async (db, role) => {
    const t = await locked(db, p, tid)
    check(approver(cmd.actor, role, t), 'forbidden')
    const b = approvalDecision.parse(cmd.body)
    check(b.decision !== 'denied' || b.reason)
    const {
      rows: [a],
    } = await db.query(
      `UPDATE approvals SET status=$4,approver_id=$5,decision_reason=$6,decided_at=clock_timestamp()
     WHERE id=$1 AND task_id=$2 AND generation=$3 AND status='pending' AND expires_at>clock_timestamp() RETURNING *`,
      [aid, tid, t.generation, b.decision, cmd.actor.user, b.reason],
    )
    check(a, 'conflict')
    if (a.kind === 'code_write') {
      await checkWritePolicy(db, p, a.scope_json.repo, role)
      if (a.proposal_sha256 && b.decision === 'approved') {
        check(a.proposal_sha256 === b.proposal_sha256, 'forbidden')
        check((await writeTarget(c, db, p, a.scope_json.repo)) === a.binding_hash, 'forbidden')
        await verifyAuthors(db, p, a.id)
      }
    }
    enabled(c, t)
    await eligible(db, t)
    check(cmd.version === t.version, 'stale_version', t.version)
    check(digest(t, a.kind, a.scope_json) === a.scope_hash, 'forbidden')
    const next = await advance(db, cmd.actor, t, t.stage, 'approval_' + b.decision, {
      approval_id: aid,
      kind: a.kind,
      reason: b.reason,
    })
    delete a.binding_hash
    return { ...a, version: next.version }
  })
}

async function execute(c: Context, cmd: Command, tid: string, aid: string) {
  const p = cmd.project!
  const parsed = executionInput.safeParse(cmd.body)
  check(parsed.success, 'forbidden')
  const b = parsed.data
  let prepared: Prepared | undefined
  const fresh: Entry[] = []
  try {
    try {
      prepared = await prepareApproved(c, cmd, tid, aid, b)
    } catch (e) {
      if (!(await receiptExists(c, cmd))) throw e
    }
    const receipt = await command(
      c,
      { ...cmd, generationCheck: { task: tid, generation: b.generation } },
      async (db, role) => {
        const t = await locked(db, p, tid)
        check(approver(cmd.actor, role, t), 'forbidden')
        enabled(c, t)
        const dual = t.requires_gpu && t.requires_code_write
        const { rows } = await db.query<Entry>(
          "SELECT * FROM approvals WHERE task_id=$1 AND generation=$2 AND (id=$3 OR status='approved') ORDER BY kind FOR UPDATE",
          [tid, t.generation, aid],
        )
        const selected = rows.find((x) => x.id === aid)
        check(selected && selected.status === 'approved', 'conflict')
        check(dual === !!b.companion && (t.requires_code_write ? !!prepared : !b.changes), 'forbidden')
        check(
          rows.length === (dual ? 2 : 1) &&
            rows.every((a) => (a.kind === 'gpu' ? t.requires_gpu : t.requires_code_write)),
          'forbidden',
        )
        await eligible(db, t)
        check(!(await readiness(db, t)).blocked, 'conflict')
        check(cmd.version === t.version, 'stale_version', t.version)
        const batch = crypto.randomUUID()
        for (const a of rows) {
          const scope =
            a.id === aid ? b.scope : b.companion?.approval_id === a.id ? b.companion.scope : undefined
          check(
            scope &&
              digest(t, a.kind, normalized(scope)) === a.scope_hash &&
              digest(t, a.kind, a.scope_json) === a.scope_hash,
            'forbidden',
          )
          let executor: string
          if (a.kind === 'code_write') {
            const s = codeScope.parse(a.scope_json)
            await checkWritePolicy(db, p, s.repo, role)
            check(
              prepared && prepared.approval === a.id && a.proposal_sha256 === prepared.proposal,
              'forbidden',
            )
            check((await writeTarget(c, db, p, s.repo)) === a.binding_hash, 'forbidden')
            await verifyAuthors(db, p, a.id)
            executor = 'git'
          } else {
            const script = await template(c, p, gpuScope.parse(a.scope_json))
            check(script.binding === a.binding_hash, 'forbidden')
            executor = script.executor
          }
          const {
            rows: [op],
          } = await db.query<Entry>(
            `UPDATE approvals SET status='used',used_at=clock_timestamp(),external_op_id=$4,
        batch_id=$5,executor_kind=$6,op_state='reserved'
        WHERE id=$1 AND status='approved' AND scope_hash=$2 AND generation=$3 AND expires_at>clock_timestamp() RETURNING *`,
            [a.id, a.scope_hash, t.generation, crypto.randomUUID(), batch, executor],
          )
          check(op, 'conflict')
          fresh.push(op)
        }
        const code = fresh.find((a) => a.kind === 'code_write')
        if (code) {
          check(prepared, 'forbidden')
          code.op_result_json = prepared.result
          await db.query('UPDATE approvals SET op_result_json=$2 WHERE id=$1', [
            code.id,
            prepared.result,
          ])
        }
        check(
          !(
            await db.query(
              'SELECT 1 FROM approvals WHERE batch_id=$1 AND expires_at<=clock_timestamp()',
              [batch],
            )
          ).rowCount,
          'conflict',
        )
        const next = await advance(db, cmd.actor, t, 'in_progress', 'operation_reserved', {
          batch_id: batch,
        })
        return {
          batch_id: batch,
          version: next.version,
          operations: fresh.map((a) => ({ approval_id: a.id, external_op_id: a.external_op_id })),
        }
      },
    )
    // Cached commands never populate fresh. The durable reservation precedes every external effect.
    let proceed = true
    for (const a of fresh) {
      if (!proceed || !(await claim(c, a))) {
        await record(c, a, { state: 'CANCELLED', proof: { never_submitted: true } })
        continue
      }
      try {
        if (a.kind === 'code_write') {
          const scope = codeScope.parse(a.scope_json)
          const result = await publish(c, p, scope, prepared!.result, {
            root: prepared!.root,
            approval: a.id,
            binding: a.binding_hash,
          })
          proceed = result.phase === 'verified'
          await record(c, a, publicationResult(result), result)
        } else {
          const observed = await launch(c, a).catch((error) => {
            if (['ENOENT', 'EACCES'].includes(error.code))
              return { state: 'FAILED', proof: { never_submitted: true, error: error.code } }
            throw error
          })
          await record(c, a, observed)
        }
      } catch {
        proceed = false
        await record(c, a, { state: 'UNCONFIRMED' })
      }
    }
    return receipt
  } finally {
    if (prepared) await prepared.clean()
  }
}

async function claim(c: Context, a: Entry) {
  if (c.recovery || !(a.kind === 'gpu' ? c.ops?.gpu : c.ops?.code)) return false
  const { rowCount } = await c.pool.query(
    `UPDATE approvals a SET op_state='submitting' FROM tasks t
 WHERE a.id=$1 AND a.task_id=t.id AND a.generation=t.generation AND t.stage='in_progress'
 AND a.op_state='reserved' AND a.stop_requested_at IS NULL AND a.expires_at>clock_timestamp()`,
    [a.id],
  )
  return !!rowCount
}
function publicationResult(r: Commit): Observation {
  if (r.phase === 'verified')
    return {
      state: 'COMPLETED',
      proof: { commit_sha: r.commit_sha, pushed: r.pushed, pr_url: r.pr_url },
    }
  if (r.phase === 'no_write')
    return { state: 'FAILED', proof: { never_submitted: true, reason: r.reason } }
  return { state: r.phase === 'pr_pending' ? 'PR_PENDING' : 'UNCONFIRMED' }
}
async function record(c: Context, a: Entry, o: Observation, commit?: Commit) {
  return tx(c.pool, (db) => recordInTransaction(db, c, a, o, commit))
}
async function recordInTransaction(
  db: Db,
  c: Context,
  a: Entry,
  o: Observation,
  commit?: Commit,
  checkedBy?: string,
) {
  const terminal = !!o.proof
  const state = terminal
    ? o.state === 'COMPLETED'
      ? 'completed'
      : o.state === 'CANCELLED'
        ? 'cancelled'
        : 'failed'
    : o.state === 'UNCONFIRMED' || o.state === 'PR_PENDING'
      ? 'uncertain'
      : 'running'
  await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [a.project_id])
  const t = await locked(db, a.project_id, a.task_id)
  const result = await db.query(
    `UPDATE approvals SET op_state=$2,external_job_id=coalesce(external_job_id,$3),
     pgid=coalesce(pgid,$4),op_result_json=op_result_json||$5::jsonb,
     stop_confirmed_at=CASE WHEN $6::jsonb IS NOT NULL THEN clock_timestamp() END,stop_proof_json=$6
     WHERE id=$1 AND stop_confirmed_at IS NULL
       AND (NOT $7 OR op_result_json->>'phase'='prepared')
       AND (op_state<>$2 OR NOT op_result_json @> $5::jsonb OR pgid IS DISTINCT FROM coalesce($4,pgid))`,
    [a.id, state, o.job, o.pgid, { ...commit, state: o.state }, o.proof, commit?.phase === 'no_write'],
  )
  if (!result.rowCount) return
  const actor = { user: checkedBy ?? a.approver_id! }
  const next = await advance(
    db,
    actor,
    t,
    t.stage,
    terminal ? 'operation_terminal' : 'operation_status',
    { approval_id: a.id, state: o.state, job_id: o.job },
  )
  if (!terminal || t.stage !== 'in_progress' || t.generation !== a.generation) return
  if (
    (
      await db.query('SELECT 1 FROM approvals WHERE batch_id=$1 AND stop_confirmed_at IS NULL', [
        a.batch_id,
      ])
    ).rowCount
  )
    return
  if (!(await reportReady(db, t))) {
    await advance(db, actor, next, 'waiting_approval', 'operation_failed')
    return
  }
  if (
    c.recovery ||
    (t.assignee_agent_id &&
      !(
        await db.query(
          'SELECT 1 FROM agents WHERE id=$1 AND device_id IS NOT NULL AND accepting_tasks AND deleted_at IS NULL',
          [t.assignee_agent_id],
        )
      ).rowCount)
  ) {
    await advance(db, actor, next, 'todo', 'report_paused')
    return
  }
  const receipts = (
    await db.query(
      'SELECT kind,external_job_id,op_result_json FROM approvals WHERE batch_id=$1 ORDER BY kind',
      [a.batch_id],
    )
  ).rows
  await enqueue(
    db,
    actor,
    next,
    'report_ready',
    '核对已登记的操作结果和共享证据，提交只读报告。以下是受控操作回执数据。\n' +
      JSON.stringify(receipts),
  )
}
async function expire(c: Context) {
  if (c.recovery) return
  const due = await c.pool.query(
    "SELECT DISTINCT project_id,task_id FROM approvals WHERE status IN ('pending','approved') AND expires_at<=clock_timestamp() LIMIT 100",
  )
  for (const item of due.rows)
    await tx(c.pool, async (db) => {
      await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [item.project_id])
      const t = await locked(db, item.project_id, item.task_id)
      const expired = await db.query(
        "UPDATE approvals SET status='expired' WHERE task_id=$1 AND status IN ('pending','approved') AND expires_at<=clock_timestamp() RETURNING id",
        [t.id],
      )
      if (expired.rowCount)
        await advance(db, { user: t.owner_id }, t, t.stage, 'approval_expired', {
          ids: expired.rows.map((a) => a.id),
        })
    })
}
async function inspectPublication(c: Context, a: Entry) {
  const s = codeScope.parse(a.scope_json)
  const receipt = a.op_result_json as Commit
  check(receipt.commit_sha && receipt.branch === s.target_branch, 'conflict')
  if (receipt.phase !== 'prepared' && s.allow_push)
    check(
      a.proposal_sha256
        ? a.binding_hash === (await writeTarget(c, c.pool, a.project_id, s.repo, true))
        : a.binding_hash === hash(destination(c, a.project_id, s.repo)),
      'forbidden',
    )
  return publish(c, a.project_id, s, receipt)
}

async function mayResolve(db: Db | Context['pool'], actor: Actor, role: string, t: Task) {
  check(approver(actor, role, t), 'forbidden')
  if (role === 'member')
    check(
      (await db.query("SELECT FROM projects WHERE id=$1 AND code_policy='standard'", [t.project_id]))
        .rowCount,
      'forbidden',
    )
}
async function revoke(c: Context, cmd: Command, tid: string, aid: string) {
  const b = z.strictObject({ generation: z.number().int().positive() }).parse(cmd.body)
  return command(
    c,
    { ...cmd, generationCheck: { task: tid, generation: b.generation } },
    async (db, role) => {
      const t = await locked(db, cmd.project!, tid)
      await mayResolve(db, cmd.actor, role, t)
      check(cmd.version === t.version, 'stale_version', t.version)
      check(
        (
          await db.query(
            `UPDATE approvals SET status='revoked' WHERE id=$1 AND task_id=$2 AND generation=$3
       AND kind='code_write' AND status='approved'`,
            [aid, tid, t.generation],
          )
        ).rowCount,
        'conflict',
      )
      const next = await advance(db, cmd.actor, t, t.stage, 'approval_revoked', { approval_id: aid })
      return { status: 'revoked', version: next.version }
    },
  )
}

async function resolvePublication(c: Context, cmd: Command, tid: string, aid: string) {
  const b = z
    .strictObject({
      generation: z.number().int().positive(),
      commit_sha: z.string().regex(/^[0-9a-f]{40,64}$/),
      action: z.enum(['check', 'close_incomplete']),
      observed_sha: z.string().nullable().optional(),
    })
    .parse(cmd.body)
  const p = cmd.project!
  const conditions = `SELECT * FROM approvals WHERE project_id=$1 AND task_id=$2 AND id=$3 AND generation=$4
    AND kind='code_write' AND status='used' AND op_state='uncertain' AND stop_confirmed_at IS NULL AND op_result_json->>'commit_sha'=$5`
  const ids = [p, tid, aid, b.generation, b.commit_sha]
  let observed: Commit | undefined
  if (!(await receiptExists(c, cmd))) {
    const role = await member(c.pool, cmd.actor, p)
    const t = await overview(c.pool, p, tid)
    await mayResolve(c.pool, cmd.actor, role, t)
    check(t.version === cmd.version, 'stale_version', t.version)
    const {
      rows: [a],
    } = await c.pool.query<Entry>(conditions, ids)
    check(a, 'conflict')
    observed = await inspectPublication(c, a)
  }
  return command(c, cmd, async (db, role) => {
    const t = await locked(db, p, tid)
    await mayResolve(db, cmd.actor, role, t)
    check(t.version === cmd.version, 'stale_version', t.version)
    const {
      rows: [a],
    } = await db.query<Entry>(conditions + ' FOR UPDATE', ids)
    check(a && observed, 'conflict')
    const result = observed
    let outcome = publicationResult(result)
    if (b.action === 'close_incomplete' && !outcome.proof) {
      const scope = codeScope.parse(a.scope_json)
      check(
        b.observed_sha !== undefined &&
          b.observed_sha === result.observed_sha &&
          b.observed_sha === a.op_result_json.observed_sha &&
          (!scope.allow_pr || (result.pr_checked && a.op_result_json.pr_checked && !result.pr_url)) &&
          (b.observed_sha !== result.commit_sha || scope.allow_pr),
        'conflict',
      )
      result.phase = 'incomplete'
      outcome = {
        state: 'FAILED',
        proof: {
          incomplete: true,
          checked_by: cmd.actor.user,
          commit_sha: b.commit_sha,
          observed_sha: result.observed_sha,
          branch: result.branch,
          pr_missing: scope.allow_pr,
          pushed: result.pushed || null,
        },
      }
    }
    await recordInTransaction(db, c, a, outcome, result, cmd.actor.user)
    return { state: outcome.state, phase: result.phase }
  })
}

async function reconcile(c: Context, running: Map<string, Promise<void>>) {
  await expire(c)
  const { rows } = await c.pool
    .query<Entry>(`SELECT * FROM approvals WHERE status='used' AND stop_confirmed_at IS NULL
   AND (op_state IN ('running','uncertain') OR used_at<clock_timestamp()-interval '2 minutes') ORDER BY used_at`)
  for (const a of rows) {
    if (running.has(a.id)) continue
    const observe = async () => {
      try {
        if (a.kind === 'gpu') await record(c, a, await poll(c, a))
        else {
          const result = await inspectPublication(c, a)
          await record(c, a, publicationResult(result), result)
        }
      } catch {
        // Never infer a terminal state from unavailability or an absent receipt.
        if (a.op_state !== 'uncertain') await record(c, a, { state: 'UNCONFIRMED' })
      }
    }
    running.set(
      a.id,
      observe()
        .catch(() => {})
        .finally(() => running.delete(a.id)),
    )
  }
}
export function operationRoutes(app: FastifyInstance, c: Context) {
  const T = P + '/tasks/:taskId',
    A = T + '/approvals'
  for (const path of ['/approvals', '/operations'])
    app.get(T + path, (req) =>
      listOperations(c, req.actor, projectId(req), id.parse(params(req).taskId), path === '/operations'),
    )
  app.get(P + '/write-readiness', (req) => writeReadiness(c, projectId(req), req.actor))
  app.get(A + '/:approvalId/proposal', async (req) => {
    const p = projectId(req),
      tid = id.parse(params(req).taskId)
    const role = await member(c.pool, req.actor, p),
      t = await overview(c.pool, p, tid)
    check(approver(req.actor, role, t), 'forbidden')
    const {
      rows: [row],
    } = await c.pool.query(
      `SELECT x.proposal_sha256,x.diff_sha256,x.patches,a.scope_json->>'repo' repo
       FROM code_proposals x JOIN approvals a ON a.id=x.approval_id
       WHERE a.project_id=$1 AND a.task_id=$2 AND a.id=$3 AND a.proposal_sha256=x.proposal_sha256`,
      [p, tid, id.parse(params(req).approvalId)],
    )
    check(row, 'not_found')
    await checkWritePolicy(c.pool, p, row.repo, role)
    return { proposal_sha256: row.proposal_sha256, diff_sha256: row.diff_sha256, patches: row.patches }
  })
  app.post(A, (req) =>
    requestApproval(c, requestCommand(req, projectId(req)), id.parse(params(req).taskId)),
  )
  for (const [suffix, action] of [
    ['decide', decide],
    ['execute', execute],
    ['revoke', revoke],
    ['reconcile', resolvePublication],
  ] as const) {
    app.post(A + '/:approvalId/' + suffix, (req) =>
      action(
        c,
        requestCommand(req, projectId(req)),
        id.parse(params(req).taskId),
        id.parse(params(req).approvalId),
      ),
    )
  }
  app.get(T + '/operations/:approvalId/log', async (req) => {
    const p = projectId(req),
      tid = id.parse(params(req).taskId)
    const role = await member(c.pool, req.actor, p)
    const t = await overview(c.pool, p, tid)
    check(approver(req.actor, role, t) || t.assignee_user_id === req.actor.user, 'forbidden')
    const {
      rows: [a],
    } = await c.pool.query(
      "SELECT * FROM approvals WHERE task_id=$1 AND id=$2 AND kind='gpu' AND status='used'",
      [tid, id.parse(params(req).approvalId)],
    )
    check(a, 'not_found')
    return { text: await logTail(c, a) }
  })
  const running = new Map<string, Promise<void>>()
  let busy: Promise<void> | undefined
  const tick = setInterval(() => {
    if (!busy)
      busy = reconcile(c, running)
        .catch(() => app.log.warn('Operation reconciliation delayed'))
        .finally(() => {
          busy = undefined
        })
  }, 1000)
  app.addHook('preClose', async () => {
    clearInterval(tick)
    await busy
    await Promise.all(running.values())
  })
}
