import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants } from 'node:fs'
import { mkdtemp, realpath, lstat, mkdir, open, unlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import type { CodeScope, Execution } from '@linker/contracts'
import { ApiError, check, hash, type Context } from './db.ts'
import { destination, stillAllowed } from './controls.ts'
import { safePath } from '@linker/contracts/disk'
import { writeTarget } from './write-target.ts'
import { snapshot } from './evidence.ts'

const call = promisify(execFile)
export function validatePath(path: string) {
  const parts = path.replace(/\/$/, '').split('/')
  check(
    !/[\x00-\x1f\x7f\\:*?[\]]/.test(path) &&
      !path.startsWith('-') &&
      parts.every(
        (k) =>
          k &&
          k !== '.' &&
          k !== '..' &&
          !/[. ]$/.test(k) &&
          !/^(\.git|git~1|\.gitmodules|\.gitattributes)$/i.test(k),
      ),
    'forbidden',
  )
}
function allowed(s: CodeScope, path: string) {
  validatePath(path)
  check(safePath(path, true), 'forbidden')
  check(
    !path.endsWith('/') &&
      s.allowed_paths.some((k) => (k.endsWith('/') ? path.startsWith(k) : k === path)),
    'forbidden',
  )
}
function client(c: Context, p: string, s: CodeScope, cwd: string) {
  const remote = destination(c, p, s.repo)
  const local = isAbsolute(remote)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: local ? 'file' : 'https',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Agent Linker',
    GIT_AUTHOR_EMAIL: 'agent-linker@localhost',
    GIT_COMMITTER_NAME: 'Agent Linker',
    GIT_COMMITTER_EMAIL: 'agent-linker@localhost',
  }
  if (!local) {
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'
    env.GIT_CONFIG_VALUE_0 =
      'Authorization: Basic ' + Buffer.from('x-access-token:' + c.ops!.githubToken).toString('base64')
  }
  async function git(...args: string[]) {
    try {
      const { stdout } = await call(
        'git',
        [
          '--literal-pathspecs',
          '--no-replace-objects',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'http.followRedirects=false',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.protectHFS=true',
          ...args,
        ],
        { cwd, env, encoding: 'buffer', timeout: 45000, maxBuffer: 16 * 1024 * 1024 },
      )
      return stdout
    } catch {
      throw new ApiError('unavailable')
    }
  }
  const ref = 'refs/heads/' + s.target_branch
  async function lookup() {
    const output = (await git('ls-remote', '--symref', remote, 'HEAD', ref)).toString()
    const base = output.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1]
    check(base && base !== s.target_branch && !['main', 'master'].includes(s.target_branch), 'forbidden')
    const sha = output
      .split('\n')
      .find((l) => l.endsWith('\t' + ref))
      ?.split('\t')[0]
    const baseline = output.match(/^([a-f0-9]+)\s+HEAD$/m)?.[1]
    return { base, sha, baseline }
  }
  return { remote, git, ref, lookup }
}
async function change(root: string, path: string, content: string | null) {
  const components = path.split('/')
  let dir = root
  for (const name of components.slice(0, -1)) {
    dir = join(dir, name)
    await mkdir(dir).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
    check((await lstat(dir)).isDirectory() && (await realpath(dir)) === dir, 'forbidden')
  }
  const file = join(root, path)
  const old = await lstat(file).catch((e) => {
    if (e.code !== 'ENOENT') throw e
    return null
  })
  check(!old || (old.isFile() && old.nlink === 1), 'forbidden')
  if (content === null) {
    check(old, 'forbidden')
    await unlink(file)
    return
  }
  const handle = await open(
    file,
    constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_TRUNC,
    0o644,
  )
  try {
    await handle.writeFile(content)
  } finally {
    await handle.close()
  }
}
export type Commit = {
  branch: string
  commit_sha: string
  changed_files: string[]
  diff_sha256: string
  pr_url: string | null
  base: string
  pushed: boolean
  phase?:
    | 'prepared'
    | 'push_sent'
    | 'push_unknown'
    | 'branch_seen'
    | 'pr_sent'
    | 'pr_pending'
    | 'no_write'
    | 'verified'
    | 'incomplete'
  observed_sha?: string | null
  pr_checked?: boolean
  reason?: string
}
export async function prepare(
  c: Context,
  p: string,
  s: CodeScope,
  changes: Execution['changes'],
  preview = false,
) {
  check(changes && new Set(changes.map((x) => x.path)).size === changes.length, 'forbidden')
  for (const { path } of changes) allowed(s, path)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'linker-write-')))
  const clean = () => rm(root, { recursive: true, force: true })
  try {
    const { git, remote, lookup } = client(c, p, s, root)
    const { base, sha, baseline } = await lookup()
    check(baseline === s.base_sha, 'conflict')
    check(!sha, 'conflict')
    await git('init', '--quiet')
    await git('fetch', '--no-tags', '--no-recurse-submodules', remote, s.base_sha)
    await git('checkout', '--no-recurse-submodules', '-b', s.target_branch, s.base_sha)
    check((await git('rev-parse', 'HEAD')).toString().trim() === s.base_sha, 'forbidden')
    for (const { path, content } of changes) await change(root, path, content)
    await git('add', '--all', '--', ...changes.map((x) => x.path))
    const changed = (await git('diff', '--cached', '--no-renames', '--name-only', '-z'))
      .toString()
      .split('\0')
      .filter(Boolean)
    check(changed.length, 'invalid')
    for (const file of changed) {
      allowed(s, file)
      check(
        changes.some((x) => x.path === file),
        'forbidden',
      )
    }
    const modes = (await git('diff', '--cached', '--raw', '--no-renames', '-z')).toString().split('\0')
    for (let i = 0; i < modes.length - 1; i += 2)
      check(/^:(000000|100644|100755) (000000|100644|100755) /.test(modes[i]), 'forbidden')
    await git('commit', '--quiet', '--no-gpg-sign', '-m', s.summary)
    const commit_sha = (await git('rev-parse', 'HEAD')).toString().trim()
    const diff = await git('diff', '--binary', '--no-ext-diff', '--no-renames', s.base_sha, commit_sha)
    const patches: { path: string; diff: string }[] = []
    if (preview) {
      check(diff.length <= 2 * 1024 * 1024, 'too_large')
      for (const path of changed) {
        const patch = await git(
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          s.base_sha,
          commit_sha,
          '--',
          path,
        )
        check(!patch.includes(0) && !/^Binary files .* differ$/m.test(patch.toString()), 'forbidden')
        patches.push({ path, diff: new TextDecoder('utf-8', { fatal: true }).decode(patch) })
      }
    }
    const [evidence] = preview
      ? [{ sha256: hash(diff) }]
      : await snapshot(
          c.evidenceDir,
          [{ name: 'changes.patch', content_base64: diff.toString('base64') }],
          commit_sha,
        )
    const result: Commit = {
      branch: s.target_branch,
      commit_sha,
      changed_files: changed,
      diff_sha256: evidence.sha256,
      pr_url: null,
      base,
      pushed: false,
      phase: 'prepared',
    }
    return { root, result, clean, patches }
  } catch (e) {
    await clean()
    throw e instanceof ApiError ? e : new ApiError('forbidden')
  }
}
async function pull(c: Context, s: CodeScope, r: Commit, create: boolean): Promise<string | null> {
  const endpoint = 'https://api.github.com/repos/' + s.repo + '/pulls'
  const head = s.repo.split('/')[0] + ':' + r.branch
  const response = await fetch(
    create ? endpoint : endpoint + '?' + new URLSearchParams({ state: 'all', head, base: r.base }),
    {
      method: create ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: {
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'Agent-Linker',
        Authorization: 'Bearer ' + c.ops!.githubToken,
      },
      body: create
        ? JSON.stringify({ title: s.summary.slice(0, 200), head: r.branch, base: r.base })
        : undefined,
    },
  )
  check(response.ok, 'unavailable')
  const body = (await response.json()) as any
  const pr = create ? body : body.find((x: any) => x.head?.ref === r.branch && x.base?.ref === r.base)
  if (!pr) {
    check(!create && Array.isArray(body) && body.length === 0, 'conflict')
    return null
  }
  const prefix = 'https://github.com/' + s.repo + '/pull/'
  check(
    pr.head.sha === r.commit_sha &&
      pr.head.ref === r.branch &&
      pr.base.ref === r.base &&
      (!('repo' in pr.head) || pr.head.repo?.full_name === s.repo) &&
      (!('repo' in pr.base) || pr.base.repo?.full_name === s.repo) &&
      pr.html_url?.startsWith(prefix) &&
      /^[1-9][0-9]*$/.test(pr.html_url.slice(prefix.length)),
    'conflict',
  )
  return pr.html_url
}
// Record the boundary before every external write. A stale worker cannot
// start pushing after recovery has closed a still-prepared reservation.
async function checkpoint(c: Context, approval: string, from: Commit['phase'], r: Commit) {
  check(await stillAllowed(c, approval), 'forbidden')
  check(
    (
      await c.pool.query(
        `UPDATE approvals SET op_result_json=op_result_json||$3::jsonb
     WHERE id=$1 AND op_state='submitting' AND stop_requested_at IS NULL AND expires_at>clock_timestamp()
       AND op_result_json->>'phase'=$2`,
        [approval, from, r],
      )
    ).rowCount,
    'conflict',
  )
}

