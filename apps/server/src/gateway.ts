import { verifiedContext } from './recovery-context.ts'
import { coversGuidance, guidanceReport, pendingGuidance, supportsGuidance } from './guidance.ts'
import { taskMemory } from './memory-context.ts'
import { applyPlan } from './collaborations.ts'
import { scopeOf } from './collaboration-scope.ts'
import { attachmentPolicy } from './attachment-policy.ts'
import { FileRequests, type RemoteBrowse } from './browse.ts'
import { Files } from './sources.ts'
import { loadTaskMaterials, validTaskMaterials } from './task-materials.ts'
import { revokeTaskMaterials } from './task-material-routes.ts'
import {
  answerReport,
  checkAnswer,
  claimAnswer,
  offerAnswer,
  renewAnswers,
  returnAnswer,
} from './answer-gateway.ts'
import type { FastifyInstance } from 'fastify'
import { WebSocket } from 'ws'
import {
  device,
  gateway,
  forInference,
  isAllowedInference,
  job,
  type Capabilities,
  type Device,
  type Gateway,
  type Inference,
  type Report,
} from '@linker/contracts'
import {
  asError,
  audit,
  check,
  command,
  hash,
  token,
  tx,
  type Actor,
  type Context,
  type Db,
} from './db.ts'
import { advance, emit, locked, reconcileStops, release, submit } from './tasks.ts'

