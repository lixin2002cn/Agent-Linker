import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  id,
  repoName,
  fingerprint,
  type GitHubPlan,
  type GitHubCollaborator,
  type GithubSyncResult,
} from '@linker/contracts'
import {
  audit,
  canonical,
  check,
  command,
  hash,
  member,
  type Db,
  type Actor,
  type Context,
  type Command,
} from './db.ts'
import { P, projectId, requestCommand } from './projects.ts'
import {
  accountId,
  binding,
  scoped,
  validate,
  type Binding,
  type Repository,
  type Permission,
} from './github.ts'
import { verifiedRepository, exact } from './git.ts'
import { controls } from './controls.ts'
import { repositoryHistory } from './repository-history.ts'

const change = z.strictObject({
  action: z.enum(['connect', 'create', 'disconnect']),
  repository: z.string().trim().max(255).optional(),
  branch: z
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
    .optional(),
  write_repository: z.string().max(200).optional(),
})
const confirm = change.extend({ impact_hash: fingerprint, confirm_write: z.boolean().optional() })
const collab = z.strictObject({
  binding_id: id,
  account_id: accountId,
  action: z.enum(['grant', 'revoke', 'refresh', 'retain']),
  review_hash: fingerprint.optional(),
})
export const teamSync = z.strictObject({
  binding_id: id,
  settings_version: z.int().positive(),
  account_id: accountId,
  invitation_id: accountId.optional(),
})
const visibility = z.strictObject({ binding_id: id, private: z.boolean(), confirm_name: repoName })
type Query = Context['pool'] | Db

async function settings(c: Context, db: Query, p: string, actor: Actor, role: string) {
  const {
    rows: [project],
  } = await db.query(
    `SELECT s.settings_version,s.git_source,s.repo_full_name,s.default_branch,s.code_policy,s.code_repository,
       u.github_id,m.membership_id FROM projects s JOIN users u ON u.id=$2
       JOIN project_members m ON m.project_id=s.id AND m.user_id=u.id WHERE s.id=$1`,
    [p, actor.user],
  )
  check(project && !actor.device && !actor.agent, 'forbidden')
  const scope = role === 'member' ? undefined : scoped(c, p, project.github_id, role === 'owner')
  return { project, scope, current: await binding(db, p) }
}
type State = Awaited<ReturnType<typeof settings>>

async function participants(db: Query, p: string, current?: Binding): Promise<GitHubCollaborator[]> {
  return (
    await db.query(
      `WITH team AS (
       SELECT u.github_id account_id,u.github_login login,'member' site,u.id user_id FROM project_members m
       JOIN users u ON u.id=m.user_id WHERE m.project_id=$1
       UNION ALL SELECT target_github_id,target_github_login,'invited',NULL FROM invitations
       WHERE project_id=$1 AND status='pending' AND target_github_id IS NOT NULL AND expires_at>clock_timestamp()
     ), granted AS (SELECT * FROM repository_collaborators WHERE binding_id=$2)
     SELECT DISTINCT ON (coalesce(t.account_id,g.account_id)) coalesce(t.account_id,g.account_id) account_id,
       t.user_id,coalesce(t.login,g.login) login,coalesce(t.site,'removed') site,coalesce(g.status,'none') status,
       coalesce(g.owned,false) owned,g.last_error,g.checked_at,g.invitation_id,g.observed_invitation_id,g.observed_access,g.review_hash
     FROM team t FULL JOIN granted g ON g.account_id=t.account_id
     ORDER BY coalesce(t.account_id,g.account_id),t.site DESC`,
      [p, current?.id],
    )
  ).rows
}
const checks = async (db: Query, p: string) =>
  (
    await db.query(
      "SELECT id,operation,target,created_at,repo_id,account_id,invitation_id FROM repository_operations WHERE project_id=$1 AND state='review' ORDER BY created_at",
      [p],
    )
  ).rows

