import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { id, taskMaterialConsent, type TaskMaterialState } from '@linker/contracts'
import { asError, check, command, currentMember, tx, type Actor, type Db } from './db.ts'
import { params, P, projectId, requestCommand } from './projects.ts'
import { advance, locked } from './tasks.ts'
import {
  loadTaskMaterials,
  validTaskMaterials,
  prepareTransfer,
  saveTransfer,
  taskChoices,
} from './task-materials.ts'
import { authorized, sources, type Files } from './sources.ts'

type Locked = Awaited<ReturnType<typeof locked>>
export async function revokeTaskMaterials(db: Db, t: Locked, attempt: string) {
  const { rowCount } = await db.query(
    `UPDATE attempts SET
    status=CASE WHEN status='queued' AND offered_at IS NULL THEN 'failed' ELSE 'stopping' END,
    stop_requested_at=CASE WHEN offered_at IS NOT NULL OR status='running' THEN clock_timestamp() END,lease_expires_at=NULL
    WHERE id=$1 AND task_id=$2 AND generation=$3 AND status IN ('queued','running')`,
    [attempt, t.id, t.generation],
  )
  if (!rowCount) return
  await db.query(
    'UPDATE task_material_grants SET revoked_at=clock_timestamp() WHERE attempt_id=$1 AND revoked_at IS NULL',
    [attempt],
  )
  if (['queued', 'in_progress'].includes(t.stage))
    await advance(db, { user: t.owner_id }, t, 'todo', 'grant_revoked', {
      attempt_id: attempt,
      reason: 'task_materials',
    })
}

async function state(files: Files, actor: Actor, p: string, task: string): Promise<TaskMaterialState> {
  const { pool } = files.c
  const { membership_id } = await currentMember(pool, actor, p)
  const {
    rows: [ref],
  } = await pool.query(
    `SELECT 'chat' origin,m.id message_id,m.version,m.seq::float8 seq,m.task_source_version original,NULL::jsonb source
      FROM chat_messages m JOIN project_rooms r ON r.id=m.room_id AND r.project_id=m.project_id
      JOIN member_workspaces w ON w.membership_id=$3 AND w.project_id=$1
      WHERE m.project_id=$1 AND m.linked_task_id=$2 AND m.seq>w.room_start AND m.deleted_at IS NULL
     UNION ALL
     SELECT 'comment',m.id,m.version,NULL,NULL,jsonb_build_object(
         'source_type',m.source_type,'source_ref',m.source_ref,'binding_id',m.binding_id,'file_path',m.file_path)
       FROM file_comments m
       WHERE m.project_id=$1 AND m.linked_task_id=$2 AND m.deleted_at IS NULL AND
        (m.task_source_sha256 IS NULL OR m.task_source_sha256=m.content_sha256)`,
    [p, task, membership_id],
  )
  const {
    rows: [grant],
  } = await pool.query(
    `SELECT g.agent_id,g.items, g.revoked_at IS NULL AND g.generation=t.generation
      AND (g.attempt_id IS NULL OR x.status IN ('queued','running')) AS active,
      EXISTS(SELECT FROM task_events e WHERE e.task_id=t.id AND e.event_type='received'
        AND e.payload_json->>'attempt_id'=g.attempt_id::text) AS sent
     FROM task_material_grants g JOIN tasks t ON t.id=g.task_id LEFT JOIN attempts x ON x.id=g.attempt_id
     WHERE g.project_id=$1 AND g.task_id=$2 AND t.owner_id=$3 AND g.issuer=$4
       ORDER BY g.created_at DESC LIMIT 1`,
    [p, task, actor.user, membership_id],
  )
  const result: TaskMaterialState = {}
  if (ref) {
    const { source, ...link } = ref
    if (!source) Object.assign(result, link)
    else {
      try {
        const live = authorized((await sources(files.c, pool, p, actor)).index, source)
        if (live.scope !== 'private') Object.assign(result, link)
      } catch (e) {
        if (!asError(e)) throw e
      }
    }
  }
  check((await currentMember(pool, actor, p)).membership_id === membership_id, 'forbidden')
  if (grant)
    result.grant = {
      agent_id: grant.agent_id,
      count: grant.items.length,
      keys: grant.items.map((i: { key: string }) => i.key),
      active: grant.active,
      sent: grant.sent,
    }
  return result
}

