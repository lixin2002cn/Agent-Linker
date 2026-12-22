import {
  linkDiscussionFiles,
  uploadFields,
  fileBody,
  checkRetryFiles,
  retryMaterialField,
} from './discussion-materials.ts'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { createTask } from './tasks.ts'
import { consentField, prepareTransfer, saveTransfer } from './task-materials.ts'
import {
  id,
  text,
  taskInput,
  type RoomAgent,
  type ChatMessage,
  type RoomSummary,
} from '@linker/contracts'
import { audit, command, check, currentMember, tx, type Actor, type Db, type Context } from './db.ts'
import { P, projectId, params, requestCommand } from './projects.ts'
import { enqueueGroupAnswers } from './answers.ts'
import { guidanceFields } from './guidance.ts'
import {
  attachment,
  attachmentRoutes,
  resolveAttachments,
  filterAttachments,
  verifyExternal,
} from './attachments.ts'
import type { Files } from './sources.ts'

const root = P + '/room'
const counter = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const chatInput = z.strictObject({
  membership_id: id.optional(),
  body: z.string().max(16000),
  ...uploadFields,
  reply_to: id.nullish(),
  mentions: z
    .array(z.strictObject({ type: z.enum(['agent', 'member']), id, start: counter, end: counter }))
    .max(32)
    .default([]),
  targets: z.array(id).max(4).default([]),
  attachments: z.array(attachment).max(8).default([]),
})
export const chatFields = `id,seq::float8 seq,author_membership_id,author_agent_id,author_label,created_at,
  edited_at,deleted_at,version,body,reply_to,mentions,attachments,linked_task_id`
