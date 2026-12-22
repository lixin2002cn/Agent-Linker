import { prepareReferences } from './directory-references.ts'
import type { Files } from './sources.ts'
import { linkDiscussionFiles, fileBody } from './discussion-materials.ts'
import { canAnswerDiscussion, queueDiscussion } from './discussion-answers.ts'
import { requestGuidance } from './guidance.ts'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  containsMention,
  id,
  positive,
  text,
  type SessionMention,
  type TaskThread,
} from '@linker/contracts'
import { check, command, currentMember, member, tx, type Actor, type Context, type Db } from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { emit, locked } from './tasks.ts'
import { sources, authorized } from './sources.ts'

const sessionId = id.toLowerCase()
const recipient = z.object({ kind: z.enum(['member', 'agent']), id: sessionId })
const message = z.object({
  message: text,
  mentions: z.array(recipient).max(16).default([]),
  reply_to: sessionId.nullish(),
  reference: sessionId.nullish(),
  delivery_round: positive.optional(),
  source_comment_id: sessionId.optional(),
})

// Resolve labels and owners against current membership, never against client-supplied names.
async function resolve(
  db: Db,
  project: string,
  task: string,
  body: z.infer<typeof message>,
  actor: Actor,
  c?: Context,
) {
  const mentions: (SessionMention & { owner: string })[] = []
  for (const tag of body.mentions) {
    if (mentions.some((m) => m.kind === tag.kind && m.id === tag.id)) continue
    const result = await db.query(
      tag.kind === 'agent'
        ? `SELECT a.name label, a.owner_id AS owner FROM project_agents pa
           JOIN agents a ON a.id=pa.agent_id
           JOIN project_members pm ON pm.project_id=pa.project_id AND pm.user_id=a.owner_id
           WHERE pa.project_id=$1 AND pa.agent_id=$2 AND pa.enabled AND a.deleted_at IS NULL`
        : `SELECT u.github_login label, u.id AS owner FROM project_members pm
           JOIN users u ON u.id=pm.user_id WHERE pm.project_id=$1 AND pm.user_id=$2`,
      [project, tag.id],
    )
    const person = result.rows[0]
    check(person && containsMention(body.message, person.label), 'conflict')
    mentions.push({ ...tag, label: person.label, owner: person.owner })
  }
  if (body.reference)
    check(
      (await db.query('SELECT 1 FROM tasks WHERE project_id=$1 AND id=$2', [project, body.reference]))
        .rowCount,
      'not_found',
    )
  if (body.delivery_round)
    check(
      (
        await db.query('SELECT FROM deliveries WHERE task_id=$1 AND round=$2', [
          task,
          body.delivery_round,
        ])
      ).rowCount,
      'not_found',
    )
  // Preserve the source identity and version only. Paths and titles are resolved
  // through the reader's current file grants, also after a share is withdrawn.
  if (body.source_comment_id) {
    const {
      rows: [source],
    } = await db.query(
      `SELECT f.source_type,f.source_ref,f.file_path,f.binding_id,coalesce(f.original_content_sha256,f.content_sha256) content_sha256 FROM file_comments f
       WHERE f.project_id=$1 AND f.linked_task_id=$2 AND f.id=$3 AND f.binding_id IS NOT NULL
         AND f.content_sha256 IS NOT NULL AND NOT EXISTS(
           SELECT FROM project_spaces s WHERE s.id::text=f.source_ref AND s.scope='private')`,
      [project, task, body.source_comment_id],
    )
    check(source && c, 'not_found')
    authorized((await sources(c, db, project, actor)).index, source)
    return {
      ...body,
      mentions,
      source: { binding_id: source.binding_id, content_sha256: source.content_sha256 },
    }
  }
  return { ...body, mentions }
}

