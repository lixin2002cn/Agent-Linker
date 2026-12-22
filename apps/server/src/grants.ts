import type { FastifyInstance, FastifyRequest } from 'fastify'
import { fingerprint, grantInput, id, type Grant } from '@linker/contracts'
import { z } from 'zod'
import {
  audit,
  canonical,
  check,
  command,
  currentMember,
  hash,
  tx,
  type Actor,
  type Context,
  type Db,
} from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { cancelGrant, grantTasks, preview } from './tasks.ts'

const grantChange = grantInput
  .extend({
    intent: z.enum(['join', 'edit', 'reauthorize', 'revoke']).default('join'),
    grant_revision: fingerprint.optional(),
    impact_hash: fingerprint.optional(),
  })
  .strict()
type Change = z.infer<typeof grantChange>
type SavedMount = Grant['shared_dirs_json'][number] & { share_id: string }
type Saved = {
  enabled: boolean
  auth_version: number
  work_dir_alias: string | null
  shared_dirs_json: SavedMount[]
}

// auth_version binds running attempts and resumable sessions to their input
// sources. The editor revision also covers download-only changes and re-pairing.
async function current(db: Db, actor: Actor, p: string, aid: string) {
  check(!actor.agent && !actor.device, 'forbidden')
  const { membership_id } = await currentMember(db, actor, p, true)
  const {
    rows: [agent],
  } = await db.query(
    'SELECT mode,device_id FROM agents WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE',
    [aid, actor.user],
  )
  check(agent, 'forbidden')
  const {
    rows: [old],
  } = await db.query<Saved>(
    'SELECT enabled,auth_version,work_dir_alias,shared_dirs_json FROM project_agents WHERE project_id=$1 AND agent_id=$2 FOR UPDATE',
    [p, aid],
  )
  const grant_revision = hash(canonical([p, aid, membership_id, agent.device_id, old]))
  const state = {
    agent_id: aid,
    enabled: !!old?.enabled,
    auth_version: old?.auth_version ?? 0,
    grant_revision,
    work_dir_alias: old?.enabled ? old.work_dir_alias : null,
    shared_dirs_json: old?.enabled ? old.shared_dirs_json : [],
  }
  return { mode: agent.mode, state }
}

async function affected(db: Db, p: string, aid: string) {
  const roots = await grantTasks(db, p, aid)
  const ids = new Set(roots.map((t) => t.id))
  const cascades: string[] = []
  for (const t of roots) {
    if (!t.requires_gpu && !t.requires_code_write) continue
    if (
      !(
        await db.query(
          "SELECT 1 FROM approvals WHERE task_id=$1 AND status='used' AND stop_confirmed_at IS NULL",
          [t.id],
        )
      ).rowCount
    )
      continue
    const subtree = await preview(db, t)
    for (const child of subtree.tasks) ids.add(child.id)
    cascades.push(subtree.impact_hash)
  }
  const values = [[...ids]]
  const { rows: tasks } = await db.query(
    'SELECT id,seq_no,title,stage,version FROM tasks WHERE id=ANY($1) ORDER BY seq_no',
    values,
  )
  const { rows: attempts } = await db.query(
    "SELECT id,task_id,status FROM attempts WHERE task_id=ANY($1) AND status IN ('queued','running','waiting','stopping') ORDER BY id",
    values,
  )
  const { rows } = await db.query(
    `SELECT id,task_id,kind,status,op_state,stop_requested_at IS NOT NULL stopping FROM approvals
      WHERE task_id=ANY($1) AND (status IN ('pending','approved') OR (status='used' AND stop_confirmed_at IS NULL)) ORDER BY id`,
    values,
  )
  return {
    tasks,
    attempts,
    approvals: rows.filter((a) => a.status !== 'used'),
    operations: rows.filter((a) => a.status === 'used'),
    cascades,
  }
}

