import { attachmentPolicy } from './attachment-policy.ts'
import { coversGuidance, guidanceReport } from './guidance.ts'
import { answerMaterials, canDeliverMaterials } from './discussion-materials.ts'
import { bindOutputs } from './discussion-files.ts'
import {
  answerDispatch,
  forInference,
  isAllowedInference,
  type Capabilities,
  type Device,
  type Inference,
  type Report,
} from '@linker/contracts'
import { answerAllowed, publishAnswer } from './answers.ts'
import { answerMemory } from './memory-context.ts'
import { asError, check, command, tx, type Actor, type Context, type Db } from './db.ts'

type AnswerPeer = { actor: Required<Pick<Actor, 'user' | 'agent' | 'device'>>; caps: Capabilities }
type Receipt = Extract<Device, { type: 'received' | 'confirm_start' | 'unstarted' }>

// All state changes share the lock order used by membership and room changes.
async function lockedAnswer(db: Db, p: AnswerPeer, id: string) {
  const { actor } = p
  const ref = (
    await db.query('SELECT project_id FROM answer_runs WHERE id=$1 AND agent_id=$2 AND device_id=$3', [
      id,
      actor.agent,
      actor.device,
    ])
  ).rows[0]
  if (!ref) return
  await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [ref.project_id])
  const row = (
    await db.query(
      `SELECT r.*,r.lease_expires_at>clock_timestamp() leased
    FROM answer_runs r WHERE r.id=$1 AND r.project_id=$2 AND r.agent_id=$3 AND r.device_id=$4 FOR UPDATE`,
      [id, ref.project_id, actor.agent, actor.device],
    )
  ).rows[0]
  if (!row) return
  const agent = (
    await db.query(
      `SELECT accepting_tasks,effective_slots,inference,catalog,runtime_version
    FROM agents WHERE id=$1 AND device_id=$2 AND owner_id=$3 AND deleted_at IS NULL FOR UPDATE`,
      [actor.agent, actor.device, actor.user],
    )
  ).rows[0]
  if (!agent) return
  return { row, agent }
}
function supports(p: AnswerPeer, choice: Inference | null) {
  return (
    p.caps.answers &&
    p.caps.reliable_receipts &&
    (!choice || (!!p.caps.catalog && isAllowedInference(p.caps.kind, p.caps.catalog, choice)))
  )
}
async function notifyRoom(db: Db, id: string) {
  await db.query(
    `INSERT INTO task_events(project_id,event_type,actor_agent_id,actor_user_id)
    SELECT x.project_id,CASE WHEN x.origin<>'chat' THEN 'discussion.changed' WHEN r.id IS NULL THEN 'private.changed' ELSE 'room.changed' END,x.agent_id,a.owner_id
    FROM answer_runs x JOIN agents a ON x.agent_id=a.id
    LEFT JOIN project_rooms r ON r.project_id=x.project_id AND r.id=x.room_id
    LEFT JOIN private_threads h ON h.project_id=x.project_id AND h.id=x.room_id AND h.membership_id=x.requester_membership_id
    JOIN project_members m ON m.project_id=x.project_id AND m.user_id=a.owner_id
    WHERE x.id=$1 AND (x.origin<>'chat' OR r.id IS NOT NULL OR h.membership_id=m.membership_id)`,
    [id],
  )
}

export async function offerAnswer(db: Db, p: AnswerPeer, id: string, c: Context) {
  const found = await lockedAnswer(db, p, id)
  if (!found) return
  const { row, agent } = found
  const choice = row.offered_at ? row.inference : agent.inference
  if (!agent.accepting_tasks || row.status !== 'queued' || !supports(p, choice)) return
  const memory =
    (await answerAllowed(db, id, c)) && (await canDeliverMaterials(db, id, forInference(p.caps, choice)))
      ? await answerMemory(db, row)
      : null
  if (!memory) {
    await db.query(
      `UPDATE answer_runs SET status=CASE WHEN offered_at IS NULL THEN 'stopped' ELSE 'stopping' END,
      question='',context='',stop_requested_at=clock_timestamp() WHERE id=$1`,
      [id],
    )
    await notifyRoom(db, id)
    return
  }
  const outputs = !!p.caps.discussion_files && attachmentPolicy(row.project_id).outputs
  // An already delivered job must still match the Connector's durable inbox
  // after a reconnect, even if it gained a capability in the meantime.
  const documents =
    outputs &&
    !!p.caps.discussion_documents &&
    (!row.offered_at || row.runtime_snapshot?.document_reply === true)
  const envelope = answerDispatch.parse({
    type: 'answer_dispatch',
    attempt_id: id,
    generation: row.generation,
    agent_id: row.agent_id,
    auth_version: row.auth_version,
    kind: p.caps.kind,
    question: row.correction ?? row.question,
    ...(outputs && { file_reply: true }),
    ...(documents && { document_reply: true }),
    context: row.context + memory.content,
    inference: choice,
  })
  const snapshot = {
    version: agent.runtime_version,
    local: !choice,
    choice: choice ?? agent.catalog?.local,
    slots: agent.effective_slots,
    client: p.caps.version,
    ...(documents && { document_reply: true }),
  }
  const offered = await db.query(
    `UPDATE answer_runs SET offered_at=coalesce(offered_at,clock_timestamp()),
    inference=$2,runtime_snapshot=coalesce(runtime_snapshot,$3),memory_ids=$5
    WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM answer_runs WHERE agent_id=$4 AND status='stopping')
    AND NOT EXISTS(SELECT 1 FROM attempts WHERE agent_id=$4 AND status='stopping')`,
    [id, choice, snapshot, p.actor.agent, memory.ids],
  )
  if (offered.rowCount) return envelope
}