export async function changed(db: Db, p: string, actor?: Actor) {
  await db.query(
    "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'room.changed',$2)",
    [p, actor?.user],
  )
}
async function access(db: Db, actor: Actor, p: string) {
  const m = await currentMember(db, actor, p)
  const {
    rows: [room],
  } = await db.query(
    `SELECT r.id,r.last_seq::float8 last_seq,w.room_start::float8 start,w.room_read::float8 read_seq,w.room_muted muted,
       (SELECT max(mw.room_start)::float8 FROM member_workspaces mw JOIN project_members pm USING(project_id,membership_id)
          WHERE mw.project_id=w.project_id) AS audience_start,
       u.display_name||' · @'||u.github_login AS label
     FROM project_rooms r JOIN member_workspaces w USING(project_id)
     JOIN users u ON u.id=$3 WHERE r.project_id=$1 AND w.membership_id=$2 AND w.room_start IS NOT NULL`,
    [p, m.membership_id, actor.user],
  )
  check(room, 'not_found')
  return { ...m, ...room } as typeof m & {
    id: string
    last_seq: number
    start: number
    audience_start: number
    read_seq: number
    muted: boolean
    label: string
  }
}
async function agents(db: Db, p: string, actor: Actor) {
  const { rows } = await db.query<RoomAgent>(
    `SELECT a.id,a.name,a.kind,u.github_login,a.owner_id=$2 mine,a.status='online' online,
      a.device_id IS NOT NULL AS paired,a.accepting_tasks,
    upper(left(md5(a.device_id::text||pa.project_id::text),8)) device_hint,
      coalesce(a.capabilities_json->>'answers'='true',false) capable,
      g.revision IS NOT NULL granted,g.joined_after IS NOT NULL joined,g.revision,
      CASE WHEN g.joined_after IS NOT NULL
        THEN greatest(g.granted_after,g.joined_after)::float8 END AS reply_after
     FROM project_agents pa JOIN agents a ON pa.agent_id=a.id JOIN users u ON a.owner_id=u.id
     JOIN project_members m ON m.user_id=a.owner_id AND m.project_id=pa.project_id
     LEFT JOIN room_agents g ON g.project_id=pa.project_id AND g.agent_id=a.id
       AND g.auth_version=pa.auth_version AND g.membership_id=m.membership_id AND g.device_id=a.device_id
     WHERE pa.project_id=$1 AND pa.enabled AND a.deleted_at IS NULL
     ORDER BY g.joined_after NULLS LAST,a.name,a.id`,
    [p, actor.user],
  )
  return rows
}
async function summaries(c: Context, actor: Actor, project?: string) {
  const { rows } = await c.pool.query<RoomSummary>(
    `SELECT r.id,r.project_id,w.membership_id,r.last_seq::float8 last_seq,w.room_read::float8 read_seq,
       w.room_muted muted,left(last.body,180) last_body,last.created_at updated_at,
       (SELECT count(*)::int FROM chat_messages msg WHERE msg.project_id=r.project_id AND msg.room_id=r.id
        AND msg.seq>w.room_read AND msg.deleted_at IS NULL AND
        (msg.author_membership_id<>m.membership_id OR msg.author_agent_id IS NOT NULL)) unread,
       coalesce((SELECT jsonb_agg(to_jsonb(a)) FROM (
         SELECT author_membership_id membership_id,max(seq) seq,array_agg(DISTINCT author_label) labels,
           coalesce(array_agg(DISTINCT author_agent_id) FILTER (WHERE author_agent_id IS NOT NULL),'{}') agent_ids
         FROM chat_messages msg
         WHERE msg.project_id=r.project_id AND msg.room_id=r.id AND msg.seq>w.room_start
           AND msg.deleted_at IS NULL GROUP BY author_membership_id) a),'[]') authors
     FROM project_members m JOIN member_workspaces w USING (project_id,membership_id)
     JOIN project_rooms r USING (project_id)
     LEFT JOIN LATERAL(SELECT body,created_at FROM chat_messages msg
        WHERE msg.project_id=r.project_id AND msg.room_id=r.id AND msg.seq>w.room_start AND msg.deleted_at IS NULL
        ORDER BY msg.seq DESC LIMIT 1) last ON true
     WHERE m.user_id=$1 AND ($2::uuid IS NULL OR m.project_id=$2) AND w.room_start IS NOT NULL
     ORDER BY last.created_at DESC NULLS LAST,r.project_id`,
    [actor.user, project],
  )
  return rows
}
export function roomRoutes(app: FastifyInstance, c: Context, files: Files) {
  attachmentRoutes(app, files)
  app.get(root + '/attachments', async (req) => {
    const p = projectId(req)
    const { membership_id } = await currentMember(c.pool, req.actor, p)
    const { q } = z.strictObject({ q: z.string().max(128).default('') }).parse(req.query)
    return (
      await c.pool.query(
        `SELECT f.id file_id,'space' source_type,f.space_id source_ref,f.space_id binding_id,f.file_path,f.content_sha256,f.size,
          CASE WHEN s.scope='project' THEN '项目共享' ELSE '@'||h.github_login END label
        FROM space_files f JOIN project_spaces s ON s.id=f.space_id AND s.project_id=f.project_id
        JOIN project_members m ON m.project_id=f.project_id AND m.membership_id=$2
        LEFT JOIN project_memberships h ON h.id=s.membership_id
        WHERE f.project_id=$1 AND f.withdrawn_at IS NULL AND s.scope IN ('project','member') AND strpos(lower(f.file_path),lower($3))>0
        ORDER BY f.created_at DESC,f.id LIMIT 50`,
        [p, membership_id, q],
      )
    ).rows
  })
  app.get('/api/v1/me/rooms', async (req) =>
    summaries(c, req.actor, z.object({ project_id: id.optional() }).parse(req.query).project_id),
  )
  app.get(root, async (req) => {
    const p = projectId(req)
    const q = z
      .strictObject({
        around: counter.optional(),
        before: counter.optional(),
        after: counter.optional(),
      })
      .parse(req.query)
    check(Object.keys(q).length <= 1)
    return tx(c.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const r = await access(db, req.actor, p)
      if (q.around !== undefined) check(q.around > r.start && q.around <= r.last_seq, 'not_found')
      const start = Math.max(
        r.start,
        q.after ??
          (q.before !== undefined
            ? q.before - 61
            : q.around !== undefined
              ? q.around - 30
              : Math.min(r.read_seq, r.last_seq - 60)),
      )
      const { rows: messages } = await db.query<ChatMessage>(
        `SELECT ${chatFields} FROM chat_messages WHERE project_id=$1 AND room_id=$2 AND seq>$3
          AND ($4::bigint IS NULL OR seq<$4) ORDER BY seq LIMIT 60`,
        [p, r.id, start, q.before],
      )
      const spaceLabels = await filterAttachments(db, p, messages)
      // A quote can be visible outside this page. Never resolve across room or membership boundaries.
      const quoted = messages.flatMap((m) => (m.reply_to && !m.deleted_at ? [m.reply_to] : []))
      const originals = new Map<string, { seq: number; deleted_at: string | null }>()
      if (quoted.length) {
        const { rows } = await db.query(
          `SELECT id,seq::float8 seq,deleted_at FROM chat_messages
           WHERE project_id=$1 AND room_id=$2 AND seq>$3 AND id=ANY($4::uuid[])`,
          [p, r.id, r.start, quoted],
        )
        for (const row of rows) originals.set(row.id, row)
      }
      for (const m of messages) {
        m.can_reply = !m.deleted_at && m.seq > r.audience_start
        if (!m.reply_to || m.deleted_at) continue
        const parent = originals.get(m.reply_to)
        if (!parent) {
          m.quote = { state: 'unavailable' }
          m.reply_to = null
        } else m.quote = parent.deleted_at ? { state: 'deleted' } : { state: 'visible', seq: parent.seq }
      }
      return {
        id: r.id,
        audience_start: r.audience_start,
        space_labels: spaceLabels,
        membership_id: r.membership_id,
        last_seq: r.last_seq,
        read_seq: r.read_seq,
        muted: r.muted,
        messages,
        runs: (
          await db.query(
            `SELECT id,message_id,agent_id,author_label,status,turn,${guidanceFields('answer', 'x')},
          ${retryMaterialField},requester_membership_id=$4 mine, EXISTS(SELECT FROM answer_runs newer WHERE newer.predecessor=x.id) superseded FROM answer_runs x
          WHERE project_id=$1 AND room_id=$2 AND message_id=ANY($3::uuid[])
            AND EXISTS (SELECT FROM chat_messages m WHERE m.id=x.message_id AND m.deleted_at IS NULL)
            AND NOT EXISTS (SELECT FROM answer_runs y WHERE y.message_id=x.message_id AND y.agent_id=x.agent_id AND y.turn>x.turn)
            ORDER BY created_at`,
            [p, r.id, messages.map((m) => m.id), r.membership_id],
          )
        ).rows,
        before: (messages[0]?.seq ?? r.start + 1) > r.start + 1,
        after: (messages.at(-1)?.seq ?? start) < r.last_seq,
        agents: await agents(db, p, req.actor),
      }
    })
  })
  app.post(root + '/read', async (req) => {
    const p = projectId(req)
    const b = z
      .strictObject({ membership_id: id, through: counter.optional(), muted: z.boolean().optional() })
      .parse(req.body)
    return tx(c.pool, async (db) => {
      const r = await access(db, req.actor, p)
      check(b.membership_id === r.membership_id, 'forbidden')
      check(b.through === undefined || (b.through >= r.start && b.through <= r.last_seq))
      const {
        rows: [result],
      } = await db.query(
        `UPDATE member_workspaces w SET room_read=greatest(room_read,$2),room_muted=coalesce($3,room_muted)
         FROM project_members m WHERE w.membership_id=$1 AND m.membership_id=w.membership_id
         RETURNING room_read::float8 read_seq,room_muted muted`,
        [r.membership_id, b.through, b.muted],
      )
      check(result, 'forbidden')
      return result
    })
  })
  app.post(root + '/agents/:id', async (req) => {
    const p = projectId(req),
      aid = id.parse(params(req).id)
    const { action, revision } = z
      .strictObject({ action: z.enum(['allow', 'revoke', 'add', 'remove']), revision: id.nullable() })
      .parse(req.body)
    return command(c, requestCommand(req, p), async (db) => {
      const r = await access(db, req.actor, p)
      const {
        rows: [a],
      } = await db.query(
        `SELECT a.owner_id,a.device_id,a.mode,a.capabilities_json,pa.auth_version,m.membership_id
         FROM agents a JOIN project_agents pa ON a.id=pa.agent_id JOIN project_members m ON m.project_id=pa.project_id AND m.user_id=a.owner_id
         WHERE a.id=$1 AND pa.project_id=$2 AND pa.enabled AND a.deleted_at IS NULL FOR UPDATE OF a`,
        [aid, p],
      )
      check(a, 'not_found')
      const g = (await agents(db, p, req.actor)).find((x) => x.id === aid)
      check(g && g.revision === revision, 'conflict')
      if (action === 'allow' || action === 'revoke') check(g.mine, 'forbidden')
      if (action === 'remove') check(g.mine || r.role !== 'member', 'forbidden')
      if (action === 'allow') {
        check(!g.granted && g.paired && a.mode === 'connector', 'conflict')
        await db.query(
          `INSERT INTO room_agents(project_id,agent_id,membership_id,device_id,auth_version,granted_after)
            VALUES($1,$2,$3,$4,$5,$6)`,
          [p, aid, a.membership_id, a.device_id, a.auth_version, r.last_seq],
        )
      } else if (action === 'revoke') {
        check(g.granted, 'conflict')
        await db.query('DELETE FROM room_agents WHERE project_id=$1 AND agent_id=$2', [p, aid])
      } else {
        check(g.granted && g.joined === (action === 'remove'), 'conflict')
        if (action === 'add') check(g.capable, 'unavailable')
        await db.query(
          'UPDATE room_agents SET joined_after=$3,revision=gen_random_uuid() WHERE project_id=$1 AND agent_id=$2',
          [p, aid, action === 'add' ? r.last_seq : null],
        )
      }
      await audit(db, req.actor, p, 'room.' + action, 'agent', aid)
      await changed(db, p, req.actor)
      return { id: aid, action }
    })
  })
  app.post(root + '/messages', async (req) => {
    const p = projectId(req),
      b = chatInput.parse(req.body)
    if (b.directory_refs.length) {
      check(!req.actor.agent && !req.actor.device && !req.actor.mcp, 'forbidden')
      b.attachments.push(...b.directory_refs.map((ref) => ({ ...ref })))
    }
    check(b.attachments.length + b.upload_ids.length <= 8)
    b.body=fileBody(b.body,b)
    // A delayed POST must not publish under a later membership. An unversioned
    // legacy request can only be attributed while there has been a single stay.
    const sender = b.membership_id ?? (await currentMember(c.pool, req.actor, p)).membership_id
    if (!b.membership_id) {
      const prior = await c.pool.query(
        'SELECT FROM project_memberships WHERE project_id=$1 AND user_id=$2 AND left_at IS NOT NULL LIMIT 1',
        [p, req.actor.user],
      )
      check(!prior.rowCount, 'conflict')
    }
    if (b.membership_id && b.attachments.length)
      check((await currentMember(c.pool, req.actor, p)).membership_id === sender, 'forbidden')
    await verifyExternal(files, p, req.actor, b.attachments)
    return command(c, requestCommand(req, p), async (db) => {
      const r = await access(db, req.actor, p)
      check(r.membership_id === sender, 'forbidden')
      if (b.reply_to)
        check(
          (
            await db.query(
              'SELECT 1 FROM chat_messages WHERE project_id=$1 AND room_id=$2 AND id=$3 AND seq>$4 AND deleted_at IS NULL',
              [p, r.id, b.reply_to, r.audience_start],
            )
          ).rowCount,
          'not_found',
        )
      const members = (
        await db.query(
          `SELECT m.membership_id id,u.github_login name FROM project_members m JOIN users u ON u.id=m.user_id WHERE m.project_id=$1`,
          [p],
        )
      ).rows
      const list = await agents(db, p, req.actor)
      let last = 0
      for (const tag of b.mentions) {
        const who =
          tag.type === 'agent'
            ? list.find((x) => x.id === tag.id && x.joined)
            : members.find((x) => x.id === tag.id)
        check(
          who &&
            tag.start >= last &&
            tag.end <= b.body.length &&
            b.body.slice(tag.start, tag.end) === '@' + who.name &&
            !/[\p{L}\p{N}_-]/u.test(b.body.charAt(tag.end)),
        )
        last = tag.end
      }
      await resolveAttachments(
        db,
        files,
        p,
        b.attachments,
        b.mentions.filter((m) => m.type === 'agent').map((m) => m.id),
      )
      const {
        rows: [msg],
      } = await db.query(
        `WITH next AS (UPDATE project_rooms SET last_seq=last_seq+1 WHERE project_id=$1 RETURNING last_seq)
         INSERT INTO chat_messages(project_id,room_id,seq,author_membership_id,author_label,body,reply_to,mentions,attachments)
         SELECT $1,$2,last_seq,$3,$4,$5,$6,$7,$8 FROM next RETURNING id,seq::float8 seq,version`,
        [
          p,
          r.id,
          r.membership_id,
          r.label,
          b.body,
          b.reply_to,
          JSON.stringify(b.mentions),
          JSON.stringify(b.attachments),
        ],
      )
      await enqueueGroupAnswers(db, p, r.id, msg.id, b.targets, r.membership_id)
      await linkDiscussionFiles(db,p,req.actor,'chat',msg.id,b)
      await changed(db, p, req.actor)
      return msg
    })
  })
  app.post(root + '/messages/:id/to-task', async (req) => {
    const p = projectId(req),
      cmd = requestCommand(req, p),
      source = id.parse(params(req).id)
    const grant = await prepareTransfer(files, p, req.actor, 'chat', source, cmd.body)
    return command(c, cmd, async (db, role) => {
      const r = await access(db, req.actor, p)
      const found = (
        await db.query(
          'SELECT version,linked_task_id FROM chat_messages WHERE id=$1 AND project_id=$2 AND room_id=$3 AND seq>$4 AND deleted_at IS NULL FOR UPDATE',
          [source, p, r.id, r.start],
        )
      ).rows[0]
      check(found, 'not_found')
      check(found.version === cmd.version && !found.linked_task_id, 'conflict')
      const b = taskInput
        .pick({
          title: true,
          goal: true,
          assignee_agent_id: true,
          assignee_user_id: true,
          dispatch: true,
        })
        .extend(consentField)
        .strict()
        .parse(cmd.body)
      // A task may outlive the original membership. Never mirror the transcript,
      // attachments or quote automatically into its wider project scope.
      const task = await createTask(db, req.actor, p, role, b)
      await db.query('UPDATE chat_messages SET linked_task_id=$1,task_source_version=version WHERE id=$2', [task.id, source])
      await saveTransfer(c, db, req.actor, task, grant)
      await changed(db, p, req.actor)
      return task
    })
  })
  app.post(root + '/answers/:id/:action', async (req) => {
    const p = projectId(req)
    const action = z.enum(['cancel', 'retry', 'guide']).parse(params(req).action)
    return command(c, requestCommand(req, p), async (db) => {
      const r = await access(db, req.actor, p)
      const {
        rows: [x],
      } = await db.query(
        `SELECT x.* FROM answer_runs x JOIN chat_messages m ON m.id=x.message_id
        WHERE x.project_id=$1 AND x.room_id=$2 AND x.id=$3 AND x.requester_membership_id=$4
        AND m.deleted_at IS NULL AND m.seq>$5 AND m.version=1 FOR UPDATE OF x`,
        [p, r.id, id.parse(params(req).id), r.membership_id, r.start],
      )
      check(x, 'not_found')
      if (action === 'retry') {
        await checkRetryFiles(db,x.id)
        check(
          ['failed', 'stopped'].includes(x.status) &&
            !(
              await db.query(
                'SELECT FROM answer_runs WHERE predecessor=$1 OR (message_id=$2 AND agent_id=$3 AND turn>$4)',
                [x.id, x.message_id, x.agent_id, x.turn],
              )
            ).rowCount,
          'conflict',
        )
        await enqueueGroupAnswers(db, p, r.id, x.message_id, [x.agent_id], r.membership_id, x.turn + 1)
      } else {
        check(['running', 'queued'].includes(x.status), 'conflict')
        await db.query(
          `UPDATE answer_runs SET stop_requested_at=clock_timestamp(),question='',context='',
          status=CASE WHEN status='queued' AND offered_at IS NULL THEN 'stopped' ELSE 'stopping' END WHERE id=$1`,
          [x.id],
        )
        if (action === 'guide') {
          const { instruction } = z.strictObject({ instruction: text.max(12000) }).parse(req.body)
          const agent = (await agents(db, p, req.actor)).find((a) => a.id === x.agent_id && a.joined)
          check(agent, 'conflict')
          const label = '@' + agent.name
          const {
            rows: [replacement],
          } = await db.query(
            `WITH next AS (UPDATE project_rooms SET last_seq=last_seq+1 WHERE project_id=$1 AND id=$2 RETURNING last_seq)
            INSERT INTO chat_messages(project_id,room_id,seq,author_membership_id,author_label,body,reply_to,mentions)
            SELECT $1,$2,last_seq,$3,$4,$5,$6,$7 FROM next RETURNING id,seq::float8 seq`,
            [
              p,
              r.id,
              r.membership_id,
              r.label,
              label + ' 更正要求，以此为准。\n' + instruction,
              x.message_id,
              JSON.stringify([{ type: 'agent', id: agent.id, start: 0, end: label.length }]),
            ],
          )
          await enqueueGroupAnswers(db, p, r.id, replacement.id, [agent.id], r.membership_id)
          await db.query('UPDATE answer_runs SET predecessor=$1 WHERE message_id=$2', [
            x.id,
            replacement.id,
          ])
          await changed(db, p, req.actor)
          return { ...replacement, action }
        }
      }
      await changed(db, p, req.actor)
      return { id: x.id, action }
    })
  })
  for (const method of ['PATCH', 'DELETE'] as const)
    app.route({
      method,
      url: root + '/messages/:id',
      handler: async (req) => {
        const p = projectId(req),
          cmd = requestCommand(req, p)
        const body = method === 'PATCH' ? z.strictObject({ body: text }).parse(req.body).body : null
        return command(c, cmd, async (db) => {
          const r = await access(db, req.actor, p)
          const {
            rows: [row],
          } = await db.query(
            `UPDATE chat_messages SET body=$5,version=version+1,mentions='[]',
             attachments=CASE WHEN $5::text IS NULL THEN '[]' ELSE attachments END,
             edited_at=clock_timestamp(),deleted_at=CASE WHEN $5 IS NULL THEN clock_timestamp() END
           WHERE project_id=$1 AND room_id=$2 AND id=$3 AND author_membership_id=$4 AND author_agent_id IS NULL
             AND version=$6 AND deleted_at IS NULL AND seq>$7 RETURNING id,version`,
            [p, r.id, id.parse(params(req).id), r.membership_id, body, cmd.version, r.start],
          )
          check(row, 'conflict')
          await changed(db, p, req.actor)
          return row
        })
      },
    })
}