// This receipt survives a network interruption or rollback. A manager must
// reconcile an uncertain outcome before replacing the destination.
async function issue<T>(
  c: Context,
  db: Db,
  p: string,
  actor: Actor,
  b: Binding | undefined,
  operation: string,
  target: string,
  send: () => Promise<T>,
  account?: string,
  invitation?: string,
) {
  const {
    rows: [op],
  } = await c.pool.query(
    'INSERT INTO repository_operations(project_id,binding_id,actor_id,operation,target,repo_id,account_id,invitation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [
      p,
      b?.id,
      actor.user,
      operation,
      target,
      operation === 'create' ? null : b?.repo_id,
      account,
      invitation,
    ],
  )
  const result = await send()
  // Preserve an actual provider receipt independently of the local transaction.
  // A timeout without one must never be interpreted as proof of ownership.
  if (operation === 'invite' || operation === 'create') {
    const granted = operation === 'invite' ? accountId.parse(result) : null
    const created = operation === 'create' ? z.object({ id: accountId }).parse(result).id : null
    await c.pool.query(
      'UPDATE repository_operations SET invitation_id=coalesce($2,invitation_id),repo_id=coalesce($3,repo_id) WHERE id=$1',
      [op.id, granted, created],
    )
  }
  await db.query(
    "UPDATE repository_operations SET state='completed',checked_at=clock_timestamp() WHERE id=$1",
    [op.id],
  )
  return result
}

async function plan(c: Context, db: Db, p: string, state: State, b: z.infer<typeof change>) {
  const { project, scope, current } = state
  let repo: Repository | undefined,
    created = false
  const after: GitHubPlan['after'] = { read: null, write: b.write_repository ?? null }
  if (b.action !== 'disconnect') {
    check(scope, 'forbidden')
    const identity = await scope.service.identity()
    check(identity.id === project.github_id, 'forbidden')
    if (b.action === 'create') {
      check(scope.create && !b.branch, 'forbidden')
      const name = z
        .string()
        .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/)
        .parse(b.repository)
      after.read = identity.login + '/' + name
      after.private = true
    } else {
      const name = repoName.parse(
        b.repository
          ?.replace(/^https:\/\/github\.com\//i, '')
          .replace(/\/$/, '')
          .replace(/\.git$/, ''),
      )
      const expected = Object.keys(scope.repositories).find(
        (key) => scope.repositories[key].toLowerCase() === name.toLowerCase(),
      )
      created = !!(
        current?.created_here &&
        scope.create &&
        current.principal === identity.id &&
        current.full_name.toLowerCase() === name.toLowerCase()
      )
      check(expected || created, 'forbidden')
      repo = await scope.service.inspect(name)
      check(
        (repo.id === expected || (created && current?.repo_id === repo.id)) &&
          repo.full_name.toLowerCase() === name.toLowerCase(),
        'forbidden',
      )
      if (b.branch) await scope.service.branch(repo, b.branch)
      await exact(await verifiedRepository(c, p, scope.service, repo, true))
      Object.assign(after, {
        read: repo.full_name,
        repo_id: repo.id,
        private: repo.private,
        branch: b.branch ?? repo.default_branch,
      })
    }
  } else check(!b.branch && !b.repository && !b.write_repository)
  if (b.write_repository) check(controls(c, p).repositories.includes(b.write_repository), 'forbidden')
  const { rows: tasks } = await db.query(
    `SELECT id,version,seq_no,title,stage FROM tasks WHERE project_id=$1 AND requires_code_write AND stage NOT IN ('done','cancelled') ORDER BY seq_no`,
    [p],
  )
  const { rows: approvals } = await db.query(
    `SELECT id,status,op_state,scope_json->>'repo' repo FROM approvals WHERE project_id=$1 AND kind='code_write'
      AND (status IN ('pending','approved') OR (status='used' AND stop_confirmed_at IS NULL)) ORDER BY id`,
    [p],
  )
  const { rows: invites } = await db.query(
    `SELECT id,target_github_login login,target_github_id FROM invitations WHERE project_id=$1
       AND status='pending' AND expires_at>clock_timestamp() ORDER BY id`,
    [p],
  )
  const grants = (await participants(db, p, current)).filter(
    (x) => x.status !== 'none' && x.status !== 'revoked',
  )
  const pending = await checks(db, p)
  const before = {
    read: project.git_source ?? project.repo_full_name,
    write: project.code_policy === 'off' ? null : (project.code_repository ?? '服务端已登记的仓库'),
  }
  const summary = { before, after, tasks, approvals, invites, grants, review: pending.length }
  const impact_hash = hash(canonical([project, current?.id, b, summary, pending]))
  return { out: { ...summary, impact_hash }, created, repo }
}

