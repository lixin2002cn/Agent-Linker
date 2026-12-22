import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { id, positive } from '@linker/contracts'
import { audit, check, command, currentMember, tx, type Actor, type Context, type Db } from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'

const body = z
  .string()
  .trim()
  .min(1)
  .max(1500)
  .refine((s) => !s.includes('\0'))
const create = z.strictObject({
  membership_id: id,
  scope: z.enum(['project', 'room', 'task', 'private']),
  body,
  enabled: z.boolean().default(true),
  task_id: id.optional(),
  source: z.strictObject({ id, version: positive }).optional(),
})
type Input = z.infer<typeof create>
type Member = Awaited<ReturnType<typeof currentMember>>

async function access(db: Db, p: string, actor: Actor) {
  check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')
  const m = await currentMember(db, actor, p)
  check(
    (await db.query('SELECT FROM projects WHERE id=$1 AND archived_at IS NULL', [p])).rowCount,
    'not_found',
  )
  return m
}

async function visible(db: Db, p: string, m: Member, item?: string) {
  return (
    await db.query(
      `SELECT s.id,s.scope,s.body,s.enabled,s.version,s.task_id,s.updated_at,h.display_name creator_name,
      s.source_version,s.source_seq,s.source_author,s.room_id,coalesce(s.chat_id,s.event_id) source_id,
      left(s.source_body,240) source_preview,
      (s.creator=$2 AND s.scope IN ('private','room') OR $3='owner' AND s.scope<>'private'
       OR EXISTS(SELECT FROM tasks t JOIN project_members pm ON pm.project_id=t.project_id AND pm.user_id=t.owner_id
         WHERE t.id=s.task_id AND pm.membership_id=$2)) manageable,
      CASE WHEN s.scope='room' THEN NOT EXISTS (
        SELECT FROM project_members pm WHERE pm.project_id=s.project_id
          AND NOT pm.membership_id=ANY(s.room_members)) END shared_with_room
     FROM live_memories s JOIN project_memberships h ON h.id=s.creator
     JOIN member_workspaces w ON w.membership_id=$2 AND w.project_id=s.project_id
     WHERE s.project_id=$1 AND ($4::uuid IS NULL OR s.id=$4)
       AND (s.scope<>'private' OR s.creator=$2)
       AND (s.scope<>'room' OR ($2=ANY(s.room_members) AND w.room_start IS NOT NULL
         AND (s.source_seq IS NULL OR s.source_seq>w.room_start)))
     ORDER BY s.updated_at DESC,s.id`,
      [p, m.membership_id, m.role, item],
    )
  ).rows
}

