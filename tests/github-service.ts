import { join } from 'node:path'
import { materials } from './files.ts'
import type { Fixture } from './harness.ts'
import type {
  GithubService,
  Permission,
  Repository,
  RepositoryAccess,
} from '../apps/server/src/github.ts'

export function githubFixture(f: Fixture, p: string) {
  const repo = materials(f, p)
  const permission = new Map<string, Permission>()
  let failures = false,
    ident = '8111',
    revocations = 0,
    creates = 0
  const first: Repository = {
    id: '31',
    full_name: 'maintainer/alpha',
    private: true,
    admin: true,
    personal: true,
    default_branch: 'main',
  }
  const second: Repository = { ...first, id: '32', full_name: 'maintainer/beta' }
  const available = [first, second]
  const service: GithubService = {
    identity: async () => ({ id: ident, login: 'maintainer' }),
    inspect: async (name) => {
      const match = available.find((r) => r.full_name === name)
      if (!match) throw new Error('Missing test fixture')
      return match
    },
    branch: async () => {},
    create: async (name) => {
      const created = {
        ...first,
        id: String(42 + creates++),
        full_name: 'maintainer/' + name,
        private: true,
      }
      available.push(created)
      return created
    },
    visibility: async (r, priv) => {
      r.private = priv
      return r
    },
    access: async (r, _name, id) => permission.get(r.id + '/' + id) ?? { access: 'none' },
    invite: async (r, _name, id) => {
      if (failures) throw Error('test interruption')
      permission.set(r.id + '/' + id, { access: 'pending', invitation: '551' })
      return '551'
    },
    revoke: async (r, _name, id) => {
      revocations++
      permission.delete(r.id + '/' + id)
    },
    localGitDir: () => join(repo.gitDir, '.git'),
  }
  const access: RepositoryAccess = {
    '8111': {
      projects: [p],
      owned_projects: false,
      create: true,
      service,
      repositories: { 31: first.full_name, 32: second.full_name },
    },
  }
  Object.assign(f.context, { repositoryAccess: access })
  return {
    permission,
    first,
    second,
    service,
    access,
    fail: (v: boolean) => (failures = v),
    identity: (v: string) => (ident = v),
    revocations: () => revocations,
    creates: () => creates,
  }
}
