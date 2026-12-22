import { prepareReferences } from './directory-references.ts'
import { linkDiscussionFiles, fileBody, uploadsOf } from './discussion-materials.ts'
import {loadDiscussionState} from './discussion-state.ts'
import {queueDiscussion} from './discussion-answers.ts'
import { permitted } from '@linker/contracts/disk'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  editComment,
  containsMention,
  fileRef,
  id,
  newComment,
  taskInput,
  type Mention,
  type FileRef,
  type FileComment,
  type Anchor,
} from '@linker/contracts'
import {
  audit,
  check,
  command,
  currentMember,
  member,
  type Actor,
  type Db,
  type Context,
  type Command,
} from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { authorized, Files, queryRef, sources } from './sources.ts'
import { createTask } from './tasks.ts'
import { consentField, prepareTransfer, saveTransfer } from './task-materials.ts'
import { checkOfficeAnchor, filePreviewScope, format } from './preview.ts'
import { commentReads, feedbackRoutes } from './file-feedback.ts'
import { bindSelection, prepareSelection } from './selection-material.ts'

const visible = (
  history = false,
) => `SELECT f.id,f.project_id,f.parent_comment_id,f.author_id,f.author_login author,f.author_display_name,f.author_membership_id,
  f.author_agent_id,f.author_agent_name,
  f.source_type,f.source_ref,f.binding_id,f.commit_sha,f.file_path,
  ${history ? 'CASE WHEN f.original_content_sha256=$8 THEN f.original_content_sha256 ELSE f.content_sha256 END' : 'f.content_sha256'} AS content_sha256,f.created_at,f.updated_at,f.version,
  f.resolved,f.highlight_color,f.root_comment_id,unread.id unread_event,
  CASE WHEN f.deleted_at IS NULL THEN f.body END body,f.deleted_at,f.undo_expires_at,f.linked_task_id,
  CASE WHEN f.deleted_at IS NULL THEN
     ${history ? 'CASE WHEN f.original_content_sha256=$8 THEN f.original_anchor_json ELSE f.anchor_json END' : 'f.anchor_json'}
   END anchor_json,f.mark_hidden,
  CASE WHEN f.deleted_at IS NULL THEN f.mentions_json ELSE '[]'::jsonb END mentions_json,
  CASE WHEN t.id IS NOT NULL THEN jsonb_build_object('title',t.title,'stage',t.stage,'seq_no',t.seq_no,
   'deliveries',coalesce((SELECT jsonb_agg(jsonb_build_object('round',d.round,'summary',d.summary,'review_decision',d.review_decision)
     ORDER BY d.round) FROM deliveries d WHERE d.task_id=t.id),'[]'::jsonb)) END task
  FROM file_comments f JOIN users u ON u.id=f.author_id LEFT JOIN tasks t ON t.id=f.linked_task_id AND t.project_id=f.project_id
  ${commentReads('$6')}`
const fields =
  'id,author_id,author_membership_id,author_agent_id,source_type,source_ref,binding_id,content_sha256,commit_sha,file_path,deleted_at,version,linked_task_id,parent_comment_id,root_comment_id'
const sameFile = (a: FileRef, b: FileRef) =>
  a.source_type === b.source_type &&
  a.source_ref === b.source_ref &&
  a.binding_id === b.binding_id &&
  a.content_sha256 === b.content_sha256 &&
  a.file_path === b.file_path &&
  (a.commit_sha ?? null) === (b.commit_sha ?? null)
