import type { FastifyInstance } from 'fastify'
import { readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { fileRef, fingerprint, id, type ChatAttachment, type ChatMessage, type FileRef } from '@linker/contracts'
import { audit, check, command, currentMember, type Actor, type Context, type Db } from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { capacity } from './project-storage.ts'
import { sources, authorized, type Files } from './sources.ts'

// Only space source names are UUIDs. Directory aliases and repository names
// must retain their spelling.
export function normalizeSpaceRef<T extends FileRef>(ref: T): T {
  if (ref.source_type === 'space') {
    ref.source_ref = ref.source_ref.toLowerCase()
    if (ref.binding_id) ref.binding_id = ref.binding_id.toLowerCase()
  }
  return ref
}

const attachmentFields = fileRef.extend({
  file_id: id.toLowerCase().optional(),
  binding_id: id.toLowerCase(),
  file_path: z.string().min(1).max(2048),
  content_sha256: fingerprint,
  size: z.int().nonnegative().optional(),
})
export const attachment = attachmentFields.strict().transform(normalizeSpaceRef)

// Report metadata only when explicitly inspecting capacity. Never follow
// symlinks, fetch a Git remote, open an object or walk an approved data source.
async function cacheSize(root: string | undefined, p: string) {
  if (!root) return 0
  const stack = [join(root, p)]
  let size = 0,
    count = 0
  try {
    while (stack.length) {
      const dir = stack.pop()!
      if (!(await lstat(dir)).isDirectory()) continue
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (++count > 50000) return null
        if (entry.isSymbolicLink()) continue
        const path = join(dir, entry.name)
        if (entry.isDirectory()) stack.push(path)
        else if (entry.isFile()) size += (await lstat(path)).size
      }
    }
    return size
  } catch (e) {
    return (e as { code?: string }).code === 'ENOENT' ? 0 : null
  }
}

export function attachmentRoutes(app: FastifyInstance, files: Files) {
  const { c } = files
  app.get(P + '/space-files', async (req) => {
    const p = projectId(req)
    const m = await currentMember(c.pool, req.actor, p)
    check(!req.actor.agent && !req.actor.device, 'forbidden')
    const cache = await cacheSize(c.mirrorDir, p)
    const { rows } = await c.pool.query(
      `SELECT f.id,f.file_path,f.content_sha256,f.size,f.created_at,f.space_id source_ref,
        'space' source_type,f.space_id binding_id,s.scope,
        CASE WHEN s.scope='private' THEN '我的文件' ELSE '@'||h.github_login END label,
        f.created_by=$2 OR (s.scope<>'private' AND viewer.role IN ('admin','owner')) AS removable
       FROM space_files f JOIN project_spaces s ON s.id=f.space_id AND s.project_id=f.project_id
       JOIN project_members viewer ON viewer.project_id=f.project_id AND viewer.membership_id=$2
       JOIN project_memberships h ON h.id=f.created_by
       WHERE f.project_id=$1 AND f.withdrawn_at IS NULL AND (s.scope IN ('project','member') OR s.membership_id=$2)
       ORDER BY f.created_at DESC`,
      [p, m.membership_id],
    )
    const manager = m.role === 'owner' || m.role === 'admin'
    const usage = await capacity(c.pool, p, undefined, manager)
    const live = await currentMember(c.pool, req.actor, p)
    check(live.membership_id === m.membership_id && live.role === m.role, 'forbidden')
    return { items: rows, cache, usage }
  })
  app.delete(P + '/space-files/:id', async (req) => {
    const p = projectId(req),
      file = id.toLowerCase().parse(params(req).id)
    const b = z.strictObject({ content_sha256: fingerprint, membership_id: id.toLowerCase() }).parse(req.body)
    return command(c, requestCommand(req, p), async (db, role) => {
      const current = await currentMember(db, req.actor, p)
      check(
        !req.actor.agent && !req.actor.device && b.membership_id === current.membership_id,
        'forbidden',
      )
      const {
        rows: [row],
      } = await db.query(
        `UPDATE space_files f SET withdrawn_at=clock_timestamp(),withdrawn_by=$4
         FROM project_spaces s WHERE f.project_id=$1 AND f.id=$2 AND f.content_sha256=$3
           AND s.project_id=f.project_id AND s.id=f.space_id AND f.withdrawn_at IS NULL
           AND (f.created_by=$4 OR (s.scope IN ('project','member') AND $5))
          RETURNING s.scope`,
        [p, file, b.content_sha256, b.membership_id, ['owner', 'admin'].includes(role)],
      )
      check(row, 'not_found')
      await db.query(`INSERT INTO task_events(project_id,actor_user_id,event_type) VALUES($1,$2,$3)`, [
        p,
        req.actor.user,
        row.scope === 'private' ? 'private.changed' : 'files.changed',
      ])
      await audit(db, req.actor, p, 'space.withdraw', 'space_file', file)
      return { id: file }
    })
  })
  app.get(P + '/room/messages/:id/attachments/:index/open', async (req, res) => {
    const p = projectId(req),
      msg = id.parse(params(req).id),
      idx = z.coerce.number().int().min(0).max(7).parse(params(req).index)
    const { membership_id } = await currentMember(c.pool, req.actor, p)
    const get = async () =>
      (
        await c.pool.query(
          `SELECT m.attachments->$4::int file FROM chat_messages m
        JOIN project_rooms r ON r.id=m.room_id AND r.project_id=m.project_id
        JOIN member_workspaces w ON w.project_id=m.project_id AND w.membership_id=$2
        JOIN project_members pm ON pm.project_id=m.project_id AND pm.membership_id=w.membership_id
        WHERE m.project_id=$1 AND m.id=$3 AND m.seq>w.room_start AND m.deleted_at IS NULL`,
          [p, membership_id, msg, idx],
        )
      ).rows[0]?.file
    const item = await get()
    check(item, 'not_found')
    const ref = normalizeSpaceRef(attachmentFields.parse(item))
    await requireVerifiableSource(c.pool, p, ref)
    const loaded = await files.load(p, req.actor, ref)
    check(await get(), 'not_found')
    if ((req.query as { format?: string }).format === 'json') return fileRef.parse(loaded.ref)
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(fileRef.parse(loaded.ref))) if (v) q.set(k, v)
    return res.redirect('/#/p/' + p + '/files/' + q.toString())
  })
}

