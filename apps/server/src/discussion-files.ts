import { directoryIdentity } from './directory-references.ts'
import { attachmentPolicy } from './attachment-policy.ts'
import { renderOutputs } from './answer-outputs.ts'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { id, mediaLimit, type AnswerFile, type FileRef, type Rect } from '@linker/contracts'
import { safePath, windowsSegment } from '@linker/contracts/disk'
import {
  ApiError,
  audit,
  check,
  command,
  currentMember,
  hash,
  type Actor,
  type Context,
  type Db,
} from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { evictUpload, previewUpload } from './preview.ts'
import { authorized, queryRef, sources, type Files } from './sources.ts'
import { saveCopy } from './spaces.ts'
import { capacity } from './project-storage.ts'

type Query = Db | Context['pool']
const parentType = z.enum(['chat', 'comment', 'event'])
type ParentType = z.infer<typeof parentType>
type Parent = {
  parent_id: string
  author: string
  agent: string | null
  thread: string
  reply_to: string | null
  private_chat: boolean
  legacy_count: number
  allow_download: boolean
  source: FileRef | null
}
type FileData = { id: string; name: string; size: number; content_sha256: string }
type Bound = Parent &
  FileData & {
    selection_only: boolean
    removable: boolean
    inputs: { label: string; kind: string; page: number | null; crop?: Rect }[] | null
    bytes?: Buffer
  }
type Upload = { name: string; bytes: Buffer }
const uuid = id.toLowerCase()
const filename = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (name) =>
      name === name.trim() &&
      Buffer.byteLength(name) <= 240 &&
      safePath(name) &&
      !/\.(?:exe|dll|cmd|bat|msi|com|scr)$/i.test(name) &&
      windowsSegment(name) &&
      !/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(name),
  )

function browser(actor: Actor) {
  check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')
}

// The joins below are shared by list, byte reads, binding and withdrawal.
// Pin the membership, including across an asynchronous source read or render.
const viewer = `WITH viewer AS (
  SELECT m.project_id,m.membership_id,p.allow_file_download
  FROM project_members m JOIN projects p ON p.id=m.project_id
  JOIN project_memberships h ON h.project_id=m.project_id AND h.id=m.membership_id AND h.user_id=m.user_id
  WHERE m.project_id=$1 AND m.membership_id=$2 AND h.left_at IS NULL AND p.archived_at IS NULL
)`
const parents = {
  chat: `SELECT c.id parent_id,c.author_membership_id author,c.author_agent_id agent,
      c.room_id thread,c.reply_to,h.id IS NOT NULL private_chat,jsonb_array_length(c.attachments) legacy_count,
      h.id IS NOT NULL OR v.allow_file_download AS allow_download,NULL::jsonb AS source
    FROM viewer v JOIN chat_messages c ON c.project_id=v.project_id
    LEFT JOIN private_threads h ON h.project_id=c.project_id AND h.id=c.room_id AND h.membership_id=v.membership_id
    LEFT JOIN project_rooms r ON r.project_id=c.project_id AND r.id=c.room_id
    JOIN member_workspaces w ON w.project_id=v.project_id AND w.membership_id=v.membership_id
    WHERE c.id=ANY($3::uuid[]) AND c.deleted_at IS NULL
      AND (h.id IS NOT NULL OR (r.id IS NOT NULL AND c.seq>w.room_start))`,
  event: `SELECT e.id parent_id,e.actor_membership_id author,e.actor_agent_id agent,
      e.task_id thread,e.payload_json->>'reply_to' reply_to,false private_chat,0 legacy_count,
      v.allow_file_download AS allow_download,NULL::jsonb AS source
    FROM viewer v JOIN task_events e ON e.project_id=v.project_id
    JOIN tasks t ON t.project_id=e.project_id AND t.id=e.task_id
    WHERE e.id=ANY($3::uuid[]) AND e.event_type='message'
      AND e.payload_json->>'deleted' IS DISTINCT FROM 'true'`,
  comment: `SELECT c.id parent_id,c.author_membership_id author,c.author_agent_id agent,
      coalesce(c.root_comment_id,c.id) thread,c.parent_comment_id reply_to,false private_chat,0 legacy_count,
      v.allow_file_download AND (c.source_type<>'agent_dir' OR EXISTS (
        SELECT FROM project_agents g CROSS JOIN LATERAL jsonb_array_elements(g.shared_dirs_json) d
        WHERE g.project_id=c.project_id AND g.enabled AND d->>'share_id'=c.binding_id::text
          AND c.source_ref=g.agent_id::text||':'||(d->>'alias')||':'||(d->>'share_id')
          AND d->>'allow_download'='true'
      )) AS allow_download,
      jsonb_build_object('source_type',c.source_type,'source_ref',c.source_ref,'file_path',c.file_path,
        'binding_id',c.binding_id,'commit_sha',c.commit_sha,
        'content_sha256',coalesce(c.original_content_sha256,c.content_sha256)) AS source
    FROM viewer v JOIN file_comments c ON c.project_id=v.project_id
    WHERE c.id=ANY($3::uuid[]) AND c.deleted_at IS NULL AND c.binding_id IS NOT NULL AND c.content_sha256 IS NOT NULL
      AND (c.source_type<>'space' OR EXISTS (
        SELECT FROM space_files s JOIN project_spaces r ON r.project_id=s.project_id AND r.id=s.space_id
        WHERE s.project_id=c.project_id AND s.space_id=c.binding_id AND s.file_path=c.file_path
          AND s.content_sha256=coalesce(c.original_content_sha256,c.content_sha256) AND s.withdrawn_at IS NULL
          AND (r.scope<>'private' OR r.membership_id=v.membership_id)))`,
}

