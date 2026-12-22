import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { WriteReadiness } from '@linker/contracts'
import { canonical, check, hash, member, type Context, type Actor, type Db } from './db.ts'
import { destination } from './controls.ts'
import { binding } from './github.ts'

const git = promisify(execFile)
type Query = Db | Context['pool']
export async function writeTarget(c: Context, db: Query, p: string, repo: string, probe = false) {
  const remote = destination(c, p, repo)
  const current = await binding(db, p)
  let identity: string
  if (isAbsolute(remote)) {
    const path = await realpath(remote).catch(() => null)
    check(path, 'unavailable')
    const node = await stat(path)
    check(node.isDirectory(), 'unavailable')
    identity = canonical([path, node.dev, node.ino])
    if (probe) {
      const result = await git(
        'git',
        ['-C', path, '-c', 'core.hooksPath=/dev/null', 'rev-parse', '--verify', 'HEAD^{commit}'],
        {
          timeout: 5000,
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CEILING_DIRECTORIES: path,
            GIT_ALLOW_PROTOCOL: 'file',
            GIT_NO_LAZY_FETCH: '1',
          },
        },
      ).catch(() => null)
      check(result?.stdout.trim(), 'unavailable')
    }
  } else {
    const numeric = current?.full_name === repo ? current.repo_id : c.ops?.githubRepositories?.[repo]
    check(numeric && c.ops?.githubToken, 'forbidden')
    if (probe) {
      const result = await fetch('https://api.github.com/repos/' + repo, {
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: 'Bearer ' + c.ops.githubToken,
          'User-Agent': 'Agent-Linker',
        },
      }).catch(() => null)
      check(result?.ok, 'unavailable')
      const data = await result.json()
      check(
        String(data.id) === numeric &&
          data.full_name === repo &&
          data.permissions?.push &&
          !data.archived &&
          !data.disabled,
        'forbidden',
      )
    }
    identity = canonical([numeric, hash(c.ops.githubToken)])
  }
  return hash(canonical([p, remote, identity, current?.id, current?.generation]))
}
export async function writeReadiness(c: Context, p: string, actor: Actor): Promise<WriteReadiness> {
  await member(c.pool, actor, p)
  const {
    rows: [project],
  } = await c.pool.query('SELECT code_repository,code_policy FROM projects WHERE id=$1', [p])
  const blocked = (reason: string) => ({ ready: false, reason, repositories: [] })
  if (c.recovery) return blocked('安全恢复模式已暂停写入。')
  if (!c.ops?.code) return blocked('服务端未开放代码写入。')
  if (project.code_policy === 'off') return blocked('项目已关闭 Agent 代码写入。')
  const candidates = Object.keys(c.ops.projects[p]?.repositories ?? {}).filter(
    (k) => !project.code_repository || k === project.code_repository,
  )
  if (!candidates.length) return blocked('尚未登记可用的写入仓库。')
  const repositories: string[] = []
  for (const k of candidates) {
    const ready = await writeTarget(c, c.pool, p, k, true).catch(() => null)
    if (ready) repositories.push(k)
  }
  if (!repositories.length) return blocked('仓库不可用，请核对基线、数字仓库 ID 和独立写入身份。')
  return { ready: true, repositories }
}