async function changed(db: Db, p: string, actor: Actor, action: string) {
  await audit(db, actor, p, 'github.' + action, 'project', p)
  await db.query(
    "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'files.changed',$2)",
    [p, actor.user],
  )
}
async function apply(
  c: Context,
  db: Db,
  p: string,
  actor: Actor,
  state: State,
  input: z.infer<typeof confirm>,
) {
  const { impact_hash, confirm_write, ...b } = input
  const { out, created, repo: existing } = await plan(c, db, p, state, b)
  check(impact_hash === out.impact_hash, 'stale_version')
  check(!out.review && !out.approvals.some((a) => a.status === 'used'), 'conflict')
  const { scope, project, current } = state
  const same = existing && current?.repo_id === existing.id
  check(same || !out.grants.some((x) => x.owned || x.status === 'review'), 'conflict')
  check(!b.write_repository || confirm_write, 'forbidden')
  let repo = existing
  if (b.action === 'create') {
    repo = await issue(c, db, p, actor, current, 'create', out.after.read!, () =>
      scope!.service.create(b.repository!),
    )
    check(repo.private && repo.full_name.toLowerCase() === out.after.read?.toLowerCase(), 'conflict')
    await exact(await verifiedRepository(c, p, scope!.service, repo, true))
  }
  if (!same) {
    await db.query(
      'UPDATE repository_bindings SET retired_at=clock_timestamp() WHERE project_id=$1 AND retired_at IS NULL',
      [p],
    )
    await db.query(
      "UPDATE file_source_bindings SET retired_at=clock_timestamp() WHERE project_id=$1 AND source_type='github' AND retired_at IS NULL",
      [p],
    )
  }
  if (repo) {
    const values = [
      p,
      repo.id,
      repo.full_name,
      project.github_id,
      project.membership_id,
      b.action === 'create' || created,
      repo.private,
      repo.admin,
      repo.default_branch,
    ]
    if (same)
      await db.query(
        `UPDATE repository_bindings SET full_name=$3,principal=$4,membership_id=$5,created_here=$6,
      private=$7,admin=$8,default_branch=$9,checked_at=clock_timestamp(),last_error=NULL
      WHERE project_id=$1 AND repo_id=$2 AND retired_at IS NULL`,
        values,
      )
    else
      await db.query(
        `INSERT INTO repository_bindings(project_id,repo_id,full_name,principal,membership_id,
       created_here,private,admin,default_branch,generation)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce(max(generation),0)+1 FROM repository_bindings WHERE project_id=$1`,
        values,
      )
  }
  await db.query(
    "UPDATE approvals SET status='revoked' WHERE project_id=$1 AND kind='code_write' AND status IN ('pending','approved')",
    [p],
  )
  // Only this verified binding may intentionally keep a same-named branch.
  if (b.branch && repo)
    await db.query(
      "SELECT set_config('agent_linker.verified_branch', jsonb_build_array($1::uuid,$2::text,$3::text)::text, true)",
      [p, repo.full_name, b.branch],
    )
  const {
    rows: [result],
  } = await db.query(
    `UPDATE projects SET repo_full_name=$2,git_source=NULL,default_branch=$3,code_repository=$4,
      code_policy=CASE WHEN $4::text IS NULL THEN 'off' ELSE 'managers' END WHERE id=$1 RETURNING settings_version`,
    [p, repo?.full_name, b.branch, b.write_repository],
  )
  await changed(db, p, actor, b.action)
  return result
}