export async function claimAnswer(
  db: Db,
  p: AnswerPeer,
  msg: Exclude<Receipt, { type: 'unstarted' }>,
  c: Context,
  until?: number,
) {
  const found = await lockedAnswer(db, p, msg.attempt_id)
  check(found, 'not_found')
  const { row, agent } = found
  check(
    row.generation === msg.generation &&
      row.auth_version === msg.auth_version &&
      row.offered_at &&
      row.status === 'queued',
    'invalid_transition',
  )
  check(
    agent.accepting_tasks && supports(p, row.inference) && (await answerAllowed(db, row.id, c)),
    'forbidden',
  )
  const caps = forInference(p.caps, row.inference)
  if (!(await canDeliverMaterials(db, row.id, caps))) {
    await db.query(
      "UPDATE answer_runs SET status='stopping',stop_requested_at=clock_timestamp(),question='',context='' WHERE id=$1",
      [row.id],
    )
    await notifyRoom(db, row.id)
    return null
  }
  if (msg.type === 'received') return
  check(until && until > performance.now(), 'conflict')
  const materials = await answerMaterials(db, row.id, caps)
  check(until > performance.now(), 'conflict')
  const started = (
    await db.query(
      `UPDATE answer_runs SET status='running',start_id=$2,started_at=clock_timestamp(),
    lease_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=$1
    AND NOT EXISTS(SELECT 1 FROM answer_runs WHERE agent_id=$3 AND status='stopping')
    AND NOT EXISTS(SELECT 1 FROM attempts WHERE agent_id=$3 AND status='stopping')
    AND (SELECT count(*) FROM attempts WHERE agent_id=$3 AND status='running')
      +(SELECT count(*) FROM answer_runs WHERE agent_id=$3 AND status='running') < $4
    RETURNING lease_expires_at`,
      [row.id, msg.start_id, p.actor.agent, agent.effective_slots],
    )
  ).rows[0]
  check(started, 'conflict')
  await notifyRoom(db, row.id)
  return { until: started.lease_expires_at.toISOString() as string, materials }
}

export async function returnAnswer(db: Db, p: AnswerPeer, msg: Receipt) {
  const found = await lockedAnswer(db, p, msg.attempt_id)
  if (!found || found.row.generation !== msg.generation || found.row.auth_version !== msg.auth_version)
    return 'invalid'
  const { row } = found
  if (row.status === 'queued') return 'returned'
  if (row.status === 'stopping') return 'wait'
  if (row.status !== 'running') return 'invalid'
  if (
    msg.type !== 'unstarted' ||
    !msg.start_id ||
    row.start_id !== msg.start_id ||
    row.external_session_id
  )
    return 'wait'
  await db.query(
    "UPDATE answer_runs SET status='queued',start_id=NULL,started_at=NULL,lease_expires_at=NULL WHERE id=$1",
    [row.id],
  )
  await notifyRoom(db, row.id)
  return 'returned'
}

