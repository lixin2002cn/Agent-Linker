import { z } from 'zod'
import { revision, fingerprint, repoName } from './files.ts'

export const approvalKind = z.enum(['code_write', 'gpu'])
export const approvalStatus = z.enum(['pending', 'approved', 'denied', 'used', 'revoked', 'expired'])
export const resourceKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
const expiry = z.iso.datetime({ offset: true })
export const codeScope = z.strictObject({
  repo: z.union([resourceKey, repoName]),
  base_sha: revision,
  target_branch: z.string().max(160),
  allowed_paths: z.array(z.string().min(1).max(512)).min(1).max(128),
  summary: z.string().trim().min(1).max(500),
  allow_push: z.boolean(),
  allow_pr: z.boolean(),
  expires_at: expiry,
})
export const gpuScope = z.strictObject({
  script_key: resourceKey,
  code_ref: z.union([revision, z.string().regex(/^snapshot:[a-f0-9]{64}$/)]),
  config_hash: fingerprint,
  queue: resourceKey,
  gpu_type: resourceKey,
  gpu_count: z.number().int().min(1).max(1024),
  max_minutes: z.number().int().min(1).max(525600),
  expires_at: expiry,
})
export const codeChanges = z
  .array(
    z.strictObject({
      path: z.string().min(1).max(512),
      content: z
        .string()
        .max(2 * 1024 * 1024)
        .nullable(),
    }),
  )
  .min(1)
  .max(128)
export type CodeProposal = {
  proposal_sha256: string
  diff_sha256: string
  patches: { path: string; diff: string }[]
}
export type WriteReadiness = { ready: boolean; reason?: string; repositories: string[] }
export const approvalRequest = z.strictObject({
  generation: z.number().int().positive(),
  kind: approvalKind,
  changes: codeChanges.optional(),
  scope: z.union([codeScope.partial({ target_branch: true }), gpuScope]),
})
export const approvalDecision = z.strictObject({
  decision: z.enum(['approved', 'denied']),
  proposal_sha256: fingerprint.optional(),
  reason: z.string().trim().max(2000).optional(),
})
export const executionInput = z.strictObject({
  generation: z.number().int().positive(),
  scope: z.union([codeScope, gpuScope]),
  companion: z.strictObject({ approval_id: z.uuid(), scope: z.union([codeScope, gpuScope]) }).optional(),
  changes: codeChanges.optional(),
})
export const approvalSchema = z.object({
  id: z.uuid(),
  project_id: z.uuid(),
  task_id: z.uuid(),
  generation: z.number(),
  kind: approvalKind,
  scope_json: z.union([codeScope, gpuScope]),
  scope_hash: fingerprint,
  proposal_sha256: fingerprint.nullish(),
  status: approvalStatus,
  requester_id: z.uuid(),
  approver_id: z.uuid().nullable(),
  decision_reason: z.string().nullable(),
  expires_at: z.string(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  used_at: z.string().nullable(),
  external_op_id: z.string().nullable(),
  batch_id: z.uuid().nullable(),
  executor_kind: z.string().nullable(),
  op_state: z.string().nullable(),
  external_job_id: z.string().nullable(),
  pgid: z.number().nullable(),
  op_result_json: z.looseObject({
    phase: z.string().optional(),
    reason: z.string().optional(),
    observed_sha: z.string().nullable().optional(),
    pr_checked: z.boolean().optional(),
    pushed: z.boolean().optional(),
    branch: z.string().optional(),
    commit_sha: z.string().optional(),
    changed_files: z.array(z.string()).optional(),
    diff_sha256: z.string().optional(),
    pr_url: z.string().nullable().optional(),
    state: z.string().optional(),
  }),
  stop_requested_at: z.string().nullable(),
  stop_confirmed_at: z.string().nullable(),
  stop_proof_json: z.record(z.string(), z.unknown()).nullable(),
})
export type Approval = z.infer<typeof approvalSchema>
export type CodeScope = z.infer<typeof codeScope>
export type GpuScope = z.infer<typeof gpuScope>
export type Execution = z.infer<typeof executionInput>
export type Controls = {
  attachments?: { uploads:boolean;inputs:boolean;outputs:boolean }
  service?: import('./service.ts').ServiceSettings
  code_write: boolean
  gpu: boolean
  feishu: boolean
  recovery: boolean
  repositories: string[]
  scripts: {
    key: string
    queues: string[]
    gpu_types: string[]
    max_gpus: number
    max_minutes: number
    executor: 'slurm' | 'local'
  }[]
}
