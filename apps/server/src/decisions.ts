import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { id, positive } from '@linker/contracts'
import { audit, command, check, currentMember, tx, type Actor, type Db, type Context } from './db.ts'
import { P, projectId, params, requestCommand } from './projects.ts'
import { changed } from './rooms.ts'

async function access(db: Db, p: string, actor: Actor) {
  check(!actor.agent && !actor.device, 'forbidden')
  const m = await currentMember(db, actor, p)
  const {
    rows: [room],
  } = await db.query(
    `SELECT r.id,w.room_start FROM project_rooms r JOIN member_workspaces w USING(project_id)
     JOIN project_members pm ON pm.membership_id=w.membership_id AND pm.project_id=r.project_id
     WHERE r.project_id=$1 AND w.membership_id=$2 AND w.room_start IS NOT NULL`,
    [p, m.membership_id],
  )
  check(room, 'not_found')
  return { ...m, ...room }
}
export async function decisionsFor(db: Db, p: string, membership: string, onlyConfirmed = false) {
  return (
    await db.query(
      `SELECT d.id,d.body,d.state,d.proposed_by,d.confirmed_by,d.message_version,d.message_id,msg.seq::float8 seq
      FROM project_decisions d JOIN project_rooms r ON r.project_id=d.project_id AND r.id=d.room_id
      JOIN chat_messages msg ON msg.project_id=d.project_id AND msg.id=d.message_id AND msg.room_id=d.room_id
      JOIN member_workspaces w ON w.project_id=d.project_id AND w.membership_id=$2
      JOIN project_members m ON m.project_id=w.project_id AND m.membership_id=w.membership_id
      WHERE d.project_id=$1 AND msg.seq>w.room_start AND msg.version=d.message_version
        AND msg.deleted_at IS NULL AND d.state<>'withdrawn' AND (NOT $3 OR d.state='confirmed')
      ORDER BY d.changed_at DESC`,
      [p, membership, onlyConfirmed],
    )
  ).rows
}

export function decisionRoutes(app: FastifyInstance, c: Context) {
  app.get(P + '/room/summary', async (req) => {
    const p = projectId(req)
    return tx(c.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const room = await access(db, p, req.actor)
      // Recompute the extract from its versioned sources on every request.
      // A revoked join or edit can never revive an older cached summary.
      const { rows } = await db.query(
        `SELECT id,seq::float8 seq,version,author_label,left(body,140) excerpt,
            coalesce((SELECT jsonb_agg(jsonb_build_object('file_path',f.file_path,'content_sha256',f.content_sha256))
              FROM jsonb_array_elements(msg.attachments) a JOIN space_files f ON f.project_id=msg.project_id
               AND f.space_id::text=lower(a->>'source_ref') AND f.space_id::text=lower(a->>'binding_id')
               AND (a->>'file_id' IS NULL OR f.id::text=lower(a->>'file_id'))
               AND f.file_path=a->>'file_path' AND f.content_sha256=a->>'content_sha256'
              JOIN project_spaces s ON s.id=f.space_id AND s.project_id=f.project_id AND s.scope IN ('member','project')
              WHERE f.withdrawn_at IS NULL AND a->>'source_type'='space'),'[]') files
         FROM chat_messages msg WHERE project_id=$1 AND room_id=$2 AND seq>$3 AND deleted_at IS NULL
         ORDER BY seq DESC LIMIT 24`,
        [p, room.id, room.room_start],
      )
      return { sources: rows.reverse(), decisions: await decisionsFor(db, p, room.membership_id) }
    })
  })
  app.post(P + '/decisions', async (req) => {
    const p = projectId(req),
      b = z
        .strictObject({ message_id: id, version: positive, body: z.string().trim().min(1).max(1500) })
        .parse(req.body)
    return command(c, requestCommand(req, p), async (db) => {
      const r = await access(db, p, req.actor)
      const {
        rows: [row],
      } = await db.query(
        `INSERT INTO project_decisions(project_id,room_id,message_id,message_version,proposed_by,body)
         SELECT project_id,room_id,id,version,$6,$7 FROM chat_messages
         WHERE project_id=$1 AND room_id=$2 AND id=$3 AND version=$4 AND seq>$5 AND deleted_at IS NULL RETURNING id`,
        [p, r.id, b.message_id, b.version, r.room_start, r.membership_id, b.body],
      )
      check(row, 'not_found')
      await audit(db, req.actor, p, 'decision.propose', 'decision', row.id)
      await changed(db, p, req.actor)
      return row
    })
  })
  app.post(P + '/decisions/:id/:action', async (req) => {
    const p = projectId(req),
      decision = id.parse(params(req).id),
      action = z.enum(['confirm', 'withdraw']).parse(params(req).action)
    return command(c, requestCommand(req, p), async (db) => {
      const r = await access(db, p, req.actor)
      const before = (await decisionsFor(db, p, r.membership_id)).find((d) => d.id === decision)
      check(before, 'not_found')
      const confirm = action === 'confirm'
      check(
        r.role === 'owner' ||
          (!confirm && before.state === 'proposed' && before.proposed_by === r.membership_id),
        'forbidden',
      )
      check(!confirm || before.state === 'proposed', 'conflict')
      const {
        rows: [row],
      } = await db.query(
        `UPDATE project_decisions SET state=$2,confirmed_by=coalesce($3,confirmed_by),
           changed_at=clock_timestamp(),body=CASE WHEN $2='withdrawn' THEN NULL ELSE body END
         WHERE id=$1 RETURNING id,state`,
        [decision, confirm ? 'confirmed' : 'withdrawn', confirm ? r.membership_id : null],
      )
      await audit(db, req.actor, p, 'decision.' + action, 'decision', decision)
      await changed(db, p, req.actor)
      return row
    })
  })
}