// Only a freshly committed command owns a working directory. Reconciliation
// may re-read a branch and PR, but never pushes or creates another PR.
export async function publish(
  c: Context,
  p: string,
  s: CodeScope,
  result: Commit,
  work?: { root: string; approval: string; binding?: string },
): Promise<Commit> {
  const receipt: Commit = { ...result }
  if (!s.allow_push) return { ...receipt, phase: 'verified' }
  if (!work && result.phase === 'prepared')
    return { ...receipt, phase: 'no_write', reason: 'not_submitted' }
  let started = !work,
    readBranch = false
  try {
    const { git, remote, ref, lookup } = client(c, p, s, work?.root ?? tmpdir())
    if (work) {
      if (work.binding)
        check((await writeTarget(c, c.pool, p, s.repo, true)) === work.binding, 'forbidden')
      const before = await lookup()
      if (before.base !== result.base || before.baseline !== s.base_sha || before.sha)
        return {
          ...receipt,
          phase: 'no_write',
          reason: before.sha ? 'branch_exists' : 'baseline_changed',
        }
      check(!c.recovery && c.ops?.code, 'forbidden')
      await checkpoint(c, work.approval, 'prepared', { ...receipt, phase: 'push_sent' })
      started = true
      try {
        await git(
          'push',
          '--porcelain',
          '--force-with-lease=' + ref + ':',
          remote,
          result.commit_sha + ':' + ref,
        )
      } catch {
        // A lost reply is ambiguous. The read below is authoritative.
      }
    }
    const observed = await lookup()
    readBranch = true
    receipt.observed_sha = observed.sha ?? null
    const matches = observed.sha === receipt.commit_sha
    if (matches) receipt.pushed = true
    receipt.phase = matches ? 'pr_pending' : 'push_unknown'
    receipt.pr_checked = false
    if (s.allow_pr && (matches || !work)) {
      if (work) {
        await checkpoint(c, work.approval, 'push_sent', { ...receipt, phase: 'branch_seen' })
        if (work.binding)
          check((await writeTarget(c, c.pool, p, s.repo, true)) === work.binding, 'forbidden')
      }
      const mayCreate = !!work && observed.base === result.base && observed.baseline === s.base_sha
      receipt.pr_url = await ensurePullRequest(c, s, receipt, mayCreate, work?.approval)
      receipt.pr_checked = true
    }
    if (matches && (!s.allow_pr || receipt.pr_url)) receipt.phase = 'verified'
    return receipt
  } catch (error) {
    if (!started) return { ...receipt, phase: 'no_write', reason: 'preflight_failed' }
    // Never reuse a previous observation as fresh evidence when the network fails.
    if (readBranch) return receipt
    throw error
  }
}
export async function ensurePullRequest(
  c: Context,
  s: CodeScope,
  result: Commit,
  mayCreate: boolean,
  approval?: string,
) {
  check(s.allow_pr && s.allow_push, 'forbidden')
  let url = await pull(c, s, result, false)
  if (!url && mayCreate) {
    check(!c.recovery && c.ops?.code, 'unavailable')
    if (approval) await checkpoint(c, approval, 'branch_seen', { ...result, phase: 'pr_sent' })
    try {
      url = await pull(c, s, result, true)
    } catch {
      url = await pull(c, s, result, false)
    }
  }
  return url
}
