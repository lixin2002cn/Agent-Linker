import type { FastifyInstance } from 'fastify'
import { id, mediaLimit } from '@linker/contracts'
import { z } from 'zod'
import { audit, check, command, currentMember, type Context, type Db } from './db.ts'
import { P, projectId, requestCommand } from './projects.ts'

type Query = Db | Context['pool']
export const maxItems = 4096
const quota = 128 * 1024 * 1024
const reserve = 64 * 1024 * 1024
export const preparationLimit = 64 * 1024 * 1024

// An expired reservation no longer counts against the upload quota. Retire only
// its own row and preparations, never a name, digest or shared evidence object.
const expired = `f.expires_at <= statement_timestamp() AND f.withdrawn_at IS NULL
  AND f.ordinal IS NULL AND f.space_file_id IS NULL AND f.answer_run_id IS NULL
  AND NOT EXISTS (SELECT FROM discussion_file_runs r WHERE r.file_id=f.id)`

// For a transfer to a private space, exclude the reservation while checking the
// replacement. Once bound, only the space copy carries bytes and counts.
export async function capacity(db: Query, p: string, transferring?: string, details = false) {
  const {
    rows: [row],
  } = await db.query(
    `WITH stored AS (
       SELECT 'space' AS kind,size FROM space_files WHERE project_id=$1 AND withdrawn_at IS NULL
       UNION ALL
       SELECT CASE WHEN ordinal IS NULL THEN 'draft' WHEN chat_id IS NOT NULL THEN 'chat'
                   WHEN comment_id IS NOT NULL THEN 'comment' ELSE 'task' END,size
       FROM discussion_files WHERE project_id=$1 AND withdrawn_at IS NULL AND space_file_id IS NULL
         AND (expires_at IS NULL OR (expires_at>statement_timestamp() AND id IS DISTINCT FROM $2::uuid))
     ), totals AS (
       SELECT kind,sum(size) AS bytes,count(*) AS items FROM stored GROUP BY kind
     ), manifest AS (
       SELECT f->>'sha256' digest,(f->>'size')::bigint bytes FROM tasks t JOIN deliveries d ON d.task_id=t.id
         CROSS JOIN LATERAL jsonb_array_elements(d.evidence_manifest_json) f WHERE t.project_id=$1
     )
     SELECT coalesce(sum(bytes),0)::float8 used,coalesce(sum(items),0)::int items,
       (SELECT coalesce(sum(bytes),0)::float8 FROM manifest) deliveries
       ${
         details
           ? `,coalesce(jsonb_object_agg(kind,jsonb_build_object('bytes',bytes,'items',items)),'{}') categories, statement_timestamp() measured_at,
         (SELECT coalesce(sum(bytes),0)::float8 FROM (SELECT max(bytes) bytes FROM manifest GROUP BY digest) d) evidence_bytes,
         (SELECT jsonb_build_object('items',count(*),'bytes',coalesce(sum(f.size),0),
            'prepared',coalesce(sum(coalesce(octet_length(t.rendered),octet_length(t.extracted))),0))
           FROM discussion_files f LEFT JOIN discussion_preparations t ON t.file_id=f.id
           WHERE f.project_id=$1 AND ${expired}) expired,
         (coalesce((SELECT sum(coalesce(octet_length(t.rendered),octet_length(t.extracted)))
          FROM discussion_preparations t JOIN discussion_files f ON f.id=t.file_id WHERE f.project_id=$1),0)
           + coalesce((SELECT sum(octet_length(payload)) FROM discussion_selections WHERE project_id=$1),0))::float8 prepared`
           : ''
       }
     FROM totals`,
    [p, transferring],
  )
  return {
    ...row,
    quota: Math.max(0, quota - Math.max(0, row.deliveries - reserve)),
    reserve,
    max_items: maxItems,
    per_file: mediaLimit,
    ...(details && { base_quota: quota, preparation_limit: preparationLimit }),
  }
}

async function retireExpired(db: Query, project?: string, until?: string) {
  let items = 0,
    bytes = 0
  for (;;) {
    const result = await db.query(
      `WITH batch AS (
         SELECT f.id,coalesce(octet_length(t.rendered),octet_length(t.extracted),0) prepared
         FROM discussion_files f LEFT JOIN discussion_preparations t ON t.file_id=f.id
         WHERE ${expired} AND ($1::uuid IS NULL OR f.project_id=$1)
           AND ($2::timestamptz IS NULL OR f.expires_at <= $2)
         ORDER BY f.expires_at LIMIT 128 FOR UPDATE OF f SKIP LOCKED
       )
       UPDATE discussion_files f SET withdrawn_at=clock_timestamp()
         FROM batch b WHERE f.id=b.id AND ${expired} RETURNING f.size+b.prepared AS bytes`,
      [project, until],
    )
    items += result.rows.length
    for (const row of result.rows) bytes += row.bytes
    if (result.rows.length < 128) return { items, bytes }
  }
}

export function storageRoutes(app: FastifyInstance, c: Context) {
  const sweep = async () => {
    if (!c.recovery) await retireExpired(c.pool)
  }
  app.addHook('onReady', sweep)
  const timer = setInterval(() => void sweep().catch((e) => app.log.error(e)), 600000)
  timer.unref()
  app.addHook('onClose', async () => {
    clearInterval(timer)
  })

  app.post(P + '/space-files/cleanup', async (req) => {
    const p = projectId(req)
    const { actor } = req
    const input = z.strictObject({ membership_id: id, until: z.iso.datetime() }).parse(req.body)
    check(!actor.agent && !actor.device && !actor.mcp && !c.recovery, 'forbidden')
    return command(c, requestCommand(req, p), async (db, role) => {
      check(role === 'owner' || role === 'admin', 'forbidden')
      check((await currentMember(db, actor, p)).membership_id === input.membership_id, 'forbidden')
      const summary = await retireExpired(db, p, input.until)
      await audit(db, actor, p, 'attachment.cleanup', 'project', p)
      return summary
    })
  })
}