type Peer = {
  socket: WebSocket
  actor: Required<Pick<Actor, 'user' | 'agent' | 'device'>>
  caps: Capabilities
  ready: boolean
  seen: number
  offered: Map<string, number>
  deferred: Map<string, number>
  preparing: Map<string, { start_id: string; generation: number; auth_version: number; until: number }>
  draining: boolean
  incompatible: Set<string>
  busy: boolean
}
function send(ws: WebSocket, msg: Gateway) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(gateway.parse(msg)))
}
async function pair(c: Context, ws: WebSocket, code: string) {
  const credential = token()
  const a = await tx(c.pool, async (db) => {
    const row = (
      await db.query(
        `UPDATE agents SET device_id=gen_random_uuid(),device_token_hash=$1,pairing_code_hash=NULL,pairing_expires_at=NULL,
           capabilities_json='{}',catalog=NULL,inference=NULL
   WHERE pairing_code_hash=$2 AND pairing_expires_at>clock_timestamp() AND device_id IS NULL AND mode='connector' AND deleted_at IS NULL
   RETURNING id,owner_id,device_id,kind`,
        [hash(credential), hash(code)],
      )
    ).rows[0]
    check(row, 'unauthorized')
    await audit(db, { user: row.owner_id }, undefined, 'paired', 'agent', row.id)
    return row
  })
  send(ws, {
    type: 'paired',
    device_token: credential,
    agent_id: a.id,
    device_id: a.device_id,
    kind: a.kind,
  })
  ws.close()
}
async function stops(c: Context, p: Peer) {
  const rows = (
    await c.pool.query(
      `SELECT id attempt_id,generation,stop_requested_at FROM attempts WHERE agent_id=$1 AND device_id=$2 AND status='stopping'
       UNION ALL SELECT id,generation,stop_requested_at FROM answer_runs WHERE agent_id=$1 AND device_id=$2 AND status='stopping' ORDER BY stop_requested_at`,
      [p.actor.agent, p.actor.device],
    )
  ).rows
  return rows.map((r) => ({
    type: 'interrupt' as const,
    attempt_id: r.attempt_id as string,
    generation: r.generation as number,
  }))
}
function supports(caps: Capabilities, choice: Inference | null) {
  return choice === null || (!!caps.catalog && isAllowedInference(caps.kind, caps.catalog, choice))
}
const startTimeout = 10000
// A dispatched packet can be persisted offline. Never replace it under the same
// attempt id. Require stop evidence even if the last receipt was lost.
async function revokeRecovery(db: Db, t: Awaited<ReturnType<typeof locked>>, id: string) {
  const result = await db.query(
    `UPDATE attempts SET status='stopping',stop_requested_at=clock_timestamp(),lease_expires_at=NULL
      WHERE id=$1 AND task_id=$2 AND generation=$3 AND status IN ('queued','running')`,
    [id, t.id, t.generation],
  )
  if (result.rowCount && ['queued', 'in_progress'].includes(t.stage))
    await advance(db, { user: t.owner_id }, t, 'todo', 'grant_revoked', {
      attempt_id: id,
      reason: 'recovery_changed',
    })
}
async function recheckRecovery(c: Context) {
  const { rows } = await c.pool.query(
    `SELECT x.id,t.project_id,x.task_id FROM attempts x JOIN tasks t ON x.task_id=t.id
     WHERE x.status IN ('queued','running') AND x.offered_at IS NOT NULL AND
       (x.memory_stale OR x.recovery_digest IS NOT NULL OR (x.resume_from IS NOT NULL AND EXISTS (
          SELECT FROM attempts prev JOIN attempts prior ON prior.agent_id=prev.agent_id
            AND prior.external_session_id=prev.external_session_id
          WHERE prev.id=x.resume_from AND (prior.memory_stale OR prior.recovery_digest IS NOT NULL))))`,
  )
  for (const row of rows) {
    if (c.recovery) return
    await tx(c.pool, async (db) => {
      await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [row.project_id])
      const t = await locked(db, row.project_id, row.task_id)
      const {
        rows: [scope],
      } = await db.query(
        `SELECT resume_from,recovery_digest,memory_stale FROM attempts WHERE id=$1 AND status IN ('queued','running')
          AND offered_at IS NOT NULL FOR UPDATE`,
        [row.id],
      )
      if (scope && (await verifiedContext(db, row.project_id, row.task_id, row.id, scope)) === null)
        await revokeRecovery(db, t, row.id)
    })
  }
}
async function schedule(c: Context, p: Peer) {
  if (p.busy || !p.ready || p.socket.readyState !== WebSocket.OPEN) return
  p.busy = true
  try {
    const { socket, actor } = p
    const a = (
      await c.pool.query(
        'SELECT accepting_tasks,inference,effective_slots FROM agents WHERE id=$1 AND device_id=$2 AND deleted_at IS NULL',
        [actor.agent, actor.device],
      )
    ).rows[0]
    if (!a) {
      socket.close(4001)
      return
    }
    const outstanding = await stops(c, p)
    if (outstanding.length) {
      for (const stop of outstanding) send(socket, stop)
      return
    }
    for (const message of await pendingGuidance(c, p)) send(socket, message)
    const now = performance.now()
    for (const [id, time] of p.offered) if (time <= now - 5000) p.offered.delete(id)
    for (const [id, time] of p.deferred) if (time <= now - 5000) p.deferred.delete(id)
    for (const [id, entry] of p.preparing) {
      if (entry.until > now && a.accepting_tasks) continue
      await disposition(
        c,
        p,
        {
          type: 'received',
          attempt_id: id,
          generation: entry.generation,
          auth_version: entry.auth_version,
        },
        a.accepting_tasks ? 'expired' : 'paused',
      )
    }
    if (p.draining || !a.accepting_tasks || c.recovery) return
    const { rows } = await c.pool.query(
      `SELECT x.id attempt_id,t.project_id,x.offered_at,x.inference,x.created_at,false answering,
        x.runtime_snapshot->'task_documents' task_documents FROM attempts x JOIN task_overview t ON x.task_id=t.id
  JOIN project_agents pa ON pa.project_id=t.project_id AND pa.agent_id=x.agent_id
  JOIN project_members m ON m.project_id=t.project_id AND m.user_id=$3
  WHERE x.agent_id=$1 AND x.device_id=$2 AND NOT x.awaiting_release AND x.status='queued' AND t.stage='queued' AND t.generation=x.generation
  AND pa.enabled AND pa.auth_version=x.auth_version AND (x.report_only OR (NOT t.requires_code_write AND NOT t.requires_gpu))
  AND t.pending_stops=0 AND cardinality(t.blocked_by)=0
  AND (x.collaboration IS NULL OR $8)
  AND (x.offered_at IS NOT NULL OR $5) AND NOT (x.id=ANY($6::uuid[]))
  UNION ALL SELECT r.id,r.project_id,r.offered_at,r.inference,r.created_at,true,NULL FROM answer_runs r
  WHERE $7 AND r.agent_id=$1 AND r.device_id=$2 AND r.status='queued'
    AND (r.offered_at IS NOT NULL OR $5) AND NOT (r.id=ANY($6::uuid[]))
  ORDER BY created_at,attempt_id LIMIT GREATEST(0,$4::int-(SELECT count(*) FROM attempts WHERE agent_id=$1 AND status='running')
    -(SELECT count(*) FROM answer_runs WHERE agent_id=$1 AND status='running'))`,
      [
        actor.agent,
        actor.device,
        actor.user,
        a.effective_slots - p.preparing.size - p.offered.size,
        supports(p.caps, a.inference),
        [...p.incompatible, ...p.preparing.keys(), ...p.offered.keys(), ...p.deferred.keys()],
        !!p.caps.answers && !!p.caps.reliable_receipts,
        !!p.caps.collaboration && !!p.caps.reliable_receipts,
      ],
    )
    for (const row of rows) {
      if (!p.ready || socket.readyState !== WebSocket.OPEN) return
      // A retry must match the job already persisted in the Connector's inbox.
      // Keep incompatible jobs queued until a compatible device reconnects,
      // without blocking fresh jobs after the owner resets the preference.
      const choice = row.offered_at ? row.inference : a.inference
      const documents = !!p.caps.task_documents && attachmentPolicy(row.project_id).outputs
      if (!supports(p.caps, choice) || (row.task_documents && !documents)) {
        p.incompatible.add(row.attempt_id)
        continue
      }
      const envelope = await tx(c.pool, async (db) => {
        if (row.answering) return offerAnswer(db, p, row.attempt_id, c)
        await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [row.project_id])
        const material = await validTaskMaterials(c, db, row.attempt_id, forInference(p.caps, choice))
        if (material === 'invalid') {
          const { rows: [target] } = await db.query('SELECT task_id FROM attempts WHERE id=$1', [row.attempt_id])
          if (target) await revokeTaskMaterials(db, await locked(db, row.project_id, target.task_id), row.attempt_id)
          return
        }
        const {
          rows: [work],
        } = await db.query(
          `UPDATE attempts x SET offered_at=coalesce(x.offered_at,clock_timestamp()),inference=$5::jsonb,
             runtime_snapshot=CASE WHEN x.offered_at IS NULL THEN jsonb_build_object(
               'version',a.runtime_version,'local',a.inference IS NULL,
               'choice',coalesce(a.inference,a.catalog->'local'),'slots',a.effective_slots,
               'client',a.capabilities_json->>'version','task_documents',$7::boolean) ELSE x.runtime_snapshot END
           FROM task_overview t,project_agents pa,agents a,project_members m
           WHERE x.id=$1 AND x.task_id=t.id AND t.project_id=$2 AND x.device_id=$3 AND x.agent_id=$4
             AND (x.offered_at IS NOT NULL)=$6
             AND a.id=x.agent_id AND a.device_id=x.device_id AND a.accepting_tasks AND a.deleted_at IS NULL
             AND (CASE WHEN x.offered_at IS NULL THEN a.inference ELSE x.inference END) IS NOT DISTINCT FROM $5::jsonb
             AND m.project_id=t.project_id AND m.user_id=a.owner_id AND pa.project_id=t.project_id AND pa.agent_id=a.id AND pa.enabled
             AND pa.auth_version=x.auth_version AND t.assignee_agent_id=x.agent_id AND t.generation=x.generation
             AND NOT x.awaiting_release AND x.status='queued' AND t.stage='queued' AND (x.report_only OR (NOT t.requires_gpu AND NOT t.requires_code_write))
             AND t.pending_stops=0 AND cardinality(t.blocked_by)=0
             AND NOT EXISTS(SELECT 1 FROM attempts s WHERE s.device_id=$3 AND s.status='stopping')
             AND NOT EXISTS(SELECT 1 FROM answer_runs s WHERE s.device_id=$3 AND s.status='stopping')
           RETURNING x.id attempt_id,x.generation,x.task_id,x.agent_id,x.auth_version,x.instruction,x.inference,x.recovery_digest,
             x.memory_ids,x.memory_stale,x.collaboration,t.parent_task_id,
             x.handoff_json handoff,x.handoff_only,x.rework_mode,t.project_id,t.title,t.goal,pa.work_dir_alias,pa.shared_dirs_json,x.resume_from,
             (SELECT prev.external_session_id FROM attempts prev WHERE prev.id=x.resume_from AND prev.task_id=t.id
               AND prev.device_id=x.device_id AND prev.auth_version=x.auth_version AND prev.generation=x.generation
               AND prev.agent_id=x.agent_id AND prev.status='completed') external_session_id`,
          [row.attempt_id, row.project_id, actor.device, actor.agent, choice, !!row.offered_at, documents],
        )
        if (!work) return
        if (work.collaboration) {
          const task = { id: work.task_id, parent_task_id: work.parent_task_id }
          if (material !== 'none' || !(await scopeOf(db, task))?.authorized) {
            await revokeRecovery(db, await locked(db, work.project_id, work.task_id), work.attempt_id)
            return
          }
        } else delete work.collaboration
        if (row.offered_at ? row.task_documents === true : documents) work.task_documents = true
        if (work.inference === null) delete work.inference
        const context = await verifiedContext(db, work.project_id, work.task_id, work.attempt_id, work)
        if (context === null) {
          const t = await locked(db, work.project_id, work.task_id)
          if (row.offered_at) {
            await revokeRecovery(db, t, work.attempt_id)
            return
          }
          // With no outstanding copy we can still send the owner's new
          // instruction alone, without any old session, summary or file access.
          await db.query(
            `UPDATE attempts SET resume_from=NULL,recovery_digest=NULL,handoff_json='[]',handoff_only=true
             WHERE id=$1`,
            [work.attempt_id],
          )
          Object.assign(work, { resume_from: null, handoff_only: true, handoff: [] })
          await emit(db, { user: t.owner_id }, t, 'session_fallback', {
            attempt_id: work.attempt_id,
            reason: 'recovery_changed',
          })
        } else if (context) {
          work.instruction += '\n\n' + context
          work.handoff = []
        }
        const memory =
          work.collaboration || material === 'bound' ? '' : await taskMemory(db, work, !!row.offered_at)
        if (memory === null) {
          await revokeRecovery(db, await locked(db, work.project_id, work.task_id), work.attempt_id)
          return
        }
        if (memory) work.instruction = (work.instruction || '') + memory
        if (material === 'bound') work.handoff = []
        if (
          work.collaboration || material === 'bound' || work.handoff_only || work.rework_mode === 'clarify_only'
        ) {
          work.shared_dirs_json = []
          work.work_dir_alias = null
        }
        if (work.handoff_only || work.resume_from) {
          work.title = 'Task continuation'
          work.goal = work.instruction
        }
        return job.parse({ ...work, kind: p.caps.kind, type: work.resume_from ? 'resume' : 'dispatch' })
      })
      if (!envelope) continue
      send(socket, envelope)
      p.offered.set(row.attempt_id, performance.now())
    }
  } finally {
    p.busy = false
  }
}
async function sync(
  c: Context,
  p: Peer,
  { active, runtime }: Extract<Device, { type: 'heartbeat' | 'reconcile' }>,
) {
  const { actor, socket } = p
  let accepting = false
  const leases = await tx(c.pool, async (db) => {
    const agent = (
      await db.query(
        "UPDATE agents SET last_heartbeat_at=clock_timestamp(),status='online',runtime=$3 WHERE id=$1 AND device_id=$2 AND deleted_at IS NULL RETURNING accepting_tasks",
        [actor.agent, actor.device, runtime ?? null],
      )
    ).rows[0]
    check(agent, 'unauthorized')
    accepting = agent.accepting_tasks && !c.recovery && !p.draining
    if (c.recovery) return []
    return (
      await db.query(
        `UPDATE attempts x SET lease_expires_at=clock_timestamp()+interval '60 seconds'
          FROM tasks t,project_agents pa,project_members m
          WHERE x.device_id=$1 AND x.agent_id=$3 AND x.id=ANY($2) AND x.status='running' AND NOT x.memory_stale
          AND t.id=x.task_id AND t.generation=x.generation AND t.assignee_agent_id=x.agent_id AND t.stage='in_progress'
          AND pa.project_id=t.project_id AND pa.agent_id=x.agent_id AND pa.enabled AND pa.auth_version=x.auth_version
          AND m.project_id=t.project_id AND m.user_id=$4 RETURNING x.id`,
        [actor.device, active, actor.agent, actor.user],
      )
    ).rows.map((r) => r.id)
  })
  send(socket, {
    type: 'heartbeat',
    accepting_tasks: accepting,
    leases: [...leases, ...(await renewAnswers(c, p, active))],
    lease_ms: 60000,
    lease_until: new Date(Date.now() + 60000).toISOString(),
  })
}
type Receipt = Extract<Device, { type: 'received' | 'confirm_start' | 'unstarted' }>
async function claim(c: Context, p: Peer, msg: Exclude<Receipt, { type: 'unstarted' }>, sources: Files) {
  const { actor } = p
  check(p.ready && !c.recovery && !p.draining, 'unavailable')
  const start = msg.type === 'confirm_start' ? p.preparing.get(msg.attempt_id) : undefined
  if (msg.type === 'confirm_start') {
    check(
      start &&
        start.start_id === msg.start_id &&
        start.generation === msg.generation &&
        start.auth_version === msg.auth_version &&
        start.until > performance.now(),
      'conflict',
    )
    p.preparing.delete(msg.attempt_id)
  }
  const materials = start ? await loadTaskMaterials(sources, msg.attempt_id) : []
  const until = await tx(c.pool, async (db) => {
    const info = (
      await db.query(
        `SELECT t.project_id,t.id,a.inference,a.runtime_snapshot,a.collaboration FROM attempts a JOIN tasks t ON a.task_id=t.id
         WHERE a.id=$1 AND a.device_id=$2 AND a.offered_at IS NOT NULL AND a.agent_id=$3
         AND a.generation=$4 AND a.auth_version=$5 AND a.status IN ('queued','running')
         AND a.external_session_id IS NULL AND a.external_job_id IS NULL`,
        [msg.attempt_id, actor.device, actor.agent, msg.generation, msg.auth_version],
      )
    ).rows[0]
    if (!info && p.caps.answers) return claimAnswer(db, p, msg, c, start?.until)
    check(info, 'not_found')
    // A reconnect can replay "received" from disk before a new offer is sent.
    check(supports(p.caps, info.inference), 'conflict')
    if (info.runtime_snapshot?.task_documents)
      check(p.caps.task_documents && attachmentPolicy(info.project_id).outputs, 'conflict')
    await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [info.project_id])
    const t = await locked(db, info.project_id, info.id)
    check(t.generation === msg.generation, 'stale_generation', t.version)
    check(
      t.assignee_agent_id === actor.agent && ['queued', 'in_progress'].includes(t.stage),
      'invalid_transition',
    )
    const agent = (
      await db.query(
        'SELECT accepting_tasks,effective_slots FROM agents WHERE id=$1 AND device_id=$2 AND deleted_at IS NULL FOR UPDATE',
        [actor.agent, actor.device],
      )
    ).rows[0]
    check(agent?.accepting_tasks, 'conflict')
    const {
      rows: [scope],
    } = await db.query(
      "SELECT resume_from,recovery_digest,memory_stale FROM attempts WHERE id=$1 AND status IN ('queued','running') FOR UPDATE",
      [msg.attempt_id],
    )
    check(scope, 'conflict')
    const material = await validTaskMaterials(c, db, msg.attempt_id, forInference(p.caps, info.inference))
    if (info.collaboration)
      check(
        p.caps.collaboration && p.caps.reliable_receipts && material === 'none' &&
          (await scopeOf(db, t))?.authorized,
        'forbidden',
      )
    if (material === 'invalid' || !materials || (start && (material === 'bound') !== !!materials.length)) {
      await revokeTaskMaterials(db, t, msg.attempt_id)
      return null
    }
    if ((await verifiedContext(db, info.project_id, t.id, msg.attempt_id, scope)) === null) {
      await revokeRecovery(db, t, msg.attempt_id)
      return null
    }
    // The first receipt never occupies a slot. A challenge dies with its connection.
    if (p.caps.reliable_receipts && msg.type === 'received') return
    if (start) check(start.until > performance.now(), 'conflict')
    const a = (
      await db.query(
        `UPDATE attempts x SET status='running',lease_expires_at=clock_timestamp()+interval '60 seconds'
  FROM agents a,project_agents pa,project_members m WHERE x.id=$1 AND x.device_id=$2 AND a.id=x.agent_id AND a.device_id=x.device_id
  AND a.accepting_tasks AND pa.project_id=$3 AND pa.agent_id=a.id AND pa.enabled AND x.auth_version=pa.auth_version AND x.auth_version=$4
  AND m.project_id=pa.project_id AND m.user_id=a.owner_id AND x.generation=$5 AND (x.report_only OR NOT $8) AND ((x.status='queued' AND $7='queued') OR (x.status='running' AND $7='in_progress'))
  AND NOT EXISTS (SELECT 1 FROM attempts WHERE (device_id=$2 OR task_id=x.task_id) AND status='stopping')
  AND NOT EXISTS (SELECT 1 FROM answer_runs WHERE device_id=$2 AND status='stopping')
  AND (x.status='running' OR EXISTS(SELECT 1 FROM task_overview v WHERE v.id=x.task_id AND cardinality(v.blocked_by)=0))
  AND NOT x.awaiting_release
  AND (x.status='running' OR (SELECT count(*) FROM attempts WHERE agent_id=a.id AND status='running')
    +(SELECT count(*) FROM answer_runs WHERE agent_id=a.id AND status='running')<$6)
  RETURNING x.lease_expires_at`,
        [
          msg.attempt_id,
          actor.device,
          info.project_id,
          msg.auth_version,
          msg.generation,
          agent.effective_slots,
          t.stage,
          t.requires_code_write || t.requires_gpu,
        ],
      )
    ).rows[0]
    check(a, 'conflict')
    const payload = { attempt_id: msg.attempt_id, start_id: start?.start_id }
    if (t.stage === 'queued') await advance(db, actor, t, 'in_progress', 'received', payload)
    else if (start) await emit(db, actor, t, 'start_confirmed', payload)
    return { until: a.lease_expires_at.toISOString(), materials }
  })
  p.offered.delete(msg.attempt_id)
  p.deferred.delete(msg.attempt_id)
  if (until === null) {
    p.preparing.delete(msg.attempt_id)
    return send(p.socket, { type: 'interrupt', attempt_id: msg.attempt_id, generation: msg.generation })
  }
  if (!until) {
    const start_id = crypto.randomUUID()
    p.preparing.set(msg.attempt_id, {
      start_id,
      generation: msg.generation,
      auth_version: msg.auth_version,
      until: performance.now() + startTimeout,
    })
    send(p.socket, {
      type: 'prepare_start',
      attempt_id: msg.attempt_id,
      generation: msg.generation,
      start_id,
      timeout_ms: startTimeout,
    })
    return
  }
  p.preparing.delete(msg.attempt_id)
  send(p.socket, {
    type: 'start',
    ...(supportsGuidance(p.caps) && { live_guidance: true as const }),
    attempt_id: msg.attempt_id,
    generation: msg.generation,
    lease_until: typeof until === 'string' ? until : until.until,
    ...(typeof until !== 'string' && until.materials.length ? { materials: until.materials } : {}),
    lease_ms: 60000,
    start_id: start?.start_id,
  })
}
async function disposition(c: Context, p: Peer, msg: Receipt, reason: string) {
  const { attempt_id, generation, auth_version } = msg
  const { actor } = p
  p.preparing.delete(attempt_id)
  p.offered.delete(attempt_id)
  p.deferred.set(attempt_id, performance.now())
  const action = await tx(c.pool, async (db) => {
    if (c.recovery) return 'wait'
    const info = (
      await db.query(
        `SELECT t.project_id,t.id FROM attempts x JOIN tasks t ON t.id=x.task_id
      WHERE x.id=$1 AND x.agent_id=$2 AND x.device_id=$3 AND x.generation=$4 AND x.auth_version=$5`,
        [attempt_id, actor.agent, actor.device, generation, auth_version],
      )
    ).rows[0]
    if (!info) return p.caps.answers ? returnAnswer(db, p, msg) : 'invalid'
    await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [info.project_id])
    const t = await locked(db, info.project_id, info.id)
    const a = (await db.query('SELECT * FROM attempts WHERE id=$1 FOR UPDATE', [attempt_id])).rows[0]
    if (a.status === 'stopping') return 'wait' // Only an interrupt and stop proof settle this.
    if (a.status === 'queued') return 'returned'
    if (a.status !== 'running') return 'invalid'
    // Only a device that durably declined this exact grant before launching can
    // return it. A socket close, missing heartbeat or expired lease proves nothing.
    if (
      msg.type !== 'unstarted' ||
      a.external_session_id ||
      a.external_job_id ||
      t.generation !== generation ||
      t.assignee_agent_id !== actor.agent ||
      t.stage !== 'in_progress'
    )
      return 'wait'
    const latest = (
      await db.query(
        `SELECT event_type,payload_json->>'start_id' start_id FROM task_events
      WHERE task_id=$1 AND payload_json->>'attempt_id'=$2 AND event_type IN ('received','start_confirmed','started','session_fallback')
      ORDER BY seq_no DESC LIMIT 1`,
        [t.id, attempt_id],
      )
    ).rows[0]
    if (
      !latest ||
      !['received', 'start_confirmed'].includes(latest.event_type) ||
      latest.start_id !== (msg.start_id ?? null)
    )
      return 'wait'
    await db.query("UPDATE attempts SET status='queued',lease_expires_at=NULL WHERE id=$1", [attempt_id])
    await advance(db, actor, t, 'queued', 'unstarted', { attempt_id, generation, reason })
    return 'returned'
  })
  send(p.socket, {
    type: 'receipt_status',
    attempt_id,
    generation,
    action,
    reason: c.recovery ? 'recovery' : reason,
  })
}
async function checkReport(c: Context, p: Peer, msg: Extract<Device, { type: 'report_check' }>, sources: Files) {
  const { attempt_id, generation, report_id, auth_version } = msg
  const { actor } = p
  const respond = (action: 'accepted' | 'retry' | 'terminal' | 'send', reason?: string) =>
    send(p.socket, { type: 'report_status', attempt_id, generation, report_id, action, reason })
  // A restored snapshot may not know the attempt yet. Do not ask for its content.
  if (c.recovery) return respond('retry', 'recovery')
  const cached = await c.pool.query(
    `SELECT 1 FROM task_events WHERE actor_user_id=$1 AND actor_agent_id=$2
    AND idempotency_key=$3 AND response_json->>'ok'='true'
    AND (NOT (response_json ? 'attempt_id') OR
      (response_json->>'attempt_id'=$4 AND response_json->>'generation'=$5 AND response_json->>'device_id'=$6))`,
    [actor.user, actor.agent, 'device:' + report_id, attempt_id, String(generation), actor.device],
  )
  if (cached.rowCount) return respond('accepted')
  const row = (
    await c.pool.query(
      `SELECT x.status, x.lease_expires_at>clock_timestamp() leased,x.resume_from,x.recovery_digest,x.memory_stale,t.project_id,t.id task_id
    FROM attempts x JOIN tasks t ON t.id=x.task_id JOIN agents a ON a.id=x.agent_id
    JOIN project_agents pa ON pa.agent_id=x.agent_id AND pa.project_id=t.project_id
    JOIN project_members m ON m.user_id=a.owner_id AND m.project_id=t.project_id
    WHERE x.id=$1 AND x.generation=$2 AND x.agent_id=$3 AND x.device_id=$4 AND x.auth_version=$5
    AND pa.enabled AND pa.auth_version=x.auth_version AND a.device_id=x.device_id AND a.deleted_at IS NULL
    AND t.generation=x.generation AND t.assignee_agent_id=x.agent_id AND t.stage='in_progress'`,
      [attempt_id, generation, actor.agent, actor.device, auth_version],
    )
  ).rows[0]
  if (!row && p.caps.answers) {
    const status = await checkAnswer(c, p, msg)
    return respond(
      status,
      status === 'terminal' ? 'revoked_or_stale' : status === 'retry' ? 'lease_required' : undefined,
    )
  }
  if (!row || row.status !== 'running') return respond('terminal', 'revoked_or_stale')
  if (row.memory_stale) return respond('terminal', 'revoked_or_stale')
  if ((await loadTaskMaterials(sources, attempt_id, undefined, false)) === null)
    return respond('terminal', 'revoked_or_stale')
  if (row.resume_from || row.recovery_digest) {
    const current = await tx(c.pool, async (db) => {
      await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [row.project_id])
      return verifiedContext(db, row.project_id, row.task_id, attempt_id, row)
    })
    if (current === null) return respond('terminal', 'revoked_or_stale')
  }
  if (!row.leased) return respond('retry', 'lease_required')
  respond('send')
}
async function report(c: Context, p: Peer, msg: Report, sources: Files) {
  const { actor } = p
  if (msg.type !== 'stopped') check(!c.recovery, 'unavailable')
  const info = (
    await c.pool.query(
      `SELECT t.id,t.project_id FROM attempts x JOIN tasks t ON x.task_id=t.id WHERE x.id=$1 AND x.agent_id=$2 AND x.device_id=$3 AND x.generation=$4`,
      [msg.attempt_id, actor.agent, actor.device, msg.generation],
    )
  ).rows[0]
  if (!info && p.caps.answers) return answerReport(c, p, msg)
  check(info, 'not_found')
  check(msg.type !== 'answered', 'invalid_transition')
  // Stop proof remains admissible after a project grant is withdrawn.
  const stopping = msg.type === 'stopped'
  const sourceLive = stopping || msg.type === 'progress' || (await loadTaskMaterials(sources, msg.attempt_id, undefined, false)) !== null
  const outcome = await command(
    c,
    {
      actor,
      project: stopping ? undefined : info.project_id,
      path: 'device/' + msg.type,
      body: msg,
      key: 'device:' + msg.message_id,
      generationCheck: stopping ? undefined : { task: info.id, generation: msg.generation },
    },
    async (db) => {
      if (stopping) await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [info.project_id])
      const t = await locked(db, info.project_id, info.id)
      const a = (
        await db.query(
          `SELECT x.* FROM attempts x JOIN agents a ON a.id=x.agent_id AND a.device_id=x.device_id
    WHERE x.id=$1 AND x.device_id=$2`,
          [msg.attempt_id, actor.device],
        )
      ).rows[0]
      check(a, 'forbidden')
      if (msg.type === 'stopped') {
        const requested = a.status === 'stopping' && a.stop_requested_at
        check(
          (requested ||
            (a.status === 'running' && t.stage === 'in_progress' && t.generation === a.generation)) &&
            !a.external_job_id,
          'invalid_transition',
        )
        check(msg.proof.pgid !== null || msg.proof.signal === 'never_started')
        check(msg.proof.signal !== 'never_started' || (!a.external_session_id && !msg.proof.pgid))
        await db.query(
          "UPDATE attempts SET status='stopped',lease_expires_at=NULL,stop_confirmed_at=clock_timestamp(),stop_proof_json=$2 WHERE id=$1",
          [a.id, msg.proof],
        )
        const next = await advance(
          db,
          actor,
          t,
          requested ? t.stage : 'todo',
          requested ? 'stopped' : 'failed',
          {
            attempt_id: a.id,
            signal: msg.proof.signal,
            generation: a.generation,
          },
        )
        if (requested && !c.recovery) await release(db, actor, next)
      } else {
        check(!c.recovery, 'unavailable')
        check(
          (
            await db.query(
              `SELECT 1 FROM project_agents WHERE project_id=$1 AND agent_id=$2 AND enabled AND auth_version=$3`,
              [info.project_id, actor.agent, a.auth_version],
            )
          ).rowCount,
          'forbidden',
        )
        check(
          t.stage === 'in_progress' && a.status === 'running' && a.generation === t.generation,
          'invalid_transition',
        )
        check((await verifiedContext(db, t.project_id, t.id, a.id, a)) !== null, 'forbidden')
        check(sourceLive && (await validTaskMaterials(c, db, a.id)) !== 'invalid', 'forbidden')
        check(
          a.lease_expires_at && a.lease_expires_at.getTime() > Date.now(),
          'stale_generation',
          t.version,
        )
        if (msg.type !== 'progress')
          check((msg.type === 'planned') === (a.collaboration?.phase === 'plan'), 'invalid_transition')
        if ((msg.type === 'question' || msg.type === 'delivery') &&
            !(await coversGuidance(db, 'task', a.id, msg.guidance_id))) {
          await db.query("UPDATE attempts SET status='failed',lease_expires_at=NULL WHERE id=$1", [a.id])
          await advance(db, actor, t, 'todo', 'failed', { attempt_id:a.id, guidance_error:true })
          return { ok: false, code: 'conflict' as const }
        }
        if (msg.type === 'progress' && msg.event === 'session_fallback')
          check(a.resume_from && !a.handoff_only && !msg.external_session_id, 'invalid_transition')
        if (msg.type === 'progress' && msg.event === 'started') check(msg.external_session_id, 'invalid')
        if (msg.external_session_id && !a.external_session_id) {
          if (a.resume_from && !a.handoff_only) {
            const trusted = await db.query(
              `SELECT 1 FROM attempts WHERE id=$1 AND task_id=$2 AND generation=$3 AND agent_id=$4
              AND device_id=$5 AND auth_version=$6 AND external_session_id=$7 AND status='completed'`,
              [
                a.resume_from,
                t.id,
                t.generation,
                a.agent_id,
                a.device_id,
                a.auth_version,
                msg.external_session_id,
              ],
            )
            check(trusted.rowCount, 'conflict')
          }
          const prior = await db.query(
            `SELECT 1 FROM attempts WHERE agent_id=$1 AND external_session_id=$2 AND
            (task_id<>$3 OR generation<>$4 OR device_id<>$5 OR auth_version<>$6 OR $7::uuid IS NULL)
            UNION ALL SELECT 1 FROM answer_runs WHERE agent_id=$1 AND external_session_id=$2`,
            [
              a.agent_id,
              msg.external_session_id,
              t.id,
              t.generation,
              a.device_id,
              a.auth_version,
              a.handoff_only ? null : a.resume_from,
            ],
          )
          check(!prior.rowCount, 'conflict')
        }
        if (msg.type === 'progress') {
          if (msg.event.startsWith('steer_')) {
            await guidanceReport(db, 'task', p.caps, a, msg)
            await emit(db, actor, t, msg.event, { attempt_id: a.id, guidance_id:msg.guidance_id })
          } else if (msg.event === 'failed') {
            await db.query("UPDATE attempts SET status='failed',lease_expires_at=NULL WHERE id=$1", [
              a.id,
            ])
            const directory =
              msg.directory_alias &&
              (
                await db.query(
                  'SELECT 1 FROM project_agents WHERE project_id=$1 AND agent_id=$2 AND enabled AND auth_version=$3 AND shared_dirs_json @> $4::jsonb',
                  [
                    t.project_id,
                    a.agent_id,
                    a.auth_version,
                    JSON.stringify([{ alias: msg.directory_alias }]),
                  ],
                )
              ).rowCount
            await advance(db, actor, t, 'todo', 'failed', {
              attempt_id: a.id,
              ...(directory && { directory_alias: msg.directory_alias }),
            })
          } else {
            if (msg.event === 'session_fallback' && !msg.external_session_id) {
              await db.query(
                'UPDATE attempts SET external_session_id=NULL,handoff_only=true WHERE id=$1',
                [a.id],
              )
            }
            if (msg.external_session_id) {
              check(
                !a.external_session_id || a.external_session_id === msg.external_session_id,
                'conflict',
              )
              await db.query('UPDATE attempts SET external_session_id=$2 WHERE id=$1', [
                a.id,
                msg.external_session_id,
              ])
            }
            await emit(db, actor, t, msg.event, { attempt_id: a.id, usage: msg.usage })
          }
        } else if (msg.type === 'planned') {
          check(p.caps.collaboration && p.caps.reliable_receipts, 'forbidden')
          const refusal = await applyPlan(db, actor, t, msg)
          if (refusal) return { ok: false, code: refusal }
        } else if (msg.type === 'delivery' && msg.files.some((file) => !('content_base64' in file))) {
          check(a.runtime_snapshot?.task_documents === true && p.caps.task_documents, 'forbidden')
          // The command hashes the original, durable specs. Cached receipts
          // skip rendering entirely, including after a lost acknowledgement.
          await db.query('SAVEPOINT task_documents')
          try {
            await submit(c, db, actor, t, 'deliver', msg, msg)
          } catch (error) {
            const failure = asError(error)
            const disabled = failure?.code === 'forbidden' && !attachmentPolicy(t.project_id).outputs
            if (!failure || (!disabled && !['too_large', 'invalid', 'missing_evidence'].includes(failure.code)))
              throw error
            // A permanently unrenderable batch cannot keep the running slot.
            // Refuse it explicitly so the device retains the owner's copy.
            await db.query('ROLLBACK TO SAVEPOINT task_documents')
            await db.query("UPDATE attempts SET status='failed',lease_expires_at=NULL WHERE id=$1", [a.id])
            await advance(db, actor, t, 'todo', 'failed', {
              attempt_id: a.id,
              delivery_error: failure.code,
            })
            return { ok: false, code: failure.code }
          }
          await db.query('RELEASE SAVEPOINT task_documents')
        } else await submit(c, db, actor, t, msg.type === 'question' ? 'ask' : 'deliver', msg, msg)
      }
      return {
        ok: true,
        attempt_id: msg.attempt_id,
        generation: msg.generation,
        device_id: actor.device,
      }
    },
  )
  check(outcome.ok, outcome.code)
}
export function devices(app: FastifyInstance, c: Context): RemoteBrowse {
  const files = new FileRequests()
  const peers = new Map<string, Peer>()
  const remote: RemoteBrowse = (deviceId, req) => {
    const peer = peers.get(req.agent_id)
    check(
      peer?.ready && peer.actor.device === deviceId && peer.socket.readyState === WebSocket.OPEN,
      'unavailable',
    )
    return files.request(peer.socket, req, () => send(peer.socket, req))
  }
  const sources = new Files(c, remote)
  const shutdowns = new Set<Promise<void>>()
  let pairingWindow = 0,
    pairCount = 0
  app.get('/api/v1/connector', { websocket: true }, (ws, req) => {
    if (req.headers.origin) {
      ws.close(4003)
      return
    }
    if (shutdowns.size - peers.size >= 128) {
      ws.close(1013)
      return
    }
    let peer: Peer | undefined
    let done!: () => void
    const closed = new Promise<void>((resolve) => {
      done = resolve
    })
    shutdowns.add(closed)
    const helloDeadline = setTimeout(() => {
      if (!peer) ws.close(1013)
    }, 10000)
    async function receive(raw: string) {
      const msg = device.parse(JSON.parse(raw))
      if (!peer) {
        if (msg.type === 'probe_failed') {
          // A failed local launch supersedes the last report. Keep the
          // owner's settings for the next successful handshake. A normal
          // disconnection still retains the last known capabilities.
          await c.pool.query(
            `UPDATE agents SET capabilities_json='{}',catalog=NULL,catalog_reported_at=NULL,
            runtime='{"reason":"cli_failed","verify":0,"owner_reports":0,"pending":0,"stalled":0,"stopping":0}'
            WHERE device_token_hash=$1 AND status='offline' AND deleted_at IS NULL`,
            [hash(msg.device_token)],
          )
          ws.close()
          return
        }
        if (msg.type === 'pair') {
          check(!c.recovery, 'unavailable')
          if (performance.now() >= pairingWindow) {
            pairingWindow = performance.now() + 1000
            pairCount = 0
          }
          if (++pairCount > 64) {
            ws.close(1013)
            return
          }
          return pair(c, ws, msg.code)
        }
        check(msg.type === 'hello', 'unauthorized')
        const { catalog, image_inputs, ...shared } = msg.capabilities
        if (catalog && image_inputs) catalog.image_inputs = image_inputs
        const row = await tx(c.pool, async (db) => {
          // Serialize capability publication with model changes on other devices.
          const token = hash(msg.device_token)
          const {
            rows: [current],
          } = await db.query(
            'SELECT inference FROM agents WHERE device_token_hash=$1 AND kind=$2 AND deleted_at IS NULL FOR UPDATE',
            [token, shared.kind],
          )
          check(current, 'unauthorized')
          const active = forInference(msg.capabilities, current.inference)
          return (
            await db.query(
              `UPDATE agents SET status='online',last_heartbeat_at=clock_timestamp(),capabilities_json=$2,catalog=$4,
               catalog_reported_at=clock_timestamp()
               WHERE device_token_hash=$1 AND kind=$3 AND deleted_at IS NULL RETURNING id,owner_id,device_id`,
              [
                token,
                {
                  ...shared,
                  discussion_images: active.discussion_images,
                  reliable_receipts: !!shared.reliable_receipts,
                  answers: !!shared.answers && !!shared.reliable_receipts,
                },
                shared.kind,
                catalog,
              ],
            )
          ).rows[0]
        })
        check(row, 'unauthorized')
        const previous = peers.get(row.id)
        if (ws.readyState !== WebSocket.OPEN && previous) return
        peer = {
          socket: ws,
          actor: { user: row.owner_id, agent: row.id, device: row.device_id },
          caps: msg.capabilities,
          ready: false,
          busy: false,
          seen: performance.now(),
          offered: new Map(),
          deferred: new Map(),
          preparing: new Map(),
          draining: false,
          incompatible: new Set(),
        }
        peers.set(row.id, peer)
        previous?.socket.close(4002)
        clearTimeout(helloDeadline)
        send(ws, {
          type: 'reconcile',
          stops: await stops(c, peer),
          reliable_receipts: peer.caps.reliable_receipts,
        })
        return
      }
      check(peers.get(peer.actor.agent) === peer, 'unauthorized')
      peer.seen = performance.now()
      if (msg.type === 'browse_result') return files.accept(ws, msg)
      if (msg.type === 'heartbeat' || msg.type === 'reconcile') {
        await sync(c, peer, msg)
        if (msg.type === 'reconcile') peer.ready = true
        return schedule(c, peer)
      }
      if (msg.type === 'report_check' || msg.type === 'unstarted' || msg.type === 'confirm_start') {
        check(peer.ready && peer.caps.reliable_receipts, 'forbidden')
        if (msg.type === 'report_check') return checkReport(c, peer, msg, sources)
        if (msg.type === 'unstarted') {
          if (msg.reason === 'draining') peer.draining = true
          return disposition(c, peer, msg, msg.reason)
        }
      }
      if (msg.type === 'received' || msg.type === 'confirm_start') {
        try {
          await claim(c, peer, msg, sources)
        } catch (e) {
          const error = asError(e)
          if (!error) throw e
          if (peer.caps.reliable_receipts) await disposition(c, peer, msg, error.code)
          await schedule(c, peer)
        }
        return
      }
      check('message_id' in msg && (peer.ready || msg.type === 'stopped'), 'forbidden')
      try {
        await report(c, peer, msg, sources)
        send(ws, { type: 'ack', message_id: msg.message_id, accepted: true })
      } catch (e) {
        const error = asError(e)
        if (!error) throw e
        send(ws, {
          type: 'ack',
          message_id: msg.message_id,
          accepted: false,
          refusal: error.status >= 500 || (c.recovery && msg.type === 'stopped') ? 'retry' : 'terminal',
          code: error.code,
          status: error.status,
        })
      }
    }
    let chain = Promise.resolve()
    let waiting = 0,
      queuedBytes = 0
    ws.on('message', (bytes) => {
      if (ws.readyState !== WebSocket.OPEN) return
      // A confirmed task can read a pinned source from this very Connector.
      // Let matching read replies finish while the ordered receipt awaits them.
      if (peer?.ready && peers.get(peer.actor.agent) === peer && files.waitingFor(ws)) {
        try {
          const frame = JSON.parse(bytes.toString())
          if (frame?.type === 'browse_result') {
            const reply = device.parse(frame)
            if (reply.type === 'browse_result') return files.accept(ws, reply)
          }
        } catch {
          return ws.close(1003)
        }
      }
      const size = Array.isArray(bytes) ? bytes.reduce((n, b) => n + b.length, 0) : bytes.byteLength
      if (waiting >= 64 || queuedBytes + size > 24 * 1024 * 1024) {
        ws.close(1013)
        return
      }
      waiting++
      queuedBytes += size
      if (waiting >= 16 || queuedBytes >= 8 * 1024 * 1024) ws.pause()
      chain = chain
        .then(() => (peer || ws.readyState === WebSocket.OPEN ? receive(bytes.toString()) : undefined))
        .catch((e) => {
          const error = asError(e)
          if (!error) app.log.error(e)
          send(ws, { type: 'error', code: error?.code ?? 'unavailable' })
          ws.close(error?.code === 'unauthorized' && !c.recovery ? 4001 : 1011)
        })
        .finally(() => {
          waiting--
          queuedBytes -= size
          if (waiting < 8 && queuedBytes < 4 * 1024 * 1024 && ws.isPaused) ws.resume()
        })
    })
    ws.on('close', () => {
      files.cancel(ws)
      clearTimeout(helloDeadline)
      void chain
        .finally(async () => {
          if (peer && peers.get(peer.actor.agent) === peer) {
            peers.delete(peer.actor.agent)
            await c.pool.query("UPDATE agents SET status='offline' WHERE id=$1 AND device_id=$2", [
              peer.actor.agent,
              peer.actor.device,
            ])
          }
        })
        .catch((e) => app.log.error(e))
        .finally(() => {
          done()
          shutdowns.delete(closed)
        })
    })
  })
  let running: Promise<void> | undefined
  let closing = false
  async function reconcile() {
    try {
      if (!c.recovery) await recheckRecovery(c)
      await reconcileStops(c)
      for (const peer of peers.values()) {
        if (closing) return
        if (performance.now() - peer.seen > 45000) peer.socket.terminate()
        else await schedule(c, peer)
      }
    } catch (e) {
      app.log.error(e)
    } finally {
      running = undefined
    }
  }
  const tick = setInterval(() => {
    if (!running && !closing) running = reconcile()
  }, 500)
  app.addHook('preClose', async () => {
    closing = true
    clearInterval(tick)
    for (const socket of app.websocketServer.clients) socket.terminate()
    await Promise.all([running, ...shutdowns])
  })
  return remote
}
