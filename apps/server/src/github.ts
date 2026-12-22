import { z } from 'zod'
import { login, repoName } from '@linker/contracts'
import { ApiError, check, hash, type Actor, type Context, type Db } from './db.ts'

export const accountId = z.string().regex(/^[1-9][0-9]{0,18}$/)
const numberId = z.number().int().positive().transform(String)
const profile = z.object({ id: numberId, login })
export type Repository = {
  id: string
  full_name: string
  private: boolean
  default_branch: string
  admin: boolean
  personal: boolean
}
export type Permission = { access: 'none' | 'read' | 'write' | 'admin' | 'pending'; invitation?: string }
export interface GithubService {
  identity(): Promise<{ id: string; login: string }>
  inspect(name: string): Promise<Repository>
  branch(repo: Repository, name: string): Promise<void>
  create(name: string): Promise<Repository>
  visibility(repo: Repository, privateRepo: boolean): Promise<Repository>
  access(repo: Repository, login: string, id: string): Promise<Permission>
  invite(repo: Repository, login: string, id: string): Promise<string>
  revoke(repo: Repository, login: string, id: string, invitation?: string): Promise<void>
  // Only server-provided adapters can supply local synthetic mirrors.
  localGitDir?(repo: Repository): string
  gitHeader?(): string
}
export type RepositoryAccess = Record<
  string,
  {
    projects: string[]
    owned_projects: boolean
    repositories: Record<string, string>
    create: boolean
    service: GithubService
  }
>

const grant = z.strictObject({
  projects: z.array(z.uuid()).default([]),
  owned_projects: z.boolean().default(false),
  repositories: z.record(accountId, repoName).default({}),
  create: z.boolean().default(false),
  token: z.string().regex(/^[A-Za-z0-9_-]{10,1024}$/),
})
export function repositoryAccess(raw?: string): RepositoryAccess {
  if (!raw) return {}
  try {
    const cfg = z.record(accountId, grant).parse(JSON.parse(raw))
    return Object.fromEntries(
      Object.entries(cfg).map(([id, { token, ...scope }]) => [
        id,
        { ...scope, service: new GitHub(token) },
      ]),
    )
  } catch {
    throw new Error('Invalid GITHUB_PROJECT_ACCESS_JSON')
  }
}

const remote = z
  .object({
    id: numberId,
    full_name: repoName,
    private: z.boolean(),
    default_branch: z.string().min(1),
    permissions: z.object({ admin: z.boolean(), pull: z.boolean() }),
    owner: z.object({ type: z.string() }),
  })
  .transform(({ owner, permissions, ...repo }) => {
    check(permissions.pull, 'forbidden')
    return { ...repo, admin: permissions.admin, personal: owner.type === 'User' }
  })
