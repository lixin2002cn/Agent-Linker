import { forInference, type Capabilities, type Gateway, type Report } from '@linker/contracts'
import { answerAllowed } from './answers.ts'
import { canDeliverMaterials } from './discussion-materials.ts'
import { validTaskMaterials } from './task-materials.ts'
import { verifiedContext } from './recovery-context.ts'
import { check, tx, type Context, type Db } from './db.ts'

type Kind = 'answer' | 'task'
type Peer = { actor: { agent: string; device: string }; caps: Capabilities }
type Progress = Extract<Report, { type: 'progress' }>
type Run = { id: string; turn_key: string | null; external_session_id: string | null }

export function supportsGuidance(caps: Capabilities) {
  return caps.kind === 'codex' && caps.live_guidance && caps.reliable_receipts
}

// Used only by already-authorized projections, never by the model context.
// The key is a per-turn nonce, not a provider or device identifier.
export function guidanceFields(kind: Kind, alias: string) {
  const ref = kind === 'task' ? 'attempt_id' : 'answer_id'
  return `(SELECT jsonb_build_object(
    'turn_key', CASE WHEN ${alias}.status='running' AND ${alias}.lease_expires_at>clock_timestamp()
      AND EXISTS (SELECT FROM agents live WHERE live.id=${alias}.agent_id AND live.device_id=${alias}.device_id
        AND live.status='online' AND live.capabilities_json->>'live_guidance'='true')
      THEN ${alias}.turn_key END,
    'history',coalesce(jsonb_agg(jsonb_build_object('id',g.id,'instruction',g.instruction,
      'state',CASE WHEN g.state='pending' AND g.created_at<clock_timestamp()-interval '30 seconds'
        THEN 'unconfirmed' ELSE g.state END) ORDER BY g.seq),'[]'::jsonb))
    FROM run_guidance g WHERE g.${ref}=${alias}.id) guidance`
}

// Caller holds the project lock and has checked task version or membership.
// Re-evaluate the same boundary again immediately before routing to the device.
async function eligible(
  c: Context,
  db: Db,
  kind: Kind,
  project: string,
  run: string,
  sender: string,
  key: string,
  peer?: Peer,
) {
  const task = kind === 'task'
  const row = (
    await db.query(
      `SELECT x.*,a.capabilities_json caps FROM ${task ? 'attempts' : 'answer_runs'} x
      ${task ? 'JOIN tasks t ON t.id=x.task_id AND t.project_id=$1 AND t.generation=x.generation AND t.assignee_agent_id=x.agent_id' : ''}
      JOIN agents a ON a.id=x.agent_id AND a.device_id=x.device_id AND a.deleted_at IS NULL AND a.status='online'
      JOIN project_agents g ON g.project_id=$1 AND g.agent_id=a.id AND g.enabled AND g.auth_version=x.auth_version
      JOIN project_members m ON m.project_id=$1 AND m.membership_id=$3
      JOIN projects p ON p.id=$1 AND p.archived_at IS NULL
      WHERE x.id=$2 AND x.turn_key=$4 AND x.status='running' AND x.lease_expires_at>clock_timestamp()
      AND x.stop_requested_at IS NULL AND x.external_session_id IS NOT NULL
      AND ${
        task
          ? `(m.user_id=t.owner_id OR m.role='owner') AND t.stage='in_progress'
        AND NOT t.requires_code_write AND NOT t.requires_gpu AND x.external_job_id IS NULL
        AND x.rework_mode IS NULL AND x.collaboration IS NULL AND NOT EXISTS(SELECT FROM deliveries WHERE task_id=t.id)`
          : 'x.project_id=$1 AND x.requester_membership_id=m.membership_id'
      }
      FOR UPDATE OF x`,
      [project, run, sender, key],
    )
  ).rows[0]
  if (
    !row ||
    !supportsGuidance(row.caps) ||
    (peer && (row.agent_id !== peer.actor.agent || row.device_id !== peer.actor.device))
  )
    return
  if (task) {
    if ((await verifiedContext(db, project, row.task_id, run, row)) === null) return
    if (
      peer &&
      (await validTaskMaterials(c, db, run, forInference(peer.caps, row.inference))) === 'invalid'
    )
      return
  } else {
    if (!(await answerAllowed(db, run, c))) return
    if (peer && !(await canDeliverMaterials(db, run, forInference(peer.caps, row.inference)))) return
  }
  return row
}

