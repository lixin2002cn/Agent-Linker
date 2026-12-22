import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { id, name, text, repoName, type Member, type Project } from '@linker/contracts'
import { check, command, tx, audit, hash, member, type Actor, type Db, type Context } from './db.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { advance, locked, reassign, release } from './tasks.ts'
import { repositoryRoutes, prepareTeamSync, finishTeamSync, teamSync } from './repository-routes.ts'
import { binding,guardLegacySourceChange } from './github.ts'
import { controls } from './controls.ts'

const settings = z.strictObject({
  name,
  color: z.enum(['blue', 'teal', 'violet', 'orange', 'rose', 'gray']),
  description: z.string().trim().max(1500),
  repository: z.string().max(200).nullable(),
  default_branch: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$/u)
    .refine(
      (b) =>
        !b.includes('..') &&
        b.split('/').every((s) => s && !s.startsWith('.') && !s.endsWith('.') && !s.endsWith('.lock')),
    )
    .nullable(),
  code_policy: z.enum(['standard', 'managers', 'off']),
  code_repository: z.string().min(1).max(200).nullable(),
})
const membership = z.strictObject({
  action: z.enum(['remove', 'leave', 'admin', 'member', 'owner']),
  impact: z.string().length(64),
  replacement: id.optional(),
  github: teamSync.optional(),
})

export async function checkWritePolicy(db: Db|Context['pool'], p: string, repo: string, role?: string) {
  const {
    rows: [rule],
  } = await db.query<Pick<Project, 'code_policy' | 'code_repository'>>(
    'SELECT code_policy,code_repository FROM projects WHERE id=$1',
    [p],
  )
  check(rule && rule.code_policy !== 'off', 'forbidden')
  if (rule.code_repository) check(rule.code_repository === repo, 'forbidden')
  if (role && rule.code_policy === 'managers') check(role !== 'member', 'forbidden')
}

async function impact(db: Db, p: string, actor: Actor, uid: string) {
  check(!actor.agent && !actor.device, 'forbidden')
  const role = await member(db, actor, p, true)
  const {
    rows: [person],
  } = await db.query<Member & { joined: string; github_id: string }>(
    `SELECT m.role,m.membership_id,m.joined_at::text joined,u.id,u.github_id,u.github_login,u.display_name
       FROM project_members m JOIN users u ON u.id=m.user_id WHERE project_id=$1 AND m.user_id=$2`,
    [p, uid],
  )
  check(person, 'not_found')
  const self = actor.user === uid
  check(
    person.role !== 'owner' &&
      (self || role === 'owner' || (role === 'admin' && person.role === 'member')),
    'forbidden',
  )
  const { rows: agents } = await db.query(
    `SELECT a.id,a.name,pa.auth_version,jsonb_array_length(pa.shared_dirs_json) directories
       FROM project_agents pa JOIN agents a ON pa.agent_id=a.id
      WHERE pa.project_id=$1 AND pa.enabled AND a.owner_id=$2 ORDER BY a.id`,
    [p, uid],
  )
  const { rows: tasks } = await db.query(
    `SELECT t.id,t.seq_no,t.version,t.title,t.stage,t.owner_id=$2 responsible,
       coalesce(t.assignee_user_id=$2 OR a.owner_id=$2,false) executing
       FROM tasks t LEFT JOIN agents a ON a.id=t.assignee_agent_id
      WHERE t.project_id=$1 AND t.stage NOT IN ('done','cancelled','cancelling')
        AND (t.owner_id=$2 OR t.assignee_user_id=$2 OR a.owner_id=$2) ORDER BY t.seq_no`,
    [p, uid],
  )
  const { rows: approvals } = await db.query(
    `SELECT id FROM approvals WHERE project_id=$1 AND status IN ('pending','approved')
        AND (requester_id=$2 OR approver_id=$2 OR task_id=ANY($3::uuid[])) ORDER BY id`,
    [p, uid, tasks.map((t) => t.id)],
  )
  const { rows: invites } = await db.query(
    "SELECT id FROM invitations WHERE project_id=$1 AND created_by=$2 AND status='pending' ORDER BY id",
    [p, uid],
  )
  const {
    rows: [project],
  } = await db.query('SELECT owner_id,settings_version FROM projects WHERE id=$1', [p])
  return {
    role,
    person,
    agents,
    tasks,
    owner_id: project.owner_id,
    approvals: approvals.length,
    invites: invites.length,
    impact: hash(
      JSON.stringify([p, actor.user, role, person, project, agents, tasks, approvals, invites]),
    ),
  }
}