async function boundRows(
  db: Query,
  p: string,
  membership: string,
  type: ParentType,
  ids: string[],
  file?: string,
  withBytes = false,
) {
  return (
    await db.query<Bound>(
      `${viewer}, parent AS (${parents[type]})
     SELECT a.*,f.id,f.name,f.size,f.content_sha256,f.selection_only,
       CASE WHEN f.created_by=$2 THEN (
         SELECT jsonb_agg(jsonb_build_object('label',r.author_label,'kind',i.kind,'page',i.page)
           || CASE WHEN i.crop IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('crop',i.crop) END ORDER BY r.id)
         FROM discussion_file_runs i JOIN answer_runs r ON r.project_id=i.project_id AND r.id=i.run_id
         WHERE i.file_id=f.id AND i.project_id=f.project_id
       ) END AS inputs,
       f.created_by=$2 AND a.author=$2 AS removable
       ${withBytes ? ',coalesce(f.bytes,s.bytes) AS bytes' : ''}
     FROM parent a JOIN discussion_files f ON f.project_id=$1 AND f.${type}_id=a.parent_id
     LEFT JOIN space_files s ON s.project_id=f.project_id AND s.id=f.space_file_id AND s.created_by=$2
       AND s.content_sha256=f.content_sha256 AND s.size=f.size AND s.withdrawn_at IS NULL
     WHERE f.withdrawn_at IS NULL AND ($4::uuid IS NULL OR f.id=$4)
       AND (f.chat_id IS NULL OR (f.room_id=a.thread AND (CASE WHEN a.private_chat THEN s.id IS NOT NULL ELSE f.space_file_id IS NULL END)))
       AND (f.comment_id IS NULL OR (f.source_binding_id::text=a.source->>'binding_id' AND f.source_sha256=a.source->>'content_sha256'))
     ORDER BY array_position($3::uuid[],a.parent_id),f.ordinal`,
      [p, membership, ids, file],
    )
  ).rows
}

// External source reads happen outside the project transaction. The second
// query also drops rows deleted or invalidated while the source was loading.
async function readable(
  files: Files,
  p: string,
  actor: Actor,
  membership: string,
  type: ParentType,
  ids: string[],
  file?: string,
  withBytes = false,
) {
  const rows = (bytes: boolean) => boundRows(files.c.pool, p, membership, type, ids, file, bytes)
  if (type !== 'comment') return rows(withBytes)
  const allowed = new Map<string, boolean | null>()
  for (const item of await rows(false)) {
    const key = JSON.stringify(item.source)
    if (allowed.has(key)) continue
    try {
      const { source } = await files.load(p, actor, item.source!)
      allowed.set(key, source.online ? source.allow_download : null)
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      allowed.set(key, null)
    }
  }
  if (!allowed.size) return []
  // Earlier grants may have changed while loading other source versions.
  const latest = allowed.size > 1 ? (await sources(files.c, files.c.pool, p, actor)).index : undefined
  return (await rows(withBytes)).filter((item) => {
    const download = allowed.get(JSON.stringify(item.source))
    if (download == null) return false
    try {
      const source = latest && authorized(latest, item.source!)
      if (source && !source.online) return false
      item.allow_download = download && (!source || source.allow_download)
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      return false
    }
    return true
  })
}

