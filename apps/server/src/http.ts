import { prepareReferences } from './directory-references.ts'
import type { Files } from './sources.ts'
import { safePath } from '@linker/contracts/disk'
import type { ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { id, textLimit } from '@linker/contracts'
import { asError, check, member, tx, type Context } from './db.ts'
import { authenticate } from './auth.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { detail, locked, perform, preview, type Action } from './tasks.ts'
import { overview } from './graph.ts'
import { waitingOverview } from './task-waits.ts'
import { recoveryContext } from './recovery-context.ts'
import { readSnapshot } from './evidence.ts'

export function taskRoutes(app: FastifyInstance, c: Context, files: Files) {
  const list = P + '/tasks',
    T = list + '/:taskId'
  app.get('/api/v1/workspace', async (req) =>
    tx(c.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const { rows: pending } = await db.query(
        `SELECT t.*,CASE WHEN t.pending_stops>t.active_operations OR t.stage='cancelling' THEN 'stop'
        WHEN t.pending_approvals>0 THEN 'approval' WHEN t.stage='waiting_answer' THEN 'answer' ELSE 'review' END action
       FROM task_overview t JOIN project_members m ON m.project_id=t.project_id AND m.user_id=$1
       JOIN projects p ON p.id=t.project_id
       WHERE (t.pending_approvals>0 AND (m.role IN ('owner','admin')
          OR (t.owner_id=$1 AND (p.code_policy='standard' OR NOT t.requires_code_write))))
          OR (t.owner_id=$1 AND (t.stage='waiting_answer' OR (t.stage='in_review' AND cardinality(t.blocked_by)=0)))
         OR ((t.pending_stops>t.active_operations OR t.stage='cancelling') AND (t.owner_id=$1 OR m.role IN ('owner','admin') OR EXISTS(
           SELECT 1 FROM attempts x LEFT JOIN agents a ON x.agent_id=a.id WHERE x.task_id=t.id
           AND x.status='stopping' AND (x.user_id=$1 OR a.owner_id=$1))))
       ORDER BY t.updated_at DESC`,
        [req.actor.user],
      )
      const { rows: recent } = await db.query(
        `SELECT e.id,t.project_id,t.title,t.seq_no,e.task_id,e.event_type,e.created_at,
        coalesce(e.actor_label,a.name,u.display_name) actor FROM task_events e
       JOIN project_members m ON m.project_id=e.project_id AND m.user_id=$1
       JOIN tasks t ON t.id=e.task_id LEFT JOIN agents a ON a.id=e.actor_agent_id LEFT JOIN users u ON u.id=e.actor_user_id
       WHERE e.event_type NOT IN ('started','received') ORDER BY stream_seq DESC LIMIT 16`,
        [req.actor.user],
      )
      return { pending, recent }
    }),
  )
  app.get(T + '/dependencies', async (req) =>
    tx(c.pool, async (db) => {
      const p = projectId(req)
      await member(db, req.actor, p)
      const tid = id.parse(params(req).taskId)
      await overview(db, p, tid)
      return (
        await db.query(
          'SELECT * FROM task_dependencies WHERE project_id=$1 AND (upstream_task_id=$2 OR downstream_task_id=$2)',
          [p, tid],
        )
      ).rows
    }),
  )
  app.get(list, async (req) => {
    const p = projectId(req)
    await member(c.pool, req.actor, p)
    return (
      await c.pool.query(waitingOverview(c.recovery) + ' WHERE t.project_id=$1 ORDER BY t.seq_no DESC', [p])
    ).rows
  })
  app.get(T, async (req, res) => {
    const result = await detail(c, req.actor, projectId(req), id.parse(params(req).taskId))
    res.header('ETag', '"' + result.version + '"')
    return result
  })
  app.get(T+'/recovery-preview',req=>tx(c.pool,async db=>{
    const p=projectId(req)
    await member(db,req.actor,p)
    const {owner,content,digest}=await recoveryContext(db,p,id.parse(params(req).taskId))
    check(owner===req.actor.user && !req.actor.agent,'forbidden')
    return {content,digest}
  }))
  app.get(T + '/cancel-preview', async (req) =>
    tx(c.pool, async (db) => {
      const p = projectId(req)
      await member(db, req.actor, p)
      return preview(db, await locked(db, p, params(req).taskId))
    }),
  )
  app.get(T + '/deliveries/:round/evidence/:sha', async (req, res) => {
    const p = projectId(req)
    await member(c.pool, req.actor, p)
    const { taskId, round, sha } = params(req)
    const {
      rows: [row],
    } = await c.pool.query(
      `SELECT d.evidence_manifest_json FROM deliveries d JOIN tasks t ON t.id=d.task_id
   WHERE t.project_id=$1 AND t.id=$2 AND d.round=$3 AND d.evidence_manifest_json @> $4::jsonb`,
      [
        p,
        id.parse(taskId),
        z.coerce.number().int().positive().parse(round),
        JSON.stringify([{ sha256: sha }]),
      ],
    )
    check(row, 'not_found')
    check(
      row.evidence_manifest_json.some(
        (file: { sha256: string; name: string }) => file.sha256 === sha && safePath(file.name),
      ),
      'forbidden',
    )
    // This legacy task pane is an inline text preview. Binary and large files
    // must go through the project file reader and its download policy.
    const bytes = await readSnapshot(c.evidenceDir, sha)
    check(bytes.length <= textLimit, 'too_large')
    check(!bytes.includes(0) && Buffer.from(bytes.toString('utf8')).equals(bytes), 'forbidden')
    await member(c.pool, req.actor, p)
    return res
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .type('text/plain; charset=utf-8')
      .send(bytes)
  })
  const endpoints: [string, Action][] = [
    [list, 'create'],
    [T, 'patch'],
    [T, 'delete'],
    [T + '/dispatch', 'dispatch'],
    [T + '/dependencies', 'link'],
    [T + '/dependencies', 'unlink'],
    [T + '/reassign', 'reassign'],
    [T + '/handoff', 'handoff'],
    [T + '/guide','guide'],
    [T + '/messages', 'message'],
    [T + '/questions', 'ask'],
    [T + '/questions/:ref/answer', 'answer'],
    [T + '/deliveries', 'deliver'],
    [T + '/deliveries/:ref/review', 'review'],
    [T + '/cancel', 'cancel'],
    [T + '/stops/:ref/confirm-manual', 'manual'],
  ]
  for (const [url, action] of endpoints)
    app.route({
      url,
      method:
        action === 'patch' ? 'PATCH' : action === 'unlink' || action === 'delete' ? 'DELETE' : 'POST',
      handler: async (req, res) => {
        const { taskId, ref } = params(req)
        const p = projectId(req)
        const bind = action === 'message' ? await prepareReferences(files, p, req.actor, req.body) : undefined
        const result = await perform(c, requestCommand(req, p), action, taskId, ref, bind)
        if (action === 'cancel') res.code(202)
        if (action === 'create') res.code(201)
        return result
      },
    })
  const streams = new Set<ServerResponse>()
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.end()
  })
  app.get('/api/v1/events', async (req, res) => {
    const {
      project_id: p,
      session_id,
      after_seq,
      live,
    } = z
      .object({
        project_id: id.optional(),
        session_id: z.string().optional(),
        live: z.literal('1').optional(),
        after_seq: z.coerce.number().int().nonnegative().default(0),
      })
      .parse(req.query)
    if (session_id) check(session_id === req.sessionId, 'unauthorized')
    let cursor = Math.max(
      after_seq,
      z.coerce
        .number()
        .int()
        .nonnegative()
        .parse(req.headers['last-event-id'] || 0),
    )
    if (p) await member(c.pool, req.actor, p)
    // Project locks order commits within each stream. Keep separate positions
    // for the workspace so a concurrent commit in another project cannot skip an event.
    const cursors: Record<string, string> = {}
    if (live && cursor === 0) {
      const head = await c.pool.query(
        `SELECT e.project_id,max(e.stream_seq) head FROM task_events e
        JOIN project_members m ON m.project_id=e.project_id AND m.user_id=$1
        WHERE ($2::uuid IS NULL OR e.project_id=$2) GROUP BY e.project_id`,
        [req.actor.user, p],
      )
      for (const row of head.rows) cursors[row.project_id] = row.head
    }
    res.hijack()
    const stream = res.raw
    streams.add(stream)
    stream.once('close', () => streams.delete(stream))
    stream.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    })
    stream.write('retry: 1500\n\n')
    let heartbeat = 0
    try {
      while (!stream.destroyed && !stream.writableEnded) {
        await authenticate(c, req)
        if (p) await member(c.pool, req.actor, p)
        const { rows } = await c.pool.query(
          `SELECT stream_seq,task_id,event_type,seq_no,e.project_id,e.payload_json->>'comment_id' comment_id FROM task_events e
            JOIN project_members m ON m.project_id=e.project_id AND m.user_id=$1
            WHERE ($2::uuid IS NULL OR e.project_id=$2) AND (task_id IS NOT NULL OR event_type LIKE 'comment.%' OR event_type IN ('files.changed','service.changed','members.changed','draft_deleted','room.changed','discussion.changed') OR (e.event_type='private.changed' AND e.actor_membership_id=m.membership_id))
            AND stream_seq>coalesce(($3::jsonb->>e.project_id::text)::bigint,$4)
            ORDER BY stream_seq LIMIT 200`,
          [req.actor.user, p, JSON.stringify(cursors), cursor],
        )

        if (stream.destroyed || stream.writableEnded) break
        for (const event of rows) {
          if (p) cursor = Number(event.stream_seq)
          cursors[event.project_id] = event.stream_seq
          if (!stream.write('id: ' + cursor + '\ndata: ' + JSON.stringify(event) + '\n\n')) break
        }
        if (++heartbeat % 15 === 0) stream.write(': heartbeat\n\n')
        if (rows.length < 200 || stream.writableNeedDrain) await delay(800)
      }
    } catch (e) {
      if (asError(e)?.code === 'unauthorized' && !stream.destroyed && !stream.writableEnded)
        stream.write('event: session-revoked\ndata: {}\n\n')
      if (p && asError(e)?.code === 'not_found' && !stream.destroyed && !stream.writableEnded)
        stream.write('event: access-revoked\ndata: {}\n\n')
      stream.end()
    }
  })
}