export async function taskThreads(c: Context, actor: Actor, project?: string) {
  // One project-scoped projection of the existing record. A task needs no separate
  // "open chat" write to appear, even after a restart or a handoff.
  if (actor.agent) check(project, 'forbidden')
  if (project) await member(c.pool, actor, project)
  const { rows } = await c.pool.query<TaskThread>(
    `SELECT t.id,t.project_id,t.seq_no,t.title,t.stage,t.creator_id,t.parent_task_id,t.assignee_agent_id,
        coalesce((SELECT e.actor_label FROM task_events e WHERE e.task_id=t.id AND e.event_type='created' ORDER BY e.seq_no LIMIT 1),
          origin.name,creator.display_name||' · @'||creator.github_login) AS creator,
        coalesce(a.name||' · @'||agent_owner.github_login||
            CASE WHEN EXISTS(SELECT FROM agents duplicate WHERE duplicate.owner_id=a.owner_id
              AND duplicate.name=a.name AND duplicate.id<>a.id AND duplicate.deleted_at IS NULL)
              THEN ' · #'||left(a.id::text,8) ELSE '' END,
          u.display_name||' · @'||u.github_login,'原执行者') AS executor,
        greatest(t.updated_at,last.created_at) AS updated_at,
        coalesce(last.seq_no,0) AS last_seq,coalesce(last.event_type,'created') AS event_type,
        left(coalesce(last.payload_json->>'message',last.payload_json->>'question',last.payload_json->>'answer',
          last.payload_json->>'comment',last.payload_json->>'reason',
          CASE WHEN last.event_type='delivered' THEN d.summary END),150) AS preview,
        (t.stage<>'todo' OR work.attempted OR history.dispatched OR history.has_messages) AS active,
        (t.creator_id=$1 OR t.owner_id=$1 OR coalesce(a.owner_id,t.assignee_user_id)=$1
           OR history.involved OR work.participated) AS mine,
        (t.creator_id<>$1 AND (coalesce(a.owner_id,t.assignee_user_id)=$1 OR work.participated)) AS received,
        pm.membership_id,coalesce((pm.thread_reads->>t.id::text)::int,0) read_seq,
        history.first_unread_seq,history.first_unread_seq IS NOT NULL AS unread,
        coalesce(history.participant_ids,'{}') || ARRAY(
          SELECT m.membership_id FROM project_members m WHERE m.project_id=t.project_id
          AND m.user_id IN (t.owner_id,coalesce(a.owner_id,t.assignee_user_id))
        ) AS participant_ids,
        coalesce(history.participants,'{}') AS participants,
        array_remove(ARRAY[t.assignee_agent_id,t.creator_agent_id],NULL) || work.agent_ids || history.agent_ids ||
          ARRAY(SELECT DISTINCT (m->>'id')::uuid FROM task_events msg
            CROSS JOIN LATERAL jsonb_array_elements(msg.payload_json->'mentions') m
            WHERE msg.task_id=t.id AND msg.event_type='message' AND m->>'kind'='agent') AS agent_ids
       FROM project_members pm JOIN tasks t ON t.project_id=pm.project_id
       JOIN users creator ON creator.id=t.creator_id
       LEFT JOIN agents origin ON origin.id=t.creator_agent_id
       LEFT JOIN users u ON u.id=t.assignee_user_id LEFT JOIN agents a ON a.id=t.assignee_agent_id
       LEFT JOIN users agent_owner ON agent_owner.id=a.owner_id
       CROSS JOIN LATERAL (
         SELECT count(*)>0 AS attempted,coalesce(bool_or(x.user_id=$1 OR device.owner_id=$1),false) AS participated,
           array_agg(DISTINCT x.agent_id) FILTER (WHERE x.agent_id IS NOT NULL) AS agent_ids
         FROM attempts x LEFT JOIN agents device ON device.id=x.agent_id WHERE x.task_id=t.id
       ) work
       LEFT JOIN LATERAL (SELECT seq_no,event_type,created_at,payload_json FROM task_events
         WHERE task_id=t.id ORDER BY seq_no DESC LIMIT 1) last ON true
       LEFT JOIN LATERAL (SELECT summary FROM deliveries WHERE task_id=t.id ORDER BY round DESC LIMIT 1) d ON true
       CROSS JOIN LATERAL (
         SELECT coalesce(bool_or(e.event_type IN ('dispatched','received','started','delivered')),false) AS dispatched,
           array_agg(DISTINCT e.actor_agent_id) FILTER(WHERE e.actor_agent_id IS NOT NULL) AS agent_ids,
           coalesce(bool_or(e.event_type='message'),false) AS has_messages,
           coalesce(bool_or(e.actor_user_id=$1 OR (e.event_type='message' AND e.payload_json->'mentions'
             @> jsonb_build_array(jsonb_build_object('owner',$1::uuid)))),false) AS involved,
           array_agg(DISTINCT e.actor_membership_id) FILTER(WHERE e.actor_membership_id IS NOT NULL) participant_ids,
           array_agg(DISTINCT e.actor_label) FILTER(WHERE e.actor_label IS NOT NULL) participants,
           min(e.seq_no) FILTER (WHERE e.seq_no>coalesce((pm.thread_reads->>t.id::text)::int,0)
             AND (e.actor_user_id IS DISTINCT FROM $1 OR e.actor_agent_id IS NOT NULL)) AS first_unread_seq
         FROM task_events e WHERE e.task_id=t.id
       ) history
       WHERE pm.user_id=$1 AND ($2::uuid IS NULL OR t.project_id=$2) ORDER BY updated_at DESC, t.id`,
    [actor.user, project],
  )
  return rows
}