export function repositoryRoutes(app: FastifyInstance, c: Context) {
  const base = P + '/github'
  repositoryHistory(app, c, base + '/history')
  app.get(base, async (req) => {
    const p = projectId(req),
      actor = req.actor,
      role = await member(c.pool, actor, p)
    const { scope, project, current } = await settings(c, c.pool, p, actor, role)
    const verified = current ? await validate(c, c.pool, current, actor).catch(() => null) : null
    const can_manage = !!(current && current.principal === project.github_id && verified?.repo.admin)
    return {
      settings_version: project.settings_version,
      connected: !!current,
      readable: !!verified,
      can_create: !!scope?.create,
      can_manage,
      can_sync: !!(can_manage && verified?.repo.personal && verified.repo.private && !c.recovery),
      allowed: Object.values(scope?.repositories ?? {}),
      last_error: current && !verified ? '请核对仓库授权、数字 ID 与协作者权限。' : undefined,
      current: current && {
        id: current.id,
        generation: current.generation,
        repo_id: current.repo_id,
        full_name: current.full_name,
        private: verified?.repo.private ?? current.private,
        personal: verified?.repo.personal,
        principal: current.principal,
        admin: verified?.repo.admin ?? current.admin,
        default_branch: verified?.repo.default_branch ?? current.default_branch,
        checked_at: current.checked_at,
      },
      members: role === 'member' ? [] : await participants(c.pool, p, current),
      operations: role === 'member' ? [] : await checks(c.pool, p),
    }
  })
  for (const route of ['preview', 'bind', 'visibility', 'collaborators', 'review'] as const)
    app.post(base + '/' + route, async (req) => {
      const p = projectId(req),
        cmd = requestCommand(req, p),
        actor = req.actor
      return command(c, cmd, async (db, role) => {
        check(!c.recovery, 'unavailable')
        check(['owner', 'admin'].includes(role), 'forbidden')
        const state = await settings(c, db, p, actor, role)
        const { current, project } = state
        check(project.settings_version === cmd.version, 'stale_version', project.settings_version)
        if (route === 'preview') return (await plan(c, db, p, state, change.parse(req.body))).out
        if (route === 'bind') return apply(c, db, p, actor, state, confirm.parse(req.body))
        if (route === 'review') {
          const body = z.strictObject({ id, checked: z.literal(true) }).parse(req.body)
          const {
            rows: [op],
          } = await db.query(
            "SELECT * FROM repository_operations WHERE id=$1 AND project_id=$2 AND state='review' FOR UPDATE",
            [body.id, p],
          )
          check(op, 'not_found')
          let evidence: object
          if (op.operation === 'create') {
            const scope = state.scope
            check(scope?.create && op.actor_id === actor.user, 'forbidden')
            const user = await scope.service.identity()
            check(user.id === project.github_id && op.target.split('/')[0] === user.login, 'forbidden')
            const actual = await scope.service.inspect(op.target)
            check(
              actual.full_name.toLowerCase() === op.target.toLowerCase() &&
                actual.admin &&
                (!op.repo_id || op.repo_id === actual.id),
              'conflict',
            )
            evidence = { repo_id: actual.id, private: actual.private, full_name: actual.full_name }
          } else {
            check(
              current &&
                current.id === op.binding_id &&
                current.principal === project.github_id &&
                (!op.repo_id || current.repo_id === op.repo_id),
              'forbidden',
            )
            const { service, repo } = await validate(c, db, current, actor)
            check(repo.admin, 'forbidden')
            if (op.operation === 'visibility') {
              check(role === 'owner' && op.target === repo.full_name, 'forbidden')
              await db.query(
                'UPDATE repository_bindings SET private=$2,checked_at=clock_timestamp() WHERE id=$1',
                [current.id, repo.private],
              )
              await db.query('UPDATE projects SET settings_version=settings_version+1 WHERE id=$1', [p])
              evidence = { repo_id: repo.id, private: repo.private }
            } else {
              check(
                ['invite', 'revoke'].includes(op.operation) && repo.personal && op.account_id,
                'conflict',
              )
              const remote = await service.access(repo, op.target, op.account_id)
              const result = await saveObserved(
                db,
                current,
                op.account_id,
                op.target,
                remote,
                op.invitation_id,
                true,
              )
              // A completed read is not proof the earlier write succeeded.
              // Keep the intended action visible for an explicit retry.
              const unmet =
                (op.operation === 'invite' && remote.access === 'none') ||
                (op.operation === 'revoke' && result.owned)
              if (unmet) {
                await db.query(
                  `UPDATE repository_collaborators SET status='failed',last_error=$3
                   WHERE binding_id=$1 AND account_id=$2`,
                  [
                    current.id,
                    op.account_id,
                    op.operation === 'invite'
                      ? 'GitHub 未显示邀请或访问权限。请核对目标后重试同步。'
                      : 'GitHub 仍显示本项目的邀请或访问权限。请重试撤权。',
                  ],
                )
              }
              evidence = {
                repo_id: repo.id,
                account_id: op.account_id,
                access: remote.access,
                invitation_id: remote.invitation ?? null,
                status: unmet ? 'failed' : result.status,
              }
            }
          }
          await db.query(
            "UPDATE repository_operations SET state='checked',checked_at=clock_timestamp(),checked_by=$2,evidence=$3 WHERE id=$1",
            [body.id, actor.user, evidence],
          )
          await changed(db, p, actor, 'checked')
          return { state: 'checked', evidence }
        }
        check(current && current.principal === project.github_id, 'forbidden')
        check(!(await checks(db, p)).length, 'conflict')
        const { service, repo } = await validate(c, db, current, actor)
        check(repo.admin, 'forbidden')
        if (route === 'visibility') {
          const b = visibility.parse(req.body)
          check(
            role === 'owner' && current.id === b.binding_id && b.confirm_name === repo.full_name,
            'forbidden',
          )
          check(b.private !== repo.private, 'conflict')
          const next = await issue(c, db, p, actor, current, 'visibility', repo.full_name, () =>
            service.visibility(repo, b.private),
          )
          check(next.id === current.repo_id && next.private === b.private, 'conflict')
          await db.query(
            'UPDATE repository_bindings SET private=$2,checked_at=clock_timestamp() WHERE id=$1',
            [current.id, next.private],
          )
          await db.query('UPDATE projects SET settings_version=settings_version+1 WHERE id=$1', [p])
          await changed(db, p, actor, 'visibility')
          return { private: next.private }
        }
        check(repo.personal, 'forbidden')
        return synchronize(c, db, p, actor, current, collab.parse(req.body), { service, repo })
      })
    })
}

