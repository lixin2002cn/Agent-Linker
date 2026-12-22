import { prepareReferences, type BindReferences } from './directory-references.ts'
import type { Files } from './sources.ts'
import {
  linkDiscussionFiles,
  fileBody,
  checkRetryFiles,
  retryMaterialField,
} from './discussion-materials.ts'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { id, positive, fingerprint, text, type ChatAttachment } from '@linker/contracts'
import { audit, command, check, currentMember, tx, type Actor, type Db, type Context } from './db.ts'
import { P, projectId, params, pairingFingerprintSQL, requestCommand } from './projects.ts'
import { chatFields, chatInput, changed } from './rooms.ts'
import { enqueuePrivateAnswer, registerPrivatePublisher } from './answers.ts'
import { guidanceFields } from './guidance.ts'
import { saveCopy } from './spaces.ts'
import { decisionRoutes } from './decisions.ts'

const root = P + '/private-threads'
const say = chatInput.pick({
  body: true,
  reply_to: true,
  directory_refs: true,
  upload_ids: true,
  model_uploads: true,
  model_pages: true,
  model_crops: true,
  model_recipients: true,
  model_bindings: true,
})
const send = say.extend({
  agent_id: id,
  membership_id: id,
  auth_version: positive.optional(),
  pairing_fingerprint: fingerprint.optional(),
})
const publish = z.strictObject({
  audience: z.literal('project'),
  destination_project_id: id,
  destination_membership_id: id,
  message_id: id,
  version: positive,
  excerpts: z
    .array(z.strictObject({ start: z.int().nonnegative(), end: positive }))
    .min(1)
    .max(64),
  files: z
    .array(z.strictObject({ id, content_sha256: fingerprint, name: z.string().min(1).max(240) }))
    .max(8)
    .default([]),
})

async function notify(db: Db, p: string, member: string) {
  const event = await db.query(
    `INSERT INTO task_events(project_id,actor_user_id,event_type)
    SELECT project_id,user_id,'private.changed' FROM project_members
    WHERE project_id=$1 AND membership_id=$2`,
    [p, member],
  )
  check(event.rowCount, 'not_found')
}

// All private queries go through the *current* join, including project owners
// and authenticated devices. A rejoin produces another, initially empty inbox.
async function mine(db: Db | Context['pool'], actor: Actor, p?: string, thread?: string) {
  check(!actor.agent && !actor.device, 'forbidden')
  return (
    await db.query(
      `SELECT h.id,h.project_id,h.agent_id,h.membership_id,h.agent_label,
      h.last_seq::float8 last_seq,h.read_seq::float8 read_seq,
      left(recent.body,160) preview,coalesce(recent.created_at,h.created_at) updated_at,
      EXISTS(SELECT FROM chat_messages x WHERE x.project_id=h.project_id AND x.room_id=h.id
        AND x.seq>h.read_seq AND x.author_agent_id IS NOT NULL AND x.deleted_at IS NULL) unread,
      EXISTS(SELECT FROM project_agents g JOIN agents a ON g.agent_id=a.id WHERE g.project_id=h.project_id
        AND g.agent_id=h.agent_id AND g.enabled AND g.auth_version=h.auth_version AND a.device_id=h.device_id
        AND a.owner_id=m.user_id AND a.deleted_at IS NULL AND a.mode='connector'
        AND a.capabilities_json->>'answers'='true') enabled
     FROM private_threads h JOIN project_members m USING(project_id,membership_id)
     LEFT JOIN LATERAL(SELECT body,created_at FROM chat_messages
       WHERE project_id=h.project_id AND room_id=h.id AND deleted_at IS NULL ORDER BY seq DESC LIMIT 1) recent ON true
     WHERE m.user_id=$1 AND ($2::uuid IS NULL OR h.project_id=$2) AND ($3::uuid IS NULL OR h.id=$3)
     ORDER BY updated_at DESC`,
      [actor.user, p, thread],
    )
  ).rows
}

async function access(db: Db, actor: Actor, p: string, thread: string) {
  const [h] = await mine(db, actor, p, id.parse(thread))
  check(h, 'not_found')
  return h
}