export function taskMaterialRoutes(app: FastifyInstance, files: Files) {
  const { c } = files
  const url = P + '/tasks/:taskId/materials'
  const browser = (actor: Actor) => check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')
  app.get(P + '/task-materials/:kind/:message', async (req) => {
    browser(req.actor)
    return taskChoices(
      c,
      projectId(req),
      req.actor,
      z.enum(['chat', 'comment']).parse(params(req).kind),
      id.parse(params(req).message),
    )
  })
  app.get(url, async (req) => {
    browser(req.actor)
    return state(files, req.actor, projectId(req), id.parse(params(req).taskId))
  })
  app.post(url, async (req) => {
    const actor = req.actor,
      p = projectId(req),
      tid = id.parse(params(req).taskId),
      cmd = requestCommand(req, p)
    browser(actor)
    const b = z
      .union([
        z.strictObject({ revoke: z.literal(true) }),
        z.strictObject({
          origin: z.enum(['chat', 'comment']),
          message_id: id,
          assignee_agent_id: id,
          task_materials: taskMaterialConsent,
        }),
      ])
      .parse(req.body)
    const next =
      'revoke' in b ? undefined : await prepareTransfer(files, p, actor, b.origin, b.message_id, b)
    return command(c, cmd, async (db) => {
      const t = await locked(db, p, tid)
      check(
        !(
          await db.query('SELECT FROM task_collaborations WHERE root_task_id=$1', [
            t.parent_task_id ?? t.id,
          ])
        ).rowCount,
        'forbidden',
      )
      check(t.owner_id === actor.user, 'forbidden')
      check(t.version === cmd.version, 'stale_version', t.version)
      const {
        rows: [g],
      } = await db.query(
        `SELECT g.id,g.attempt_id FROM task_material_grants g LEFT JOIN attempts x ON x.id=g.attempt_id
        WHERE g.task_id=$1 AND g.generation=$2 AND g.revoked_at IS NULL AND (g.attempt_id IS NULL OR x.status IN ('queued','running'))`,
        [tid, t.generation],
      )
      if (!next) {
        check(g, 'conflict')
        if (g.attempt_id) await revokeTaskMaterials(db, t, g.attempt_id)
        else {
          await db.query('UPDATE task_material_grants SET revoked_at=clock_timestamp() WHERE id=$1', [
            g.id,
          ])
          await advance(db, actor, t, t.stage, 'materials_revoked')
        }
      } else {
        check(['todo', 'waiting_answer', 'in_review'].includes(t.stage) && !g, 'conflict')
        await saveTransfer(c, db, actor, t, next, false)
        await advance(db, actor, t, t.stage, 'materials_authorized')
      }
      return { ok: true }
    })
  })

  // Source revocation also interrupts a running CLI that sends no more frames.
  // Do live reads off the scheduling loop, then lock and stop the exact attempt.
  let busy: Promise<void> | undefined,
    closed = false
  async function sweep() {
    if (c.recovery) return
    const { rows } = await c.pool
      .query(`SELECT g.project_id,g.task_id,g.attempt_id,x.status FROM task_material_grants g
      JOIN attempts x ON x.id=g.attempt_id WHERE x.status IN ('queued','running')`)
    for (const r of rows) {
      if (closed || c.recovery) return
      const valid =
        r.status === 'running'
          ? (await loadTaskMaterials(files, r.attempt_id, undefined, false)) !== null
          : (await validTaskMaterials(c, c.pool, r.attempt_id)) !== 'invalid'
      if (valid) continue
      await tx(c.pool, async (db) => {
        await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [r.project_id])
        const t = await locked(db, r.project_id, r.task_id)
        if (!c.recovery) await revokeTaskMaterials(db, t, r.attempt_id)
      })
    }
  }
  const timer = setInterval(() => {
    if (!busy)
      busy = sweep()
        .catch((e) => app.log.error(e))
        .finally(() => {
          busy = undefined
        })
  }, 1500)
  timer.unref()
  app.addHook('onClose', async () => {
    closed = true
    clearInterval(timer)
    await busy
  })
}