type Input = z.infer<typeof attachment>

// Use the same allowlist for persistence and display. Client-supplied values
// and fields from older records never become public attachment metadata.
function sharedFile(row: { id: string; space_id: string; file_path: string; content_sha256: string; size: number }): Input {
  return {
    source_type: 'space',
    source_ref: row.space_id,
    binding_id: row.space_id,
    file_id: row.id,
    file_path: row.file_path,
    content_sha256: row.content_sha256,
    size: row.size,
  }
}

// A legacy URL allowlist cannot establish that a cached public mirror is
// still public. Only project-local Git or a managed repository can be shared.
export async function requireVerifiableSource(db: Db | Context['pool'], p: string, ref: Input) {
  if (ref.source_type !== 'github') return
  const { rowCount } = await db.query(
    `SELECT FROM projects p WHERE p.id=$1 AND (p.git_source=$2 OR EXISTS (
      SELECT FROM repository_bindings b WHERE b.project_id=p.id AND b.full_name=$2 AND b.retired_at IS NULL))`,
    [p, ref.source_ref],
  )
  check(rowCount, 'forbidden')
}

export async function verifyExternal(files: Files, p: string, actor: Actor, items: Input[]) {
  for (const f of items) {
    if (f.source_type === 'space') continue
    check(!f.file_id && (f.source_type !== 'github' || !!f.commit_sha), 'forbidden')
    await requireVerifiableSource(files.c.pool, p, f)
    const loaded = await files.load(p, actor, f)
    check(loaded.source.online && loaded.source.scope !== 'private', 'forbidden')
    f.size = loaded.result.size
  }
}

// The project row is locked by the enclosing command. Every recipient
// must hold live access at send time. Later openers are checked again.
export async function audienceAccess(
  files: Files,
  db: Db,
  p: string,
  items: Input[],
  agents: Actor[] = [],
) {
  const external = items.filter((f) => f.source_type !== 'space')
  if (!external.length) return
  for (const ref of external) await requireVerifiableSource(db, p, ref)
  const { rows: members } = await db.query(
    'SELECT user_id "user" FROM project_members WHERE project_id=$1 ORDER BY membership_id',
    [p],
  )
  for (const reader of [...members, ...agents]) {
    const { index } = await sources(files.c, db, p, reader)
    for (const f of external) {
      const source = authorized(index, f)
      check(source.online && source.scope !== 'private', 'forbidden')
    }
  }
}