// Called only by the run authorizer, for the requester's explicitly selected
// files. The caller checks the live target, its grant and the source policy.
export async function authorizedInputs(
  db: Db,
  project: string,
  member: string,
  type: ParentType,
  parentId: string,
  inputs: { file_id: string; kind: string; page: number | null; digest: string; crop?: Rect | null }[],
) {
  const bound = await boundRows(db, project, member, type, [parentId])
  return inputs.every((input) =>
    bound.some(
      (f) =>
        f.id === input.file_id &&
        !f.agent &&
        f.removable &&
        f.content_sha256 === input.digest &&
        (input.kind === 'text' ||
          input.page !== null ||
          !!input.crop ||
          f.selection_only ||
          f.allow_download),
    ),
  )
}
export async function readBoundUpload(
  db: Query,
  p: string,
  actor: Actor,
  type: ParentType,
  parentId: string,
  file: string,
): Promise<FileData & { bytes: Buffer; allow_download: boolean; selection_only: boolean }> {
  browser(actor)
  const { membership_id } = await currentMember(db, actor, p)
  const [row] = await boundRows(db, p, membership_id, type, [parentId], file, true)
  check(row?.removable && !row.agent && row.bytes, 'forbidden')
  const { id, name, size, content_sha256, bytes } = row
  check(bytes.length === size && hash(bytes) === content_sha256, 'file_changed')
  return {
    id,
    name,
    size,
    content_sha256,
    bytes,
    allow_download: row.allow_download,
    selection_only: row.selection_only,
  }
}

async function roomFor(db: Db, p: string, items = 0, bytes = 0) {
  const stored = await capacity(db, p)
  check(stored.items + items <= stored.max_items && stored.used + bytes <= stored.quota, 'too_large')
}

async function reserve(
  db: Db,
  p: string,
  membership: string,
  input: Upload,
  run?: string,
): Promise<string> {
  const name = filename.parse(input.name)
  const { bytes } = input
  check(Buffer.isBuffer(bytes) && bytes.length <= mediaLimit, 'too_large')
  await roomFor(db, p, 1, bytes.length)
  const {
    rows: [saved],
  } = await db.query<{ id: string }>(
    `INSERT INTO discussion_files(project_id,created_by,name,bytes,size,content_sha256,answer_run_id)
     SELECT p.id,$2,$3,$4,$5,$6,$7 FROM projects p WHERE p.id=$1 AND p.archived_at IS NULL RETURNING id`,
    [p, membership, name, bytes, bytes.length, hash(bytes), run],
  )
  check(saved, 'not_found')
  return saved.id
}

