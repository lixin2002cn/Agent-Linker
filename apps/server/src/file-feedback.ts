import { permitted } from '@linker/contracts/disk'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  fileRef,
  id,
  type FileRef,
  type FileThread,
  type FileIndex,
  type FileAlert,
  type FileStats,
  type Mention,
} from '@linker/contracts'
import { check, command,currentMember,type Actor,type Context } from './db.ts'
import { P, projectId, requestCommand } from './projects.ts'
import { authorized, type Files, queryRef, sources } from './sources.ts'

type Watched = Pick<FileRef, 'source_type' | 'source_ref' | 'file_path' | 'binding_id'> & { since: string }
const watch = fileRef.extend({ watching: z.boolean() })
const inbox = '/api/v1/me/file-activity'
const sameSource = (a: Omit<FileRef, 'file_path'>, b: Omit<FileRef, 'file_path'>) =>
  a.source_type === b.source_type && a.source_ref === b.source_ref && a.binding_id===b.binding_id
const visible = (index: FileIndex, ref: FileRef) =>
  permitted(ref) && index.sources.some((source) => source.online && sameSource(source, ref))

// A deleted root still represents a discussion while any reply or task link survives.
export const retainedComment = `(f.deleted_at IS NULL OR f.linked_task_id IS NOT NULL OR EXISTS
  (SELECT FROM file_comments reply WHERE reply.root_comment_id=f.id
   AND (reply.deleted_at IS NULL OR reply.linked_task_id IS NOT NULL)))`

// A file's subscription spans commits, but notifications and links retain the exact SHA.
async function subscriptions(c: Context, actor: Actor) {
  const { rows } = await c.pool.query<{ project_id: string; file_watches: Watched[] }>(
    "SELECT project_id,file_watches FROM project_members WHERE user_id=$1 AND file_watches <> '[]'",
    [actor.user],
  )
  const watches: (Watched & { project_id: string })[] = []
  for (const { project_id, file_watches } of rows) {
    const { index } = await sources(c, c.pool, project_id, actor)
    for (const item of file_watches) if (visible(index, item)) watches.push({ ...item, project_id })
  }
  return watches
}

type Row = FileThread & {
  author_membership_id: string | null
  author_agent_id: string | null
  unread_event: string | null
  unread_seq: string | null
  root_comment_id: string | null
  author_id: string
  mentions_json: Mention[]
  deleted: boolean
}

// Select the latest unseen change to each individual comment, including replies.
// The same join serves the list and the reader. Reading a quote never acknowledges
// a later reply or a different version of the file.
export function commentReads(user: '$3' | '$6') {
  return `JOIN project_members pm ON pm.project_id=f.project_id AND pm.user_id=${user}
    LEFT JOIN LATERAL (
      SELECT e.id,e.stream_seq FROM task_events e
      WHERE e.project_id=f.project_id AND e.event_type LIKE 'comment.%'
        AND e.payload_json->>'comment_id'=f.id::text
        AND (e.actor_user_id IS DISTINCT FROM pm.user_id OR e.actor_agent_id IS NOT NULL)
        AND e.stream_seq>coalesce((pm.thread_reads->>('file:'||f.id::text))::bigint,0)
        AND NOT e.id=ANY(pm.file_seen)
        AND (e.stream_seq>pm.file_read_seq OR NOT pm.file_watches @>
          jsonb_build_array(jsonb_build_object('source_type',f.source_type,'source_ref',f.source_ref,'binding_id',f.binding_id,'file_path',f.file_path)))
      ORDER BY e.stream_seq DESC LIMIT 1
    ) unread ON true`
}