async function mentions(db: Db, p: string, items: Mention[], body?: string) {
  if (!items.length) return []
  const { rows } = await db.query(
    `SELECT u.id,u.github_login name,'member' kind FROM project_members m JOIN users u ON u.id=m.user_id WHERE m.project_id=$1
    UNION ALL SELECT a.id,a.name,'agent' FROM project_agents g JOIN agents a ON a.id=g.agent_id JOIN project_members m ON m.project_id=g.project_id AND m.user_id=a.owner_id
    WHERE g.project_id=$1 AND g.enabled AND a.deleted_at IS NULL`,
    [p],
  )
  return items.filter(
    (m, i) =>
      items.findIndex((other) => other.type === m.type && other.id === m.id) === i &&
      rows.some(
        (row) => row.id === m.id && row.kind === m.type && containsMention(body ?? '', row.name),
      ),
  )
}
async function notify(db: Db, p: string, actor: Actor, comment: string, event: string) {
  await db.query(
    'INSERT INTO task_events(project_id,event_type,actor_user_id,payload_json,actor_agent_id) VALUES($1,$2,$3,$4,$5)',
    [p, 'comment.' + event, actor.user, { comment_id: comment }, actor.agent],
  )
  await audit(db, actor, p, 'comment.' + event, 'file_comment', comment)
}
export async function expireComments(c: Context) {
  await c.pool
    .query(`UPDATE file_comments SET deleted_body_snapshot=NULL,undo_expires_at=NULL,mentions_json='[]',anchor_json=NULL,original_anchor_json=NULL
    WHERE deleted_at IS NOT NULL AND undo_expires_at<=clock_timestamp()`)
}
async function checkAnchor(anchor: Anchor | undefined, ref: FileRef, bytes: Buffer | undefined, p: string) {
  if (!anchor) return
  const [kind] = format(ref.file_path)
  if (anchor.type === 'pdf' || anchor.type === 'image') check(anchor.type === kind)
  else if (anchor.type === 'text')
    check(!['pdf', 'image', 'docx', 'pptx', 'xlsx'].includes(kind) && anchor.quote.trim())
  else return checkOfficeAnchor(ref.file_path, bytes, anchor, filePreviewScope(p, ref))
}
export async function listFileComments(
  files: Files,
  p: string,
  actor: Actor,
  input: FileRef,
  page?: { root?: string; offset: number; limit: number },
) {
  const { c } = files
  const { ref } = await files.load(p, actor, input)
  if (!actor.agent) await expireComments(c)
  const { rows } = await c.pool.query<FileComment>(
    visible() +
      ` WHERE f.project_id=$1 AND f.source_type=$2 AND f.source_ref=$3
      AND f.file_path=$4 AND f.commit_sha IS NOT DISTINCT FROM $5
      AND ($7::uuid IS NULL OR coalesce(f.root_comment_id,f.id)=$7)
      AND f.binding_id=$10 AND f.content_sha256=$11
      ORDER BY f.created_at,f.id LIMIT $8 OFFSET $9`,
    [
      p,
      ref.source_type,
      ref.source_ref,
      ref.file_path,
      ref.commit_sha,
      actor.user,
      page?.root,
      page?.limit,
      page?.offset,
      ref.binding_id,
      ref.content_sha256,
    ],
  )
  if(!actor.agent && !actor.device) await loadDiscussionState(c.pool,p,actor.user,'file',rows)
  const latest = authorized((await sources(c, c.pool, p, actor)).index, ref)
  check(latest.online, 'unavailable')
  return { ref, rows }
}

export async function postFileComment(files: Files, cmd: Command, input: unknown, session?: string) {
  const { c } = files
  const { actor, project: p } = cmd
  check(p)
  await member(c.pool, actor, p)
  const b = newComment.parse(input)
  const { upload_ids, directory_refs } = uploadsOf(input)
  if (!b.body && (upload_ids.length || directory_refs.length)) b.body = fileBody('', input)
  const bind = await prepareReferences(files, p, actor, input)
  check(b.body || (b.anchor_json && !b.parent_comment_id))
  if (b.anchor_json && ['xlsx', 'docx', 'pptx'].includes(b.anchor_json.type))
    check(b.binding_id && b.content_sha256)
  const { ref, result } = await files.load(p, actor, fileRef.parse(b))
  check(!b.content_sha256 || b.content_sha256 === result.content_sha256, 'file_changed')
  const cellValue = await checkAnchor(b.anchor_json, ref, result.bytes, p)
  const selection = await prepareSelection(input, p, ref, result.bytes, !b.parent_comment_id, cellValue)
  if (selection) {
    check(!actor.device && !actor.agent && !actor.mcp, 'forbidden')
    check(b.content_sha256 && b.binding_id, 'file_changed')
  }
  return command(c, cmd, async (db) => {
    const source = authorized((await sources(c, db, p, actor)).index, ref)
    check(source.online,'unavailable')
    if(ref.source_type==='space') check((await db.query(
      'SELECT FROM space_files WHERE project_id=$1 AND space_id=$2 AND file_path=$3 AND content_sha256=$4 AND withdrawn_at IS NULL',
      [p,ref.binding_id,ref.file_path,result.content_sha256])).rowCount,'not_found')
    check(source.scope !== 'private' || !b.mentions_json.length, 'forbidden')
    let root: string | undefined
    if (b.parent_comment_id) {
      const parent = (
        await db.query('SELECT ' + fields + ' FROM file_comments WHERE project_id=$1 AND id=$2', [
          p,
          b.parent_comment_id,
        ])
      ).rows[0]
      check(parent && sameFile(parent, ref), 'not_found')
      check(!b.anchor_json)
      root = parent.root_comment_id ?? parent.id
      check(!session || session === root, 'not_found')
      await db.query(
        'UPDATE file_comments SET resolved=false,version=version+1,updated_at=clock_timestamp() WHERE project_id=$1 AND id=$2 AND resolved',
        [p, root],
      )
    }
    const {
      rows: [row],
    } = await db.query(
      `INSERT INTO file_comments(project_id,author_id,parent_comment_id,source_type,source_ref,commit_sha,file_path,
        anchor_json,content_sha256,body,mentions_json,root_comment_id,highlight_color,author_agent_id,author_agent_name,binding_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,(SELECT name FROM agents WHERE id=$14),$15) RETURNING id,version`,
      [
        p,
        actor.user,
        b.parent_comment_id,
        ref.source_type,
        ref.source_ref,
        ref.commit_sha,
        ref.file_path,
        b.anchor_json,
        result.content_sha256,
        b.body || null,
        JSON.stringify(await mentions(db, p, b.mentions_json, b.body)),
        root,
        b.highlight_color ?? 'yellow',
        actor.agent,
        ref.binding_id,
      ],
    )
    await queueDiscussion(c,db,p,actor,input,'file',row.id)
    await bind?.(db, 'comment', row.id)
    await linkDiscussionFiles(db,p,actor,'comment',row.id,input)
    await bindSelection(db,p,row.id,selection)
    await notify(db, p, actor, row.id, 'created')
    return actor.agent ? { ...row, session_id: root ?? row.id } : row
  })
}