async function save(db: Db, p: string, m: Member, b: Input) {
  const { scope, source, task_id } = b
  check(m.membership_id === b.membership_id, 'forbidden')
  check((scope === 'task') === !!task_id)
  // The browser chooses an excerpt, never its audience or source metadata.
  let seq: string | undefined
  if (scope === 'project') {
    check(m.role === 'owner', 'forbidden')
    check(!source)
  } else if (scope === 'task') {
    const {
      rows: [task],
    } = await db.query(
      `SELECT t.owner_id=pm.user_id AS mine FROM tasks t JOIN project_members pm
       ON pm.project_id=t.project_id AND pm.membership_id=$3 WHERE t.project_id=$1 AND t.id=$2`,
      [p, task_id, m.membership_id],
    )
    check(task, 'not_found')
    check(task.mine || m.role === 'owner', 'forbidden')
    if (source)
      check(
        (
          await db.query(
            `SELECT FROM task_events e WHERE project_id=$1 AND task_id=$2 AND id=$3
        AND event_type IN ('message','delivered') AND NOT (payload_json ? 'deleted')
        AND coalesce(payload_json->>'revision','1')=$4::text`,
            [p, task_id, source.id, String(source.version)],
          )
        ).rowCount,
        'not_found',
      )
  } else if (scope === 'room') {
    const {
      rows: [room],
    } = await db.query(
      `SELECT c.seq FROM project_rooms r JOIN member_workspaces w USING(project_id)
       LEFT JOIN chat_messages c ON c.id=$3 AND c.project_id=r.project_id AND c.room_id=r.id
          AND c.version=$4 AND c.seq>w.room_start AND c.deleted_at IS NULL
       WHERE r.project_id=$1 AND w.membership_id=$2 AND w.room_start IS NOT NULL
          AND ($3::uuid IS NULL OR c.id IS NOT NULL)`,
      [p, m.membership_id, source?.id, source?.version],
    )
    check(room, 'not_found')
    seq = room.seq
  } else if (source) {
    check(
      (
        await db.query(
          `SELECT FROM chat_messages c JOIN private_threads h ON h.id=c.room_id AND h.project_id=c.project_id
       WHERE c.project_id=$1 AND h.membership_id=$2 AND c.id=$3 AND c.version=$4 AND c.deleted_at IS NULL`,
          [p, m.membership_id, source.id, source.version],
        )
      ).rowCount,
      'not_found',
    )
  }
  // Snapshot both current stays and Agent grant revisions. Manual group notes
  // have no message sequence and must also stay behind the join boundary.
  const {
    rows: [saved],
  } = await db.query(
    `INSERT INTO memories(project_id,creator,scope,body,task_id,chat_id,event_id,source_version,room_members,room_grants,enabled)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,
        CASE WHEN $3='room' THEN ARRAY(SELECT membership_id FROM member_workspaces w
          JOIN project_members pm USING(project_id,membership_id)
          WHERE project_id=$1 AND room_start IS NOT NULL AND ($9::bigint IS NULL OR room_start<$9)) END,
        CASE WHEN $3='room' THEN ARRAY(SELECT revision FROM room_agents WHERE project_id=$1
          AND joined_after IS NOT NULL AND ($9::bigint IS NULL OR greatest(joined_after,granted_after)<$9)) END,$10)
      RETURNING id,version`,
    [
      p,
      m.membership_id,
      scope,
      b.body,
      task_id,
      task_id ? null : source?.id,
      task_id ? source?.id : null,
      source?.version,
      seq,
      b.enabled,
    ],
  )
  return saved
}

async function changed(
  db: Db,
  p: string,
  actor: Actor,
  scope: string,
  action: string,
  receipt: { id: string; version: number },
) {
  await audit(
    db,
    actor,
    scope === 'private' ? undefined : p,
    'memory.' + action,
    'memory',
    receipt.id,
    receipt.version,
  )
  await db.query('INSERT INTO task_events(project_id,actor_user_id,event_type) VALUES($1,$2,$3)', [
    p,
    actor.user,
    scope === 'private' ? 'private.changed' : 'discussion.changed',
  ])
  return receipt
}

export function memoryRoutes(app: FastifyInstance, c: Context) {
  const path = P + '/memories'
  app.get(path, (req) =>
    tx(c.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const p = projectId(req)
      return visible(db, p, await access(db, p, req.actor))
    }),
  )
  app.post(path, (req) => {
    const p = projectId(req),
      b = create.parse(req.body)
    return command(c, requestCommand(req, p), async (db) => {
      const m = await access(db, p, req.actor)
      return changed(db, p, req.actor, b.scope, 'create', await save(db, p, m, b))
    })
  })
  for (const method of ['PATCH', 'DELETE'] as const)
    app.route({
      method,
      url: path + '/:id',
      handler: (req) => {
        const p = projectId(req),
          cmd = requestCommand(req, p),
          item = id.parse(params(req).id)
        return command(c, cmd, async (db) => {
          const m = await access(db, p, req.actor)
          const [before] = await visible(db, p, m, item)
          check(before, 'not_found')
          check(before.manageable, 'forbidden')
          check(before.version === cmd.version, 'stale_version', before.version)
          const edit = method === 'PATCH'
          if (edit) {
            const patch = z
              .strictObject({ body: body.optional(), enabled: z.boolean().optional() })
              .parse(cmd.body)
            check(patch.body !== undefined || patch.enabled !== undefined)
            await db.query(
              'UPDATE memories SET body=coalesce($2,body),enabled=coalesce($3,enabled),version=version+1,updated_at=clock_timestamp() WHERE id=$1',
              [item, patch.body, patch.enabled],
            )
          } else await db.query('DELETE FROM memories WHERE id=$1', [item])
          return changed(db, p, req.actor, before.scope, edit ? 'edit' : 'delete', {
            id: item,
            version: before.version + 1,
          })
        })
      },
    })
}
