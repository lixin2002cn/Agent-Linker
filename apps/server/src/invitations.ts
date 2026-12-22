import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { id, login } from '@linker/contracts'
import { audit, check, command, derive, hash, member, type Context, type Db } from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { finishTeamSync, prepareTeamSync, teamSync } from './repository-routes.ts'

// Public profile data only. Do not send an OAuth or repository credential here.
export async function githubAccount(target: string) {
  try {
    const res = await fetch('https://api.github.com/users/' + encodeURIComponent(target), {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Agent-Linker' },
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    })
    if (!res.ok) return null
    const user = z.object({ login, id: z.number().int().positive() }).parse(await res.json())
    return user.login === target ? String(user.id) : null
  } catch {
    return null
  }
}

async function resolve(c: Context, target: string) {
  if (c.resolveGithubLogin) return c.resolveGithubLogin(target)
  // Embedded/local servers can run without a public directory. Ambiguity is
  // never resolved by picking the first (or the most recently seen) login.
  const { rows } = await c.pool.query(
    'SELECT github_id FROM users WHERE lower(github_login)=$1 LIMIT 2',
    [target],
  )
  return rows.length === 1 ? (rows[0].github_id as string) : null
}

function manager(role: string) {
  check(['owner', 'admin'].includes(role), 'forbidden')
}

async function verifyTarget(db: Db, p: string, targetId: string | null) {
  const project = (await db.query('SELECT project_type FROM projects WHERE id=$1', [p])).rows[0]
  check(project?.project_type === 'collaborative', 'forbidden')
  check(
    !(
      await db.query(
        'SELECT FROM project_members m JOIN users u ON m.user_id=u.id WHERE m.project_id=$1 AND u.github_id=$2',
        [p, targetId],
      )
    ).rowCount,
    'conflict',
  )
}