async function changeMembership(
  db: Db,
  actor: Actor,
  p: string,
  uid: string,
  input: z.infer<typeof membership>,
) {
  const info = await impact(db, p, actor, uid)
  check(info.impact === input.impact, 'stale_version')
  const { action, replacement } = input
  const self = actor.user === uid
  check(self === (action === 'leave'), 'forbidden')
  if (action === 'leave' || action === 'remove') {
    if (info.tasks.length) {
      // A departing member cannot delegate their responsibilities to an arbitrary colleague.
      check(replacement && replacement !== uid && (!self || replacement === info.owner_id))
      await member(db, { user: replacement }, p)
      for (const affected of info.tasks) {
        const t = await locked(db, p, affected.id)
        if (affected.responsible) {
          await db.query('UPDATE tasks SET owner_id=$2 WHERE id=$1', [t.id, replacement])
          t.owner_id = replacement
        }
        if (affected.executing && t.stage !== 'in_review') {
          await reassign(db, actor, t, {
            assignee_user_id: replacement,
            dispatch: false,
            reason: '成员退出项目，任务交接',
          }, 'member_exit')
        } else {
          // A submitted delivery still belongs to the original round and can be reviewed.
          if (affected.executing)
            await db.query('UPDATE tasks SET assignee_user_id=$2,assignee_agent_id=NULL WHERE id=$1', [
              t.id,
              replacement,
            ])
          await advance(db, actor, t, t.stage, 'member_handoff', { previous: uid, replacement })
        }
      }
    }
    await db.query(
      `UPDATE approvals SET status='revoked' WHERE project_id=$1 AND status IN ('pending','approved')
          AND (requester_id=$2 OR approver_id=$2 OR task_id=ANY($3::uuid[]))`,
      [p, uid, info.tasks.map((t) => t.id)],
    )
    await db.query(
      `UPDATE project_agents pa SET enabled=false,auth_version=auth_version+1,work_dir_alias=NULL,shared_dirs_json='[]'
       FROM agents a WHERE pa.agent_id=a.id AND pa.project_id=$1 AND a.owner_id=$2 AND pa.enabled`,
      [p, uid],
    )
    await db.query(
      "UPDATE invitations SET status='revoked' WHERE project_id=$1 AND created_by=$2 AND status='pending'",
      [p, uid],
    )
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [p, uid])
  } else {
    check(info.role === 'owner' && action !== info.person.role, 'forbidden')
    if (action === 'owner') {
      await db.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2", [
        p,
        actor.user,
      ])
      await db.query('UPDATE projects SET owner_id=$2 WHERE id=$1', [p, uid])
    }
    if (action === 'member') {
      await db.query(
        "UPDATE approvals SET status='revoked' WHERE project_id=$1 AND approver_id=$2 AND status='approved'",
        [p, uid],
      )
      await db.query(
        "UPDATE invitations SET status='revoked' WHERE project_id=$1 AND created_by=$2 AND status='pending'",
        [p, uid],
      )
    }
    await db.query('UPDATE project_members SET role=$3 WHERE project_id=$1 AND user_id=$2', [
      p,
      uid,
      action,
    ])
  }
  await audit(db, actor, p, 'membership.' + action, 'member', uid)
  await db.query(
    "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'members.changed',$2)",
    [p, actor.user],
  )
  return { id: uid, action, target: info.person.github_id }
}

