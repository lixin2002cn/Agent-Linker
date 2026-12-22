import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { id, type RepositoryNote } from '@linker/contracts'
import { permitted } from '@linker/contracts/disk'
import { check, currentMember, type Actor, type Context } from './db.ts'
import { exact, gitFile, verifiedRepository } from './git.ts'
import { validate, repositoryDigest, type Binding } from './github.ts'
import { params, projectId } from './projects.ts'

type Historical = Binding & {
  binding_id: string
  origin_digest: string
  retired_at: Date
  comments: number
}

// A retired binding is never put back into sources(). Only the exact identity
// used when the comment was created can be inspected, and only in this reader.
async function archives(c: Context, actor: Actor, p: string, filter?: string) {
  check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')
  const { membership_id } = await currentMember(c.pool, actor, p)
  const { rows } = await c.pool.query<Historical>(
    `SELECT b.*,s.id binding_id,s.origin_digest,s.retired_at,
        (SELECT count(*)::int FROM file_comments f WHERE f.project_id=b.project_id
         AND f.binding_id=s.id AND f.source_type='github' AND f.source_ref=s.source_ref
         AND f.deleted_at IS NULL AND f.commit_sha IS NOT NULL AND f.content_sha256 IS NOT NULL) comments
       FROM repository_bindings b JOIN file_source_bindings s ON s.project_id=b.project_id
        AND s.source_type='github' AND s.source_ref=b.full_name AND s.retired_at IS NOT NULL
       JOIN project_members m ON m.project_id=b.project_id AND m.membership_id=$2 AND m.joined_at<=s.retired_at
       WHERE b.project_id=$1 AND ($3::uuid IS NULL OR s.id=$3) ORDER BY b.generation DESC`,
    [p, membership_id, filter],
  )
  return { membership_id, rows: rows.filter((r) => r.origin_digest === repositoryDigest(r)) }
}

const notes = async (c: Context, b: Historical, cid?: string, offset = 0) => {
  const { rows } = await c.pool.query<RepositoryNote>(
    `SELECT id,author_login author,author_agent_name,parent_comment_id,created_at,body,file_path,commit_sha,
            content_sha256,anchor_json,mark_hidden,highlight_color,deleted_at
       FROM file_comments WHERE project_id=$1 AND binding_id=$2 AND source_type='github' AND source_ref=$3
         AND deleted_at IS NULL AND commit_sha IS NOT NULL AND content_sha256 IS NOT NULL
         AND ($4::uuid IS NULL OR id=$4)
       ORDER BY created_at DESC,id DESC LIMIT 51 OFFSET $5`,
    [b.project_id, b.binding_id, b.full_name, cid, offset],
  )
  return rows.filter((n) => permitted({ source_type: 'github', file_path: n.file_path }))
}

export function repositoryHistory(app: FastifyInstance, c: Context, base: string) {
  app.get(base, async (req) => {
    const p = projectId(req),
      actor = req.actor
    const { binding, comment } = z
      .strictObject({ binding: id.optional(), comment: id.optional() })
      .parse(req.query)
    const { membership_id, rows } = await archives(c, actor, p, binding)
    const allowed = []
    for (const row of rows) {
      if (comment && !(await notes(c, row, comment)).length) continue
      if (!(await validate(c, c.pool, row, actor, true).catch(() => null))) continue
      const { binding_id, repo_id, generation, full_name, retired_at, comments } = row
      allowed.push({ binding_id, repo_id, generation, full_name, retired_at, comments })
    }
    check((await currentMember(c.pool, actor, p)).membership_id === membership_id, 'forbidden')
    return allowed
  })
  for (const original of [false, true])
    app.get(base + '/:binding' + (original ? '/:note' : ''), async (req) => {
      const p = projectId(req),
        actor = req.actor
      const {
        membership_id,
        rows: [b],
      } = await archives(c, actor, p, id.parse(params(req).binding))
      check(b, 'not_found')
      const { service, repo } = await validate(c, c.pool, b, actor, true)
      const query = z
        .strictObject({
          page: z.coerce.number().int().positive().max(100000).default(1),
          comment: id.optional(),
        })
        .parse(req.query)
      if (!original) {
        const result = await notes(c, b, query.comment, (query.page - 1) * 50)
        check((await currentMember(c.pool, actor, p)).membership_id === membership_id, 'forbidden')
        return { rows: result.slice(0, 50), next: result.length > 50 }
      }
      const [note] = await notes(c, b, id.parse(params(req).note))
      check(note, 'not_found')
      const dir = await verifiedRepository(c, p, service, repo, true)
      const sha = await exact(dir, note.commit_sha)
      const file = await gitFile(dir, sha, note.file_path, 'read')
      check(file.content_sha256 === note.content_sha256, 'file_changed')
      check(file.bytes, 'too_large')
      const { previewUpload } = await import('./preview.ts')
      const preview = await previewUpload(
        note.file_path,
        file.bytes,
        file.content_sha256,
        query.page,
        false,
        b.binding_id + '/' + note.id,
      )
      // Rendering can be slow. Recheck both memberships and the comment before
      // returning any bytes. HTML is always source-only and download is disabled.
      await validate(c, c.pool, b, actor, true)
      check((await currentMember(c.pool, actor, p)).membership_id === membership_id, 'forbidden')
      check((await notes(c, b, note.id)).length, 'not_found')
      return {
        ...preview,
        binding_id: b.binding_id,
        source_type: 'github',
        source_ref: b.full_name,
        commit_sha: sha,
      }
    })
}
