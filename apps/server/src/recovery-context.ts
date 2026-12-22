import { check, hash, ApiError, type Db } from './db.ts'
import { approvedInputs } from './graph.ts'
import type { Task } from '@linker/contracts'

// Rebuild at offer time. Only the approval digest is stored on the attempt.
// A decision needs three independent views: the task owner, the Agent owner,
// and the particular device and room grant that the owner is authorizing.
export async function recoveryContext(db: Db, p: string, task: string, attempt?: string) {
  const {
    rows: [t],
  } = await db.query(
    `SELECT t.id,t.project_id,t.owner_id,t.generation,t.goal,t.assignee_agent_id,
      a.device_id,g.auth_version,pm.membership_id,owner.membership_id approver,
      r.revision,greatest(r.joined_after,r.granted_after,w.room_start,ow.room_start) floor
     FROM tasks t JOIN projects p ON p.id=t.project_id AND p.archived_at IS NULL
     JOIN agents a ON a.id=t.assignee_agent_id AND a.device_id IS NOT NULL AND a.deleted_at IS NULL
     JOIN project_agents g ON g.agent_id=a.id AND g.project_id=t.project_id AND g.enabled
     JOIN project_members pm ON pm.user_id=a.owner_id AND pm.project_id=g.project_id
     JOIN project_members owner ON owner.user_id=t.owner_id AND owner.project_id=t.project_id
     JOIN member_workspaces w ON w.membership_id=pm.membership_id
     JOIN member_workspaces ow ON ow.membership_id=owner.membership_id
     LEFT JOIN room_agents r ON r.project_id=g.project_id AND r.agent_id=a.id AND r.membership_id=pm.membership_id
       AND r.auth_version=g.auth_version AND r.device_id=a.device_id AND r.joined_after IS NOT NULL
     WHERE t.project_id=$1 AND t.id=$2`,
    [p, task],
  )
  check(t, 'not_found')
  const decisions = t.revision
    ? (
        await db.query(
          `SELECT d.id,d.body,s.seq,s.version FROM project_decisions d
      JOIN chat_messages s ON s.project_id=d.project_id AND s.room_id=d.room_id AND s.id=d.message_id
      WHERE d.project_id=$1 AND d.state='confirmed' AND s.deleted_at IS NULL AND s.version=d.message_version
        AND s.seq > greatest($2::bigint, (SELECT max(mw.room_start) FROM member_workspaces mw
          JOIN project_members members USING(project_id,membership_id) WHERE mw.project_id=d.project_id))
      ORDER BY d.changed_at DESC,d.id LIMIT 8`,
          [p, t.floor],
        )
      ).rows
    : []
  const refs = (await approvedInputs(db, t as Task)).map((r) => ({
    task: r.seq_no,
    task_id: r.task_id,
    hashes: r.evidence.map((x) => x.sha256),
    round: r.round,
    files: r.evidence.map((x) => x.name),
  }))
  const questions = (
    await db.query(
      `SELECT q.id,q.payload_json->>'question' body FROM task_events q JOIN tasks t ON t.id=q.task_id
     WHERE t.id=$1 AND q.event_type='question' AND (
        ($2::uuid IS NULL AND t.stage='waiting_answer') OR
        EXISTS (SELECT FROM task_events e WHERE e.task_id=t.id AND e.event_type='resumed'
          AND e.payload_json->>'attempt_id'=$2::text AND e.payload_json->>'recovery_question_id'=q.id::text))
     ORDER BY q.seq_no DESC LIMIT 1`,
      [task, attempt],
    )
  ).rows
  const content = [
    '任务目标与验收范围',
    t.goal,
    ...decisions.map((d) => '已确认决定 #' + d.seq + ' · ' + d.body),
    ...questions.map((q) => '本轮澄清问题 · ' + q.body),
    ...refs.map((r) => '获准引用 · 任务 ' + r.task + ' 第 ' + r.round + ' 轮 · ' + r.files.join('、')),
    '如资料不足，请向负责人提问。',
  ].join('\n')
  return { content, owner: t.owner_id, digest: hash(JSON.stringify({ t, decisions, refs, questions })) }
}

export async function resumeInstruction(
  db: Db,
  p: string,
  task: string,
  instruction: string,
  digest: string,
) {
  const detail =
    (await verifiedContext(db, p, task, undefined, { recovery_digest: digest })) ??
    '恢复范围已变更，缺少资料时请向负责人提问。'
  const merged = instruction + '\n\n' + detail
  return merged.length <= 16000 ? merged : instruction
}

// A resumed CLI stores earlier prompts even if the immediate parent used no
// recovery packet. Check the entire session identity, including pre-upgrade rows.
export async function canResumeSession(db: Db, previous: string, digest?: string | null) {
  const result = await db.query(
    `SELECT 1 FROM attempts prev JOIN attempts prior
       ON prior.agent_id=prev.agent_id AND prior.external_session_id=prev.external_session_id
     WHERE prev.id=$1 AND (
       prior.memory_stale OR EXISTS(SELECT FROM task_material_grants g WHERE g.attempt_id=prior.id)
       OR (prior.recovery_digest IS NOT NULL AND prior.recovery_digest IS DISTINCT FROM $2)) LIMIT 1`,
    [previous, digest],
  )
  return !result.rowCount
}
type RecoveryScope = { resume_from?: string | null; recovery_digest?: string | null; memory_stale?: boolean }
export async function verifiedContext(
  db: Db,
  project: string,
  task: string,
  attempt: string | undefined,
  scope: RecoveryScope,
) {
  if (scope.memory_stale) return null
  if (scope.resume_from && !(await canResumeSession(db, scope.resume_from, scope.recovery_digest)))
    return null
  if (!scope.recovery_digest) return ''
  try {
    const current = await recoveryContext(db, project, task, attempt)
    return current.digest === scope.recovery_digest ? current.content : null
  } catch (e) {
    if (e instanceof ApiError && e.code === 'not_found') return null
    throw e
  }
}
