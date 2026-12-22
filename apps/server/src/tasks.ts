import type { BindReferences } from './directory-references.ts'
import { linkDiscussionFiles, fileBody } from './discussion-materials.ts'
import { loadDiscussionState } from './discussion-state.ts'
import { safePath } from '@linker/contracts/disk'
import {
  answerInput,
  dependencyInput,
  reassignInput,
  type ReworkMode,
  cancelInput,
  deviceDelivery,
  id,
  patchInput,
  questionInput,
  reviewInput,
  taskInput,
  taskNotes,
  text,
  type Task,
  type Stage,
  type CancelPreview,
  type Report,
} from '@linker/contracts'
import { enabled } from './controls.ts'
import { collaborationFor, scopeOf } from './collaboration-scope.ts'
import { writeReadiness, writeTarget } from './write-target.ts'
import { recoveryContext, canResumeSession } from './recovery-context.ts'
import { pendingTaskMaterials } from './task-materials.ts'
import { z } from 'zod'
import {
  audit,
  hash,
  check,
  command,
  currentMember,
  member,
  tx,
  type Actor,
  type Context,
  type Db,
  type Command,
} from './db.ts'
import { changeEdge, approvedInputs, canPlan, closed, outgoing, overview, readiness } from './graph.ts'
import { manualDelivery, resolveEvidence, saveOrigins } from './delivery-input.ts'
import { snapshot, readSnapshot } from './evidence.ts'
import { guidanceFields, requestGuidance } from './guidance.ts'

type Row = Task & {
  creator_agent_id: string | null
  requires_code_write: boolean
  requires_gpu: boolean
}
const active = "('queued','running','waiting','stopping')"
const publicAttempts =
  'id,agent_id,user_id,task_id,generation,status,external_job_id,stop_confirmed_at,rework_mode'