export function invitationRoutes(app: FastifyInstance, c: Context) {
  const base = P + '/invitations'
  const fields = 'id,target_github_login,target_github_id,expires_at,created_by'
  const withLink = (row: { id: string }) => {
    const token = derive(c, 'invite:' + row.id)
    return { ...row, token, url: c.origin + '/#/invite/' + token }
  }
  app.get(base, async (req) => {
    const p = projectId(req)
    manager(await member(c.pool, req.actor, p))
    return (
      await c.pool.query(
        `SELECT i.id,i.target_github_login,i.target_github_id,i.expires_at,i.created_by,
          CASE WHEN b.id IS NOT NULL AND i.target_github_id IS NOT NULL THEN coalesce(g.status,'none') END github_status
         FROM invitations i
         JOIN project_members m ON m.project_id=i.project_id AND m.user_id=$2 AND m.role IN ('owner','admin')
         LEFT JOIN repository_bindings b ON b.project_id=i.project_id AND b.retired_at IS NULL
         LEFT JOIN repository_collaborators g ON g.binding_id=b.id AND g.account_id=i.target_github_id
         WHERE i.project_id=$1 AND i.status='pending' AND i.expires_at>now()`,
        [p, req.actor.user],
      )
    ).rows
  })
  app.get(base + '/:id', async (req) => {
    const {
      rows: [invitation],
    } = await c.pool.query(
      `SELECT i.id,i.target_github_login,i.target_github_id,i.expires_at,i.created_by,i.token_hash
       FROM invitations i JOIN project_members m ON m.project_id=i.project_id
       WHERE i.project_id=$1 AND i.id=$2 AND m.user_id=$3 AND m.role IN ('admin','owner')
         AND i.status='pending' AND i.expires_at>clock_timestamp()`,
      [projectId(req), id.parse(params(req).id), req.actor.user],
    )
    check(invitation, 'not_found')
    const { token_hash, ...info } = invitation
    const { token, ...result } = withLink(info)
    check(hash(token) === token_hash, 'conflict')
    return result
  })
  app.get(base + '/target', async (req) => {
    manager(await member(c.pool, req.actor, projectId(req)))
    check(!req.actor.agent && !req.actor.device, 'forbidden')
    const { target_github_login } = z.strictObject({ target_github_login: login }).parse(req.query)
    const target_github_id = await resolve(c, target_github_login)
    check(target_github_id, 'unavailable')
    return { target_github_login, target_github_id }
  })
  app.post(base, async (req) => {
    const p = projectId(req)
    manager(await member(c.pool, req.actor, p))
    const { target_github_login: target, github } = z
      .strictObject({ target_github_login: login, github: teamSync.optional() })
      .parse(req.body)
    const targetId = await resolve(c, target)
    const cmd = requestCommand(req, p)
    const { intent, ...row } = await command(c, cmd, async (db, role) => {
      manager(role)
      check(!github || targetId === github.account_id, 'stale_version')
      await verifyTarget(db, p, targetId)
      await db.query(
        "UPDATE invitations SET status='expired' WHERE project_id=$1 AND status='pending' AND expires_at<=now()",
        [p],
      )
      const previous = (
        await db.query(
          `SELECT ${fields} FROM invitations WHERE project_id=$1 AND status='pending'
           AND (target_github_login=$2 OR target_github_id=$3)`,
          [p, target, targetId],
        )
      ).rows
      if (previous.length) {
        // Neither repeat creation nor a renamed account may retarget an existing link.
        check(previous.length === 1 && previous[0].target_github_id === targetId, 'conflict')
        return { ...previous[0], intent: undefined }
      }
      const iid = crypto.randomUUID()
      const row = (
        await db.query(
          `INSERT INTO invitations(id,project_id,target_github_login,target_github_id,token_hash,created_by)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING ${fields}`,
          [iid, p, target, targetId, hash(derive(c, 'invite:' + iid)), req.actor.user],
        )
      ).rows[0]
      await audit(db, req.actor, p, 'invited', 'invitation', row.id)
      const intent = await prepareTeamSync(c, db, req.actor, p, role, github, targetId, row.id)
      return { ...row, intent }
    })
    return { ...withLink(row as { id: string }), github: await finishTeamSync(c, cmd, intent) }
  })
  // The inviter must review the public numeric identity and confirm the exact
  // account. Check it again when writing, in case the login changed meanwhile.
  for (const method of ['GET', 'POST'] as const)
    app.route({
      method,
      url: base + '/:id/verify',
      handler: async (req) => {
        const p = projectId(req)
        manager(await member(c.pool, req.actor, p))
        const iid = id.parse(params(req).id)
        const pending = `project_id=$1 AND id=$2 AND created_by=$3 AND status='pending'
          AND target_github_id IS NULL AND expires_at>clock_timestamp()`
        const args = [p, iid, req.actor.user]
        const row = (await c.pool.query(`SELECT ${fields} FROM invitations WHERE ${pending}`, args))
          .rows[0]
        check(row, 'not_found')
        const targetId = await resolve(c, row.target_github_login)
        check(targetId, 'unavailable')
        if (method === 'GET') return { ...row, target_github_id: targetId }
        const input = z
          .strictObject({ target_github_id: z.string().regex(/^[1-9]\d{0,18}$/) })
          .parse(req.body)
        check(input.target_github_id === targetId, 'conflict')
        return command(c, requestCommand(req, p), async (db, role) => {
          manager(role)
          await verifyTarget(db, p, targetId)
          const result = await db.query(
            `UPDATE invitations SET target_github_id=$4 WHERE ${pending} RETURNING ${fields}`,
            [...args, targetId],
          )
          check(result.rowCount, 'conflict')
          await audit(db, req.actor, p, 'invitation.verified', 'invitation', iid)
          return result.rows[0]
        })
      },
    })
  // Both inbox and direct links are scoped by the verified numeric GitHub identity.
  const pendingForRecipient = `SELECT i.id, i.project_id, p.name project_name, p.prefix,
       sender.github_login invited_by, i.expires_at
       FROM invitations i JOIN projects p ON p.id=i.project_id
       JOIN users sender ON sender.id=i.created_by
       JOIN users recipient ON recipient.github_id=i.target_github_id
       WHERE recipient.id=$1 AND i.status='pending' AND i.expires_at>clock_timestamp()
         AND p.archived_at IS NULL`
  app.get(
    '/api/v1/me/invitations',
    async (req) =>
      (await c.pool.query(pendingForRecipient + ' ORDER BY i.created_at DESC', [req.actor.user])).rows,
  )
  app.get('/api/v1/invitations/:token', async (req, reply) => {
    check(!req.actor.agent && !req.actor.device, 'forbidden')
    reply.header('Cache-Control', 'no-store')
    const {
      rows: [invitation],
    } = await c.pool.query(pendingForRecipient + ' AND i.token_hash=$2', [
      req.actor.user,
      hash(params(req).token),
    ])
    check(invitation, 'not_found')
    return invitation
  })
  for (const action of ['accept', 'reject', 'revoke'] as const) {
    const respond = (inbox: boolean) => async (req: FastifyRequest) => {
      const t = inbox ? id.parse(params(req).id) : params(req).token
      const byId = inbox || (action === 'revoke' && id.safeParse(t).success)
      // A consumed link is never an authentication or membership grant, even with a replayed key.
      const cmd = { ...requestCommand(req), path: (inbox ? 'inbox:' : '') + action + ':' + hash(t) }
      const { intent, ...result } = await command(c, cmd, async (db) => {
        // Keep the same lock order as revoking invitations during a member handoff.
        await db.query(
          `SELECT id FROM projects WHERE id=(SELECT project_id FROM invitations
               WHERE ${byId ? 'id' : 'token_hash'}=$1) FOR UPDATE`,
          [byId ? t : hash(t)],
        )
        const inv = (
          await db.query(
            `SELECT *,expires_at>clock_timestamp() valid FROM invitations WHERE ${byId ? 'id' : 'token_hash'}=$1 FOR UPDATE`,
            [byId ? t : hash(t)],
          )
        ).rows[0]
        check(inv, 'not_found')
        const role = action === 'revoke' ? await member(db, req.actor, inv.project_id) : ''
        if (action === 'revoke') manager(role)
        else
          check(
            (
              await db.query('SELECT 1 FROM users WHERE id=$1 AND github_id=$2', [
                req.actor.user,
                inv.target_github_id,
              ])
            ).rowCount,
            'forbidden',
          )
        check(inv.status === 'pending' && inv.valid, 'conflict')
        if (action === 'accept') {
          await verifyTarget(db, inv.project_id, inv.target_github_id)
          await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'member')", [
            inv.project_id,
            req.actor.user,
          ])
          await db.query(
            "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'members.changed',$2)",
            [inv.project_id, req.actor.user],
          )
        }
        const status = { accept: 'accepted', reject: 'rejected', revoke: 'revoked' }[action]
        await db.query('UPDATE invitations SET status=$1 WHERE id=$2', [status, inv.id])
        await audit(db, req.actor, inv.project_id, status, 'invitation', inv.id)
        const github =
          action === 'revoke'
            ? z.strictObject({ github: teamSync.optional() }).parse(req.body ?? {}).github
            : undefined
        const intent = await prepareTeamSync(
          c,
          db,
          req.actor,
          inv.project_id,
          role,
          github,
          inv.target_github_id,
        )
        return { project_id: inv.project_id, status, intent }
      })
      return { ...result, github: await finishTeamSync(c, cmd, intent) }
    }
    app.post('/api/v1/invitations/:token/' + action, respond(false))
    if (action !== 'revoke') app.post('/api/v1/me/invitations/:id/' + action, respond(true))
  }
}