export async function renewAnswers(c: Context, p: AnswerPeer, active: string[]) {
  if (c.recovery || !p.caps.answers || !active.length) return []
  const { rows } = await c.pool.query(
    `SELECT id FROM answer_runs WHERE agent_id=$1 AND device_id=$2
    AND id=ANY($3) AND status='running'`,
    [p.actor.agent, p.actor.device, active],
  )
  const renewed: string[] = []
  for (const { id } of rows) {
    await tx(c.pool, async (db) => {
      const found = await lockedAnswer(db, p, id)
      if (found?.row.status !== 'running') return
      if (
        !(await answerAllowed(db, id, c)) ||
        !(await canDeliverMaterials(db, id, forInference(p.caps, found.row.inference)))
      ) {
        await db.query(
          `UPDATE answer_runs SET status='stopping',question='',context='',stop_requested_at=clock_timestamp(),
          lease_expires_at=NULL WHERE id=$1`,
          [id],
        )
        return
      }
      await db.query(
        "UPDATE answer_runs SET lease_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=$1",
        [id],
      )
      renewed.push(id)
    })
  }
  return renewed
}
export async function checkAnswer(
  c: Context,
  p: AnswerPeer,
  msg: Extract<Device, { type: 'report_check' }>,
) {
  return tx(c.pool, async (db) => {
    const found = await lockedAnswer(db, p, msg.attempt_id)
    if (
      !found ||
      found.row.generation !== msg.generation ||
      found.row.auth_version !== msg.auth_version ||
      found.row.status !== 'running' ||
      !(await answerAllowed(db, msg.attempt_id, c))
    )
      return 'terminal'
    if (!(await canDeliverMaterials(db, msg.attempt_id, forInference(p.caps, found.row.inference)))) {
      await db.query(
        "UPDATE answer_runs SET status='stopping',stop_requested_at=clock_timestamp(),lease_expires_at=NULL,question='',context='' WHERE id=$1",
        [msg.attempt_id],
      )
      await notifyRoom(db, msg.attempt_id)
      return 'terminal'
    }
    return found.row.leased ? 'send' : 'retry'
  })
}
export async function answerReport(c: Context, p: AnswerPeer, msg: Report) {
  const { actor } = p
  check(p.caps.answers && p.caps.reliable_receipts, 'forbidden')
  await command(
    c,
    { actor, path: 'device/' + msg.type, body: msg, key: 'device:' + msg.message_id },
    async (db) => {
      const found = await lockedAnswer(db, p, msg.attempt_id)
      check(found && found.row.generation === msg.generation, 'not_found')
      const { row } = found
      if (msg.type === 'stopped') {
        check(['running', 'stopping'].includes(row.status), 'invalid_transition')
        check(
          msg.proof.signal === 'never_started'
            ? !row.external_session_id && !msg.proof.pgid
            : !!msg.proof.pgid,
        )
        await db.query(
          `UPDATE answer_runs SET status='stopped',question='',context='',lease_expires_at=NULL,
        stop_confirmed_at=clock_timestamp(),stop_proof_json=$2 WHERE id=$1`,
          [row.id, msg.proof],
        )
      } else {
        check(!c.recovery, 'unavailable')
        check(row.status === 'running' && row.leased, 'invalid_transition')
        check(await answerAllowed(db, row.id, c), 'forbidden')
        if (msg.type === 'progress' && msg.event === 'started') {
          check(msg.external_session_id && !row.external_session_id, 'invalid_transition')
          check(
            !(
              await db.query('SELECT 1 FROM attempts WHERE agent_id=$1 AND external_session_id=$2', [
                actor.agent,
                msg.external_session_id,
              ])
            ).rowCount,
            'conflict',
          )
          await db.query('UPDATE answer_runs SET external_session_id=$2 WHERE id=$1', [
            row.id,
            msg.external_session_id,
          ])
        } else if (msg.type === 'progress' && msg.event.startsWith('steer_')) {
          await guidanceReport(db, 'answer', p.caps, row, msg)
          await notifyRoom(db, row.id)
        } else if (msg.type === 'progress' && msg.event === 'failed') {
          await db.query(
            `UPDATE answer_runs SET status='failed',failure='cli_failed',completed_at=clock_timestamp(),
          lease_expires_at=NULL,question='',context='' WHERE id=$1`,
            [row.id],
          )
        } else {
          check(
            msg.type === 'answered' && msg.external_session_id === row.external_session_id,
            'invalid_transition',
          )
          // The device has finished this turn. If its file set is rejected,
          // keep neither a partial reply nor a running slot waiting for another report.
          await db.query('SAVEPOINT deliver_answer')
          try {
            check(await coversGuidance(db, 'answer', row.id, msg.guidance_id), 'conflict')
            check(
              await canDeliverMaterials(db, row.id, forInference(p.caps, row.inference)),
              'forbidden',
            )
            const parentId = await publishAnswer(db, row.id, msg.answer, c)
            if (msg.files?.length) {
              check(
                p.caps.discussion_files &&
                  attachmentPolicy(row.project_id).outputs &&
                  (msg.files.every((f) => 'content' in f) ||
                    (p.caps.discussion_documents && row.runtime_snapshot?.document_reply === true)),
                'invalid',
              )
              const parent = row.origin === 'task' ? 'event' : row.origin === 'file' ? 'comment' : 'chat'
              await bindOutputs(db, row.project_id, row.id, parent, parentId, msg.files)
            }
            await db.query(
              `UPDATE answer_runs SET status='completed',completed_at=clock_timestamp(),usage=$2,
          lease_expires_at=NULL,question='',context='' WHERE id=$1`,
              [row.id, msg.usage ?? {}],
            )
          } catch (error) {
            const failure = asError(error)
            if (!failure || failure.status >= 500) throw error
            await db.query('ROLLBACK TO SAVEPOINT deliver_answer')
            await db.query(
              "UPDATE answer_runs SET status='failed',failure=$2,completed_at=clock_timestamp(),usage=$3,lease_expires_at=NULL,question='',context='' WHERE id=$1",
              [row.id, 'answer_' + failure.code, msg.usage ?? {}],
            )
            await notifyRoom(db, row.id)
          }
          await db.query('RELEASE SAVEPOINT deliver_answer')
        }
      }
      if (msg.type === 'stopped' || (msg.type === 'progress' && msg.event === 'failed'))
        await notifyRoom(db, row.id)
      return {
        ok: true,
        attempt_id: msg.attempt_id,
        generation: msg.generation,
        device_id: actor.device,
      }
    },
  )
}