async function append(db: Db, p: string, thread: string, actor: Actor, input: z.infer<typeof say>, bind?: BindReferences) {
  const h = await access(db, actor, p, thread)
  check(h.enabled, 'forbidden')
  if (input.reply_to)
    check(
      (
        await db.query(
          'SELECT FROM chat_messages WHERE project_id=$1 AND room_id=$2 AND id=$3 AND deleted_at IS NULL',
          [p, thread, input.reply_to],
        )
      ).rowCount,
      'not_found',
    )
  const {
    rows: [m],
  } = await db.query(
    `WITH next AS (UPDATE private_threads SET last_seq=last_seq+1 WHERE id=$2 AND project_id=$1 RETURNING last_seq)
      INSERT INTO chat_messages(project_id,room_id,seq,author_membership_id,author_label,body,reply_to)
      SELECT $1,$2,last_seq,$3,u.display_name||' · @'||u.github_login,$4,$5 FROM next JOIN users u ON u.id=$6
      RETURNING id,seq::float8 seq,version`,
    [p, thread, h.membership_id, fileBody(input.body,input), input.reply_to, actor.user],
  )
  check(m, 'not_found')
  await enqueuePrivateAnswer(db, p, thread, m.id, h.agent_id, h.membership_id)
  await bind?.(db, 'chat', m.id, thread)
  await linkDiscussionFiles(db,p,actor,'chat',m.id,input)
  await notify(db, p, h.membership_id)
  return { thread_id: thread, ...m }
}

export async function publishPrivateAnswer(db: Db, id: string, answer: string) {
  // Recheck before updating the sequence. No reply from an expired grant
  // may join a new thread, even if device and Agent labels are identical.
  const {
    rows: [m],
  } = await db.query(
    `WITH next AS (
      UPDATE private_threads h SET last_seq=last_seq+1
      FROM answer_runs x JOIN project_agents g ON g.project_id=x.project_id AND g.agent_id=x.agent_id
        JOIN agents a ON a.id=x.agent_id AND a.device_id=x.device_id AND a.deleted_at IS NULL
        JOIN project_members m ON m.project_id=x.project_id AND m.membership_id=x.requester_membership_id AND m.user_id=a.owner_id
        JOIN chat_messages q ON q.id=x.message_id AND q.room_id=x.room_id AND q.deleted_at IS NULL
      WHERE x.id=$1 AND x.project_id=h.project_id AND h.id=x.room_id AND h.membership_id=x.requester_membership_id
        AND h.agent_id=x.agent_id AND h.device_id=x.device_id AND h.auth_version=x.auth_version
        AND x.access_revision=h.membership_id AND g.enabled AND g.auth_version=x.auth_version
        AND x.status='running' AND x.stop_requested_at IS NULL
      RETURNING h.*,x.message_id,x.author_label)
     INSERT INTO chat_messages(project_id,room_id,seq,author_membership_id,author_agent_id,author_label,body,reply_to)
     SELECT project_id,id,last_seq,membership_id,agent_id,author_label,$2,message_id FROM next
     RETURNING id,project_id,author_membership_id`,
    [id, answer],
  )
  check(m, 'forbidden')
  await notify(db, m.project_id, m.author_membership_id)
  return m.id as string
}

async function share(db: Db, actor: Actor, p: string, thread: string, b: z.infer<typeof publish>) {
  const h = await access(db, actor, p, thread)
  const dest = b.destination_project_id
  const m = await currentMember(db, actor, dest, true)
  check(m.membership_id === b.destination_membership_id, 'not_found')
  const {
    rows: [room],
  } = await db.query(
    `SELECT s.id,u.display_name||' · @'||u.github_login label FROM project_spaces s
     JOIN projects p ON p.id=s.project_id AND p.archived_at IS NULL
     JOIN users u ON u.id=$3 WHERE s.project_id=$1 AND s.scope='member' AND s.membership_id=$2`,
    [dest, m.membership_id, actor.user],
  )
  check(room, 'not_found')
  const {
    rows: [source],
  } = await db.query(
    'SELECT body FROM chat_messages WHERE project_id=$1 AND room_id=$2 AND id=$3 AND version=$4 AND deleted_at IS NULL',
    [p, thread, b.message_id, b.version],
  )
  check(source, 'conflict')
  let end = 0
  const selected = b.excerpts.map((part) => {
    check(part.start >= end && part.start < part.end && part.end <= source.body.length)
    end = part.end
    return source.body.slice(part.start, part.end)
  })
  const body = text.parse(selected.join('\n\n'))
  const attachments: ChatAttachment[] = []
  for (const file of b.files) {
    const {
      rows: [item],
    } = await db.query(
      `SELECT f.bytes FROM space_files f JOIN project_spaces s ON s.project_id=f.project_id AND s.id=f.space_id
        WHERE f.project_id=$1 AND f.withdrawn_at IS NULL AND f.id=$2 AND f.content_sha256=$3 AND s.membership_id=$4 AND s.scope='private'`,
      [p, file.id, file.content_sha256, h.membership_id],
    )
    check(item, 'not_found')
    check(!file.name.includes('/'))
    const copy = await saveCopy(db, dest, room.id, m.membership_id, file.name, item.bytes, false)
    check(!copy.conflict, 'conflict')
    check(copy.content_sha256 === file.content_sha256, 'file_changed')
    attachments.push({
      source_type: 'space',
      source_ref: room.id,
      binding_id: room.id,
      file_id: copy.id,
      size: copy.size,
      file_path: copy.file_path,
      content_sha256: copy.content_sha256,
    })
    await audit(db, actor, dest, 'space.copy', 'space_file', copy.id)
  }
  // No source thread ID, mentions, task permissions, or device handles cross
  // the project boundary. Published files belong to the destination project.
  const {
    rows: [msg],
  } = await db.query(
    `WITH next AS (UPDATE project_rooms SET last_seq=last_seq+1 WHERE project_id=$1 RETURNING id,last_seq)
     INSERT INTO chat_messages(project_id,room_id,seq,author_membership_id,author_label,body,attachments)
     SELECT $1,id,last_seq,$2,$3,$4,$5 FROM next RETURNING id,seq::float8 seq`,
    [dest, m.membership_id, room.label, body, JSON.stringify(attachments)],
  )
  check(msg, 'not_found')
  await changed(db, dest, actor)
  await audit(db, actor, dest, 'room.publish', 'chat_message', msg.id)
  return msg
}