// Called after the parent INSERT in the project-locked command. Lock all
// reservations before moving any bytes. A failed transfer rolls back the send.
async function bind(
  db: Db,
  p: string,
  membership: string,
  type: ParentType,
  parentId: string,
  ids: string[],
  run?: string,
) {
  const {
    rows: [parent],
  } = await db.query<Parent>(viewer + ' ' + parents[type], [p, membership, [parentId]])
  check(parent && parent.author === membership, 'forbidden')
  check(ids.length + parent.legacy_count <= 8 && new Set(ids).size === ids.length)
  if (run) {
    const origin = { chat: 'chat', comment: 'file', event: 'task' }[type]
    check(
      parent.agent &&
        parent.reply_to &&
        (
          await db.query(
            `SELECT FROM answer_runs x WHERE x.project_id=$1 AND x.id=$2 AND x.status='running'
       AND x.stop_requested_at IS NULL AND x.agent_id=$3 AND x.owner_membership_id=$4
       AND x.origin=$5 AND x.room_id=$6 AND x.message_id=$7 AND x.lease_expires_at>clock_timestamp()`,
            [p, run, parent.agent, membership, origin, parent.thread, parent.reply_to],
          )
        ).rowCount,
      'forbidden',
    )
  } else check(!parent.agent, 'forbidden')
  const { rows } = await db.query<FileData & { bytes?: Buffer }>(
    `SELECT id,name,size,content_sha256${parent.private_chat ? ',bytes' : ''} FROM discussion_files
     WHERE project_id=$1 AND created_by=$2 AND id=ANY($3::uuid[]) AND withdrawn_at IS NULL
       AND expires_at>clock_timestamp() AND ordinal IS NULL AND answer_run_id IS NOT DISTINCT FROM $4::uuid
       AND size=octet_length(bytes) AND size<=$5
     ORDER BY array_position($3::uuid[],id) FOR UPDATE`,
    [p, membership, ids, run, mediaLimit],
  )
  check(rows.length === ids.length, 'conflict')
  await roomFor(db, p)
  let privateSpace: string | undefined
  if (parent.private_chat) {
    privateSpace = (
      await db.query(
        "SELECT id FROM project_spaces WHERE project_id=$1 AND membership_id=$2 AND scope='private'",
        [p, membership],
      )
    ).rows[0]?.id
    check(privateSpace, 'not_found')
  }
  for (const [ordinal, row] of rows.entries()) {
    const copy = privateSpace
      ? await saveCopy(db, p, privateSpace, membership, row.name, row.bytes!, true, row.id)
      : undefined
    const result = await db.query(
      `UPDATE discussion_files SET ${type}_id=$3,ordinal=$4,room_id=$5,source_binding_id=$6,source_sha256=$7,
        expires_at=NULL,space_file_id=$8,bytes=CASE WHEN $8::uuid IS NULL THEN bytes END
       WHERE project_id=$1 AND id=$2 AND expires_at>clock_timestamp() AND withdrawn_at IS NULL`,
      [
        p,
        row.id,
        parentId,
        ordinal,
        type === 'chat' ? parent.thread : null,
        parent.source?.binding_id,
        parent.source?.content_sha256,
        copy?.id,
      ],
    )
    check(result.rowCount, 'conflict')
  }
}

export async function bindUploads(
  db: Db,
  p: string,
  actor: Actor,
  type: ParentType,
  parentId: string,
  ids: string[],
): Promise<void> {
  if (!ids.length) return
  browser(actor)
  const { membership_id } = await currentMember(db, actor, p, true)
  const selected = z.array(uuid).max(8).parse(ids)
  await bind(db, p, membership_id, type, parentId, selected)
  for (const file of selected) await audit(db, actor, p, 'attachment.bind', 'discussion_file', file)
}

export async function bindOutputs(
  db: Db,
  p: string,
  runId: string,
  type: ParentType,
  parentId: string,
  outputs: AnswerFile[],
): Promise<void> {
  if (!outputs.length) return
  const names = outputs.map((file) => filename.parse(file.name).normalize().toUpperCase())
  check(outputs.length <= 8 && new Set(names).size === outputs.length)
  const {
    rows: [owner],
  } = await db.query(
    `SELECT x.owner_membership_id,m.user_id,x.agent_id FROM answer_runs x
     JOIN project_members m ON m.project_id=x.project_id AND m.membership_id=x.owner_membership_id
     JOIN projects p ON p.id=x.project_id AND p.archived_at IS NULL
     WHERE x.project_id=$1 AND x.id=$2 AND x.status='running' AND x.stop_requested_at IS NULL
     FOR UPDATE OF p,x`,
    [p, runId],
  )
  check(owner, 'forbidden')
  const ids: string[] = []
  const rendered = await renderOutputs(outputs)
  check(attachmentPolicy(p).outputs, 'forbidden')
  for (const input of rendered) ids.push(await reserve(db, p, owner.owner_membership_id, input, runId))
  await bind(db, p, owner.owner_membership_id, type, parentId, ids, runId)
  const actor = { user: owner.user_id, agent: owner.agent_id }
  for (const file of ids) await audit(db, actor, p, 'attachment.output', 'discussion_file', file)
}