export function managementRoutes(app: FastifyInstance, c: Context) {
  repositoryRoutes(app,c)
  // Empty projects have an append-only creation audit. Archive only their workspace
  // entry. Releasing the original prefix does not remove any external resources.
  app.delete(P, async (req) => {
    const p = projectId(req)
    const cmd = requestCommand(req, p)
    return command(c, cmd, async (db, role) => {
      check(role === 'owner' && !req.actor.agent && !req.actor.device, 'forbidden')
      const { prefix } = z.strictObject({ prefix: z.string() }).parse(req.body)
      const { rowCount } = await db.query(
        `UPDATE projects SET archived_at=clock_timestamp(),prefix='X'||upper(substr(replace(id::text,'-',''),1,11))
         WHERE id=$1 AND owner_id=$2 AND prefix=$3 AND settings_version=$4 AND archived_at IS NULL
           AND NOT EXISTS(SELECT FROM project_members WHERE project_id=$1 AND user_id<>$2)
           AND NOT EXISTS(SELECT FROM invitations WHERE project_id=$1 AND status='pending' AND expires_at>clock_timestamp())
           AND NOT EXISTS(SELECT FROM project_agents WHERE project_id=$1 AND enabled)
           AND NOT EXISTS(SELECT FROM repository_operations WHERE project_id=$1 AND state='review')
           AND NOT EXISTS(SELECT FROM repository_collaborators c JOIN repository_bindings b ON c.binding_id=b.id
                 WHERE b.project_id=$1 AND (c.owned OR c.status='review'))
           AND NOT EXISTS(SELECT FROM tasks WHERE project_id=$1)
           AND NOT EXISTS(SELECT FROM file_comments WHERE project_id=$1)
           AND NOT EXISTS(SELECT FROM space_files WHERE project_id=$1)
           AND NOT EXISTS(SELECT FROM discussion_files WHERE project_id=$1 AND withdrawn_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()))
           AND NOT EXISTS(SELECT FROM project_rooms WHERE project_id=$1 AND last_seq>0)
           AND NOT EXISTS(SELECT FROM chat_messages WHERE project_id=$1)
           AND NOT EXISTS(SELECT FROM member_workspaces WHERE project_id=$1 AND drafts<>'{}')
           AND feishu_webhook_url IS NULL`,
        [p, req.actor.user, prefix, cmd.version],
      )
      check(rowCount, 'conflict')
      await db.query(
        "UPDATE invitations SET status='expired' WHERE project_id=$1 AND status='pending'",
        [p],
      )
      await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [
        p,
        req.actor.user,
      ])
      await audit(db, req.actor, p, 'project.archived', 'project', p)
      return { id: p }
    })
  })
  app.patch(P + '/settings', async (req) => {
    const p = projectId(req)
    const cmd = requestCommand(req, p)
    return command(c, cmd, async (db, role) => {
      check(role !== 'member' && !req.actor.agent && !req.actor.device, 'forbidden')
      const b = settings.parse(req.body)
      const {
        rows: [old],
      } = await db.query(
        'SELECT settings_version,code_policy,code_repository,git_source,repo_full_name,default_branch FROM projects WHERE id=$1',
        [p],
      )
      check(cmd.version === old.settings_version, 'stale_version', old.settings_version)
      const allowed = c.fileSources?.[p]
      const changedSource = b.repository !== (old.git_source ?? old.repo_full_name)
      if (await binding(db,p)) {
        check(!changedSource && b.default_branch===old.default_branch,'forbidden')
        check(b.code_repository===old.code_repository && (b.code_policy==='off'||b.code_repository),'forbidden')
      } else if(changedSource) await guardLegacySourceChange(db,p)
      if (changedSource && b.repository)
        check(
          allowed && (Object.hasOwn(allowed.git, b.repository) || allowed.github.includes(b.repository)),
          'forbidden',
        )
      const local = b.repository && !b.repository.includes('/') ? b.repository : null
      const remote = b.repository?.includes('/') ? repoName.parse(b.repository) : null
      if (b.code_repository !== old.code_repository) {
        check(!(await db.query(
          "SELECT FROM approvals WHERE project_id=$1 AND kind='code_write' AND status='used' AND stop_confirmed_at IS NULL",
          [p],
        )).rowCount, 'conflict')
        if (b.code_repository) check(controls(c, p).repositories.includes(b.code_repository), 'forbidden')
      }
      if (old.code_policy !== b.code_policy || old.code_repository !== b.code_repository) {
        // A tighter scope or a new approver group always requires fresh approval.
        await db.query(
          "UPDATE approvals SET status='revoked' WHERE project_id=$1 AND kind='code_write' AND status IN ('pending','approved')",
          [p],
        )
      }
      const {
        rows: [out],
      } = await db.query(
        `UPDATE projects SET name=$2,color=$3,description=$4,repo_full_name=$5,git_source=$6,
        default_branch=$7,code_policy=$8,code_repository=$9 WHERE id=$1 RETURNING id,settings_version`,
        [
          p,
          b.name,
          b.color,
          b.description,
          remote,
          local,
          b.repository && !changedSource ? b.default_branch : null,
          b.code_policy,
          b.code_repository,
        ],
      )
      await audit(db, req.actor, p, 'settings.updated', 'project', p, out.settings_version)
      await db.query(
        "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'files.changed',$2)",
        [p, req.actor.user],
      )
      return out
    })
  })
  const route = P + '/members/:id'
  app.get(route + '/impact', async (req) =>
    tx(c.pool, (db) => impact(db, projectId(req), req.actor, id.parse(params(req).id))),
  )
  app.post(route + '/change', async (req) => {
    const p = projectId(req)
    const cmd = requestCommand(req, p)
    const { intent, ...result } = await command(c, cmd, async (db, role) => {
      const input = membership.parse(req.body)
      check(!input.github || input.action === 'remove', 'forbidden')
      const { target, ...out } = await changeMembership(
        db,
        req.actor,
        p,
        id.parse(params(req).id),
        input,
      )
      return { ...out, intent: await prepareTeamSync(c, db, req.actor, p, role, input.github, target) }
    })
    return { ...result, github: await finishTeamSync(c, cmd, intent) }
  })
  // An ex-member may acknowledge their own outstanding stop without reopening the project.
  const stops = '/api/v1/me/stops'
  app.get(
    stops,
    async (req) =>
      (
        await c.pool.query(
          `SELECT a.id,t.seq_no,p.prefix,a.stop_requested_at FROM attempts a JOIN tasks t ON t.id=a.task_id
     JOIN projects p ON p.id=t.project_id WHERE a.user_id=$1 AND a.agent_id IS NULL AND a.status='stopping'
       AND NOT EXISTS (SELECT FROM project_members m WHERE m.project_id=p.id AND m.user_id=$1)
     ORDER BY a.stop_requested_at`,
          [req.actor.user],
        )
      ).rows,
  )
  app.post(stops + '/:id/confirm-manual', async (req) =>
    command(c, requestCommand(req), async (db) => {
      const aid = id.parse(params(req).id)
      const note = z.strictObject({ note: text }).parse(req.body).note
      const {
        rows: [item],
      } = await db.query(
        `SELECT t.project_id,t.id FROM attempts a JOIN tasks t ON a.task_id=t.id JOIN projects p ON t.project_id=p.id
         WHERE a.id=$1 AND a.user_id=$2 AND a.agent_id IS NULL AND a.status='stopping' FOR UPDATE OF p`,
        [aid, req.actor.user],
      )
      check(item && !req.actor.agent && !req.actor.device, 'forbidden')
      check(
        !(
          await db.query('SELECT FROM project_members WHERE project_id=$1 AND user_id=$2', [
            item.project_id,
            req.actor.user,
          ])
        ).rowCount,
        'forbidden',
      )
      const t = await locked(db, item.project_id, item.id)
      const result = await db.query(
        `UPDATE attempts SET status='stopped',stop_confirmed_at=clock_timestamp(),stop_proof_json=$3
       WHERE id=$1 AND user_id=$2 AND external_job_id IS NULL AND status='stopping'`,
        [aid, req.actor.user, { note, confirmed_by: req.actor.user }],
      )
      check(result.rowCount, 'conflict')
      const next = await advance(db, req.actor, t, t.stage, 'stopped', { attempt_id: aid, note })
      if (!c.recovery) await release(db, { user: t.owner_id }, next)
      return { id: aid }
    }),
  )
}