export async function requestGuidance(
  c: Context,
  db: Db,
  kind: Kind,
  project: string,
  run: string,
  sender: string,
  key: string,
  instruction: string,
) {
  check(!c.recovery, 'unavailable')
  const row = await eligible(c, db, kind, project, run, sender, key)
  check(row, 'conflict')
  const {
    rows: [entry],
  } = await db.query(
    `INSERT INTO run_guidance(${kind === 'task' ? 'attempt_id' : 'answer_id'},sender,turn_key,instruction)
      VALUES ($1,$2,$3,$4)
      ON CONFLICT DO NOTHING RETURNING id,state`,
    [run, sender, key, instruction],
  )
  check(entry, 'conflict')
  return entry as { id: string; state: 'pending' }
}

export async function pendingGuidance(c: Context, p: Peer) {
  const result: Extract<Gateway, { type: 'steer' }>[] = []
  if (c.recovery || !supportsGuidance(p.caps)) return result
  const { rows } = await c.pool.query(
    `SELECT g.id,g.turn_key,g.sender,g.attempt_id,g.answer_id,coalesce(t.project_id,r.project_id) project
     FROM run_guidance g LEFT JOIN attempts x ON x.id=g.attempt_id LEFT JOIN tasks t ON t.id=x.task_id
     LEFT JOIN answer_runs r ON r.id=g.answer_id
     WHERE g.state='pending' AND coalesce(x.agent_id,r.agent_id)=$1 AND coalesce(x.device_id,r.device_id)=$2
       AND g.created_at>clock_timestamp()-interval '30 seconds'
       AND (g.offered_at IS NULL OR g.offered_at<clock_timestamp()-interval '5 seconds')`,
    [p.actor.agent, p.actor.device],
  )
  for (const g of rows) {
    const instruction = await tx(c.pool, async (db) => {
      await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [g.project])
      const row = await eligible(
        c,
        db,
        g.attempt_id ? 'task' : 'answer',
        g.project,
        g.attempt_id ?? g.answer_id,
        g.sender,
        g.turn_key,
        p,
      )
      if (!row) return
      const update = await db.query(
        `UPDATE run_guidance SET offered_at=clock_timestamp() WHERE id=$1
        AND state='pending' AND created_at>clock_timestamp()-interval '30 seconds' RETURNING instruction`,
        [g.id],
      )
      if (!update.rowCount) return
      return {
        type: 'steer' as const,
        attempt_id: row.id,
        generation: row.generation,
        auth_version: row.auth_version,
        guidance_id: g.id,
        turn_key: g.turn_key,
        instruction: update.rows[0].instruction,
      }
    })
    if (instruction) result.push(instruction)
  }
  return result
}

export async function guidanceReport(db: Db, kind: Kind, caps: Capabilities, row: Run, msg: Progress) {
  check(
    supportsGuidance(caps) &&
      msg.turn_key &&
      row.external_session_id &&
      row.external_session_id === msg.external_session_id,
    'conflict',
  )
  const ref = kind === 'task' ? 'attempt_id' : 'answer_id'
  if (msg.event === 'steer_ready') {
    check(!msg.guidance_id && row.turn_key !== msg.turn_key, 'conflict')
    // A read loop can begin another turn under the same attempt. Never move
    // an instruction onto it, even when the preceding turn ended a moment ago.
    await db.query(`UPDATE run_guidance SET state='failed' WHERE ${ref}=$1 AND state='pending'`, [
      row.id,
    ])
    await db.query(
      `UPDATE ${kind === 'task' ? 'attempts' : 'answer_runs'} SET turn_key=$2 WHERE id=$1`,
      [row.id, msg.turn_key],
    )
    return
  }
  check(msg.guidance_id && msg.turn_key === row.turn_key, 'conflict')
  const received = msg.event === 'steer_received'
  const updated = await db.query(
    `UPDATE run_guidance SET state=CASE WHEN $4 THEN 'delivered' ELSE 'failed' END,
      received_at=CASE WHEN $4 THEN clock_timestamp() END
      WHERE ${ref}=$1 AND id=$2 AND turn_key=$3 AND state='pending' AND offered_at IS NOT NULL`,
    [row.id, msg.guidance_id, msg.turn_key, received],
  )
  check(updated.rowCount, 'conflict')
}

export async function coversGuidance(db: Db, kind: Kind, run: string, receipt?: string) {
  const last = (
    await db.query(
      `SELECT id,state FROM run_guidance
    WHERE ${kind === 'task' ? 'attempt_id' : 'answer_id'}=$1 ORDER BY seq DESC LIMIT 1`,
      [run],
    )
  ).rows[0]
  return last ? last.state === 'delivered' && last.id === receipt : !receipt
}