export async function locked(db: Db, p: string, tid: string): Promise<Row> {
  const t = (
    await db.query('SELECT * FROM tasks WHERE project_id=$1 AND id=$2 FOR UPDATE', [p, id.parse(tid)])
  ).rows[0]
  check(t, 'not_found')
  return t
}
type Notes = z.infer<typeof taskNotes>
const criteria = (acceptance?: string) => (acceptance ? '\n\n验收要求\n' + acceptance : '')
function description(goal: string, notes: Notes) {
  const suffix = criteria(notes.acceptance)
  return suffix && goal.endsWith(suffix) ? goal.slice(0, -suffix.length) : goal
}
// Re-check inside the project lock for DELETE. A reverted task can look like
// a draft even though an executor has already received it.
export async function canDeleteDraft(db: Db, actor: Actor, t: Task) {
  if (
    actor.agent ||
    t.stage !== 'todo' ||
    t.creator_id !== actor.user ||
    t.owner_id !== actor.user ||
    t.parent_task_id
  )
    return false
  const found = await db.query(
    `SELECT 1 WHERE EXISTS (SELECT FROM task_events WHERE task_id=$1 AND event_type NOT IN ('created','edited'))
       OR EXISTS (SELECT FROM attempts WHERE task_id=$1)
       OR EXISTS (SELECT FROM approvals WHERE task_id=$1)
       OR EXISTS (SELECT FROM file_comments WHERE linked_task_id=$1)
       OR EXISTS (SELECT FROM task_events WHERE project_id=$2 AND event_type='message'
         AND lower(payload_json->>'reference')=$1::uuid::text)
       OR EXISTS (SELECT FROM task_dependencies WHERE downstream_task_id=$1 OR upstream_task_id=$1)
       OR EXISTS (SELECT FROM tasks WHERE parent_task_id=$1)`,
    [t.id, t.project_id],
  )
  return !found.rowCount
}
export async function detail(c: Context, actor: Actor, p: string, tid: string) {
  return tx(c.pool, async (db) => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await member(db, actor, p)
    const t = await overview(db, p, tid, c.recovery)
    const cursor =
      !actor.agent &&
      (
        await db.query(
          'SELECT coalesce((thread_reads->>$3)::int,0) seq FROM project_members WHERE project_id=$1 AND user_id=$2',
          [p, actor.user, tid],
        )
      ).rows[0]
    const events = (
      await db.query(
        'SELECT id,seq_no,actor_agent_id,actor_user_id,actor_membership_id,actor_label,event_type,payload_json,created_at FROM task_events WHERE task_id=$1 ORDER BY seq_no',
        [tid],
      )
    ).rows
    if (!actor.agent && !actor.device) await loadDiscussionState(db, p, actor.user, 'task', events)
    const deliveries = (
      await db.query('SELECT * FROM deliveries WHERE task_id=$1 ORDER BY round', [tid])
    ).rows
    const attempts = (
      await db.query(
        `SELECT ${publicAttempts},${actor.agent || actor.device ? '' : guidanceFields('task','attempts') + ','}CASE WHEN EXISTS (
          SELECT FROM agents owner_agent WHERE owner_agent.id=attempts.agent_id AND owner_agent.owner_id=$2
        ) THEN runtime_snapshot END runtime_snapshot FROM attempts WHERE task_id=$1 ORDER BY created_at`,
        [tid, actor.agent || actor.device ? null : actor.user],
      )
    ).rows
    const notes = taskNotes.parse(
      events.findLast(
        (e) => (e.event_type === 'created' || e.event_type === 'edited') && e.payload_json.notes,
      )?.payload_json.notes ?? {},
    )
    return {
      ...t,
      ...(cursor && { read_seq: cursor.seq }),
      ...notes,
      description: description(t.goal, notes),
      can_delete: await canDeleteDraft(db, actor, t),
      approvals: (
        await db.query('SELECT * FROM approvals WHERE task_id=$1 ORDER BY created_at', [tid])
      ).rows.map(({ binding_hash, ...a }) => a),
      events,
      deliveries: deliveries.map((d) => ({
        ...d,
        evidence_manifest_json: d.evidence_manifest_json.filter((file: { name: string }) =>
          safePath(file.name),
        ),
      })),
      attempts,
      downstream: await outgoing(db, tid),
      handoff: await approvedInputs(db, t),
    }
  })
}
export async function emit(db: Db, actor: Actor, t: Row, event: string, payload: unknown) {
  const inserted=await db.query(
    `INSERT INTO task_events(project_id,task_id,seq_no,event_type,actor_user_id,actor_agent_id,payload_json)
 SELECT $1,$2,coalesce(max(seq_no),0)+1,$3,$4,$5,$6 FROM task_events WHERE task_id=$2 RETURNING id`,
    [t.project_id, t.id, event, actor.user, actor.agent, payload],
  )
  if (
    [
      'approval_requested',
      'delivered',
      'question',
      'cancel_requested',
      'failed',
      'operation_failed',
      'report_paused',
      'join_paused',
      'grant_revoked',
    ].includes(event) ||
    (event === 'operation_status' && (payload as { state: string }).state === 'UNCONFIRMED')
  )
    await db.query(
      `UPDATE task_events e SET notice_due=clock_timestamp(),notice_version=p.feishu_bot_version
     FROM projects p WHERE p.id=$2 AND p.feishu_enabled AND $3=ANY(p.feishu_events)
     AND e.task_id=$1 AND e.seq_no=(SELECT max(seq_no) FROM task_events WHERE task_id=$1)`,
      [
        t.id,
        t.project_id,
        event === 'approval_requested'
          ? 'approval'
          : event === 'delivered'
            ? 'delivery'
            : event === 'cancel_requested' || event === 'operation_status'
              ? 'stop'
              : 'blocked',
      ],
    )
  if (event !== 'started' && event !== 'session_fallback')
    await audit(db, actor, t.project_id, event, 'task', t.id, t.version)
  return inserted.rows[0].id as string
}
export async function advance(
  db: Db,
  actor: Actor,
  t: Row,
  stage: Stage,
  event: string,
  payload: unknown = {},
): Promise<Row> {
  const next = (
    await db.query(
      'UPDATE tasks SET stage=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *',
      [t.id, stage],
    )
  ).rows[0]
  await emit(db, actor, next, event, payload)
  return next
}
export async function preview(db: Db, t: Row): Promise<CancelPreview> {
  // Retain a branch used outside the cancellation subtree, including its
  // prerequisites. Only detach the boundary edges on explicit confirmation.
  const { rows } = await db.query(
    `WITH RECURSIVE subtree AS (
      SELECT * FROM tasks WHERE id=$1 UNION
      SELECT c.* FROM tasks c JOIN subtree p ON c.parent_task_id=p.id
      WHERE c.stage NOT IN ('done','cancelled')
    ), retained(id) AS (
      SELECT s.id FROM subtree s JOIN task_dependencies e ON e.upstream_task_id=s.id
      JOIN tasks consumer ON consumer.id=e.downstream_task_id
      WHERE s.id<>$1 AND consumer.stage NOT IN ('done','cancelled','cancelling')
        AND NOT EXISTS(SELECT 1 FROM subtree WHERE id=consumer.id)
      UNION
      SELECT s.id FROM retained r JOIN task_dependencies e ON e.downstream_task_id=r.id
      JOIN subtree s ON s.id=e.upstream_task_id WHERE s.id<>$1
    )
    SELECT s.*,EXISTS(SELECT 1 FROM retained WHERE id=s.id) keep FROM subtree s
    ORDER BY (s.id=$1) DESC,s.seq_no`,
    [t.id],
  )
  const tasks = rows.filter((r) => !r.keep)
  const retained = rows.filter((r) => r.keep)
  const ids = tasks.map((a) => a.id)
  const attempts = (
    await db.query(
      `SELECT ${publicAttempts} FROM attempts WHERE task_id=ANY($1) AND (status IN ${active} OR (external_job_id IS NOT NULL AND stop_confirmed_at IS NULL)) ORDER BY id`,
      [ids],
    )
  ).rows
  const dependencies = (
    await db.query(
      'SELECT DISTINCT downstream_task_id FROM task_dependencies WHERE upstream_task_id=ANY($1) AND NOT downstream_task_id=ANY($1) ORDER BY downstream_task_id',
      [ids],
    )
  ).rows.map((d) => d.downstream_task_id)
  const deliveries = (
    await db.query('SELECT count(*)::int n FROM deliveries WHERE task_id=ANY($1)', [ids])
  ).rows[0].n
  const operations = (
    await db.query(
      "SELECT id,kind,external_job_id,op_state FROM approvals WHERE task_id=ANY($1) AND status='used' AND stop_confirmed_at IS NULL ORDER BY id",
      [ids],
    )
  ).rows
  const impact_hash = hash(
    JSON.stringify([
      rows.map((r) => [r.id, r.version, r.keep]),
      attempts,
      operations,
      dependencies,
      deliveries,
    ]),
  )
  return {
    version: t.version,
    tasks,
    attempts,
    operations,
    dependencies,
    deliveries,
    retained,
    impact_hash,
  }
}
async function withdraw(db: Db, ids: string[]) {
  await db.query(
    "UPDATE approvals SET status='revoked' WHERE task_id=ANY($1) AND status IN ('pending','approved')",
    [ids],
  )
  await db.query(
    "UPDATE approvals SET stop_requested_at=clock_timestamp() WHERE task_id=ANY($1) AND status='used' AND stop_requested_at IS NULL AND stop_confirmed_at IS NULL",
    [ids],
  )
}
async function cancel(
  db: Db,
  actor: Actor,
  t: Row,
  { reason, impact_hash, preserve_shared }: z.infer<typeof cancelInput>,
) {
  check(!['cancelled', 'done', 'cancelling'].includes(t.stage), 'invalid_transition')
  const affected = await preview(db, t)
  const ids = affected.tasks.map((t) => t.id)
  if (impact_hash) check(impact_hash === affected.impact_hash, 'stale_version', t.version)
  if (affected.retained.length) check(preserve_shared, 'conflict')
  for (const kept of affected.retained) {
    if (!kept.parent_task_id || !ids.includes(kept.parent_task_id)) continue
    await db.query(
      "DELETE FROM task_dependencies WHERE upstream_task_id=$1 AND downstream_task_id=$2 AND dep_type='parent_child'",
      [kept.id, kept.parent_task_id],
    )
    await db.query('UPDATE tasks SET parent_task_id=NULL WHERE id=$1', [kept.id])
    await advance(db, actor, kept as Row, kept.stage, 'parent_changed', {
      previous: kept.parent_task_id,
      reason: 'shared',
    })
  }
  // No receipt can arrive for a blocked collaboration branch that has
  // never been offered. Only the scheduler's durable proof permits withdrawal.
  await db.query(
    `UPDATE attempts SET status='stopped',stop_requested_at=clock_timestamp(),
        stop_confirmed_at=clock_timestamp(),stop_proof_json='{"source":"server","signal":"never_offered"}',
        awaiting_release=false
      WHERE task_id=ANY($1) AND collaboration IS NOT NULL AND status='queued' AND tracks_offer
        AND offered_at IS NULL AND lease_expires_at IS NULL AND external_session_id IS NULL
        AND external_job_id IS NULL AND stop_requested_at IS NULL AND stop_confirmed_at IS NULL`,
    [ids],
  )
  await db.query(
    `UPDATE attempts SET status='stopping',stop_requested_at=coalesce(stop_requested_at,clock_timestamp()),lease_expires_at=NULL
 WHERE task_id=ANY($1) AND (status IN ${active} OR (external_job_id IS NOT NULL AND stop_confirmed_at IS NULL))`,
    [ids],
  )
  await withdraw(db, ids)
  for (const child of affected.tasks)
    if (child.id !== t.id && child.stage !== 'cancelling')
      await advance(db, actor, child as Row, 'cancelling', 'cancel_requested', { reason })
  return advance(db, actor, t, 'cancelling', 'cancel_requested', { reason })
}
export async function grantTasks(db: Db, p: string, agent: string) {
  return (
    await db.query<Row>(
      `SELECT * FROM tasks t WHERE project_id=$1 AND assignee_agent_id=$2 AND
      (stage IN ('queued','waiting_answer','in_progress','waiting_approval') OR
       (stage='todo' AND EXISTS (SELECT FROM approvals a WHERE a.task_id=t.id AND
         (a.status IN ('pending','approved') OR (a.status='used' AND a.stop_confirmed_at IS NULL)))))
      ORDER BY seq_no FOR UPDATE`,
      [p, agent],
    )
  ).rows
}
export async function cancelGrant(db: Db, actor: Actor, p: string, agent: string) {
  for (const row of await grantTasks(db, p, agent)) {
    // A parent with an in-flight operation may already have stopped this child.
    const task = await locked(db, p, row.id)
    if (task.stage === 'cancelling') continue
    if (task.requires_gpu || task.requires_code_write) {
      await withdraw(db, [task.id])
      if (
        (
          await db.query(
            'SELECT 1 FROM approvals WHERE task_id=$1 AND stop_requested_at IS NOT NULL AND stop_confirmed_at IS NULL',
            [task.id],
          )
        ).rowCount
      ) {
        await cancel(db, actor, task, { reason: 'grant_revoked', preserve_shared: true })
        continue
      }
    } else if (task.stage === 'todo') continue
    // Withdrawing a device grant ends this attempt, not the owner's research task.
    await db.query(
      `UPDATE attempts SET status='stopping',stop_requested_at=clock_timestamp(),lease_expires_at=NULL
    WHERE task_id=$1 AND agent_id=$2 AND status IN ('queued','running','waiting')`,
      [task.id, agent],
    )
    await advance(db, actor, task, 'todo', 'grant_revoked')
  }
}
// Only this reconciliation step can close a cancellation. An expired lease is never a stop receipt.
export async function reconcileStops(c: Context) {
  const tasks = await c.pool.query(`SELECT id,project_id FROM tasks t WHERE stage='cancelling'
 AND NOT EXISTS(SELECT 1 FROM attempts a WHERE a.task_id=t.id AND a.status IN ${active})
 AND NOT EXISTS(SELECT 1 FROM approvals op WHERE op.task_id=t.id AND op.status='used' AND op.stop_confirmed_at IS NULL)
 AND NOT EXISTS(SELECT 1 FROM tasks x WHERE x.parent_task_id=t.id AND x.stage NOT IN ('done','cancelled'))`)
  for (const task of tasks.rows)
    await tx(c.pool, async (db) => {
      await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [task.project_id])
      const t = await locked(db, task.project_id, task.id)
      if (t.stage !== 'cancelling') return
      const affected = await preview(db, t)
      if (affected.attempts.length || affected.operations.length || affected.tasks.length > 1) return
      await advance(db, { user: t.owner_id }, t, 'cancelled', 'cancelled')
      if (!c.recovery) await releaseConsumers(db, { user: t.owner_id }, t)
      else
        await db.query(
          `UPDATE attempts x SET awaiting_release=true
           FROM task_dependencies d JOIN tasks parent ON parent.id=d.downstream_task_id
           WHERE d.upstream_task_id=$1 AND parent.id=x.task_id AND parent.generation=x.generation
             AND parent.stage='in_review' AND x.status='completed' AND x.agent_id IS NOT NULL`,
          [t.id],
        )
    })
  if (!c.recovery) await resumeDeferred(c)
}