export async function resolveAttachments(
  db: Db,
  files: Files,
  p: string,
  items: Input[],
  mentioned: string[],
) {
  if (!items.length) return
  const recipients = (
    await db.query(
      `SELECT a.id agent,a.owner_id "user" FROM agents a JOIN project_agents g ON g.agent_id=a.id
      JOIN project_members m ON m.user_id=a.owner_id AND m.project_id=g.project_id
      WHERE g.project_id=$1 AND g.enabled AND a.id=ANY($2::uuid[]) AND a.deleted_at IS NULL`,
      [p, mentioned],
    )
  ).rows
  check(new Set(mentioned).size === recipients.length, 'forbidden')
  await audienceAccess(files, db, p, items, recipients)
  for (const [i, f] of items.entries()) {
    if (f.source_type === 'space') {
      check(f.binding_id === f.source_ref && !f.commit_sha, 'forbidden')
      const {
        rows: [found],
      } = await db.query(
        `SELECT f.id,f.space_id,f.file_path,f.content_sha256,f.size FROM space_files f JOIN project_spaces s ON s.id=f.space_id AND s.project_id=f.project_id
          WHERE f.project_id=$1 AND f.space_id=$2 AND f.file_path=$3 AND f.content_sha256=$4
          AND s.scope IN ('project','member') AND f.withdrawn_at IS NULL AND ($5::uuid IS NULL OR f.id=$5)`,
        [p, f.source_ref, f.file_path, f.content_sha256, f.file_id],
      )
      check(found, 'forbidden')
      items[i] = sharedFile(found)
    }
  }
}

// Batch only the references from one page. No GitHub calls or data reads on
// open. Dynamic grants are checked on demand before revealing a path.
export async function filterAttachments(db: Db, p: string, messages: ChatMessage[]) {
  const labels: Record<string, string> = {}
  const refs = messages.flatMap((m) => m.attachments.map((f, i) => ({ ...f, key: m.id + '/' + i })))
  if (!refs.length) return labels
  const { rows } = await db.query(
    `SELECT x.key,f.id,f.space_id,f.file_path,f.content_sha256,f.size,
       CASE WHEN s.scope='project' THEN '项目共享' ELSE '@'||h.github_login END label
       FROM jsonb_to_recordset($2::jsonb)
      x(key text,source_type text,source_ref text,binding_id uuid,file_id uuid,file_path text,content_sha256 text)
     LEFT JOIN space_files f ON x.source_type='space' AND f.project_id=$1
        AND f.space_id=x.binding_id AND lower(x.source_ref)=x.binding_id::text AND f.file_path=x.file_path
        AND f.content_sha256=x.content_sha256 AND (x.file_id IS NULL OR f.id=x.file_id)
        AND f.withdrawn_at IS NULL
     LEFT JOIN project_spaces s ON s.id=f.space_id AND s.project_id=f.project_id
     LEFT JOIN project_memberships h ON h.id=s.membership_id
     WHERE CASE x.source_type WHEN 'space' THEN s.scope IN ('project','member')
     WHEN 'delivery' THEN x.binding_id=$1
     WHEN 'agent_dir' THEN EXISTS(
       SELECT FROM project_agents g JOIN agents a ON a.id=g.agent_id CROSS JOIN LATERAL jsonb_array_elements(g.shared_dirs_json) m
       WHERE g.project_id=$1 AND g.enabled AND a.deleted_at IS NULL AND a.device_id IS NOT NULL AND m->>'share_id'=x.binding_id::text)
     ELSE EXISTS(SELECT FROM file_source_bindings f WHERE f.id=x.binding_id AND f.project_id=$1
         AND f.source_ref=x.source_ref AND f.source_type=x.source_type AND f.retired_at IS NULL) END`,
    [p, JSON.stringify(refs)],
  )
  const valid = new Map(rows.map((r) => [r.key, r]))
  for (const m of messages) {
    const publicFiles: ChatAttachment[] = []
    m.attachments.forEach((f, i) => {
      const row = valid.get(m.id + '/' + i)
      if (!row) m.unavailable_attachments = (m.unavailable_attachments ?? 0) + 1
      else if (f.source_type === 'space') {
        publicFiles.push(sharedFile(row))
        if (row.label) labels[row.space_id] = row.label
      } else (m.protected_attachments ??= []).push(i)
    })
    m.attachments = publicFiles
  }
  return labels
}
