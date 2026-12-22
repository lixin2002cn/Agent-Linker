import { z } from 'zod'
import { id, type FileRef } from '@linker/contracts'
import { ApiError, audit, check, currentMember, type Actor, type Context, type Db } from './db.ts'
import { authorized, sources } from './sources.ts'
import { emit, locked } from './tasks.ts'

// The ordinary mention list is notification-only. A question requires an
// explicit second list with positions in the saved, trimmed UTF-16 string.
const request = z.object({
  ask: z
    .array(
      z.strictObject({
        id,
        start: z.number().int().min(0),
        end: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(4)
    .optional(),
})

async function readable(
  c: Context,
  db: Db,
  p: string,
  user: string,
  ref: Pick<FileRef, 'source_type' | 'source_ref' | 'binding_id'>,
) {
  try {
    const source = authorized((await sources(c, db, p, { user })).index, ref)
    return source.scope !== 'private' && source.online
  } catch (e) {
    if (e instanceof ApiError) return false
    throw e
  }
}

export async function queueDiscussion(
  c: Context | undefined,
  db: Db,
  p: string,
  actor: Actor,
  input: unknown,
  origin: 'task' | 'file',
  messageId: string,
) {
  const { ask } = request.parse(input)
  if (!ask) return
  check(!actor.agent && c, 'forbidden')
  const from = await currentMember(db, actor, p)
  const file = origin === 'file'
  // Send only text from the question, its explicit parent, and the selected
  // quote. No path, repository, download URL or surrounding transcript.
  const q = (
    await db.query(
      file
        ? `SELECT f.*,coalesce(f.root_comment_id,f.id) thread,f.mentions_json tags,
      p.body previous,p.id quoted,root.anchor_json->>'quote' quote,f.version cutoff
     FROM file_comments f JOIN file_comments root ON root.project_id=f.project_id
       AND root.id=coalesce(f.root_comment_id,f.id) AND root.deleted_at IS NULL
     LEFT JOIN file_comments p ON p.project_id=f.project_id AND p.id=f.parent_comment_id AND p.deleted_at IS NULL
     WHERE f.id=$1 AND f.project_id=$2 AND f.author_membership_id=$3 AND f.author_agent_id IS NULL
       AND f.deleted_at IS NULL AND f.binding_id IS NOT NULL AND f.content_sha256 IS NOT NULL
       AND f.binding_id=root.binding_id AND f.content_sha256=root.content_sha256`
        : `SELECT e.payload_json->>'message' body,e.task_id thread,e.payload_json->'mentions' tags,
        coalesce(p.payload_json->>'message',p.payload_json->>'question',p.payload_json->>'answer',p.payload_json->>'comment') previous,
        p.id quoted,e.seq_no cutoff,d.round,d.summary
     FROM task_events e LEFT JOIN task_events p ON e.task_id=p.task_id AND p.id::text=e.payload_json->>'reply_to'
       AND p.event_type IN ('message','delivered','question','answered','rejected','approved')
      LEFT JOIN deliveries d ON d.task_id=e.task_id AND d.round::text=coalesce(e.payload_json->>'delivery_round',
        CASE WHEN p.event_type='delivered' THEN p.payload_json->>'round' END)
     WHERE e.id=$1 AND e.project_id=$2 AND e.actor_membership_id=$3 AND e.actor_agent_id IS NULL AND e.event_type='message'`,
      [messageId, p, from.membership_id],
    )
  ).rows[0]
  check(q?.body, 'conflict')
  const context = JSON.stringify({
    quote: q.quote ?? undefined,
    reply_to: q.previous ?? undefined,
    delivery: q.round ? { round: q.round, summary: q.summary } : undefined,
  })
  check(context.length <= 64000)
  const order = ask.slice().sort((a, b) => a.start - b.start)
  check(
    new Set(ask.map((x) => x.id)).size === ask.length &&
      order.every((v, i) => !i || order[i - 1].end <= v.start),
  )
  for (const tag of ask.sort((a, b) => a.id.localeCompare(b.id))) {
    const a = (
      await db.query(
        `SELECT a.name,a.device_id,a.owner_id,m.membership_id,pa.auth_version,
      a.name||' · @'||u.github_login AS label
      FROM agents a JOIN users u ON u.id=a.owner_id
      JOIN project_agents pa ON pa.project_id=$1 AND pa.agent_id=a.id AND pa.enabled
      JOIN project_members m ON m.project_id=$1 AND m.user_id=a.owner_id
      WHERE a.id=$2 AND a.mode='connector' AND a.device_id IS NOT NULL AND a.deleted_at IS NULL
        AND a.capabilities_json->>'answers'='true' AND a.capabilities_json->>'reliable_receipts'='true'
      FOR UPDATE OF a`,
        [p, tag.id],
      )
    ).rows[0]
    check(a, 'unavailable')
    check(
      q.tags.some(
        (m: { kind?: string; type?: string; id: string }) =>
          (m.kind ?? m.type) === 'agent' && m.id === tag.id,
      ) &&
        tag.end <= q.body.length &&
        q.body.slice(tag.start, tag.end) === '@' + a.name &&
        !/[\p{L}\p{N}_-]/u.test(q.body.charAt(tag.end)),
      'conflict',
    )
    if (file) check(await readable(c, db, p, a.owner_id, q), 'forbidden')
    await db.query(
      `INSERT INTO answer_runs(project_id,room_id,message_id,requester_membership_id,owner_membership_id,
      agent_id,device_id,auth_version,access_revision,origin,cutoff,question,context,author_label,quoted_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        p,
        q.thread,
        messageId,
        from.membership_id,
        a.membership_id,
        tag.id,
        a.device_id,
        a.auth_version,
        file ? q.binding_id : messageId,
        origin,
        q.cutoff,
        q.body,
        context === '{}' ? '' : context,
        a.label,
        q.quoted,
      ],
    )
  }
}

export async function canAnswerDiscussion(c: Context | undefined, db: Db, id: string) {
  if (!c) return false
  const q = (
    await db.query(
      `SELECT x.origin,x.project_id,a.owner_id,req.user_id,f.source_type,f.source_ref,f.file_path,f.binding_id
    FROM answer_runs x JOIN projects p ON p.id=x.project_id AND p.archived_at IS NULL
    JOIN agents a ON a.id=x.agent_id AND a.device_id=x.device_id AND a.deleted_at IS NULL
    JOIN project_members req ON req.project_id=p.id AND req.membership_id=x.requester_membership_id
    JOIN project_members own ON own.project_id=p.id AND own.membership_id=x.owner_membership_id AND own.user_id=a.owner_id
    JOIN project_agents g ON g.agent_id=x.agent_id AND g.project_id=p.id AND g.enabled AND g.auth_version=x.auth_version
    LEFT JOIN task_events e ON x.task_source=e.id AND e.task_id=x.room_id AND e.project_id=p.id
      AND e.event_type='message' AND e.payload_json->>'message'=x.question AND e.actor_membership_id=req.membership_id
    LEFT JOIN file_comments f ON x.file_source=f.id AND f.project_id=p.id AND f.deleted_at IS NULL
      AND f.author_membership_id=req.membership_id AND f.body=x.question AND f.binding_id=x.access_revision
      AND coalesce(f.root_comment_id,f.id)=x.room_id
    WHERE x.id=$1 AND x.status IN ('running','queued') AND x.stop_requested_at IS NULL
      AND (e.id IS NOT NULL OR f.id IS NOT NULL)`,
      [id],
    )
  ).rows[0]
  if (!q) return false
  return (
    q.origin === 'task' ||
    ((await readable(c, db, q.project_id, q.user_id, q)) &&
      (q.user_id === q.owner_id || (await readable(c, db, q.project_id, q.owner_id, q))))
  )
}

export async function replyDiscussion(
  db: Db,
  x: {
    id: string
    agent_id: string
    room_id: string
    message_id: string
    project_id: string
    origin: string
  },
  answer: string,
) {
  const p = x.project_id
  const a = (await db.query('SELECT owner_id,name FROM agents WHERE id=$1', [x.agent_id])).rows[0]
  const actor = { user: a.owner_id, agent: x.agent_id }
  if (x.origin === 'task') {
    const task = await locked(db, p, x.room_id)
    return emit(db, actor, task, 'message', {
      message: answer,
      reply_to: x.message_id,
      mentions: [],
      answer_id: x.id,
    })
  }
  const reply = (
    await db.query(
      `INSERT INTO file_comments(project_id,author_id,author_agent_id,author_agent_name,
    parent_comment_id,root_comment_id,source_type,source_ref,commit_sha,file_path,content_sha256,binding_id,body)
    SELECT project_id,$3,$4,$5,id,coalesce(root_comment_id,id),source_type,source_ref,commit_sha,file_path,
     content_sha256,binding_id,$6 FROM file_comments WHERE project_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING id`,
      [p, x.message_id, a.owner_id, x.agent_id, a.name, answer],
    )
  ).rows[0]
  check(reply, 'conflict')
  await db.query(
    'UPDATE file_comments SET resolved=false,version=version+1,updated_at=clock_timestamp() WHERE id=$1 AND resolved',
    [x.room_id],
  )
  await db.query(
    "INSERT INTO task_events(project_id,event_type,actor_user_id,actor_agent_id,payload_json) VALUES($1,'comment.created',$2,$3,$4)",
    [p, a.owner_id, x.agent_id, { comment_id: reply.id }],
  )
  await audit(db, actor, p, 'comment.created', 'file_comment', reply.id)
  return reply.id as string
}