// Project membership alone doesn't imply visibility of withdrawn shares. Read the current
// grant list for the response, and leave discussion contents out of the workspace event log.
export async function fileThreads(c: Context, p: string, actor: Actor, project: boolean) {
  const { index } = await sources(c, c.pool, p, actor)
  if (!index.sources.length) return []
  const { rows } = await c.pool.query<Row>(
    `SELECT f.id,f.root_comment_id,f.source_type,f.source_ref,f.file_path,f.commit_sha,f.binding_id,f.content_sha256,
       f.author_id,f.author_agent_id,f.author_membership_id,pm.membership_id,
       concat(f.author_login, CASE WHEN f.author_agent_id IS NOT NULL THEN ' · ' || f.author_agent_name || ' 代发' END) author,
       f.updated_at,f.resolved,f.linked_task_id,
       unread.id unread_event,unread.stream_seq unread_seq,
       f.deleted_at IS NOT NULL deleted,
       CASE WHEN f.deleted_at IS NULL THEN left(f.body,200) END body,
       CASE WHEN f.deleted_at IS NULL THEN f.mentions_json ELSE '[]'::jsonb END mentions_json
     FROM file_comments f JOIN users u ON u.id=f.author_id
     ${commentReads('$3')}
     JOIN jsonb_to_recordset($2::jsonb) AS s(source_type text,source_ref text,binding_id uuid,online boolean)
       ON s.online AND f.source_type=s.source_type AND f.source_ref=s.source_ref AND f.binding_id=s.binding_id
     WHERE f.project_id=$1 ORDER BY f.updated_at DESC,f.id`,
    [p, JSON.stringify(index.sources), actor.user],
  )
  const agents = await c.pool.query<{ id: string }>(
    `SELECT a.id FROM agents a JOIN project_agents g ON g.agent_id=a.id
     WHERE g.project_id=$1 AND a.owner_id=$2 AND g.enabled AND a.deleted_at IS NULL`,
    [p, actor.user],
  )
  const owned = new Set(agents.rows.map((a) => a.id))
  const watches: Watched[] =
    (
      await c.pool.query('SELECT file_watches FROM project_members WHERE project_id=$1 AND user_id=$2', [
        p,
        actor.user,
      ])
    ).rows[0]?.file_watches ?? []
  const groups = new Map<string, Row[]>()
  for (const item of rows) {
    const root = item.root_comment_id ?? item.id
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root)!.push(item)
  }
  const current = (await sources(c, c.pool, p, actor)).index
  const result: (FileThread & { preview?: string })[] = []
  for (const [id, items] of groups) {
    const root = items.find((item) => item.id === id)
    if (!root || !visible(current, root) || items.every((n) => n.deleted && !n.linked_task_id)) continue
    const mentions = items.flatMap((n) => n.mentions_json)
    const watch = watches.find((w) => sameSource(root, w) && root.file_path === w.file_path)
    const involved =
      items.some((n) => n.author_id === actor.user) ||
      mentions.some((m) => (m.type === 'agent' ? owned.has(m.id) : actor.user === m.id))
    const mine = involved || !!watch
    if (!mine && !project) continue
    const unread = items.filter(
      (n) => n.unread_event && (involved || (watch && BigInt(n.unread_seq!) > BigInt(watch.since))),
    ).sort((a,b)=>BigInt(a.unread_seq!) < BigInt(b.unread_seq!) ? -1 : 1)[0]
    result.push({
      id,
      mine,
      unread_comment: unread?.id ?? null,
      membership_id:root.membership_id,
      participant_ids:[...new Set(items.flatMap(n=>n.author_membership_id ? [n.author_membership_id]:[]))],
      participants:[...new Set(items.map(n=>n.author))],
      author: root.author,
      source_type: root.source_type,
      source_ref: root.source_ref,
      binding_id: root.binding_id,
      content_sha256: root.content_sha256,
      file_path: root.file_path,
      commit_sha: root.commit_sha,
      linked_task_id: root.linked_task_id,
      body: root.body,
      ...(actor.agent && { preview: items.find((n) => n.body)?.body ?? '' }),
      resolved: root.resolved,
      updated_at: items[0].updated_at,
      agent_ids: [
        ...new Set([
          ...mentions.filter((m) => m.type === 'agent').map((m) => m.id),
          ...items.flatMap((n) => (n.author_agent_id ? [n.author_agent_id] : [])),
        ]),
      ],
    })
  }
  return result
}