export function commentRoutes(app: FastifyInstance, files: Files) {
  const { c } = files
  feedbackRoutes(app, files)
  const list = P + '/comments',
    one = list + '/:commentId'
  app.addHook('onReady', () => expireComments(c))
  const cleanup = setInterval(() => void expireComments(c).catch((e) => app.log.error(e)), 5000)
  cleanup.unref()
  app.addHook('onClose', async () => {
    clearInterval(cleanup)
  })
  // Resolve a legacy link via the comment's recorded identity, never by name.
  app.get(one + '/reference', async (req) => {
    const p = projectId(req)
    const { index } = await sources(c, c.pool, p, req.actor)
    const {
      rows: [row],
    } = await c.pool.query(
      'SELECT source_type,source_ref,binding_id,file_path,commit_sha,coalesce(original_content_sha256,content_sha256) content_sha256 FROM file_comments WHERE project_id=$1 AND id=$2',
      [p, id.parse(params(req).commentId)],
    )
    if (
      !row?.binding_id ||
      !row.content_sha256 ||
      !permitted(row) ||
      !index.sources.some(
        (s) =>
          s.source_type === row.source_type &&
          s.source_ref === row.source_ref &&
          s.binding_id === row.binding_id,
      )
    )
      return { status: 'unresolved' }
    return { status: 'bound', ref: row }
  })
  app.get(list + '/history', async (req) => {
    const p = projectId(req),
      actor = req.actor
    const ref = queryRef(req.query)
    const exclude = z
      .object({
        exclude: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      })
      .parse(req.query).exclude
    const source = authorized((await sources(c, c.pool, p, actor)).index, ref)
    check(source.online, 'unavailable')
    check(ref.file_path && (ref.source_type !== 'github' || ref.commit_sha))
    await expireComments(c)
    const args = [
      p,
      ref.source_type,
      ref.source_ref,
      ref.file_path,
      ref.commit_sha,
      actor.user,
      source.binding_id,
      ref.content_sha256,
      exclude,
    ]
    const { rows } = await c.pool.query<FileComment>(
      visible(true) +
        ` WHERE f.project_id=$1 AND f.source_type=$2 AND f.source_ref=$3 AND f.file_path=$4
         AND f.commit_sha IS NOT DISTINCT FROM $5 AND f.binding_id=$7
         AND ($8::text IS NULL OR f.content_sha256=$8 OR f.original_content_sha256=$8) AND ($9::text IS NULL OR f.content_sha256<>$9)
       ORDER BY f.created_at,f.id`,
      args,
    )
    const {
      rows: [legacy],
    } = await c.pool.query(
      `SELECT count(*)::int AS unresolved FROM file_comments WHERE project_id=$1 AND source_type=$2
       AND source_ref=$3 AND file_path=$4 AND binding_id IS NULL AND author_id=$5`,
      [p, ref.source_type, ref.source_ref, ref.file_path, actor.user],
    )
    if (!actor.agent && !actor.device) await loadDiscussionState(c.pool, p, actor.user, 'file', rows)
    check(authorized((await sources(c, c.pool, p, actor)).index, source).online, 'unavailable')
    // Revoking a space file unbinds its comments. An empty history by itself
    // cannot distinguish a revocation from an active file with no notes.
    if (source.source_type === 'space') {
      const active = await c.pool.query(
        'SELECT FROM space_files WHERE project_id=$1 AND space_id=$2 AND file_path=$3 AND withdrawn_at IS NULL',
        [p, source.binding_id, ref.file_path],
      )
      if (!active.rowCount) return { rows: [], unresolved: 0, withdrawn: true }
    }
    return { rows, unresolved: legacy.unresolved }
  })
  app.get(list, async (req) => {
    const p = projectId(req),
      actor = req.actor
    const { index } = await sources(c, c.pool, p, actor)
    const { task_id } = z.object({ task_id: id.optional() }).parse(req.query)
    if (task_id) {
      const { rows } = await c.pool.query(
        `SELECT id,source_type,source_ref,file_path,commit_sha,binding_id,coalesce(task_source_sha256,original_content_sha256,content_sha256) content_sha256 FROM file_comments
        WHERE project_id=$1 AND linked_task_id=$2`,
        [p, task_id],
      )
      return rows.filter(
        (r) =>
          permitted(r) &&
          index.sources.some(
            (s) =>
              s.source_ref === r.source_ref &&
              s.source_type === r.source_type &&
              s.binding_id === r.binding_id,
          ),
      )
    }
    return (await listFileComments(files, p, actor, queryRef(req.query))).rows
  })
  app.post(list, async (req, res) => {
    const out = await postFileComment(files, requestCommand(req, projectId(req)), req.body)
    res.code(201)
    return out
  })
  app.post(one + '/resolution', async (req) => {
    const p = projectId(req)
    const cid = id.parse(params(req).commentId)
    const { resolved } = z.strictObject({ resolved: z.boolean() }).parse(req.body)
    const cmd = requestCommand(req, p)
    return command(c, cmd, async (db) => {
      const {
        rows: [row],
      } = await db.query(
        'SELECT ' + fields + ' FROM file_comments WHERE project_id=$1 AND id=$2 FOR UPDATE',
        [p, cid],
      )
      check(row && !row.parent_comment_id, 'not_found')
      authorized((await sources(c, db, p, req.actor)).index, row)
      check(row.version === cmd.version, 'stale_version', row.version)
      const {
        rows: [out],
      } = await db.query(
        'UPDATE file_comments SET resolved=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING id,version,resolved',
        [cid, resolved],
      )
      await notify(db, p, req.actor, cid, resolved ? 'resolved' : 'reopened')
      return out
    })
  })
  for (const [method, suffix] of [
    ['PATCH', ''],
    ['DELETE', ''],
    ['POST', '/restore'],
    ['POST', '/to-task'],
  ] as const)
    app.route({
      method,
      url: one + suffix,
      handler: async (req) => {
        const p = projectId(req),
          actor = req.actor,
          cmd = requestCommand(req, p)
        const { index } = await sources(c, c.pool, p, actor)
        const cid = id.parse(params(req).commentId)
        if (suffix === '/restore') await expireComments(c)
        const previous = (
          await c.pool.query('SELECT ' + fields + ' FROM file_comments WHERE project_id=$1 AND id=$2', [
            p,
            cid,
          ])
        ).rows[0]
        check(previous, 'not_found')
        authorized(index, previous)
        if (suffix !== '/to-task') check(previous.author_id === actor.user, 'forbidden')
        const grant = suffix === '/to-task'
          ? await prepareTransfer(files, p, actor, 'comment', cid, cmd.body)
          : undefined
        const edit = method === 'PATCH' ? editComment.parse(req.body) : undefined
        if (edit?.anchor_json) {
          if (previous.source_type === 'github' || previous.source_type === 'delivery')
            check(edit.content_sha256 === previous.content_sha256 && format(previous.file_path)[0] === 'html')
          if (['xlsx', 'docx', 'pptx'].includes(edit.anchor_json.type))
            check(edit.content_sha256 === previous.content_sha256, 'file_changed')
          const { ref, result } = await files.load(
            p,
            actor,
            fileRef.parse({ ...previous, content_sha256: undefined }),
          )
          check(edit.content_sha256 === result.content_sha256, 'file_changed')
          await checkAnchor(edit.anchor_json, ref, result.bytes, p)
        }
        return command(c, cmd, async (db, role) => {
          const row = (
            await db.query(
              'SELECT ' +
                fields +
                ',anchor_json,body FROM file_comments WHERE project_id=$1 AND id=$2 FOR UPDATE',
              [p, cid],
            )
          ).rows[0]
          check(row, 'not_found')
          const current = authorized((await sources(c, db, p, actor)).index, row)
          check(
            current.scope !== 'private' || (suffix !== '/to-task' && !edit?.mentions_json.length),
            'forbidden',
          )
          if (cmd.version !== undefined) check(row.version === cmd.version, 'stale_version', row.version)
          if (suffix === '/to-task') {
            check(!row.deleted_at && !row.linked_task_id, 'conflict')
            const b = taskInput.omit({ parent_task_id: true, depends_on: true }).extend(consentField).strict().parse(req.body)
            if (grant) check(cmd.version === grant.b.version, 'file_changed')
            const task = await createTask(db, actor, p, role, b)
            await db.query(
              'UPDATE file_comments SET linked_task_id=$2,task_source_sha256=content_sha256,updated_at=clock_timestamp(),version=version+1 WHERE id=$1',
              [cid, task.id],
            )
            await saveTransfer(c, db, actor, task, grant)
            await notify(db, p, actor, cid, 'linked')
            return { ...task, linked_task_id: task.id }
          }
          check(
            row.author_id === actor.user &&
              row.author_membership_id === (await currentMember(db, actor, p)).membership_id,
            'forbidden',
          )
          check(suffix === '/restore' ? row.deleted_at : !row.deleted_at, 'conflict')
          const update = async (set: string, values: unknown[] = [], condition = '') => {
            const {
              rows: [changed],
            } = await db.query(
              `UPDATE file_comments SET ${set},version=version+1,updated_at=clock_timestamp()
            WHERE id=$1 ${condition} RETURNING id,version,deleted_at,undo_expires_at,mark_hidden`,
              [cid, ...values],
            )
            check(changed, 'conflict')
            return changed
          }
          if (method === 'PATCH') check(!row.author_agent_id, 'forbidden')
          if (method === 'DELETE') {
            const changed = await update(
              "deleted_body_snapshot=body,body=NULL,deleted_at=clock_timestamp(),undo_expires_at=clock_timestamp()+interval '30 seconds'",
            )
            await notify(db, p, actor, cid, 'deleted')
            return changed
          }
          if (suffix === '/restore') {
            const changed = await update(
              'body=deleted_body_snapshot,deleted_body_snapshot=NULL,deleted_at=NULL,undo_expires_at=NULL',
              [],
              'AND undo_expires_at>clock_timestamp()',
            )
            await notify(db, p, actor, cid, 'restored')
            return changed
          }
          check(
            edit &&
              (edit.body || edit.mark_hidden !== undefined || edit.anchor_json || edit.highlight_color),
          )
          check(!edit.highlight_color || row.anchor_json)
          if (edit.body === '' && !row.body && row.anchor_json && edit.highlight_color) edit.body = undefined
          check(edit.body !== '' && (!edit.anchor_json || row.anchor_json))
          const tags = edit.body
            ? JSON.stringify(await mentions(db, p, edit.mentions_json, edit.body))
            : null
          const changed = await update(
            `body=coalesce($2,body),mark_hidden=coalesce($3,mark_hidden),mentions_json=coalesce($4,mentions_json),
          original_anchor_json=CASE WHEN $6::text IS NOT NULL AND original_content_sha256 IS NULL
               THEN anchor_json ELSE original_anchor_json END,
          original_content_sha256=CASE WHEN $6::text IS NOT NULL THEN coalesce(original_content_sha256,content_sha256)
               ELSE original_content_sha256 END,
          anchor_json=coalesce($5,anchor_json),content_sha256=coalesce($6,content_sha256),
          highlight_color=coalesce($7,highlight_color)`,
            [
              edit.body,
              edit.mark_hidden,
              tags,
              edit.anchor_json,
              edit.anchor_json ? edit.content_sha256 : null,
              edit.highlight_color,
            ],
          )
          await notify(db, p, actor, cid, 'updated')
          return changed
        })
      },
    })
}