// Run from the existing reconciliation tick. Discovery is advisory only. The
// project lock, current assignment, grant, dependency and stop checks below are
// authoritative, including after a restart or two schedulers racing to wake.
async function resumeDeferred(c: Context) {
  const { rows } = await c.pool.query(
    `SELECT DISTINCT t.project_id,t.id FROM attempts x
       JOIN task_overview t ON t.id=x.task_id AND t.generation=x.generation
       LEFT JOIN agents a ON a.id=x.agent_id
     WHERE x.awaiting_release AND cardinality(t.blocked_by)=0 AND t.pending_stops=0
       AND ((t.stage='queued' AND x.status='queued' AND (x.agent_id IS NULL OR a.accepting_tasks))
         OR (t.stage='in_review' AND x.status='completed'))
     ORDER BY t.project_id,t.id LIMIT 100`,
  )
  for (const job of rows)
    await tx(c.pool, async (db) => {
      await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [job.project_id])
      const t = await locked(db, job.project_id, job.id)
      if (c.recovery || !['queued', 'in_review'].includes(t.stage)) return
      const waiting = await db.query(
        `SELECT id FROM attempts WHERE task_id=$1 AND generation=$2 AND awaiting_release
           AND status=$3 FOR UPDATE`,
        [t.id, t.generation, t.stage === 'queued' ? 'queued' : 'completed'],
      )
      if (!waiting.rowCount || (await readiness(db, t)).blocked) return
      await release(db, { user: t.owner_id }, t)
      if (t.stage === 'in_review')
        await db.query(
          "UPDATE attempts SET awaiting_release=false WHERE task_id=$1 AND status='completed'",
          [t.id],
        )
    })
}
async function target(db: Db, p: string, agent?: string | null, user?: string | null) {
  if (agent) {
    const a = (
      await db.query(
        `SELECT a.device_id,pa.work_dir_alias,pa.auth_version,a.accepting_tasks,a.mode,pa.enabled FROM agents a JOIN project_agents pa ON pa.agent_id=a.id
  JOIN project_members m ON m.project_id=pa.project_id AND m.user_id=a.owner_id
  WHERE a.id=$1 AND pa.project_id=$2 AND a.deleted_at IS NULL FOR UPDATE OF a,pa`,
        [agent, p],
      )
    ).rows[0]
    check(a?.enabled && a.mode === 'connector', 'forbidden')
    return a
  }
  check(
    user &&
      (await db.query('SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2', [p, user]))
        .rowCount,
    'forbidden',
  )
}
export async function reportReady(db: Db, t: Task) {
  if (!t.requires_gpu && !t.requires_code_write) return true
  const {
    rows: [last],
  } = await db.query('SELECT rework_mode FROM deliveries WHERE task_id=$1 ORDER BY round DESC LIMIT 1', [
    t.id,
  ])
  if (last?.rework_mode === 'clarify_only') return true
  return !!(
    await db.query(
      `SELECT batch_id FROM approvals WHERE task_id=$1 AND generation=$2 AND status='used'
    GROUP BY batch_id HAVING bool_and(op_state='completed') AND count(*)=$3`,
      [t.id, t.generation, Number(t.requires_gpu) + Number(t.requires_code_write)],
    )
  ).rowCount
}
async function verifyRecoveryApproval(
  db: Db,
  actor: Actor,
  t: Row,
  digest: string,
  instruction: string,
) {
  check(
    !actor.agent && !actor.device && !actor.mcp && !t.requires_gpu && !t.requires_code_write,
    'forbidden',
  )
  const current = await recoveryContext(db, t.project_id, t.id)
  check(current.owner === actor.user && current.digest === digest, 'conflict')
  check(current.content.length + instruction.length + 2 <= 16000, 'too_large')
}
export async function enqueue(
  db: Db,
  actor: Actor,
  t: Row,
  event: string,
  instruction?: string,
  previous?: string,
  mode?: ReworkMode,
  meta: Record<string, unknown> = {},
) {
  const controlled = t.requires_code_write || t.requires_gpu
  if (controlled && !(await reportReady(db, t))) {
    return advance(db, actor, t, 'waiting_approval', event, { ...meta, rework_mode: mode, instruction })
  }
  if (controlled && !mode) {
    const last = (
      await db.query('SELECT rework_mode FROM deliveries WHERE task_id=$1 ORDER BY round DESC LIMIT 1', [
        t.id,
      ])
    ).rows[0]
    mode = last?.rework_mode ?? undefined
  }
  const a = await target(db, t.project_id, t.assignee_agent_id, t.assignee_user_id)
  const collaboration = await collaborationFor(db, t)
  if (collaboration) check(!controlled && !meta.recovery_digest, 'forbidden')
  const continuation = ['resumed', 'rejected', 'join_resumed', 'collaboration_planned'].includes(event)
  if (a) check((continuation || a.accepting_tasks) && a.device_id, 'unavailable')
  const old = previous
    ? (
        await db.query("SELECT * FROM attempts WHERE id=$1 AND task_id=$2 AND status='completed'", [
          previous,
          t.id,
        ])
      ).rows[0]
    : null
  const bindMaterials =
    a && !controlled && !collaboration && ['dispatched', 'resumed', 'rejected'].includes(event)
      ? await pendingTaskMaterials(db, t, actor)
      : undefined
  if (bindMaterials)
    check(
      (mode ?? old?.rework_mode) !== 'clarify_only' && !meta.recovery_digest,
      'material_continuation',
    )
  const resume =
    !bindMaterials &&
    a &&
    old?.external_session_id &&
    old.device_id === a.device_id &&
    old.auth_version === a.auth_version &&
    old.agent_id === t.assignee_agent_id &&
    old.work_dir_key === a.work_dir_alias &&
    old.generation === t.generation &&
    (await canResumeSession(db, old.id, meta.recovery_digest as string | undefined))
  const fallback = !!(a && previous && !resume && !bindMaterials)
  const { inputs, blocked, joinKey } = await readiness(db, t)
  const queued = !!a || blocked
  const {
    rows: [attempt],
  } = await db.query(
    `INSERT INTO attempts(task_id,generation,agent_id,user_id,device_id,status,auth_version,resume_from,instruction,
     work_dir_key,handoff_json,join_key,handoff_only,rework_mode,report_only,awaiting_release,collaboration)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [
      t.id,
      t.generation,
      t.assignee_agent_id,
      t.assignee_user_id,
      a?.device_id,
      queued ? 'queued' : 'running',
      a?.auth_version,
      resume ? previous : null,
      instruction,
      a?.work_dir_alias,
      JSON.stringify(inputs),
      joinKey,
      fallback,
      mode ?? old?.rework_mode,
      controlled,
      blocked || !!(a && !a.accepting_tasks),
      collaboration,
    ],
  )
  await bindMaterials?.(attempt.id)
  if (meta.recovery_digest)
    await db.query('UPDATE attempts SET recovery_digest=$2 WHERE id=$1', [
      attempt.id,
      meta.recovery_digest,
    ])
  const next = await advance(db, actor, t, queued ? 'queued' : 'in_progress', event, {
    attempt_id: attempt.id,
    instruction,
    rework_mode: mode,
    ...(a && !a.accepting_tasks ? { waiting_for_intake: true } : {}),
    ...meta,
  })
  if (fallback)
    await emit(db, actor, next, 'session_fallback', {
      attempt_id: attempt.id,
      reason: 'binding_changed',
    })
  return next
}

// Runs under the same project lock as the decision, graph edit or stop proof.
// A busy writer finishes before a continuation may take its place. Its submitted
// round remains readable, but cannot be accepted instead of the joined result.
export async function release(db: Db, actor: Actor, t: Row) {
  if (closed(t)) return t
  const { inputs, blocked, joinKey } = await readiness(db, t)
  if (blocked) return t
  if (
    joinKey &&
    !(
      await db.query(
        "SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='join_ready' AND payload_json->>'join_key'=$2",
        [t.id, joinKey],
      )
    ).rowCount
  )
    t = await advance(db, actor, t, t.stage, 'join_ready', { join_key: joinKey, inputs })
  if (t.stage === 'queued') {
    if (t.assignee_agent_id) {
      const {
        rows: [grant],
      } = await db.query(
        `SELECT a.accepting_tasks FROM agents a JOIN project_agents pa ON pa.agent_id=a.id
         JOIN project_members m ON m.project_id=pa.project_id AND m.user_id=a.owner_id
         JOIN attempts x ON x.task_id=$1 AND x.generation=$2 AND x.status='queued'
           AND x.agent_id=a.id AND x.device_id=a.device_id AND x.auth_version=pa.auth_version
         WHERE a.id=$3 AND pa.project_id=$4 AND pa.enabled AND a.deleted_at IS NULL
           AND a.mode='connector' FOR UPDATE OF a,pa`,
        [t.id, t.generation, t.assignee_agent_id, t.project_id],
      )
      if (!grant?.accepting_tasks) {
        await db.query(
          "UPDATE attempts SET awaiting_release=true WHERE task_id=$1 AND generation=$2 AND status='queued' AND offered_at IS NULL",
          [t.id, t.generation],
        )
        return t
      }
    } else await member(db, { user: t.assignee_user_id! }, t.project_id)
    const updated = await db.query(
      `UPDATE attempts SET handoff_json=$3,join_key=$4,awaiting_release=false,
       status=CASE WHEN agent_id IS NULL THEN 'running' ELSE status END
       WHERE task_id=$1 AND generation=$2 AND status='queued' AND offered_at IS NULL
       RETURNING id`,
      [t.id, t.generation, JSON.stringify(inputs), joinKey],
    )
    if (updated.rowCount)
      return advance(db, actor, t, t.assignee_agent_id ? 'queued' : 'in_progress', 'unblocked', {
        attempt_id: updated.rows[0].id,
        inputs,
      })
    return t
  }
  // A completed branch can make inputs ready. Only the owner can answer the
  // outstanding question and close its waiting attempt.
  if (!joinKey || !t.assignee_agent_id || t.stage !== 'in_review') return t
  const last = (
    await db.query(
      `SELECT * FROM attempts WHERE task_id=$1 AND generation=$2 AND status='completed'
    ORDER BY created_at DESC LIMIT 1`,
      [t.id, t.generation],
    )
  ).rows[0]
  if (!last || last.join_key === joinKey) return t
  if (
    (
      await db.query(
        "SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='join_resumed' AND payload_json->>'join_key'=$2",
        [t.id, joinKey],
      )
    ).rowCount
  )
    return t
  // An upstream review must also commit if the main device was deauthorized.
  const allowed = await db.query(
    `SELECT 1 FROM agents a JOIN project_agents pa ON pa.agent_id=a.id
   JOIN project_members m ON m.user_id=a.owner_id AND m.project_id=pa.project_id
   WHERE a.id=$1 AND pa.project_id=$2 AND a.deleted_at IS NULL AND a.device_id IS NOT NULL AND pa.enabled FOR UPDATE OF a,pa`,
    [t.assignee_agent_id, t.project_id],
  )
  if (!allowed.rowCount) return advance(db, actor, t, 'todo', 'join_paused')
  return enqueue(
    db,
    actor,
    t,
    'join_resumed',
    'Review all approved branch results and evidence references. Reconcile discrepancies, identify gaps and submit your own synthesis for human review.',
    last.id,
    undefined,
    { join_key: joinKey },
  )
}
async function releaseConsumers(db: Db, actor: Actor, t: Row) {
  for (const edge of await outgoing(db, t.id))
    await release(db, actor, await locked(db, t.project_id, edge.downstream_task_id))
}

export async function reassign(
  db: Db,
  actor: Actor,
  t: Row,
  body: unknown,
  intent:
    'reassigned' | 'handed_off' | 'member_exit' | { guide: string; attempt: string } = 'reassigned',
) {
  check(!closed(t), 'invalid_transition')
  const b = reassignInput.parse(body)
  check(
    typeof intent === 'object' ||
      (b.assignee_agent_id ?? null) !== t.assignee_agent_id ||
      (b.assignee_user_id ?? null) !== t.assignee_user_id,
    'invalid_transition',
  )
  await target(db, t.project_id, b.assignee_agent_id, b.assignee_user_id)
  // schedule() freezes offered_at under this same project lock before sending.
  // A server withdrawal is evidence of non-delivery only, never of a process stop.
  const withdrawn =
    intent === 'member_exit'
      ? undefined
      : (
          await db.query(
            `UPDATE attempts x SET status='stopped',stop_requested_at=clock_timestamp(),
        stop_confirmed_at=clock_timestamp(),stop_proof_json='{"source":"server","signal":"never_offered"}',
        awaiting_release=false
       WHERE task_id=$1 AND generation=$2 AND status='queued' AND tracks_offer
         AND offered_at IS NULL AND lease_expires_at IS NULL AND external_session_id IS NULL
         AND external_job_id IS NULL AND stop_requested_at IS NULL AND stop_confirmed_at IS NULL
         AND NOT EXISTS(SELECT FROM approvals op WHERE op.task_id=x.task_id
           AND op.status='used' AND op.stop_confirmed_at IS NULL)
       RETURNING id`,
            [t.id, t.generation],
          )
        ).rows[0]
  await db.query(
    `UPDATE attempts SET status='stopping',stop_requested_at=clock_timestamp(),lease_expires_at=NULL
     WHERE task_id=$1 AND generation=$2 AND status IN ('queued','running','waiting')`,
    [t.id, t.generation],
  )
  await withdraw(db, [t.id])
  const next = (
    await db.query(
      `UPDATE tasks SET generation=generation+1,assignee_user_id=$2,assignee_agent_id=$3
    WHERE id=$1 RETURNING *`,
      [t.id, b.assignee_user_id, b.assignee_agent_id],
    )
  ).rows[0]
  const change = {
    ...(withdrawn ? { withdrawn_attempt_id: withdrawn.id, signal: 'never_offered' } : {}),
    previous_agent_id: t.assignee_agent_id,
    previous_user_id: t.assignee_user_id,
    agent_id: next.assignee_agent_id,
    user_id: next.assignee_user_id,
    generation: next.generation,
    reason: b.reason,
  }
  if (typeof intent === 'object') {
    // The old lease and authorizations are revoked above. The scheduler blocks
    // the replacement until it has proof that any prior process has stopped.
    const notes = taskNotes.parse(
      (
        await db.query(
          "SELECT payload_json->'notes' notes FROM task_events WHERE task_id=$1 AND event_type IN ('created','edited') AND payload_json ? 'notes' ORDER BY seq_no DESC LIMIT 1",
          [t.id],
        )
      ).rows[0]?.notes ?? {},
    )
    const goal = text.parse(intent.guide + criteria(notes.acceptance))
    check(goal !== t.goal, 'conflict')
    await db.query('UPDATE tasks SET goal=$2 WHERE id=$1', [t.id, goal])
    return enqueue(db, actor, { ...next, goal }, 'guided', undefined, undefined, undefined, {
      ...change,
      previous_attempt_id: intent.attempt,
      previous_goal: t.goal,
      message: intent.guide,
    })
  }
  const event = intent === 'handed_off' ? 'handed_off' : 'reassigned'
  return b.dispatch
    ? enqueue(db, actor, next, event, undefined, undefined, undefined, change)
    : advance(db, actor, next, 'todo', event, change)
}
async function handoffToOwnAgent(db: Db, actor: Actor, t: Row, body: unknown) {
  check(!actor.agent && !actor.device && t.assignee_user_id === actor.user, 'forbidden')
  check(['todo', 'in_progress', 'queued'].includes(t.stage), 'invalid_transition')
  const { agent_id, stop_note } = z
    .strictObject({ agent_id: id, stop_note: text.optional() })
    .parse(body)
  const owner = await db.query(
    `SELECT 1 FROM agents a JOIN project_agents pa ON pa.agent_id=a.id
     WHERE a.id=$1 AND a.owner_id=$2 AND pa.project_id=$3 AND pa.enabled
       AND a.mode='connector' AND a.deleted_at IS NULL AND a.device_id IS NOT NULL
       AND a.accepting_tasks FOR UPDATE OF a,pa`,
    [agent_id, actor.user, t.project_id],
  )
  check(owner.rowCount, 'forbidden')
  check(
    !(
      await db.query(
        "SELECT FROM approvals WHERE task_id=$1 AND status='used' AND stop_confirmed_at IS NULL",
        [t.id],
      )
    ).rowCount,
    'invalid_transition',
  )
  if (t.stage === 'in_progress') {
    check(stop_note)
    const stopped = await db.query(
      `UPDATE attempts SET status='stopped',stop_requested_at=clock_timestamp(),
         stop_confirmed_at=clock_timestamp(),stop_proof_json=$4
       WHERE task_id=$1 AND generation=$2 AND user_id=$3 AND agent_id IS NULL
         AND status='running' AND external_job_id IS NULL RETURNING id`,
      [t.id, t.generation, actor.user, { note: stop_note, confirmed_by: actor.user }],
    )
    check(stopped.rowCount, 'invalid_transition')
    await emit(db, actor, t, 'stopped', { attempt_id: stopped.rows[0].id, note: stop_note })
  }
  await reassign(db, actor, t, { assignee_agent_id: agent_id }, 'handed_off')
  return overview(db, t.project_id, t.id)
}
async function executor(db: Db, actor: Actor, t: Row, generation: number, report?: Report) {
  check(generation === t.generation, 'stale_generation', t.version)
  check(t.stage === 'in_progress', 'invalid_transition')
  const grant = t.assignee_agent_id ? await target(db, t.project_id, t.assignee_agent_id) : undefined
  const a = (
    await db.query(
      "SELECT * FROM attempts WHERE task_id=$1 AND generation=$2 AND status='running' FOR UPDATE",
      [t.id, generation],
    )
  ).rows[0]
  check(a, 'invalid_transition')
  if (a.agent_id) {
    check(
      report && actor.device === a.device_id && actor.agent === a.agent_id && report.attempt_id === a.id,
      'forbidden',
    )
    check(grant?.auth_version === a.auth_version && grant.device_id === a.device_id, 'forbidden')
    check(a.lease_expires_at && a.lease_expires_at.getTime() > Date.now(), 'stale_generation', t.version)
  } else
    check(!actor.device && t.assignee_user_id === actor.user && a.user_id === actor.user, 'forbidden')
  return a
}
export type Action =
  | 'create'
  | 'delete'
  | 'patch'
  | 'dispatch'
  | 'message'
  | 'ask'
  | 'answer'
  | 'deliver'
  | 'review'
  | 'cancel'
  | 'manual'
  | 'link'
  | 'unlink'
  | 'reassign'
  | 'handoff'
  | 'guide'
export async function createTask(
  db: Db,
  actor: Actor,
  p: string,
  role: string,
  body: unknown,
  c?: Context,
) {
  const b = taskInput.parse(body)
  if (c) enabled(c, b)
  else check(!b.requires_code_write && !b.requires_gpu)
  if (b.requires_code_write)
    check(
      (await db.query("SELECT FROM projects WHERE id=$1 AND code_policy <> 'off'", [p])).rowCount,
      'forbidden',
    )
  const notes = taskNotes.parse(b)
  // Keep the full assignment in goal for existing Connectors and MCP clients.
  const goal = text.parse(b.goal + criteria(notes.acceptance))
  check(!(b.assignee_user_id && b.assignee_agent_id))
  const assignee = b.assignee_agent_id ? null : b.assignee_user_id || actor.user
  await target(db, p, b.assignee_agent_id, assignee)
  const parent = b.parent_task_id ? await locked(db, p, b.parent_task_id) : null
  if (parent) {
    check(canPlan(actor, role, parent), 'forbidden')
    check(!closed(parent), 'invalid_transition')
  }
  const seq = (
    await db.query('UPDATE projects SET next_seq=next_seq+1 WHERE id=$1 RETURNING next_seq-1 n', [p])
  ).rows[0].n
  const t: Row = (
    await db.query(
      `INSERT INTO tasks(project_id,seq_no,creator_id,creator_agent_id,owner_id,assignee_agent_id,assignee_user_id,title,goal,requires_code_write,requires_gpu)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        p,
        seq,
        actor.user,
        actor.agent,
        parent?.owner_id ?? actor.user,
        b.assignee_agent_id,
        assignee,
        b.title,
        goal,
        !!b.requires_code_write,
        !!b.requires_gpu,
      ],
    )
  ).rows[0]
  if (parent) {
    const edge = await changeEdge(db, actor, role, parent, {
      upstream_task_id: t.id,
      dep_type: 'parent_child',
    })
    t.parent_task_id = parent.id
    await advance(db, actor, parent, parent.stage, 'dependency_added', edge)
  }
  for (const dep of b.depends_on ?? []) {
    const edge = await changeEdge(
      db,
      actor,
      role,
      t,
      typeof dep === 'string' ? { upstream_task_id: dep, dep_type: 'serial' } : dep,
    )
    if (edge.dep_type === 'parent_child') {
      const child = await locked(db, p, edge.upstream_task_id)
      await advance(db, actor, child, child.stage, 'parent_changed', edge)
    }
  }
  await emit(db, actor, t, 'created', {
    parent_task_id: t.parent_task_id,
    depends_on: b.depends_on,
    notes,
  })
  const ready = b.depends_on?.length ? await release(db, actor, t) : t
  if (b.dispatch) await enqueue(db, actor, ready, 'dispatched')
  return overview(db, p, t.id)
}
async function editTask(db: Db, actor: Actor, t: Row, changes: z.infer<typeof patchInput>) {
  check(!closed(t), 'invalid_transition')
  const old = taskNotes.parse(
    (
      await db.query(
        `SELECT payload_json->'notes' notes FROM task_events
     WHERE task_id=$1 AND event_type IN ('created','edited') AND payload_json ? 'notes'
     ORDER BY seq_no DESC LIMIT 1`,
        [t.id],
      )
    ).rows[0]?.notes ?? {},
  )
  const notes = { ...old, ...taskNotes.parse(changes) }
  const title = changes.title ?? t.title
  const body = changes.goal && changes.goal !== t.goal ? changes.goal : description(t.goal, old)
  const goal = text.parse(body + criteria(notes.acceptance))
  const owner = changes.owner_id ?? t.owner_id
  const transfer = owner !== t.owner_id
  const revised = title !== t.title || goal !== t.goal
  const fields: string[] = []
  if (title !== t.title) fields.push('标题')
  if (body !== description(t.goal, old)) fields.push('任务说明')
  if (transfer) fields.push('负责人')
  if ((notes.acceptance ?? '') !== (old.acceptance ?? '')) fields.push('验收要求')
  if ((notes.branch ?? '') !== (old.branch ?? '')) fields.push('关联分支')
  if ((notes.pr_url ?? '') !== (old.pr_url ?? '')) fields.push('PR')
  check(fields.length)
  if (transfer) await target(db, t.project_id, undefined, owner)
  if (transfer || revised) {
    check(
      !(
        await db.query(
          "SELECT FROM approvals WHERE task_id=$1 AND status='used' AND stop_confirmed_at IS NULL",
          [t.id],
        )
      ).rowCount,
      'invalid_transition',
    )
  }
  // Never rewrite an issued review. Existing rounds keep their own evidence,
  // and only the review action can return a delivery for more work.
  if (revised) {
    check(
      !(await db.query('SELECT FROM deliveries WHERE task_id=$1', [t.id])).rowCount,
      'invalid_transition',
    )
    check(t.stage === 'todo' || changes.reset_dispatch, 'invalid_transition')
    await db.query(
      `UPDATE attempts SET status='stopping',stop_requested_at=clock_timestamp(),lease_expires_at=NULL
       WHERE task_id=$1 AND generation=$2 AND status IN ('queued','running','waiting')`,
      [t.id, t.generation],
    )
  }
  if (revised || transfer)
    await db.query(
      "UPDATE approvals SET status='revoked' WHERE task_id=$1 AND status IN ('pending','approved')",
      [t.id],
    )
  // A failed execution can be back in todo with a completed write receipt.
  // Never carry that receipt over to a revised assignment.
  await db.query(
    `UPDATE tasks SET title=$2,goal=$3,owner_id=$4,
      generation=generation+CASE WHEN $5 AND (stage<>'todo'
        OR EXISTS (SELECT FROM attempts a WHERE a.task_id=tasks.id AND a.generation=tasks.generation)
        OR EXISTS (SELECT FROM approvals a WHERE a.task_id=tasks.id AND a.generation=tasks.generation AND a.status='used'))
        THEN 1 ELSE 0 END WHERE id=$1`,
    [t.id, title, goal, owner, revised],
  )
  return advance(db, actor, t, revised ? 'todo' : t.stage, 'edited', {
    notes,
    fields,
    ...(revised && t.stage !== 'todo'
      ? { reset_dispatch: true, previous_title: t.title, previous_goal: t.goal }
      : {}),
    ...(transfer ? { previous_owner_id: t.owner_id, owner_id: owner } : {}),
  })
}
export async function perform(c: Context, cmd: Command, action: Action, tid?: string, item?: string, bindRefs?: BindReferences) {
  const { actor, body, project: p, version } = cmd
  check(p)
  check(!c.recovery || action === 'cancel' || action === 'manual', 'unavailable')
  // Repository availability may involve a GitHub request. Probe before taking
  // the project lock, then compare the resolved destination in the transaction.
  let readyWrite: { repo: string; target: string } | undefined
  if (
    action === 'create' ||
    action === 'dispatch' ||
    (action === 'reassign' && (body as { dispatch?: boolean })?.dispatch)
  ) {
    const requested =
      action === 'create'
        ? (body as { requires_code_write?: boolean })?.requires_code_write
        : (
            await c.pool.query('SELECT requires_code_write FROM tasks WHERE project_id=$1 AND id=$2', [
              p,
              id.parse(tid),
            ])
          ).rows[0]?.requires_code_write
    if (
      requested &&
      !(
        await c.pool.query('SELECT FROM task_events WHERE actor_user_id=$1 AND idempotency_key=$2', [
          actor.user,
          cmd.key,
        ])
      ).rowCount
    ) {
      enabled(c, { requires_code_write: true })
      const ready = await writeReadiness(c, p, actor)
      check(ready.ready, 'forbidden')
      const repo = ready.repositories[0]
      readyWrite = { repo, target: await writeTarget(c, c.pool, p, repo) }
    }
  }
  if (action === 'ask' || action === 'deliver')
    cmd = {
      ...cmd,
      generationCheck: {
        task: id.parse(tid),
        generation: z.object({ generation: z.number().int() }).parse(body).generation,
      },
    }
  return command(c, cmd, async (db, role) => {
    if (readyWrite) {
      enabled(c, { requires_code_write: true })
      check(
        (
          await db.query(
            "SELECT FROM projects WHERE id=$1 AND code_policy<>'off' AND (code_repository IS NULL OR code_repository=$2)",
            [p, readyWrite.repo],
          )
        ).rowCount,
        'forbidden',
      )
      check((await writeTarget(c, db, p, readyWrite.repo)) === readyWrite.target, 'forbidden')
    }
    if (action === 'create') return createTask(db, actor, p, role, body, c)
    const t = await locked(db, p, id.parse(tid))
    const owner = t.owner_id === actor.user
    if (['patch', 'reassign', 'handoff', 'guide'].includes(action) || (actor.agent && action !== 'message'))
      check(!(await scopeOf(db, t)), 'forbidden')
    if (action === 'patch') {
      const changes = patchInput.parse(body)
      check(!actor.agent && (owner || role === 'owner'), 'forbidden')
      check(version === t.version, 'stale_version', t.version)
      return editTask(db, actor, t, changes)
    }
    if (action === 'review') {
      check(owner && !actor.agent, 'forbidden')
      const d = (
        await db.query(
          'SELECT d.*,a.generation FROM deliveries d JOIN attempts a ON a.id=d.attempt_id WHERE d.task_id=$1 AND d.round=$2 FOR UPDATE OF d',
          [t.id, z.coerce.number().int().positive().parse(item)],
        )
      ).rows[0]
      check(d, 'not_found')
      check(d.review_decision === 'pending', 'conflict')
      check(version === t.version, 'stale_version', t.version)
      const view = await overview(db, p, t.id)
      check(
        t.stage === 'in_review' &&
          d.round === view.round_count &&
          d.generation === t.generation &&
          !view.blocked_by.length &&
          !view.pending_stops,
        'invalid_transition',
      )
      const b = reviewInput.parse(body)
      if (b.recovery_digest) {
        check(b.decision === 'rejected', 'forbidden')
        await verifyRecoveryApproval(db, actor, t, b.recovery_digest, b.comment)
      }
      check(b.decision === 'approved' ? !b.rework_mode : b.comment.length)
      const mode = b.decision === 'rejected' ? (b.rework_mode ?? 'rerun') : undefined
      check(
        (
          await db.query(
            `UPDATE deliveries SET review_decision=$3,review_comment=$4,reviewer_id=$5,reviewed_at=now(),rework_mode=$6
    WHERE task_id=$1 AND round=$2 AND review_decision='pending'`,
            [t.id, d.round, b.decision, b.comment, actor.user, mode],
          )
        ).rowCount,
        'conflict',
      )
      if (b.decision === 'rejected') {
        await db.query(
          "UPDATE approvals SET status='revoked' WHERE task_id=$1 AND status IN ('pending','approved')",
          [t.id],
        )
        if (mode === 'rerun' && (t.requires_gpu || t.requires_code_write)) {
          await db.query('UPDATE tasks SET generation=generation+1 WHERE id=$1', [t.id])
          t.generation++
        }
        return enqueue(db, actor, t, 'rejected', b.comment, d.attempt_id, mode, {
          round: d.round,
          comment: b.comment,
          ...(b.recovery_digest && { recovery_digest: b.recovery_digest }),
        })
      }
      const done = await advance(db, actor, t, 'done', 'approved', {
        round: d.round,
        comment: b.comment,
      })
      await releaseConsumers(db, actor, done)
      return done
    }
    check(version === t.version, 'stale_version', t.version)
    if (action === 'delete') {
      check(!actor.agent && actor.user === t.creator_id && owner, 'forbidden')
      check(await canDeleteDraft(db, actor, t), 'invalid_transition')
      // Keep idempotency receipts, so a delayed retry cannot recreate the draft.
      await db.query(
        `UPDATE task_events SET project_id=NULL,task_id=NULL,seq_no=NULL,
           event_type='command',payload_json='{}' WHERE task_id=$1`,
        [t.id],
      )
      await db.query('DELETE FROM tasks WHERE id=$1', [t.id])
      await audit(db, actor, p, 'draft_deleted', 'task', t.id, t.version + 1)
      await db.query(
        "INSERT INTO task_events(project_id,actor_user_id,event_type) VALUES($1,$2,'draft_deleted')",
        [p, actor.user],
      )
      return { deleted: t.id }
    }
    if (action === 'guide') {
      check(!actor.agent && (owner || role === 'owner'), 'forbidden')
      const data = z
        .strictObject({ attempt_id: id, generation: z.number().int().positive(), goal: text, turn_key: id.optional() })
        .parse(body)
      check(
        t.generation === data.generation &&
          !!t.assignee_agent_id &&
          ['queued', 'in_progress'].includes(t.stage),
        'conflict',
      )
      check(
        !t.requires_code_write &&
          !t.requires_gpu &&
          !(
            await db.query(
              "SELECT FROM deliveries WHERE task_id=$1 UNION ALL SELECT FROM attempts WHERE task_id=$1 AND status='stopping'",
              [t.id],
            )
          ).rowCount,
        'invalid_transition',
      )
      check(
        (
          await db.query(
            `SELECT FROM attempts WHERE id=$1 AND task_id=$2 AND generation=$3
       AND agent_id=$4 AND status IN ('queued','running') AND rework_mode IS NULL FOR UPDATE`,
            [data.attempt_id, t.id, data.generation, t.assignee_agent_id],
          )
        ).rowCount,
        'conflict',
      )
      if (data.turn_key) {
        check(!actor.device, 'forbidden')
        const sender = await currentMember(db, actor, p)
        const receipt = await requestGuidance(c, db, 'task', p, data.attempt_id, sender.membership_id,
          data.turn_key, text.max(12000).parse(data.goal))
        await emit(db, actor, t, 'steer_requested', { attempt_id: data.attempt_id, guidance_id: receipt.id })
        return receipt
      }
      await reassign(
        db,
        actor,
        t,
        { assignee_agent_id: t.assignee_agent_id },
        { guide: data.goal, attempt: data.attempt_id },
      )
      return overview(db, p, t.id)
    }
    if (action === 'handoff') return handoffToOwnAgent(db, actor, t, body)
    if (action === 'reassign') {
      check(!actor.agent && (owner || role === 'owner'), 'forbidden')
      await reassign(db, actor, t, body)
      return overview(db, p, t.id)
    }
    if (action === 'link' || action === 'unlink') {
      check(canPlan(actor, role, t), 'forbidden')
      const input = dependencyInput.parse(body)
      const edge = await changeEdge(db, actor, role, t, input, action === 'unlink')
      if (edge.dep_type === 'parent_child') {
        const child = await locked(db, p, edge.upstream_task_id)
        await advance(db, actor, child, child.stage, 'parent_changed', {
          ...edge,
          removed: action === 'unlink',
        })
      }
      const next = await advance(
        db,
        actor,
        t,
        t.stage,
        action === 'link' ? 'dependency_added' : 'dependency_removed',
        edge,
      )
      await release(db, actor, next)
      return overview(db, p, t.id)
    }
    if (action === 'cancel') {
      check(
        actor.agent
          ? actor.agent === t.creator_agent_id
          : owner || t.creator_id === actor.user || role === 'owner',
        'forbidden',
      )
      return cancel(db, actor, t, cancelInput.parse(body))
    }
    if (action === 'manual') {
      check(!actor.agent, 'forbidden')
      const note = z.object({ note: text }).parse(body).note
      check(
        (
          await db.query(
            `UPDATE attempts SET status='stopped',stop_confirmed_at=clock_timestamp(),stop_proof_json=$3
    WHERE task_id=$1 AND id=$2 AND agent_id IS NULL AND user_id=$4 AND external_job_id IS NULL AND status='stopping'`,
            [t.id, id.parse(item), { note, confirmed_by: actor.user }, actor.user],
          )
        ).rowCount,
        'forbidden',
      )
      const next = await advance(db, actor, t, t.stage, 'stopped', { attempt_id: item, note })
      return c.recovery ? next : release(db, actor, next)
    }
    if (action === 'deliver' || action === 'ask') return submit(c, db, actor, t, action, body)
    if (action === 'message') {
      check(!['cancelled', 'done'].includes(t.stage), 'invalid_transition')
      const message = fileBody(z.object({ message: z.string() }).parse(body).message, body)
      const next = await advance(db, actor, t, t.stage, 'message', { message: text.parse(message) })
      const row = (
        await db.query('SELECT id FROM task_events WHERE task_id=$1 ORDER BY seq_no DESC LIMIT 1', [
          t.id,
        ])
      ).rows[0]
      await bindRefs?.(db, 'event', row.id)
      await linkDiscussionFiles(db, t.project_id, actor, 'event', row.id, body)
      return next
    }
    check(owner && (!actor.agent || actor.agent === t.creator_agent_id), 'forbidden')
    if (action === 'answer') {
      check(t.stage === 'waiting_answer', 'invalid_transition')
      const q = (
        await db.query(
          "SELECT id FROM task_events WHERE task_id=$1 AND event_type='question' ORDER BY seq_no DESC LIMIT 1",
          [t.id],
        )
      ).rows[0]
      check(q && q.id === item, 'conflict')
      const { answer, recovery_digest } = answerInput.parse(body)
      if (recovery_digest) await verifyRecoveryApproval(db, actor, t, recovery_digest, answer)
      const a = (
        await db.query(
          "UPDATE attempts SET status='completed' WHERE task_id=$1 AND generation=$2 AND status='waiting' RETURNING id",
          [t.id, t.generation],
        )
      ).rows[0]
      check(a, 'invalid_transition')
      await emit(db, actor, t, 'answer', { question_id: item, answer })
      await enqueue(
        db,
        actor,
        t,
        'resumed',
        answer,
        a.id,
        undefined,
        recovery_digest ? { recovery_digest, recovery_question_id: q.id } : {},
      )
      return overview(db, p, t.id)
    }
    check(action === 'dispatch' && t.stage === 'todo', 'invalid_transition')
    await enqueue(db, actor, t, 'dispatched')
    return overview(db, p, t.id)
  })
}
export async function submit(
  c: Context,
  db: Db,
  actor: Actor,
  t: Row,
  action: 'ask' | 'deliver',
  body: unknown,
  report?: Extract<Report, { type: 'question' | 'delivery' }>,
) {
  const b =
    action === 'ask'
      ? questionInput.parse(body)
      : report
        ? deviceDelivery.parse(body)
        : manualDelivery.parse(body)
  const a = await executor(db, actor, t, b.generation, report)
  check(!a.external_job_id, 'forbidden')
  if (!report && action === 'deliver') check(!(await readiness(db, t)).blocked, 'invalid_transition')
  if (report && a.external_session_id)
    check(a.external_session_id === report.external_session_id, 'conflict')
  await db.query(
    'UPDATE attempts SET status=$2,external_session_id=coalesce(external_session_id,$3),lease_expires_at=NULL WHERE id=$1',
    [a.id, action === 'ask' ? 'waiting' : 'completed', report?.external_session_id],
  )
  if ('question' in b)
    return release(
      db,
      actor,
      await advance(db, actor, t, 'waiting_answer', 'question', {
        question: b.question,
        attempt_id: a.id,
      }),
    )
  const { origins, originals } = await resolveEvidence(db, actor, t.project_id, b)
  const files = await snapshot(c.evidenceDir, originals, a.id)
  for (const [index, file] of b.files.entries())
    if (!('content_base64' in file)) files[index].generated = true
  if (t.requires_code_write || t.requires_gpu) {
    check(await reportReady(db, t), 'forbidden')
    const receipts = (
      await db.query(
        `SELECT id,kind,scope_hash,external_op_id,external_job_id,executor_kind,used_at,op_result_json,stop_confirmed_at,stop_proof_json
    FROM approvals WHERE task_id=$1 AND generation=$2 AND status='used' ORDER BY used_at`,
        [t.id, t.generation],
      )
    ).rows
    for (const receipt of receipts) {
      const sha = receipt.op_result_json.diff_sha256
      if (receipt.kind === 'code_write' && sha) {
        const bytes = await readSnapshot(c.evidenceDir, sha)
        files.push({
          name: 'changes-' + receipt.id.slice(0, 8) + '.patch',
          sha256: sha,
          size: bytes.length,
          source_ref: 'operation/' + receipt.id,
        })
      }
    }
    if (receipts.length) {
      const [receipt] = await snapshot(
        c.evidenceDir,
        [
          {
            name: 'operations.json',
            content_base64: Buffer.from(JSON.stringify(receipts, null, 2)).toString('base64'),
          },
        ],
        a.id,
      )
      files.push({ ...receipt, source_ref: 'operations/' + t.id + '/' + t.generation })
    }
  }
  const round = (
    await db.query(
      `INSERT INTO deliveries(task_id,round,attempt_id,summary,evidence_manifest_json,external_dependencies)
 SELECT $1,coalesce(max(round),0)+1,$2,$3,$4,$5 FROM deliveries WHERE task_id=$1 RETURNING round`,
      [
        t.id,
        a.id,
        b.summary,
        JSON.stringify(files),
        'external_dependencies' in b ? b.external_dependencies : [],
      ],
    )
  ).rows[0].round
  await saveOrigins(db, t.project_id, t.id, round, origins)
  if (origins.length) await audit(db, actor, t.project_id, 'delivery.promote', 'attempt', a.id)
  const delivered = await advance(db, actor, t, 'in_review', 'delivered', {
    round,
    attempt_id: a.id,
    usage: report?.type === 'delivery' ? report.usage : undefined,
  })
  return release(db, actor, delivered)
}