type LinkedAction = z.infer<typeof teamSync> & {
  project: string
  action: 'grant' | 'revoke'
  site_invitation?: string
  manager_membership: string
}

// Save the local decision under the project lock. The GitHub request runs only
// after that transaction commits, so a slow provider cannot delay loss of access.
export async function prepareTeamSync(
  c: Context,
  db: Db,
  actor: Actor,
  p: string,
  role: string,
  input: z.infer<typeof teamSync> | undefined,
  target: string | null,
  siteInvitation?: string,
): Promise<LinkedAction | undefined> {
  if (!input) return
  check(!c.recovery && role !== 'member' && target === input.account_id, 'forbidden')
  const { current, project } = await settings(c, db, p, actor, role)
  check(
    current?.id === input.binding_id && project.settings_version === input.settings_version,
    'stale_version',
  )
  check(current.principal === project.github_id && current.principal !== target, 'forbidden')
  const person = (await participants(db, p, current)).find((m) => m.account_id === target)
  check(person && (siteInvitation ? person.site === 'invited' : person.site === 'removed'), 'conflict')
  if (siteInvitation) {
    check(!input.invitation_id, 'conflict')
    if (person.owned || person.status === 'review') return
    await db.query(
      `INSERT INTO repository_collaborators(binding_id,account_id,login,status,last_error)
       VALUES($1,$2,$3,'failed','站内邀请已创建，GitHub 结果待核对。')
       ON CONFLICT(binding_id,account_id) DO NOTHING`,
      [current.id, target, person.login],
    )
  } else {
    check(
      person.owned && !!input.invitation_id && person.invitation_id === input.invitation_id,
      'stale_version',
    )
  }
  return {
    ...input,
    project: p,
    action: siteInvitation ? 'grant' : 'revoke',
    site_invitation: siteInvitation,
    manager_membership: project.membership_id,
  }
}