async function plan(db: Db, actor: Actor, p: string, b: Change, version?: number) {
  const { state: old, mode } = await current(db, actor, p, b.agent_id)
  const revoke = b.intent === 'revoke'
  const intent = old.enabled ? (revoke ? 'revoke' : 'edit') : old.auth_version ? 'reauthorize' : 'join'
  // A create without a precondition can only ever insert a brand-new row.
  check(
    b.intent === intent &&
      (old.auth_version
        ? version === old.auth_version && b.grant_revision === old.grant_revision
        : version === undefined && (!b.grant_revision || b.grant_revision === old.grant_revision)),
    'stale_version',
    old.auth_version,
  )
  check((mode === 'connector' && !revoke) || (!b.work_dir_alias && !b.shared_dirs_json.length))
  const work = b.work_dir_alias ?? null
  const mounts = new Map(old.shared_dirs_json.map((d) => [d.alias, d]))
  check(new Set(b.shared_dirs_json.map((d) => d.alias)).size === b.shared_dirs_json.length)
  const sameSources =
    old.enabled &&
    !revoke &&
    old.work_dir_alias === work &&
    mounts.size === b.shared_dirs_json.length &&
    b.shared_dirs_json.every((d) => mounts.get(d.alias)?.key === d.key)
  const change = !old.enabled
    ? intent
    : revoke
      ? 'revoke'
      : !sameSources
        ? 'sources'
        : b.shared_dirs_json.every((d) => d.allow_download === mounts.get(d.alias)?.allow_download)
          ? 'unchanged'
          : 'downloads'
  const requiresConfirmation = change === 'sources' || change === 'revoke'
  const { cascades, ...impact } = requiresConfirmation
    ? await affected(db, p, b.agent_id)
    : { tasks: [], attempts: [], approvals: [], operations: [], cascades: [] }
  const { impact_hash: _, ...proposal } = b
  const impact_hash = hash(canonical([old.grant_revision, proposal, impact, cascades]))
  return { old, work, mounts, review: { change, impact_hash, ...impact }, requiresConfirmation }
}

export function grantRoutes(app: FastifyInstance, c: Context) {
  const base = P + '/agents'
  app.get(base + '/:id/grant', (req) =>
    tx(
      c.pool,
      async (db) => (await current(db, req.actor, projectId(req), id.parse(params(req).id))).state,
    ),
  )
  app.post(base + '/preview', (req) =>
    tx(
      c.pool,
      async (db) =>
        (
          await plan(
            db,
            req.actor,
            projectId(req),
            grantChange.parse(req.body),
            requestCommand(req).version,
          )
        ).review,
    ),
  )
  async function save(req: FastifyRequest) {
    const p = projectId(req)
    const cmd = requestCommand(req, p)
    const deleting = req.method === 'DELETE'
    const input = deleting
      ? { ...(cmd.body as object), agent_id: id.parse(params(req).id), intent: 'revoke' }
      : cmd.body
    const b = grantChange.parse(input)
    check(deleting === (b.intent === 'revoke'))
    return command(c, cmd, async (db) => {
      const { old, work, mounts, review, requiresConfirmation } = await plan(
        db,
        req.actor,
        p,
        b,
        cmd.version,
      )
      const { change } = review
      const aid = b.agent_id
      const result = {
        project_id: p,
        agent_id: aid,
        enabled: !deleting,
        auth_version: old.auth_version,
        change,
      }
      if (change === 'unchanged') return result
      if (requiresConfirmation) {
        check(b.impact_hash === review.impact_hash, 'stale_version', old.auth_version)
        await cancelGrant(db, req.actor, p, aid)
      }
      if (change === 'downloads') {
        const flags = new Map(b.shared_dirs_json.map((d) => [d.alias, d.allow_download]))
        const shares = old.shared_dirs_json.map((d) => ({ ...d, allow_download: flags.get(d.alias) }))
        await db.query(
          'UPDATE project_agents SET shared_dirs_json=$3 WHERE project_id=$1 AND agent_id=$2',
          [p, aid, JSON.stringify(shares)],
        )
        await audit(db, req.actor, p, 'downloads_changed', 'agent', aid)
      } else {
        const shares = b.shared_dirs_json.map((d) => {
          const existing = mounts.get(d.alias)
          return {
            ...d,
            share_id:
              old.work_dir_alias === work && existing?.key === d.key
                ? existing.share_id
                : crypto.randomUUID(),
          }
        })
        const {
          rows: [row],
        } = await db.query(
          `INSERT INTO project_agents(project_id,agent_id,work_dir_alias,shared_dirs_json,enabled) VALUES($1,$2,$3,$4,$5)
           ON CONFLICT(project_id,agent_id) DO UPDATE SET enabled=excluded.enabled,work_dir_alias=excluded.work_dir_alias,
           shared_dirs_json=excluded.shared_dirs_json,auth_version=project_agents.auth_version+1 RETURNING auth_version`,
          [p, aid, work, JSON.stringify(shares), !deleting],
        )
        result.auth_version = row.auth_version
        await audit(db, req.actor, p, deleting ? 'revoked' : 'granted', 'agent', aid, row.auth_version)
      }
      await db.query(
        "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'files.changed',$2)",
        [p, req.actor.user],
      )
      return result
    })
  }
  app.post(base, save)
  app.delete(base + '/:id', save)
}
