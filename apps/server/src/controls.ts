import { attachmentPolicy } from './attachment-policy.ts'
import { z } from 'zod'
import { isAbsolute } from 'node:path'
import { readFile, realpath, stat } from 'node:fs/promises'
import { resourceKey, repoName, type GpuScope, type Controls } from '@linker/contracts'
import { canonical, check, hash, type Context } from './db.ts'

const absolute = z.string().refine(isAbsolute)
const script = z.strictObject({
  path: absolute,
  executor: z.enum(['slurm', 'local']).default('slurm'),
  queues: z.array(resourceKey).min(1),
  gpu_types: z.array(resourceKey).min(1),
  max_gpus: z.number().int().positive(),
  max_minutes: z.number().int().positive(),
})
export const policies = z.record(
  z.uuid(),
  z.strictObject({
    repositories: z
      .record(z.union([resourceKey, repoName]), z.union([absolute, z.literal('github')]))
      .default({}),
    scripts: z.record(resourceKey, script).default({}),
  }),
)
export type OperationsConfig = {
  code: boolean
  gpu: boolean
  feishu: boolean
  projects: z.infer<typeof policies>
  jobsDir: string
  githubToken?: string
  githubRepositories?:Record<string,string>
  feishuEndpoints: string[]
  slurmBin?: string
}
export function controls(c: Context, p: string): Controls {
  const cfg = c.ops?.projects[p]
  return {
    code_write: !!c.ops?.code,
    gpu: !!c.ops?.gpu,
    feishu: !!c.ops?.feishu,
    recovery: c.recovery,
    attachments: attachmentPolicy(p),
    service:c.serviceStatus?.(),
    repositories: Object.keys(cfg?.repositories ?? {}),
    scripts: Object.entries(cfg?.scripts ?? {}).map(([key, { path, ...limits }]) => ({
      key,
      ...limits,
    })),
  }
}
export function enabled(c: Context, t: { requires_gpu?: boolean; requires_code_write?: boolean }) {
  check(!c.recovery, 'unavailable')
  check((!t.requires_gpu || c.ops?.gpu) && (!t.requires_code_write || c.ops?.code))
}
export function destination(c: Context, p: string, repo: string) {
  const map = c.ops?.projects[p]?.repositories
  check(map && Object.hasOwn(map, repo), 'forbidden')
  const remote = map[repo]
  if (remote === 'github') {
    check(repoName.safeParse(repo).success && c.ops?.githubToken, 'forbidden')
    return 'https://github.com/' + repo + '.git'
  }
  check(isAbsolute(remote), 'forbidden')
  return remote
}
// A cancellation, reassignment or policy shutdown can win during remote I/O.
export async function stillAllowed(c: Context, approval: string) {
  return (
    !c.recovery &&
    !!(
      await c.pool.query(
        `SELECT 1 FROM approvals a JOIN tasks t ON t.id=a.task_id
   WHERE a.id=$1 AND a.status='used' AND a.op_state='submitting' AND a.stop_requested_at IS NULL
     AND a.generation=t.generation AND t.stage='in_progress' AND a.expires_at>clock_timestamp()
     AND (a.kind<>'code_write' OR EXISTS (
       SELECT FROM projects p JOIN project_members m ON m.project_id=p.id AND m.user_id=a.approver_id
       JOIN code_proposals x ON x.approval_id=a.id AND x.proposal_sha256=a.proposal_sha256
       JOIN project_members author ON author.project_id=p.id AND author.membership_id=x.requester_membership_id
       WHERE p.id=t.project_id AND p.code_policy<>'off' AND (p.code_repository IS NULL OR p.code_repository=a.scope_json->>'repo')
       AND (m.role IN ('owner','admin') OR (p.code_policy='standard' AND m.user_id=t.owner_id))
       AND (x.requester_agent_id IS NULL OR EXISTS (SELECT FROM project_agents g JOIN agents d ON d.id=g.agent_id
         WHERE g.project_id=p.id AND g.agent_id=x.requester_agent_id AND g.auth_version=x.agent_auth_version
           AND g.enabled AND d.deleted_at IS NULL AND d.owner_id=author.user_id))))`,
        [approval],
      )
    ).rowCount
  )
}
export async function template(c: Context, p: string, s: GpuScope) {
  const scripts = c.ops?.projects[p]?.scripts
  check(scripts && Object.hasOwn(scripts, s.script_key), 'forbidden')
  const rule = scripts[s.script_key]
  check(
    rule.queues.includes(s.queue) &&
      rule.gpu_types.includes(s.gpu_type) &&
      s.gpu_count <= rule.max_gpus &&
      s.max_minutes <= rule.max_minutes,
    'forbidden',
  )
  const path = await realpath(rule.path).catch(() => null)
  check(path && (await stat(path)).isFile(), 'unavailable')
  return {
    path,
    executor: rule.executor,
    binding: hash(canonical({ rule, path, digest: hash(await readFile(path)) })),
  }
}