const path = (name: string) => '/repos/' + repoName.parse(name)
class GitHub implements GithubService {
  constructor(private readonly credential: string) {}
  gitHeader() {
    return 'Authorization: Basic ' + Buffer.from('x-access-token:' + this.credential).toString('base64')
  }
  private async api(endpoint: string, method = 'GET', body?: object, allowMissing = false) {
    try {
      const response = await fetch('https://api.github.com' + endpoint, {
        redirect: 'error',
        method,
        signal: AbortSignal.timeout(6000),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: 'Bearer ' + this.credential,
          'User-Agent': 'Agent-Linker',
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      if (response.status === 404 && allowMissing) return null
      check(response.ok, [401, 403, 404].includes(response.status) ? 'forbidden' : 'unavailable')
      return response.status === 204 ? null : await response.json()
    } catch (e) {
      throw e instanceof ApiError ? e : new ApiError('unavailable')
    }
  }
  async identity() {
    return profile.parse(await this.api('/user'))
  }
  async inspect(name: string) {
    return remote.parse(await this.api(path(name)))
  }
  async branch(repo: Repository, name: string) {
    const result = await this.api(path(repo.full_name) + '/branches/' + encodeURIComponent(name))
    check(result.name === name, 'invalid')
  }
  async create(name: string) {
    return remote.parse(await this.api('/user/repos', 'POST', { name, private: true, auto_init: true }))
  }
  async visibility(repo: Repository, privateRepo: boolean) {
    return remote.parse(await this.api(path(repo.full_name), 'PATCH', { private: privateRepo }))
  }
  private async account(name: string, id: string) {
    const user = profile.parse(await this.api('/users/' + login.parse(name)))
    check(user.id === id && user.login === name.toLowerCase(), 'forbidden')
  }
  async access(repo: Repository, name: string, id: string): Promise<Permission> {
    await this.account(name, id)
    const perm = await this.api(
      path(repo.full_name) + '/collaborators/' + login.parse(name) + '/permission',
      'GET',
      undefined,
      true,
    )
    if (perm && ['admin', 'write', 'read'].includes(perm.permission)) {
      check(numberId.parse(perm.user.id) === id, 'forbidden')
      return { access: perm.permission }
    }
    check(perm === null || perm.permission === 'none', 'unavailable')
    if (repo.admin) {
      const pending = await this.api(path(repo.full_name) + '/invitations?per_page=100')
      const match = pending.find((inv: { invitee?: { id: number } }) => String(inv.invitee?.id) === id)
      if (match) return { access: 'pending', invitation: numberId.parse(match.id) }
      // Do not claim an existing invitation on a truncated page.
      check(pending.length < 100, 'unavailable')
    }
    return { access: 'none' }
  }
  async invite(repo: Repository, name: string, id: string) {
    await this.account(name, id)
    const inv = await this.api(path(repo.full_name) + '/collaborators/' + login.parse(name), 'PUT', {
      permission: 'push',
    })
    check(inv && numberId.parse(inv.invitee.id) === id, 'conflict')
    return numberId.parse(inv.id)
  }
  async revoke(repo: Repository, name: string, id: string, invitation?: string) {
    await this.account(name, id)
    const base = path(repo.full_name)
    await this.api(
      invitation
        ? base + '/invitations/' + accountId.parse(invitation)
        : base + '/collaborators/' + login.parse(name),
      'DELETE',
    )
  }
}

export function scoped(c: Context, p: string, account: string, owner: boolean) {
  const entry = c.repositoryAccess?.[account]
  return entry && (entry.projects.includes(p) || (owner && entry.owned_projects)) ? entry : undefined
}
export type Binding = {
  id: string
  project_id: string
  generation: number
  repo_id: string
  full_name: string
  principal: string
  membership_id: string
  private: boolean
  admin: boolean
  default_branch: string
  created_here: boolean
  checked_at: Date
  last_error: string | null
}
type Query = Db | Context['pool']
export const repositoryDigest = (b: Binding) => hash(JSON.stringify(['github-id', b.repo_id, b.id]))
export async function binding(db: Query, p: string): Promise<Binding | undefined> {
  return (
    await db.query('SELECT * FROM repository_bindings WHERE project_id=$1 AND retired_at IS NULL', [p])
  ).rows[0]
}
export async function validate(c: Context, db: Query, b: Binding, actor?: Actor, historical = false) {
  const p = b.project_id
  const {
    rows: [principal],
  } = await db.query(
    "SELECT role FROM project_members WHERE project_id=$1 AND membership_id=$2 AND role IN ('admin','owner')",
    [p, b.membership_id],
  )
  check(principal, 'forbidden')
  const grant = scoped(c, p, b.principal, principal.role === 'owner')
  check(
    grant &&
      (grant.repositories[b.repo_id]?.toLowerCase() === b.full_name.toLowerCase() ||
        (b.created_here && grant.create)),
    'forbidden',
  )
  const service = grant.service
  check((await service.identity()).id === b.principal, 'forbidden')
  const repo = await service.inspect(b.full_name)
  check(repo.id === b.repo_id && repo.full_name === b.full_name, 'forbidden')
  if (actor && (repo.private || historical)) {
    const {
      rows: [reader],
    } = await db.query('SELECT github_id,github_login FROM users WHERE id=$1', [actor.user])
    check(reader, 'forbidden')
    if (reader.github_id !== b.principal) {
      const { access } = await service.access(repo, reader.github_login, reader.github_id)
      check(['admin', 'write', 'read'].includes(access), 'forbidden')
    }
  }
  return { service, repo }
}

// Legacy public/catalog shortcuts are only safe when there is nothing to
// reconcile. Managed sources must go through the preview and confirmation.
export async function guardLegacySourceChange(db: Db, p: string) {
  const { rowCount } = await db.query(
    `SELECT FROM projects WHERE id=$1 AND (code_repository IS NOT NULL
       OR EXISTS (SELECT FROM repository_operations WHERE project_id=$1 AND state='review')
       OR EXISTS (SELECT FROM repository_collaborators c JOIN repository_bindings b ON b.id=c.binding_id
             WHERE b.project_id=$1 AND (c.owned OR c.status='review'))
       OR EXISTS (
     SELECT FROM approvals WHERE project_id=$1 AND kind='code_write' AND (status IN ('pending','approved')
       OR (status='used' AND stop_confirmed_at IS NULL))))`,
    [p],
  )
  check(!rowCount, 'conflict')
}