type Target = { type: ParentType | null; parent_id: string | null; space_file_id: string | null }
async function targetOf(db: Query, p: string, file: string, lock = false) {
  return (
    await db.query<Target>(
      `SELECT CASE WHEN chat_id IS NOT NULL THEN 'chat' WHEN comment_id IS NOT NULL THEN 'comment'
            WHEN event_id IS NOT NULL THEN 'event' END AS type,
        coalesce(chat_id,comment_id,event_id) parent_id,space_file_id
     FROM discussion_files WHERE project_id=$1 AND id=$2 AND withdrawn_at IS NULL
       AND (expires_at IS NULL OR expires_at>clock_timestamp()) ${lock ? 'FOR UPDATE' : ''}`,
      [p, file],
    )
  ).rows[0]
}

function card({
  id,
  parent_id,
  name,
  size,
  content_sha256,
  removable,
  allow_download,
  inputs,
  selection_only,
}: Bound) {
  return {
    id,
    parent_id,
    name,
    size,
    content_sha256,
    removable,
    allow_download,
    selection_only: selection_only || undefined,
    inputs: inputs ?? undefined,
  }
}

export function discussionFileRoutes(app: FastifyInstance, files: Files) {
  const { c } = files

  app.post(P + '/attachment-uploads', async (req) => {
    browser(req.actor)
    const p = projectId(req)
    check(attachmentPolicy(p).uploads, 'unavailable')
    const { name, base64 } = z.strictObject({ name: filename, base64: z.string() }).parse(req.body)
    check(base64.length <= 4 * Math.ceil(mediaLimit / 3), 'too_large')
    const bytes = Buffer.from(base64, 'base64')
    check(bytes.length <= mediaLimit, 'too_large')
    check(bytes.toString('base64') === base64)
    const cmd = {
      ...requestCommand(req, p),
      body: { name, size: bytes.length, content_sha256: hash(bytes) },
    }
    return command(c, cmd, async (db) => {
      const { membership_id } = await currentMember(db, req.actor, p)
      const file = await reserve(db, p, membership_id, { name, bytes })
      await audit(db, req.actor, p, 'attachment.upload', 'discussion_file', file)
      return { id: file }
    })
  })

  app.get(P + '/attachments', async (req) => {
    browser(req.actor)
    const p = projectId(req)
    const { parent_type, ids } = z
      .strictObject({
        parent_type: parentType,
        ids: z
          .string()
          .max(256 * 37)
          .transform((s) => s.split(','))
          .pipe(z.array(uuid).min(1).max(256)),
      })
      .parse(req.query)
    const { membership_id } = await currentMember(c.pool, req.actor, p)
    const items = await readable(files, p, req.actor, membership_id, parent_type, ids)
    // Do not expose file names, paths or digests in a transcript. No directory
    // walks or hashes are needed until the reader explicitly opens a reference.
    const { rows: references } = await c.pool.query(
      `${viewer}, parent AS (${parents[parent_type]})
       SELECT r.id,a.parent_id,r.ordinal FROM parent a JOIN directory_references r
         ON r.project_id=$1 AND r.${parent_type}_id=a.parent_id ORDER BY r.ordinal`,
      [p, membership_id, ids],
    )
    return { items: items.map(card), references }
  })

  app.get(P + '/files/reference', (req) =>
    directoryIdentity(files, projectId(req), req.actor, queryRef(req.query)),
  )

  app.get(P + '/attachments/references/:kind/:parent/:id', async (req) => {
    browser(req.actor)
    const p = projectId(req)
    const { kind, parent, id } = z.object({ kind: parentType, parent: uuid, id: uuid }).parse(params(req))
    const { membership_id } = await currentMember(c.pool, req.actor, p)
    const get = async () => {
      const { rows: [row] } = await c.pool.query(
        `${viewer}, parent AS (${parents[kind]})
         SELECT a.source,r.source_type,r.source_ref,r.binding_id,r.file_path,r.content_sha256
         FROM parent a JOIN directory_references r ON r.project_id=$1 AND r.${kind}_id=a.parent_id
         WHERE r.id=$4`,
        [p, membership_id, [parent], id],
      )
      check(row, 'not_found')
      return row
    }
    const { source, ...ref } = await get()
    if (source) await files.load(p, req.actor, source)
    const identity = await directoryIdentity(files, p, req.actor, ref)
    check(JSON.stringify((await get()).source) === JSON.stringify(source), 'not_found')
    if (source) check(authorized((await sources(c, c.pool, p, req.actor)).index, source).online, 'unavailable')
    return identity
  })

  const one = P + '/attachments/:id'
  for (const operation of ['preview', 'download'] as const) {
    app.get(one + '/' + operation, async (req, res) => {
      browser(req.actor)
      const p = projectId(req),
        file = uuid.parse(params(req).id)
      const { page } = z.object({ page: z.coerce.number().int().positive().default(1) }).parse(req.query)
      const { membership_id } = await currentMember(c.pool, req.actor, p)
      const target = await targetOf(c.pool, p, file)
      check(target?.type && target.parent_id, 'not_found')
      const { type, parent_id } = target
      const get = async (bytes: boolean) => {
        const [row] = await readable(files, p, req.actor, membership_id, type, [parent_id], file, bytes)
        check(row, 'not_found')
        return row
      }
      const row = await get(true)
      check(
        row.bytes && row.bytes.length === row.size && hash(row.bytes) === row.content_sha256,
        'file_changed',
      )
      if (operation === 'download') {
        check(row.allow_download, 'forbidden')
        const name = encodeURIComponent(row.name).replaceAll("'", '%27')
        return res
          .type('application/octet-stream')
          .header('Content-Disposition', "attachment; filename*=UTF-8''" + name)
          .header('Content-Security-Policy', "default-src 'none'; sandbox")
          .send(row.bytes)
      }
      const output = await previewUpload(
        row.name,
        row.bytes,
        row.content_sha256,
        page,
        row.allow_download,
        row.id,
      )
      const live = await get(false)
      check(live.content_sha256 === row.content_sha256, 'file_changed')
      check(!row.allow_download || live.allow_download, 'forbidden')
      return { ...output, allow_download: live.allow_download && output.allow_download }
    })
  }

  app.delete(one, async (req) => {
    browser(req.actor)
    const p = projectId(req),
      file = uuid.parse(params(req).id)
    const { draft } = z.strictObject({ draft: z.literal('1').optional() }).parse(req.query)
    const cmd = requestCommand(req, p)
    if (draft) cmd.path += '?draft=1'
    const { membership_id } = await currentMember(c.pool, req.actor, p)
    const before = await targetOf(c.pool, p, file)
    const visible =
      before?.type && before.parent_id && !draft
        ? (await readable(files, p, req.actor, membership_id, before.type, [before.parent_id], file))[0]
        : undefined
    const deleted = await command(c, cmd, async (db) => {
      check((await currentMember(db, req.actor, p)).membership_id === membership_id, 'forbidden')
      const target = await targetOf(db, p, file, true)
      check(target && target.type === before?.type && target.parent_id === before.parent_id, 'not_found')
      let event: string | undefined
      if (target.type && target.parent_id) {
        check(visible?.removable && !draft, 'not_found')
        const [row] = await boundRows(db, p, membership_id, target.type, [target.parent_id], file)
        check(
          row?.removable && JSON.stringify(row.source) === JSON.stringify(visible.source),
          'not_found',
        )
        const source = row.source && (await files.recheck(p, req.actor, db, row.source))
        if (source) check(source.online, 'not_found')
        event =
          row.private_chat || source?.scope === 'private'
            ? 'private.changed'
            : target.type === 'chat'
              ? 'room.changed'
              : 'discussion.changed'
      }
      // Withdrawing the private original also revokes its discussion file via
      // the space_files trigger. Public copies remain independent.
      const result = target.space_file_id
        ? await db.query(
            `UPDATE space_files SET withdrawn_at=clock_timestamp(),withdrawn_by=$3
             WHERE project_id=$1 AND id=$2 AND created_by=$3 AND withdrawn_at IS NULL`,
            [p, target.space_file_id, membership_id],
          )
        : await db.query(
            `UPDATE discussion_files SET withdrawn_at=clock_timestamp(),withdrawn_by=$3
             WHERE project_id=$1 AND id=$2 AND created_by=$3 AND withdrawn_at IS NULL`,
            [p, file, membership_id],
          )
      check(result.rowCount, 'not_found')
      if (event)
        await db.query('INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,$2,$3)', [
          p,
          event,
          req.actor.user,
        ])
      await audit(db, req.actor, p, 'attachment.withdraw', 'discussion_file', file)
      return { id: file }
    })
    if (visible) evictUpload(visible.content_sha256)
    return deleted
  })
}