export async function appendMessage(
  db: Db,
  actor: Actor,
  project: string,
  taskId: string,
  input: unknown,
  c?: Context,
) {
  const t = await locked(db, project, taskId)
  const raw = z.object({ message: z.string() }).passthrough().parse(input)
  const body = await resolve(
    db,
    project,
    t.id,
    message.parse({ ...raw, message: fileBody(raw.message, input) }),
    actor,
    c,
  )
  if (body.reply_to)
    check(
      (await db.query('SELECT 1 FROM task_events WHERE task_id=$1 AND id=$2', [t.id, body.reply_to]))
        .rowCount,
      'not_found',
    )
  // Discussion is independent of dispatch, acceptance and execution leases.
  const eventId = await emit(db, actor, t, 'message', body)
  if (input && typeof input === 'object' && 'ask' in input) {
    await queueDiscussion(c, db, project, actor, input, 'task', eventId)
  }
  await linkDiscussionFiles(db, project, actor, 'event', eventId, input)
  return eventId
}

export function sessionRoutes(app: FastifyInstance, c: Context, files: Files) {
  app.get('/api/v1/me/threads', (req) =>
    taskThreads(c, req.actor, z.object({ project_id: id.optional() }).parse(req.query).project_id),
  )
  app.get(P + '/members/:id/shared-files', async (req) => {
    const p = projectId(req)
    const membership = id.parse(params(req).id)
    await currentMember(c.pool, req.actor, p)
    return (
      await c.pool.query(
        `SELECT f.id,'space' AS source_type,f.space_id source_ref,f.space_id binding_id,f.file_path,f.content_sha256
       FROM space_files f JOIN project_spaces s ON s.id=f.space_id AND s.project_id=f.project_id
       JOIN project_members m ON m.project_id=f.project_id AND m.membership_id=f.created_by
       JOIN project_members viewer ON viewer.project_id=f.project_id AND viewer.user_id=$3
       WHERE f.project_id=$1 AND f.withdrawn_at IS NULL AND f.created_by=$2 AND s.scope IN ('member','project')
       ORDER BY f.created_at DESC`,
        [p, membership, req.actor.user],
      )
    ).rows
  })

  app.post(P + '/discussion-answers/:answerId/steer', async (req) => {
    const p = projectId(req)
    const run = id.parse(params(req).answerId)
    const { turn_key, instruction } = z.strictObject({ turn_key: id, instruction: text.max(12000) }).parse(req.body)
    return command(c, requestCommand(req, p), async (db) => {
      const m = await currentMember(db, req.actor, p)
      check(!req.actor.agent && !req.actor.device, 'forbidden')
      const source = (await db.query(
        `SELECT CASE WHEN x.origin<>'chat' THEN 'discussion.changed'
          WHEN r.id IS NOT NULL THEN 'room.changed' ELSE 'private.changed' END event
          FROM answer_runs x LEFT JOIN project_rooms r ON r.id=x.room_id AND r.project_id=x.project_id
          WHERE x.id=$1 AND x.project_id=$2 AND x.requester_membership_id=$3`,
        [run,p,m.membership_id])).rows[0]
      check(source,'not_found')
      const receipt = await requestGuidance(c, db, 'answer', p, run, m.membership_id, turn_key, instruction)
      await db.query('INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,$2,$3)',
        [p, source.event, req.actor.user])
      return receipt
    })
  })
  app.post(P + '/discussion-answers/:answerId/guide', async (req) => {
    const p = projectId(req)
    const run = id.parse(params(req).answerId)
    const { instruction } = z.strictObject({ instruction: text.max(12000) }).parse(req.body)
    return command(c, requestCommand(req, p), async (db) => {
      check(!c.recovery, 'unavailable')
      const m = await currentMember(db, req.actor, p)
      check(!req.actor.agent && !req.actor.device, 'forbidden')
      const x = (await db.query(
        `SELECT * FROM answer_runs WHERE id=$1 AND project_id=$2 AND requester_membership_id=$3
           AND origin IN ('task','file') AND status IN ('queued','running') FOR UPDATE`,
        [run,p,m.membership_id])).rows[0]
      check(x, 'not_found')
      check(await canAnswerDiscussion(c, db, run), 'forbidden')
      // Keep the original text for source/revision checks. Only the new
      // question and a quote are sent. Never clone file or selection grants.
      const {rows:[replacement]} = await db.query(
        `INSERT INTO answer_runs(project_id,room_id,message_id,requester_membership_id,owner_membership_id,
           agent_id,device_id,auth_version,access_revision,origin,cutoff,question,context,author_label,quoted_id,
           turn,predecessor,correction)
         SELECT project_id,room_id,message_id,requester_membership_id,owner_membership_id,
           agent_id,device_id,auth_version,access_revision,origin,cutoff,question,$2,author_label,quoted_id,
           turn+1,id,$3 FROM answer_runs WHERE id=$1 RETURNING id`,
        [run,z.string().max(64000).parse(JSON.stringify({original_question:x.question})),instruction])
      await db.query(
        `UPDATE answer_runs SET status=CASE WHEN status='queued' AND offered_at IS NULL THEN 'stopped' ELSE 'stopping' END,
          question='',context='',stop_requested_at=clock_timestamp(),lease_expires_at=NULL WHERE id=$1`,[run])
      await db.query("INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'discussion.changed',$2)",
        [p,req.actor.user])
      return replacement
    })
  })
  app.post(P + '/discussion-answers/:answerId/cancel', async (req) => {
    const p = projectId(req)
    return command(c, requestCommand(req, p), async (db) => {
      const m = await currentMember(db, req.actor, p)
      check(!req.actor.agent && !req.actor.device, 'forbidden')
      const {
        rows: [run],
      } = await db.query(
        `UPDATE answer_runs SET status=CASE WHEN status='queued' AND offered_at IS NULL THEN 'stopped' ELSE 'stopping' END,
         question='',context='',stop_requested_at=clock_timestamp(),lease_expires_at=NULL
         WHERE project_id=$1 AND id=$2 AND requester_membership_id=$3 AND origin IN ('task','file')
         AND status IN ('queued','running') RETURNING id`,
        [p, id.parse(params(req).answerId), m.membership_id],
      )
      check(run, 'not_found')
      await db.query(
        "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'discussion.changed',$2)",
        [p, req.actor.user],
      )
      return run
    })
  })
  const base = P + '/tasks/:taskId/session'
  app.post(base + '/read', async (req) => {
    const p = projectId(req),
      tid = id.parse(params(req).taskId)
    const { seq, membership_id } = z
      .object({ seq: positive, membership_id: id.optional() })
      .parse(req.body)
    return tx(c.pool, async (db) => {
      const current = await currentMember(db, req.actor, p, true)
      check(!membership_id || membership_id === current.membership_id, 'not_found')
      const result = await db.query(
        `UPDATE project_members SET thread_reads=jsonb_set(thread_reads,ARRAY[$3::text],
          to_jsonb(greatest(coalesce((thread_reads->>$3::text)::int,0),$4::int)))
         WHERE project_id=$1 AND user_id=$2 AND EXISTS(
           SELECT 1 FROM task_events WHERE project_id=$1 AND task_id=$3::text::uuid AND seq_no=$4)`,
        [p, req.actor.user, tid, seq],
      )
      check(result.rowCount, 'not_found')
      return { ok: true }
    })
  })

  app.post(base + '/messages', async (req) => {
    const p = projectId(req),
      cmd = requestCommand(req, p)
    const bind = await prepareReferences(files, p, req.actor, cmd.body)
    return command(c, cmd, async (db) => {
      const eventId = await appendMessage(db, req.actor, p, params(req).taskId, cmd.body, c)
      await bind?.(db, 'event', eventId)
      return { ok: true }
    })
  })

  for (const method of ['PATCH', 'DELETE'] as const) {
    app.route({
      method,
      url: base + '/messages/:messageId',
      handler: async (req) => {
        const p = projectId(req),
          cmd = requestCommand(req, p)
        return command(c, cmd, async (db) => {
          const t = await locked(db, p, params(req).taskId)
          const event = id.parse(params(req).messageId)
          const old = (
            await db.query(
              `SELECT payload_json FROM task_events WHERE task_id=$1 AND id=$2 AND actor_user_id=$3
             AND actor_agent_id IS NULL AND event_type='message'
             AND actor_membership_id=(SELECT membership_id FROM project_members
               WHERE project_id=$4 AND user_id=$3) FOR UPDATE`,
              [t.id, event, req.actor.user, p],
            )
          ).rows[0]?.payload_json
          check(old && !old.deleted, 'not_found')
          check(cmd.version === (old.revision || 1), 'stale_version')
          const deleted = method === 'DELETE'
          const next = deleted
            ? { deleted: true }
            : {
                ...(await resolve(db, p, t.id, message.parse(cmd.body), req.actor, c)),
                reply_to: old.reply_to,
                edited: true,
              }
          await db.query('UPDATE task_events SET payload_json=$1 WHERE task_id=$2 AND id=$3', [
            { ...next, revision: cmd.version! + 1 },
            t.id,
            event,
          ])
          await emit(db, req.actor, t, deleted ? 'message_deleted' : 'message_edited', {
            message_id: event,
          })
          return { ok: true }
        })
      },
    })
  }
}
