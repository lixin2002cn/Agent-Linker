import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { fingerprint, id } from '@linker/contracts'
import {
  audit,
  canonical,
  check,
  command,
  hash,
  member,
  type Db,
  type Context,
  type Actor,
} from './db.ts'
import type { Files } from './sources.ts'
import { P, projectId, params, requestCommand } from './projects.ts'

const update = z.strictObject({
  share_id: id,
  revision: fingerprint,
  action: z.enum(['declare', 'verify', 'remove']),
})

// Targets can only be selected by an opaque existing share ID. Resolve every
// key, working directory and capability on the server under the owner's grant.
async function available(db: Db | Context['pool'], p: string, aid: string, actor: Actor, lock = false) {
  check(!actor.agent && !actor.device, 'forbidden')
  await member(db, actor, p)
  const {
    rows: [row],
  } = await db.query(
    `SELECT a.device_id,g.auth_version,g.work_dir_alias,g.shared_dirs_json,m.membership_id,p.allow_file_download
       FROM project_agents g JOIN agents a ON a.id=g.agent_id JOIN projects p ON p.id=g.project_id
       JOIN project_members m ON m.user_id=a.owner_id AND m.project_id=g.project_id
       WHERE g.project_id=$1 AND g.agent_id=$2 AND g.enabled AND a.mode='connector'
         AND a.owner_id=$3 AND a.deleted_at IS NULL ${lock ? 'FOR UPDATE OF g,a' : ''}`,
    [p, aid, actor.user],
  )
  check(row, 'forbidden')
  const { rows } = await db.query(
    'SELECT * FROM agent_server_scopes WHERE project_id=$1 AND agent_id=$2 ORDER BY share_id',
    [p, aid],
  )
  const revision = hash(canonical([p, aid, row, rows]))
  const options = (
    row.shared_dirs_json as { share_id?: string; alias: string; key: string; allow_download: boolean }[]
  ).flatMap((mount) => {
    if (!mount.share_id) return []
    const saved = rows.find((item) => item.share_id === mount.share_id)
    const declared = !!(
      saved?.declared &&
      saved.auth_version === row.auth_version &&
      saved.owner_membership_id === row.membership_id &&
      saved.device_id === row.device_id
    )
    return [
      {
        share_id: mount.share_id,
        alias: mount.alias,
        allow_download: !!(row.allow_file_download && mount.allow_download),
        declared,
        mount,
      },
    ]
  })
  return { row, revision, options }
}
type Participant = { id: string; server_scopes?: object[] }
export async function addServerScopes(c: Context, p: string, participants: Participant[]) {
  if (!participants.length) return
  const { rows } = await c.pool.query(
    `SELECT s.agent_id, d->>'alias' alias, (p.allow_file_download AND (d->>'allow_download')::boolean) allow_download,
       s.checked_at, CASE WHEN a.status='online' AND s.checked_at>clock_timestamp()-interval '10 minutes'
         THEN s.status ELSE 'unverified' END status
     FROM agent_server_scopes s JOIN agents a ON a.id=s.agent_id AND a.device_id IS NOT DISTINCT FROM s.device_id
       JOIN project_agents g USING(project_id,agent_id)
       JOIN project_members m ON m.project_id=s.project_id AND m.user_id=a.owner_id AND m.membership_id=s.owner_membership_id
       JOIN projects p ON p.id=s.project_id
       CROSS JOIN LATERAL jsonb_array_elements(g.shared_dirs_json) d
     WHERE s.project_id=$1 AND g.enabled AND s.declared AND a.deleted_at IS NULL
       AND g.auth_version=s.auth_version AND s.share_id::text=d->>'share_id' ORDER BY alias`,
    [p],
  )
  for (const { agent_id, ...scope } of rows) {
    const target = participants.find((a) => a.id === agent_id)
    if (target) (target.server_scopes ??= []).push(scope)
  }
}

export function serverScopeRoutes(app: FastifyInstance, files: Files) {
  const route = P + '/agents/:id/server-scopes',
    c = files.c
  app.get(route, async (req) => {
    const { options, revision } = await available(
      c.pool,
      projectId(req),
      id.parse(params(req).id),
      req.actor,
    )
    return { revision, options: options.map(({ mount, ...o }) => o) }
  })
  app.post(route, async (req) => {
    const p = projectId(req),
      aid = id.parse(params(req).id),
      actor = req.actor,
      b = update.parse(req.body)
    check(!c.recovery, 'unavailable')
    const current = async (db: Db | Context['pool'], lock = false) => {
      const { options, revision, row } = await available(db, p, aid, actor, lock)
      check(revision === b.revision, 'stale_version')
      const option = options.find((x) => x.share_id === b.share_id)
      check(option && option.declared === (b.action !== 'declare'), 'forbidden')
      return { row, option }
    }
    let status = 'unverified'
    if (b.action === 'verify') {
      const { row, option } = await current(c.pool)
      const { key, alias } = option.mount
      status = (
        await files.probe(p, actor, aid, {
          mount: { key, alias, allow_download: false },
          work_dir_alias: row.work_dir_alias,
        })
      ).status
    }
    return command(c, requestCommand(req, p), async (db) => {
      const { row } = await current(db, true)
      await db.query(
        `INSERT INTO agent_server_scopes(project_id,agent_id,share_id,owner_membership_id,auth_version,device_id,declared,status,checked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9 THEN clock_timestamp() END)
         ON CONFLICT(project_id,agent_id,share_id) DO UPDATE SET
         owner_membership_id=excluded.owner_membership_id,auth_version=excluded.auth_version,device_id=excluded.device_id,
         declared=excluded.declared,status=excluded.status,checked_at=excluded.checked_at,version=agent_server_scopes.version+1`,
        [
          p,
          aid,
          b.share_id,
          row.membership_id,
          row.auth_version,
          row.device_id,
          b.action !== 'remove',
          status,
          b.action === 'verify',
        ],
      )
      await audit(db, actor, p, 'server_scope.' + b.action, 'agent', aid)
      await db.query(
        "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES ($1,'files.changed',$2)",
        [p, actor.user],
      )
      return { share_id: b.share_id, status }
    })
  })
}
