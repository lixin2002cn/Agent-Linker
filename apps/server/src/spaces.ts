import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { fileRef, fingerprint, mediaLimit, type DiskResult, type Source } from '@linker/contracts'
import { safePath, windowsSegment } from '@linker/contracts/disk'
import { audit, check, command, currentMember, hash, type Actor, type Context, type Db } from './db.ts'
import { P, projectId, requestCommand } from './projects.ts'
import type { Files } from './sources.ts'
import { audienceAccess, normalizeSpaceRef } from './attachments.ts'
import { capacity, maxItems, storageRoutes } from './project-storage.ts'

type Query = Db | Context['pool']
export async function spaceSources(
  db: Query,
  p: string,
  actor: Actor,
  download: boolean,
): Promise<Source[]> {
  // Never use a GitHub login, visible name or user-supplied directory as a locator.
  const { rows } = await db.query(
    `SELECT s.id,s.scope,s.membership_id=mine.membership_id AS own,
       h.left_at, CASE WHEN h.left_at IS NULL THEN u.display_name ELSE h.display_name END display_name,
       CASE WHEN h.left_at IS NULL THEN u.github_login ELSE h.github_login END github_login
     FROM project_spaces s
     JOIN project_members mine ON mine.project_id=s.project_id AND mine.user_id=$2
     LEFT JOIN project_memberships h ON h.id=s.membership_id
     LEFT JOIN users u ON u.id=h.user_id
     WHERE s.project_id=$1 AND s.scope<>'members'
       AND (s.scope<>'private' OR (s.membership_id=mine.membership_id AND NOT $3))
       AND ((h.left_at IS NULL AND NOT $3) OR EXISTS (SELECT FROM space_files f WHERE f.space_id=s.id AND f.withdrawn_at IS NULL))
     ORDER BY CASE s.scope WHEN 'project' THEN 0 WHEN 'private' THEN 1 ELSE 2 END,
       h.left_at IS NOT NULL,h.joined_at,s.id`,
    [p, actor.user, !!(actor.agent || actor.device)],
  )
  return rows.map((s) => ({
    source_type: 'space',
    source_ref: s.id,
    binding_id:s.id,
    scope: s.scope,
    online: true,
    writable: !actor.agent && !actor.device && (s.scope === 'project' || s.own),
    allow_download: s.scope === 'private' || download,
    label:
      s.scope === 'project'
        ? '项目共享'
        : s.scope === 'private'
          ? '我的文件'
          : s.display_name +
            ' · @' +
            s.github_login +
            (s.left_at ? ' · 已离开 · ' + s.id.slice(0, 8) : ''),
  }))
}
export async function spaceFile(
  db: Query,
  p: string,
  key: string,
  path: string,
  list: boolean,
): Promise<DiskResult> {
  if (list) {
    const prefix = path ? path + '/' : ''
    const { rows } = await db.query(
      `SELECT DISTINCT split_part(substring(file_path from length($3::text)+1),'/',1) AS name,
        CASE WHEN strpos(substring(file_path from length($3)+1),'/')>0 THEN 'directory' ELSE 'file' END kind
       FROM space_files WHERE withdrawn_at IS NULL AND project_id=$1 AND space_id=$2 AND starts_with(file_path,$3)`,
      [p, key, prefix],
    )
    check(!path || rows.length, 'not_found')
    return { entries: rows as NonNullable<DiskResult['entries']> }
  }
  const {
    rows: [row],
  } = await db.query(
    'SELECT size,content_sha256,bytes FROM space_files WHERE withdrawn_at IS NULL AND project_id=$1 AND space_id=$2 AND file_path=$3',
    [p, key, path],
  )
  check(row, 'not_found')
  return row
}
const target = z.object({
  space_id: z.uuid().toLowerCase(),
  file_path: z.string().min(1).max(512),
  audience: z.enum(['me', 'project']),
})
// Preserve visible spelling. Compare equivalences on every path segment so that a file
// cannot shadow a directory on a case-insensitive target filesystem.
const nameKey = (s: string) => s.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
function allocate(path: string, existing: string[]) {
  const parts = path.split('/')
  check(
    safePath(path) &&
      parts.length <= 12 &&
      parts.every((x) => windowsSegment(x) && Buffer.byteLength(x) <= 240) &&
      Buffer.byteLength(path) <= 960 &&
      Buffer.byteLength(nameKey(path)) <= 1024,
  )
  const taken = new Set<string>()
  for (const old of existing) {
    const prev = old.split('/')
    for (let i = 0; i < Math.min(parts.length, prev.length); i++) {
      if (nameKey(prev[i]) !== nameKey(parts[i])) break
      if (i === parts.length - 1 || i === prev.length - 1 || prev[i] !== parts[i]) {
        const base = parts[i]
        const dot = i === parts.length - 1 ? base.lastIndexOf('.') : -1
        const siblings = existing.filter(
          (x) => x.split('/').slice(0, i).join('/') === parts.slice(0, i).join('/'),
        )
        for (const sibling of siblings) taken.add(nameKey(sibling.split('/')[i] ?? ''))
        const suffix = dot > 0 ? base.slice(dot) : ''
        const stem = dot > 0 ? base.slice(0, dot) : base
        for (let n = 2; n <= maxItems + 2; n++) {
          const next = stem + ' (' + n + ')' + suffix
          if (!taken.has(nameKey(next))) {
            const suggestion = parts.with(i, next).join('/')
            if (Buffer.byteLength(next) > 240 || Buffer.byteLength(suggestion) > 960) return null
            return suggestion
          }
        }
        return null
      }
    }
  }
  return path
}
export function spaceRoutes(app: FastifyInstance, files: Files) {
  const { c } = files
  storageRoutes(app, c)
  app.get(P + '/my-workspace', async (req) => {
    const p = projectId(req)
    const { membership_id } = await currentMember(c.pool, req.actor, p)
    const {
      rows: [w],
    } = await c.pool.query(
      `SELECT w.membership_id,w.private_inbox,w.room_start,w.room_read,r.id room_id
       FROM member_workspaces w JOIN project_members m USING (membership_id,project_id)
       LEFT JOIN project_rooms r USING (project_id) WHERE w.membership_id=$1 AND m.user_id=$2`,
      [membership_id, req.actor.user],
    )
    check(w, 'not_found')
    return { ...w, capacity: await capacity(c.pool, p) }
  })
  app.post(P + '/space-files', async (req) => {
    const p = projectId(req)
    const cmd = requestCommand(req, p)
    const { actor } = cmd
    const m = await currentMember(c.pool, actor, p)
    const b = z
      .discriminatedUnion('mode', [
        target.extend({ mode: z.literal('upload'), content_base64: z.base64() }).strict(),
        target
          .extend({ mode: z.literal('copy'),source:fileRef.transform(normalizeSpaceRef),content_sha256:fingerprint,
            comments:z.array(z.strictObject({id:z.uuid(),version:z.int().positive()})).max(100).default([]) })
          .strict(),
      ])
      .parse(req.body)
    let bytes: Buffer
    let from: Source | undefined
    if (b.mode === 'copy') {
      const original = await files.load(p, actor, b.source, 'download')
      check(original.result.content_sha256 === b.content_sha256, 'file_changed')
      check(original.result.bytes, 'too_large')
      bytes = original.result.bytes
      from = original.source
    } else bytes = Buffer.from(b.content_base64, 'base64')
    check(bytes.length <= mediaLimit, 'too_large')
    return command(c, cmd, async (db) => {
      const current = await currentMember(db, actor, p)
      check(current.membership_id === m.membership_id, 'forbidden')
      const dest = (await spaceSources(db, p, actor, false)).find((s) => s.source_ref === b.space_id)
      check(dest?.writable && b.audience === (dest.scope === 'private' ? 'me' : 'project'), 'forbidden')
      if (b.mode === 'copy') {
        const live = await files.recheck(p, actor, db, b.source, true)
        if(dest.scope!=='private' && live.source_type==='github'){
          check(live.binding_id,'forbidden')
          await audienceAccess(files,db,p,[{...b.source,binding_id:live.binding_id,content_sha256:b.content_sha256}])
        }
        check(live.online && live.binding_id===from?.binding_id && live.auth_version === from?.auth_version, 'forbidden')
      }
      const item = await saveCopy(db,p,b.space_id,m.membership_id,b.file_path,bytes,false)
      if(item.conflict) return item
      if(b.mode==='copy'){
        if(from?.scope) check((await db.query(
          `SELECT FROM space_files WHERE project_id=$1 AND space_id=$2 AND file_path=$3 AND content_sha256=$4 AND withdrawn_at IS NULL`,
          [p,from.binding_id,b.source.file_path,b.content_sha256])).rowCount,'not_found')
        check(new Set(b.comments.map(x=>x.id)).size===b.comments.length)
        // Copy only explicitly selected, self-authored notes. The source,
        // notification list, replies and any task assignment stay behind.
        for(const comment of b.comments){
          const copied = await db.query(
            `INSERT INTO file_comments(project_id,author_id,source_type,source_ref,file_path,binding_id,
             content_sha256,body,anchor_json,highlight_color,mark_hidden,mentions_json)
             SELECT $1,$2,'space',$3::uuid::text,$4,$3::uuid,$5,body,anchor_json,highlight_color,mark_hidden,'[]'::jsonb
             FROM file_comments WHERE project_id=$1 AND author_id=$2 AND author_membership_id=$6 AND author_agent_id IS NULL
              AND id=$7 AND version=$8 AND deleted_at IS NULL AND source_type=$9 AND binding_id=$10
              AND file_path=$11 AND content_sha256=$5 AND commit_sha IS NOT DISTINCT FROM $12`,
            [
              p,
              actor.user,
              b.space_id,
              item.file_path,
              b.content_sha256,
              m.membership_id,
              comment.id,
              comment.version,
              b.source.source_type,
              from?.binding_id,
              b.source.file_path,
              b.source.commit_sha,
            ],
          )
          check(copied.rowCount,'conflict')
        }
      }
      check(item.content_sha256 === hash(bytes), 'unavailable')
      if(dest.scope!=='private') await db.query("INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'files.changed',$2)",[p,actor.user])
      await audit(db, actor, p, 'space.' + b.mode, 'space_file', item.id)
      return { ...item, source_type: 'space', source_ref: b.space_id,binding_id:b.space_id }
    })
  })
}

// The caller holds the destination project lock and has verified its audience.
export async function saveCopy(db:Db,p:string,spaceId:string,membershipId:string,path:string,bytes:Buffer,allowRename:boolean,transferring?:string){
      // A locked reservation is replaced by this private copy in the same transaction.
      const size = await capacity(db, p, transferring)
      check(size.used + bytes.length <= size.quota && size.items < maxItems, 'too_large')
      const paths = await db.query('SELECT file_path FROM space_files WHERE space_id=$1', [spaceId])
      const next = allocate(
        path,
        paths.rows.map((r) => r.file_path),
      )
      if (next !== path && !allowRename) return { conflict: true, suggestion: next }
      check(next, 'conflict')
      const {
        rows: [item],
      } = await db.query(
        `INSERT INTO space_files(project_id,space_id,created_by,file_path,name_key,bytes)
          VALUES($1,$2,$3,$4,$5,$6) RETURNING id,file_path,content_sha256,size`,
        [p, spaceId, membershipId, next, nameKey(next), bytes],
      )

      return item
}