export async function finishTeamSync(
  c: Context,
  original: Command,
  intent?: LinkedAction,
): Promise<GithubSyncResult | undefined> {
  if (!intent) return
  const { project: p, action, site_invitation, account_id, binding_id } = intent
  const cmd = {
    actor: original.actor,
    project: p,
    key: 'team.github.' + hash(original.key),
    path: 'team.github.' + action,
    body: intent,
  }
  try {
    return await command<GithubSyncResult>(c, cmd, async (db, role) => {
      check(!c.recovery && ['owner', 'admin'].includes(role), 'forbidden')
      const { current, project } = await settings(c, db, p, cmd.actor, role)
      check(
        current &&
          current.id === binding_id &&
          current.principal === project.github_id &&
          project.membership_id === intent.manager_membership &&
          project.settings_version === intent.settings_version,
        'stale_version',
      )
      check(!(await checks(db, p)).length, 'conflict')
      const member = (await participants(db, p, current)).find((m) => m.account_id === account_id)
      if (action === 'grant') {
        check(
          member?.site === 'invited' &&
            (
              await db.query(
                `SELECT FROM invitations WHERE id=$1 AND project_id=$2 AND target_github_id=$3 AND status='pending'
           AND expires_at>clock_timestamp()`,
                [site_invitation, p, account_id],
              )
            ).rowCount,
          'stale_version',
        )
      } else {
        check(
          member?.site === 'removed' && member.owned && member.invitation_id === intent.invitation_id,
          'stale_version',
        )
      }
      return synchronize(c, db, p, cmd.actor, current, { account_id, binding_id, action })
    })
  } catch {
    return {
      status: 'failed',
      last_error: '站内变更已生效。仓库、成员或未决操作有变化，请刷新后重新核对 GitHub。',
    }
  }
}

// Another project may rely on the same invitation even though it did not issue
// it. Never disclose that project's name or membership to this manager.
async function sharedAccess(db: Db, current: Binding, account: string) {
  return !!(
    await db.query(
      `SELECT FROM repository_bindings b WHERE b.repo_id=$1 AND b.project_id<>$2 AND b.retired_at IS NULL AND (
      EXISTS(SELECT FROM project_members m JOIN users u ON m.user_id=u.id WHERE m.project_id=b.project_id AND u.github_id=$3)
      OR EXISTS(SELECT FROM invitations i WHERE i.project_id=b.project_id AND i.target_github_id=$3
          AND i.status='pending' AND i.expires_at>clock_timestamp())
      OR EXISTS(SELECT FROM repository_collaborators g WHERE g.binding_id=b.id AND g.account_id=$3 AND (g.owned OR g.status='review'))
    ) LIMIT 1`,
      [current.repo_id, current.project_id, account],
    )
  ).rowCount
}

async function synchronize(
  c: Context,
  db: Db,
  p: string,
  actor: Actor,
  current: Binding,
  b: z.infer<typeof collab>,
  verified?: Awaited<ReturnType<typeof validate>>,
) {
  check(b.binding_id === current.id && b.account_id !== current.principal, 'forbidden')
  const person = (await participants(db, p, current)).find((m) => m.account_id === b.account_id)
  check(person, 'not_found')
  check(b.action !== 'grant' || person.site !== 'removed', 'forbidden')
  check(b.action !== 'revoke' || person.owned, 'forbidden')
  const { login, account_id: account } = person
  const {
    rows: [old],
  } = await db.query('SELECT * FROM repository_collaborators WHERE binding_id=$1 AND account_id=$2', [
    current.id,
    account,
  ])
  check(
    b.action !== 'retain' ||
      (old?.status === 'review' && b.review_hash && old.review_hash === b.review_hash),
    'stale_version',
  )
  check(b.action !== 'grant' || (!person.owned && person.status !== 'review'), 'conflict')
  let remote: Permission
  let invitation = old?.invitation_id ?? null
  let potentiallyOwned = !!old?.owned || old?.status === 'review'
  let error = '同步未完成。请核对数字账号、仓库管理权限和未决操作后重试。'
  try {
    const { service, repo } = verified ?? (await validate(c, db, current, actor))
    if (!repo.personal || !repo.admin || (!verified && !repo.private)) {
      error = '仓库授权已变化。联动操作要求个人私库和管理权限。'
      check(false, 'forbidden')
    }
    remote = await service.access(repo, login, account)
    if (remote.access === 'none' && b.action === 'grant') {
      invitation = await issue(
        c,
        db,
        p,
        actor,
        current,
        'invite',
        login,
        () => service.invite(repo, login, account),
        account,
      )
      potentiallyOwned = true
      remote = await service.access(repo, login, account)
      if (remote.access === 'none') {
        error = '已收到邀请回执，尚未查到对应邀请。请重新核对。'
        check(false, 'conflict')
      }
    } else if (
      b.action === 'revoke' &&
      canRevoke(remote, invitation, person.owned) &&
      !(await sharedAccess(db, current, account))
    ) {
      await issue(
        c,
        db,
        p,
        actor,
        current,
        'revoke',
        login,
        () => service.revoke(repo, login, account, remote.access === 'pending' ? invitation : undefined),
        account,
        invitation,
      )
      remote = await service.access(repo, login, account)
      if (canRevoke(remote, invitation, true)) {
        error = 'GitHub 仍显示此邀请或权限，撤权尚未生效。请重新核对。'
        check(false, 'conflict')
      }
    }
  } catch {
    await db.query(
      `INSERT INTO repository_collaborators(binding_id,account_id,login,status,last_error,invitation_id,owned)
       VALUES($1,$2,$3,'failed',$4,$5,$6) ON CONFLICT(binding_id,account_id) DO UPDATE SET
       invitation_id=excluded.invitation_id,owned=excluded.owned,
       status=CASE WHEN repository_collaborators.status='review' THEN 'review' ELSE 'failed' END,
       last_error=excluded.last_error,checked_at=clock_timestamp()`,
      [
        current.id,
        account,
        login,
        error,
        invitation,
        !!old?.owned || (!!invitation && invitation !== old?.invitation_id),
      ],
    )
    await changed(db, p, actor, 'collaborator.' + b.action + '.failed')
    return { account_id: account, status: 'failed' as const, last_error: error }
  }
  const result = await saveObserved(
    db,
    current,
    account,
    login,
    remote,
    invitation,
    potentiallyOwned,
    b.action === 'retain' ? b.review_hash : undefined,
    old?.status === 'external' ? old.observed_invitation_id : undefined,
  )
  await changed(db, p, actor, 'collaborator.' + b.action + '.' + result.status)
  return result
}