export function privateRoutes(app: FastifyInstance, c: Context, files: Files) {
  registerPrivatePublisher(publishPrivateAnswer)
  decisionRoutes(app, c)
  app.get('/api/v1/me/private-threads', (req) =>
    mine(c.pool, req.actor, z.object({ project_id: id.optional() }).parse(req.query).project_id),
  )
  app.get(P + '/private-files', async (req) => {
    const p = projectId(req)
    check(!req.actor.agent && !req.actor.device, 'forbidden')
    await currentMember(c.pool, req.actor, p)
    return (
      await c.pool.query(
        `SELECT f.id,f.file_path,f.content_sha256,f.size FROM space_files f
       JOIN project_spaces s ON s.project_id=f.project_id AND s.id=f.space_id AND s.scope='private'
       JOIN project_members m ON m.project_id=s.project_id AND m.membership_id=s.membership_id
       WHERE f.withdrawn_at IS NULL AND m.user_id=$1 AND m.project_id=$2 ORDER BY f.created_at DESC`,
        [req.actor.user, p],
      )
    ).rows
  })
  app.get(root + '/:id', async (req) => {
    const p = projectId(req),
      thread = id.parse(params(req).id)
    return tx(c.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const h = await access(db, req.actor, p, thread)
      const { rows: messages } = await db.query(
        `SELECT ${chatFields} FROM chat_messages WHERE project_id=$1 AND room_id=$2 ORDER BY seq`,
        [p, thread],
      )
      const { rows: runs } = await db.query(
        `SELECT DISTINCT ON (x.message_id) x.id,x.message_id,x.agent_id,x.author_label,x.status,x.turn,true mine,${guidanceFields('answer', 'x')},
         ${retryMaterialField},EXISTS(SELECT FROM answer_runs newer WHERE newer.predecessor=x.id) superseded
         FROM answer_runs x JOIN chat_messages q ON q.id=x.message_id AND q.room_id=x.room_id AND q.deleted_at IS NULL
         WHERE x.project_id=$1 AND x.room_id=$2 AND x.requester_membership_id=$3 ORDER BY x.message_id,x.turn DESC`,
        [p, thread, h.membership_id],
      )
      return { ...h, messages, runs }
    })
  })
  app.post(root, async (req) => {
    const p = projectId(req),
      b = send.parse(req.body)
    const bind = await prepareReferences(files, p, req.actor, b)
    return command(c, requestCommand(req, p), async (db) => {
      const m = await currentMember(db, req.actor, p)
      check(m.membership_id === b.membership_id && !req.actor.agent && !req.actor.device, 'forbidden')
      const {
        rows: [h],
      } = await db.query(
        `INSERT INTO private_threads(project_id,membership_id,agent_id,device_id,auth_version,agent_label)
         SELECT $1,$2,a.id,a.device_id,pa.auth_version,a.name||' · @'||u.github_login
          FROM agents a JOIN project_agents pa ON pa.project_id=$1 AND pa.agent_id=a.id AND pa.enabled
          JOIN users u ON a.owner_id=u.id WHERE a.id=$3 AND a.owner_id=$4 AND a.deleted_at IS NULL
          AND a.device_id IS NOT NULL AND a.mode='connector' AND a.capabilities_json->>'answers'='true'
          AND ($5::bigint IS NULL OR pa.auth_version=$5)
          AND ($6::text IS NULL OR ${pairingFingerprintSQL}=$6)
          FOR UPDATE OF a
         RETURNING id`,
        [p, m.membership_id, b.agent_id, req.actor.user, b.auth_version, b.pairing_fingerprint],
      )
      check(h, 'forbidden')
      return append(db, p, h.id, req.actor, b, bind)
    })
  })
  app.post(root + '/:id/messages', async (req) => {
    const p = projectId(req)
    const b = say.parse(req.body)
    const bind = await prepareReferences(files, p, req.actor, b)
    return command(c, requestCommand(req, p), (db) =>
      append(db, p, id.parse(params(req).id), req.actor, b, bind),
    )
  })
  app.post(root + '/:id/read', async (req) => {
    const p = projectId(req)
    const b = z.strictObject({ seq: positive, membership_id: id }).parse(req.body)
    return tx(c.pool, async (db) => {
      const h = await access(db, req.actor, p, params(req).id)
      check(h.membership_id === b.membership_id && b.seq <= h.last_seq, 'not_found')
      await db.query('UPDATE private_threads SET read_seq=greatest(read_seq,$2) WHERE id=$1', [
        h.id,
        b.seq,
      ])
      return { ok: true }
    })
  })
  app.post(root + '/:id/publish', async (req) => {
    const p = projectId(req),
      b = publish.parse(req.body)
    return command(c, requestCommand(req, p), (db) =>
      share(db, req.actor, p, id.parse(params(req).id), b),
    )
  })
  for (const method of ['PATCH', 'DELETE'] as const)
    app.route({
      method,
      url: root + '/:id/messages/:message',
      handler: async (req) => {
        const p = projectId(req),
          cmd = requestCommand(req, p)
        const body = method === 'PATCH' ? z.strictObject({ body: text }).parse(req.body).body : null
        return command(c, cmd, async (db) => {
          const h = await access(db, req.actor, p, params(req).id)
          const {
            rows: [row],
          } = await db.query(
            `UPDATE chat_messages SET body=$4,version=version+1,edited_at=clock_timestamp(),
             deleted_at=CASE WHEN $4::text IS NULL THEN clock_timestamp() END
            WHERE project_id=$1 AND room_id=$2 AND id=$3 AND deleted_at IS NULL AND version=$5
             AND (author_agent_id IS NULL OR $4::text IS NULL) AND author_membership_id=$6
            RETURNING id,version`,
            [p, h.id, id.parse(params(req).message), body, cmd.version, h.membership_id],
          )
          check(row, 'conflict')
          await notify(db, p, h.membership_id)
          return row
        })
      },
    })
  app.post(root + '/:id/answers/:run/:action', async (req) => {
    const p = projectId(req),
      action = z.enum(['cancel', 'retry', 'guide']).parse(params(req).action)
    return command(c, requestCommand(req, p), async (db) => {
      const h = await access(db, req.actor, p, params(req).id)
      const {
        rows: [x],
      } = await db.query(
        `SELECT x.* FROM answer_runs x JOIN chat_messages m ON m.id=x.message_id AND m.room_id=x.room_id
          WHERE x.project_id=$1 AND x.room_id=$2 AND x.id=$3 AND x.requester_membership_id=$4
          AND m.deleted_at IS NULL AND m.version=1 AND NOT EXISTS(SELECT FROM answer_runs newer
            WHERE newer.predecessor=x.id OR (newer.message_id=x.message_id AND newer.turn>x.turn)) FOR UPDATE OF x`,
        [p, h.id, id.parse(params(req).run), h.membership_id],
      )
      check(x, 'not_found')
      if (action === 'retry') {
        await checkRetryFiles(db,x.id)
        check(h.enabled && ['failed', 'stopped'].includes(x.status), 'conflict')
        await enqueuePrivateAnswer(db, p, h.id, x.message_id, h.agent_id, h.membership_id, x.turn + 1)
      } else {
        check(['queued', 'running'].includes(x.status), 'conflict')
        await db.query(
          `UPDATE answer_runs SET stop_requested_at=clock_timestamp(),question='',context='',
          status=CASE WHEN status='queued' AND offered_at IS NULL THEN 'stopped' ELSE 'stopping' END WHERE id=$1`,
          [x.id],
        )
        if (action === 'guide') {
          check(!c.recovery, 'unavailable')
          const { instruction } = z.strictObject({ instruction: text.max(12000) }).parse(req.body)
          const next = await append(db, p, h.id, req.actor, say.parse({body:instruction,reply_to:x.message_id}))
          await db.query('UPDATE answer_runs SET predecessor=$1 WHERE message_id=$2',[x.id,next.id])
          return next
        }
      }
      await notify(db, p, h.membership_id)
      return { id: x.id, action }
    })
  })
}
