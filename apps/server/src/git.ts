import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, join, resolve } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import {
  downloadLimit,
  mediaLimit,
  repoName,
  revision,
  type HistoryGraph,
  type DiskResult,
  type Entry,
} from '@linker/contracts'
import { binding, validate, type GithubService, type Repository } from './github.ts'
import { safePath } from '@linker/contracts/disk'
import { ApiError, check, hash, type Context } from './db.ts'

const run = promisify(execFile)
const env = {
  PATH: process.env.PATH,
  LC_ALL: 'C',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: 'https',
  GIT_NO_LAZY_FETCH: '1',
}
const gitArgs = (dir: string, args: string[]) => [
  '--literal-pathspecs',
  '--no-replace-objects',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'http.followRedirects=false',
  '-c',
  'core.fsmonitor=false',
  '--git-dir=' + dir,
  ...args,
]
function git(dir: string, ...args: string[]) {
  return invoke(dir, undefined, ...args)
}
async function invoke(dir: string, authorization: string | undefined, ...args: string[]) {
  try {
    const result = await run('git', gitArgs(dir, args), {
      env: authorization
        ? {
            ...env,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_0: authorization,
          }
        : env,
      encoding: 'buffer',
      timeout: args[0] === 'fetch' ? 90000 : 15000,
      maxBuffer: 16 * 1024 * 1024,
    })
    return result.stdout.toString('utf8')
  } catch {
    throw new ApiError('unavailable')
  }
}
const mirrors = new Map<string, Promise<void>>()
async function sync(dir: string, repo: string, authorization?: string) {
  const url = 'https://github.com/' + repoName.parse(repo) + '.git'
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!existsSync(join(dir, 'HEAD'))) await git(dir, 'init', '--bare', '--quiet')
  const head = (await invoke(dir, authorization, 'ls-remote', '--symref', url, 'HEAD')).match(
    /^ref: (refs\/heads\/[^\s]+)\s+HEAD/m,
  )
  await invoke(
    dir,
    authorization,
    'fetch',
    '--atomic',
    '--prune',
    '--no-tags',
    '--no-recurse-submodules',
    url,
    '+refs/heads/*:refs/heads/*',
  )
  if (head) await git(dir, 'symbolic-ref', 'HEAD', head[1])
}
export async function verifiedRepository(
  c: Context,
  p: string,
  service: GithubService,
  repo: Repository,
  refresh = false,
) {
  if (service.localGitDir) return service.localGitDir(repo)
  check(c.mirrorDir && service.gitHeader, 'unavailable')
  const dir = resolve(c.mirrorDir, p, hash('github-id:' + repo.id) + '.git')
  if (!mirrors.has(dir) && (refresh || !existsSync(join(dir, 'FETCH_HEAD'))))
    mirrors.set(
      dir,
      sync(dir, repo.full_name, service.gitHeader()).finally(() => mirrors.delete(dir)),
    )
  await mirrors.get(dir)
  return dir
}
export async function repository(c: Context, p: string, source: string, refresh = false) {
  const registry = c.fileSources?.[p]
  try {
    const active = await binding(c.pool, p)
    if (active) {
      check(source === active.full_name, 'forbidden')
      const { service, repo } = await validate(c, c.pool, active)
      return await verifiedRepository(c, p, service, repo, refresh)
    }
    check(registry, 'forbidden')
    if (Object.hasOwn(registry.git, source)) {
      const root = registry.git[source]
      check(isAbsolute(root), 'forbidden')
      const dir = realpathSync(existsSync(join(root, '.git', 'HEAD')) ? join(root, '.git') : root)
      check(existsSync(join(dir, 'HEAD')), 'unavailable')
      return dir
    }
    check(registry.github.includes(source) && c.mirrorDir, 'forbidden')
    const dir = resolve(c.mirrorDir, p, hash(source) + '.git')
    if (!mirrors.has(dir) && (refresh || !existsSync(join(dir, 'FETCH_HEAD'))))
      mirrors.set(
        dir,
        sync(dir, source).finally(() => mirrors.delete(dir)),
      )
    await mirrors.get(dir)
    return dir
  } catch (e) {
    throw e instanceof ApiError ? e : new ApiError('unavailable')
  }
}
const split = (value: string) => value.split('\0').filter(Boolean)
// Callers resolve both endpoints with exact(). Raw modes let us exclude links
// and submodules on either side, including a link replaced by a regular file.
export async function changedPaths(dir: string, base: string, head: string, path?: string) {
  check(!path || safePath(path, true), 'forbidden')
  const rows = split(
    await git(
      dir,
      'diff-tree',
      '--no-commit-id',
      '-r',
      '--raw',
      '-z',
      '--no-textconv',
      '--no-ext-diff',
      '--no-renames',
      '--ignore-submodules=all',
      revision.parse(base),
      revision.parse(head),
      '--',
      ...(path ? [path] : []),
    ),
  )
  // A literal Git pathspec still matches descendants. If a file became a
  // directory (or vice versa) its patch could include unrequested children.
  if (path && rows.length > 2) throw new ApiError('forbidden')
  const changes: { file_path: string; status: 'added' | 'modified' | 'deleted' }[] = []
  for (let i = 0; i + 1 < rows.length; i += 2) {
    const code = /^:(?:100644|100755|000000) (?:100644|100755|000000) [a-f0-9]+ [a-f0-9]+ ([ADM])$/.exec(
      rows[i],
    )?.[1]
    if (!code) continue
    const file_path = rows[i + 1]
    if (safePath(file_path, true) && (!path || file_path === path))
      changes.push({ file_path, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified' })
  }
  return changes
}
// Only request patches after checking that both sides are text previews.
export async function textPatch(dir: string, base: string, head: string, path: string) {
  check(path && safePath(path, true), 'forbidden')
  return git(
    dir,
    '-c',
    'core.quotePath=false',
    'diff',
    '--no-color',
    '--no-textconv',
    '--no-ext-diff',
    '--no-renames',
    '--ignore-submodules=all',
    revision.parse(base),
    revision.parse(head),
    '--',
    path,
  )
}
export async function head(dir: string) {
  const result = await git(dir, 'rev-parse', '--verify', 'HEAD^{commit}').catch(() => null)
  return result ? revision.parse(result.trim()) : null
}
export async function exact(dir: string, requested?: string | null) {
  const sha = requested ?? (await head(dir))
  check(sha, 'file_not_in_commit')
  revision.parse(sha)
  if (requested) {
    const known = await git(
      dir,
      'for-each-ref',
      '--count=1',
      '--format=%(objectname)',
      '--contains=' + sha,
      'refs/heads',
    ).catch(() => '')
    check(known.trim() || sha === (await head(dir)), 'file_not_in_commit')
    check((await git(dir, 'cat-file', '-t', sha)).trim() === 'commit', 'file_not_in_commit')
  }
  return sha
}
export async function graph(
  dir: string,
  page: number,
  limit: number,
  path?: string,
): Promise<HistoryGraph> {
  check(!path || safePath(path, true), 'forbidden')
  const [current, refs] = await Promise.all([
    head(dir),
    git(dir, 'for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads'),
  ])
  const branches = refs
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, sha] = line.split('\0')
      return { name, sha }
    })
  const output =
    current || branches.length
      ? await git(
          dir,
          'log',
          '-z',
          '--topo-order',
          '--no-show-signature',
          '--format=%H%x00%P%x00%an%x00%aI%x00%s',
          '--skip=' + (page - 1) * limit,
          '--max-count=' + (limit + 1),
          '--branches',
          ...(current ? [current] : []),
          '--',
          ...(path ? [path] : []),
        )
      : ''
  const fields = output.split('\0')
  const commits: HistoryGraph['commits'] = []
  while (fields.length >= 5 && commits.length < limit) {
    const [sha, parents, author, date, subject] = fields.splice(0, 5)
    commits.push({
      sha: revision.parse(sha),
      parents: parents.split(' ').filter(Boolean),
      author,
      date,
      subject,
      changed_files: [],
    })
  }
  // Diff the first parent for a merge, including deletes. Bound subprocess concurrency.
  for (let i = 0; i < commits.length; i += 4)
    await Promise.all(
      commits.slice(i, i + 4).map(async (c) => {
        const rows = split(
          await git(
            dir,
            'diff-tree',
            '--no-commit-id',
            '--root',
            '-r',
            '--no-renames',
            '--raw',
            '-z',
            ...(c.parents.length ? [c.parents[0]] : []),
            c.sha,
            '--',
          ),
        )
        for (let i = 0; i + 1 < rows.length; i += 2)
          if (
            /^:(?:100644|100755|000000) (?:100644|100755|000000) /.test(rows[i]) &&
            safePath(rows[i + 1], true)
          )
            c.changed_files.push(rows[i + 1])
      }),
    )
  return { branches, head: current, commits, next_page: fields.length >= 5 ? page + 1 : null }
}
async function object(dir: string, sha: string, path: string) {
  check(safePath(path, true), 'forbidden')
  if (!path) return { kind: 'tree', oid: sha }
  const rows = split(await git(dir, 'ls-tree', '-z', sha, '--', path))
  const row = rows.find((row) => row.slice(row.indexOf('\t') + 1) === path)
  check(row, 'file_not_in_commit')
  const [mode, kind, oid] = row.slice(0, row.indexOf('\t')).split(' ')
  check(mode !== '120000' && kind !== 'commit', 'forbidden')
  return { kind, oid: revision.parse(oid) }
}
export async function gitFile(
  dir: string,
  sha: string,
  path: string,
  op: 'list' | 'read' | 'download',
): Promise<DiskResult> {
  const { kind, oid } = await object(dir, sha, path)
  check(kind === (op === 'list' ? 'tree' : 'blob'), 'file_not_in_commit')
  if (op === 'list') {
    const entries: Entry[] = []
    for (const record of split(await git(dir, 'ls-tree', '-z', oid))) {
      const name = record.slice(record.indexOf('\t') + 1)
      const [mode, type] = record.split(' ')
      if (safePath(name, true) && type !== 'commit' && mode !== '120000')
        entries.push({ name, kind: type === 'tree' ? 'directory' : 'file' })
    }
    return { entries }
  }
  const size = Number(await git(dir, 'cat-file', '-s', oid))
  check(Number.isSafeInteger(size) && size >= 0, 'unavailable')
  if (op === 'download') check(size <= downloadLimit, 'too_large')
  const keep = op === 'download' || size <= mediaLimit
  return new Promise((resolve, reject) => {
    const child = execFile('git', gitArgs(dir, ['cat-file', 'blob', oid]), {
      env,
      encoding: 'buffer',
      maxBuffer: Math.max(size, 1),
      timeout: 30000,
    })
    const chunks: Buffer[] = []
    const digest = createHash('sha256')
    let length = 0
    child.stdout!.on('data', (data: Buffer) => {
      if ((length += data.length) > size) {
        child.kill()
        return
      }
      digest.update(data)
      if (keep) chunks.push(data)
    })
    child.stderr!.resume()
    child.on('error', () => reject(new ApiError('unavailable')))
    child.on('close', (code) => {
      if (code || code === null || length !== size) return reject(new ApiError('unavailable'))
      resolve({
        size,
        content_sha256: digest.digest('hex'),
        bytes: keep ? Buffer.concat(chunks) : undefined,
      })
    })
  })
}