// A direct write permission gives no information about which invitation
// created it. Only a matching, independently returned invitation ID qualifies.
function canRevoke(remote: Permission, invitation: string | null, owned: boolean) {
  return (
    owned &&
    !!invitation &&
    remote.invitation === invitation &&
    (remote.access === 'pending' || remote.access === 'write')
  )
}

async function saveObserved(
  db: Db,
  current: Binding,
  account: string,
  login: string,
  remote: Permission,
  invitation: string | null,
  potentiallyOwned: boolean,
  retain?: string,
  retainedInvitation?: string,
) {
  const matches = canRevoke(remote, invitation, potentiallyOwned)
  const shared = matches && (await sharedAccess(db, current, account))
  const proof = hash(
    canonical([current.id, current.repo_id, account, login, invitation, remote, shared]),
  )
  const owned = matches && !shared
  if (retain) check(!owned && retain === proof, 'stale_version')
  const status: GitHubCollaborator['status'] =
    remote.access === 'none'
      ? 'revoked'
      : owned
        ? remote.access === 'pending'
          ? 'pending'
          : 'granted'
        : (potentiallyOwned ||
              (remote.access === 'pending' &&
                (!remote.invitation || remote.invitation !== retainedInvitation))) &&
            !retain
          ? 'review'
          : 'external'
  const last_error =
    status === 'review'
      ? shared
        ? '其他项目仍依赖此访问，已保留。请核对后确认保留独立权限。'
        : '无法凭当前权限确认邀请来源。请在 GitHub 核对。确认是独立授权后可保留，或在 GitHub 自行移除后再核对。'
      : undefined
  await db.query(
    `INSERT INTO repository_collaborators(binding_id,account_id,login,invitation_id,status,owned,last_error,observed_invitation_id,observed_access,review_hash)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(binding_id,account_id) DO UPDATE SET
     login=excluded.login,invitation_id=excluded.invitation_id,status=excluded.status,owned=excluded.owned,
     observed_invitation_id=excluded.observed_invitation_id,observed_access=excluded.observed_access,
     review_hash=excluded.review_hash,last_error=excluded.last_error,checked_at=clock_timestamp()`,
    [
      current.id,
      account,
      login,
      retain ? null : invitation,
      status,
      owned,
      last_error,
      remote.invitation,
      remote.access,
      status === 'review' ? proof : null,
    ],
  )
  return { account_id: account, status, owned, last_error, observed_access: remote.access }
}