export function feedbackRoutes(app: FastifyInstance, files: Files) {
  const { c } = files
  app.get(P + '/file-threads', (req) => {
    const { scope } = z.object({ scope: z.enum(['personal', 'project']).optional() }).parse(req.query)
    return fileThreads(c, projectId(req), req.actor, scope === 'project')
  })
  app.post(P + '/file-threads/read', async (req) => {
    const p = projectId(req)
    const { events,membership_id } = z.object({events:z.array(id).min(1).max(100),membership_id:id.optional()}).parse(req.body)
    return command(c, requestCommand(req, p), async (db) => {
      if(membership_id) check((await currentMember(db,req.actor,p)).membership_id===membership_id,'not_found')
      const { index } = await sources(c, db, p, req.actor)
      await db.query(
        `WITH seen AS (
          SELECT 'file:'||f.id::text key,max(e.stream_seq) seq
          FROM task_events e JOIN file_comments f ON e.project_id=f.project_id AND e.payload_json->>'comment_id'=f.id::text
          JOIN jsonb_to_recordset($4::jsonb) s(source_type text,source_ref text,binding_id uuid,online boolean)
            ON s.online AND f.source_type=s.source_type AND f.source_ref=s.source_ref AND f.binding_id=s.binding_id
          WHERE e.id=ANY($3::uuid[]) AND e.project_id=$1 AND e.event_type LIKE 'comment.%'
          GROUP BY f.id
        )
        UPDATE project_members m SET thread_reads=m.thread_reads||(
          SELECT jsonb_object_agg(key,greatest(seq,coalesce((m.thread_reads->>key)::bigint,0))) FROM seen)
        WHERE m.project_id=$1 AND m.user_id=$2 AND EXISTS(SELECT FROM seen)`,
        [p, req.actor.user, events, JSON.stringify(index.sources)],
      )
      return { ok: true }
    })
  })
  app.get(P + '/file-stats', async (req) => {
    const p = projectId(req),
      ref = queryRef(req.query)
    const { index } = await sources(c, c.pool, p, req.actor)
    const source=authorized(index,ref)
    check(source.online, 'unavailable')
    const { rows } = await c.pool.query<FileStats['counts'][number]>(
      `SELECT f.file_path, f.commit_sha, count(*)::int threads,
              (count(*) FILTER (WHERE NOT f.resolved))::int AS open
       FROM file_comments f
       WHERE f.project_id=$1 AND f.source_type=$2 AND f.source_ref=$3 AND f.binding_id=$4 AND f.parent_comment_id IS NULL
         AND ${retainedComment}
       GROUP BY f.file_path,f.commit_sha`,
      [p, ref.source_type, ref.source_ref,source.binding_id],
    )
    const watching: Watched[] =
      (
        await c.pool.query(
          'SELECT file_watches FROM project_members WHERE project_id=$1 AND user_id=$2',
          [p, req.actor.user],
        )
      ).rows[0]?.file_watches ?? []
    authorized((await sources(c, c.pool, p, req.actor)).index, source)
    return {
      counts: rows.filter(({ file_path }) => permitted({ source_type: ref.source_type, file_path })),
      watching: watching.filter((w) => sameSource(source, w) && permitted(w)).map((w) => w.file_path),
    }
  })
  app.post(P + '/file-watch', async (req) => {
    const p = projectId(req)
    const b = watch.parse(req.body)
    if (b.watching) b.binding_id=(await files.load(p, req.actor, b)).source.binding_id
    return command(c, requestCommand(req, p), async (db) => {
      const source=authorized((await sources(c, db, p, req.actor)).index, b)
      const {
        rows: [row],
      } = await db.query(
        `SELECT file_watches,coalesce((SELECT max(stream_seq) FROM task_events WHERE project_id=$1),0) AS cursor
         FROM project_members WHERE project_id=$1 AND user_id=$2 FOR UPDATE`,
        [p, req.actor.user],
      )
      check(row, 'not_found')
      const items: Watched[] = row.file_watches
      const idx = items.findIndex((w) => sameSource(w, source) && w.file_path === b.file_path)
      if (b.watching && idx === -1) {
        check(items.length < 1000)
        items.push({
          source_type: b.source_type,
          source_ref: b.source_ref,
          binding_id:source.binding_id,
          file_path: b.file_path,
          since: row.cursor,
        })
      }
      if (!b.watching && idx >= 0) items.splice(idx, 1)
      await db.query('UPDATE project_members SET file_watches=$3 WHERE project_id=$1 AND user_id=$2', [
        p,
        req.actor.user,
        JSON.stringify(items),
      ])
      return { watching: b.watching }
    })
  })
  app.get(inbox, async (req) => {
    const watches = await subscriptions(c, req.actor)
    if (!watches.length) return { watching: 0, unread: 0, items: [] }
    const { rows } = await c.pool.query<FileAlert & { unread: number }>(
      `WITH events AS (
        SELECT f.project_id,p.prefix,f.source_type,f.source_ref,f.file_path,f.commit_sha,f.binding_id,f.content_sha256,f.id comment_id,
               e.id event_id,e.event_type,e.created_at,e.stream_seq,
               concat(coalesce(e.actor_login,'系统'), CASE WHEN e.actor_agent_id=f.author_agent_id
                 THEN ' · ' || f.author_agent_name || ' 代发' WHEN e.actor_agent_id IS NOT NULL THEN ' · Agent 代发' END) author,
               (e.stream_seq<=m.file_read_seq OR e.id=ANY(m.file_seen) OR
                 (e.event_type LIKE 'comment.%' AND e.stream_seq<=coalesce((m.thread_reads->>('file:'||f.id::text))::bigint,0))) seen
        FROM jsonb_to_recordset($2::jsonb) AS w(project_id uuid,source_type text,source_ref text,binding_id uuid,file_path text,since bigint)
        JOIN project_members m ON m.project_id=w.project_id AND m.user_id=$1
        JOIN projects p ON p.id=w.project_id
        JOIN file_comments f ON f.project_id=w.project_id AND f.source_type=w.source_type
          AND f.source_ref=w.source_ref AND f.binding_id=w.binding_id AND f.file_path=w.file_path
        JOIN task_events e ON e.project_id=f.project_id AND e.stream_seq>w.since AND
          ((e.event_type LIKE 'comment.%' AND e.payload_json->>'comment_id'=f.id::text)
          OR (e.task_id=f.linked_task_id AND e.event_type IN ('delivered','rejected','approved')))
        LEFT JOIN users u ON u.id=e.actor_user_id
        WHERE e.actor_user_id IS DISTINCT FROM $1 OR e.actor_agent_id IS NOT NULL
      )
      SELECT *, (count(*) FILTER (WHERE NOT seen) OVER())::int unread
      FROM events ORDER BY seen,stream_seq DESC LIMIT 80`,
      [req.actor.user, JSON.stringify(watches)],
    )
    return { watching: watches.length, unread: rows[0]?.unread ?? 0, items: rows }
  })
  app.post(inbox + '/read', async (req) => {
    const input = z
      .union([z.strictObject({ all: z.literal(true) }), z.strictObject({ event_id: id })])
      .parse(req.body)
    return command(c, requestCommand(req), async (db) => {
      if ('all' in input) {
        await db.query(
          `UPDATE project_members m SET file_seen='{}', file_read_seq=coalesce(
             (SELECT max(stream_seq) FROM task_events WHERE project_id=m.project_id),0)
           WHERE user_id=$1 AND file_watches <> '[]'`,
          [req.actor.user],
        )
      } else {
        await db.query(
          `UPDATE project_members m SET file_seen=array_append(m.file_seen,e.id)
           FROM task_events e WHERE e.id=$2 AND e.project_id=m.project_id AND m.user_id=$1
             AND e.stream_seq>m.file_read_seq AND NOT e.id=ANY(m.file_seen)
             AND (e.event_type LIKE 'comment.%' OR e.event_type IN ('delivered','rejected','approved'))`,
          [req.actor.user, input.event_id],
        )
      }
      return { ok: true }
    })
  })
}
