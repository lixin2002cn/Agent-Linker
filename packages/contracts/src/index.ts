import { z } from 'zod'
import { collaborationJob, delegationPlan } from './collaboration.ts'
export * from './collaboration.ts'
import { answerFile, generatedFile } from './answer-files.ts'
export * from './answer-files.ts'
import { browseRequest, browseResponse, fingerprint } from './files.ts'
export * from './files.ts'
export type * from './rooms.ts'
export * from './task-materials.ts'
export type * from './service.ts'
export type { TaskThread, SessionMention } from './sessions.ts'

export const id = z.uuid()
// An explicitly selected @alice must not survive an edit to @alice2.
// Match literal labels, including Agent names with spaces or punctuation.
export function containsMention(text: string, label: string) {
  const literal = '@' + label
  for (let i = text.indexOf(literal); i >= 0; i = text.indexOf(literal, i + 1)) {
    if (!/^[\p{L}\p{N}_-]/u.test(text.slice(i + literal.length))) return true
  }
  return false
}
export const positive = z.number().int().positive()
export const text = z.string().trim().min(1).max(16000)
export const name = z.string().trim().min(1).max(100)
export const alias = z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u)
export const stages = z.enum([
  'todo',
  'queued',
  'in_progress',
  'waiting_answer',
  'waiting_approval',
  'in_review',
  'cancelling',
  'cancelled',
  'done',
])
export const attempts = z.enum([
  'queued',
  'running',
  'waiting',
  'stopping',
  'stopped',
  'completed',
  'failed',
])
export const decisions = z.enum(['pending', 'approved', 'rejected'])
export const invitationStatus = z.enum(['pending', 'accepted', 'rejected', 'revoked', 'expired'])
export * from './operations.ts'
import { approvalKind, approvalSchema, approvalRequest, type Controls } from './operations.ts'
export const dependencyType = z.enum(['parent_child', 'serial', 'parallel'])
export const agentStatus = z.enum(['online', 'offline'])
export const role = z.enum(['owner', 'admin', 'member'])
export const connectorKind = z.enum(['codex', 'claude', 'gemini', 'antigravity', 'pi', 'opencode'])
export const kind = z.enum([...connectorKind.options, 'custom'])
export const mode = z.enum(['connector', 'mcp'])
export const mcpAccess = z.enum(['legacy', 'read', 'collaborate'])
export type McpAccess = z.infer<typeof mcpAccess>
export const errorCodes = {
  unauthorized: 401,
  forbidden: 403,
  csrf: 403,
  not_found: 404,
  file_not_in_commit: 404,
  too_large: 413,
  file_changed: 409,
  material_unsupported: 422,
  cell_unavailable: 422,
  material_download: 403,
  material_retry: 409,
  material_continuation: 409,
  conflict: 409,
  recipient_changed: 409,
  receipt_unavailable: 409,
  ownership_review: 409,
  stale_version: 412,
  stale_generation: 412,
  invalid: 422,
  invalid_transition: 422,
  missing_evidence: 422,
  dependency_cycle: 422,
  unavailable: 503,
} as const
export type ErrorCode = keyof typeof errorCodes
export type Stage = z.infer<typeof stages>
export const keySchema = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/)
export const projectInput = z.object({
  project_type: z.enum(['personal', 'collaborative']).default('collaborative'),
  prefix: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{1,11}$/),
  name,
  repo_full_name: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .optional(),
})
export const login = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,38}$/)
export const agentInput = z.object({
  name,
  kind,
  mode: mode.default('connector'),
  accepting_tasks: z.boolean().optional(),
})
export const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/+:\-]{0,127}$/)
export const reasoningEffort = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)
export const inference = z.strictObject({ model: modelId, effort: reasoningEffort.nullable() })
export type Inference = z.infer<typeof inference>
const modelOption = z.strictObject({
  id: modelId,
  label: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}]+$/u),
  efforts: z.array(reasoningEffort).max(16),
  default_effort: reasoningEffort.nullable(),
})
// The model list stays private. Project members only see the resulting boolean
// for the current selection, never model or provider names.
const imageInputs = z.strictObject({
  local: z.boolean(),
  models: z.array(modelId).max(100),
})
export const modelCatalog = z.strictObject({
  models: z.array(modelOption).max(100),
  custom: z.boolean(),
  local: z.strictObject({ model: modelId.nullable(), effort: reasoningEffort.nullable() }),
  image_inputs: imageInputs.optional(),
})
export type ModelCatalog = z.infer<typeof modelCatalog>
// An explicit model replaces the entire local choice. A null effort omits the
// reasoning flag so a previous model's mode cannot follow a model switch.
export function isAllowedInference(kind: string, catalog: ModelCatalog, choice: Inference) {
  if (!connectorKind.safeParse(kind).success || !inference.safeParse(choice).success) return false
  if (kind === 'opencode' && !/^openai\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(choice.model))
    return false
  const entry = catalog.models.find((item) => item.id === choice.model)
  if (!entry) return catalog.custom && choice.effort === null
  if (choice.effort === null) return true
  return ['codex', 'pi', 'antigravity', 'opencode'].includes(kind) && entry.efforts.includes(choice.effort)
}
export function acceptsImages(
  kind: string,
  catalog: ModelCatalog | null | undefined,
  choice: Inference | null | undefined,
  legacy: boolean,
) {
  if (choice && (!catalog || !isAllowedInference(kind, catalog, choice))) return false
  if (!catalog?.image_inputs) return legacy
  if (!choice) return catalog.image_inputs.local
  return (
    catalog.models.some((item) => item.id === choice.model) &&
    catalog.image_inputs.models.includes(choice.model)
  )
}
export const agentEdit = z.strictObject({
  name: name.optional(),
  accepting_tasks: z.boolean().optional(),
  inference: inference.nullish(),
  slot_override: positive.max(8).nullish(),
})
export const sharedDir = z.object({ alias, key: alias, allow_download: z.boolean().default(false) })
export const grantInput = z.object({
  agent_id: id,
  work_dir_alias: alias.nullish(),
  shared_dirs_json: z.array(sharedDir).max(16).default([]),
})
export const dependencyInput = z.object({
  upstream_task_id: id,
  dep_type: dependencyType.default('serial'),
})
export const dependencySchema = dependencyInput.extend({ id, downstream_task_id: id })
export type Dependency = z.infer<typeof dependencySchema>
export const reworkMode = z.enum(['rerun', 'clarify_only'])
export type ReworkMode = z.infer<typeof reworkMode>
export const reassignInput = z
  .object({
    assignee_user_id: id.nullish(),
    assignee_agent_id: id.nullish(),
    dispatch: z.boolean().default(true),
    reason: z.string().trim().max(2000).default(''),
  })
  .refine((b) => !!b.assignee_agent_id !== !!b.assignee_user_id)
// Optional references are display metadata, never an authority to push or merge.
export const taskNotes = z.object({
  acceptance: z.string().trim().max(16000).optional(),
  branch: z
    .string()
    .trim()
    .max(255)
    .refine(
      (s) =>
        !s ||
        (!/[\s~^:?*\[\\]/u.test(s) &&
          !s.includes('..') &&
          !s.includes('@{') &&
          s
            .split('/')
            .every(
              (part) => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'),
            )),
    )
    .optional(),
  pr_url: z
    .string()
    .trim()
    .max(512)
    .regex(/^(?:https:\/\/github\.com\/[\w-]+\/(?!\.{1,2}\/)[\w.-]+\/pull\/[1-9]\d*\/?)?$/)
    .optional(),
})
export const taskInput = z.object({
  ...taskNotes.shape,
  title: z.string().trim().min(1).max(240),
  goal: text,
  assignee_user_id: id.optional(),
  assignee_agent_id: id.optional(),
  dispatch: z.boolean().default(false),
  parent_task_id: id.optional(),
  depends_on: z
    .array(z.union([id, dependencyInput]))
    .max(64)
    .optional(),
  requires_code_write: z.boolean().optional(),
  requires_gpu: z.boolean().optional(),
})
export const patchInput = taskNotes
  .extend({
    title: taskInput.shape.title.optional(),
    goal: text.optional(),
    owner_id: id.optional(),
    reset_dispatch: z.boolean().optional(),
  })
  .strict()
export const questionInput = z.object({ question: text, generation: positive })
export const answerInput = z.object({ answer: text, recovery_digest: fingerprint.optional() })
export const reviewInput = z.object({
  recovery_digest:fingerprint.optional(),
  decision: z.enum(['approved', 'rejected']),
  rework_mode: reworkMode.optional(),
  comment: z.string().trim().max(16000).default(''),
})
export const fileInput = z.object({
  name: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^/\\\u0000-\u001f]+$/)
    .refine((v) => v !== '.' && v !== '..'),
  content_base64: z
    .base64()
    .min(4)
    .max(6 * 1024 * 1024),
})
export const deliveryInput = z.object({
  summary: text,
  generation: positive,
  files: z.array(fileInput).min(1).max(8),
})
// Keep manual uploads and MCP unchanged. A device sends UTF-8 originals or
// typed data for server rendering in one ordered, indivisible manifest.
export const deviceDelivery = deliveryInput.extend({
  files: z.array(z.union([fileInput.strict(), generatedFile])).min(1).max(8),
})
export const cancelInput = z.object({
  reason: z.string().trim().max(2000).default(''),
  impact_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  preserve_shared: z.boolean().optional(),
})
export const agentSchema = z.object({
  id,
  owner_id: id,
  name,
  kind,
  mode,
  accepting_tasks: z.boolean(),
  status: agentStatus,
  last_heartbeat_at: z.string().nullable(),
  capabilities_json: z.record(z.string(), z.unknown()),
  github_login: z.string().optional(),
  work_dir_alias: z.string().nullish(),
  shared_dirs_json: z.array(sharedDir.partial({ key: true })).optional(),
  auth_version: positive.optional(),
  paired: z.boolean().optional(),
  pairing_fingerprint: fingerprint.optional(),
  projects: z.array(z.string()).optional(),
  project_ids: z.array(id).optional(),
})
export const taskSchema = z.object({
  collaboration_root: id.nullish(),
  id,
  wait_reasons: z
    .array(
      z.enum([
        'answer',
        'dependency',
        'stop',
        'paused',
        'approval',
        'recovery',
        'capacity',
        'model',
        'offline',
      ]),
    )
    .optional(),
  project_id: id,
  seq_no: positive,
  parent_task_id: id.nullable(),
  dependencies: z.array(dependencySchema).optional(),
  blocked_by: z.array(id).optional(),
  round_count: z.number().int().nonnegative().optional(),
  requires_code_write: z.boolean(),
  requires_gpu: z.boolean(),
  pending_approvals: z.number().optional(),
  pending_kinds: z.array(approvalKind).optional(),
  active_operations: z.number().optional(),
  pending_stops: z.number().int().nonnegative().optional(),
  title: z.string(),
  goal: z.string(),
  creator_id: id,
  owner_id: id,
  assignee_agent_id: id.nullable(),
  assignee_user_id: id.nullable(),
  stage: stages,
  version: positive,
  generation: positive,
  updated_at: z.string(),
})
export const evidence = z.object({
  name: z.string(),
  generated: z.literal(true).optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: positive,
  source_ref: z.string(),
})
export const handoff = z.object({
  task_id: id,
  seq_no: positive,
  round: positive,
  summary: text,
  evidence: z.array(evidence.pick({ name: true, sha256: true, size: true })),
  dep_type: dependencyType,
})
export type Handoff = z.infer<typeof handoff>
export const deliverySchema = z.object({
  round: positive,
  attempt_id: id,
  summary: z.string(),
  evidence_manifest_json: z.array(evidence),
  external_dependencies: z.array(z.string()).optional(),
  review_decision: decisions,
  review_comment: z.string().nullable(),
  rework_mode: reworkMode.nullable(),
  reviewer_id: id.nullable(),
})
export const guidance = z.object({
  turn_key: id.nullable(),
  history: z.array(z.object({
    id,
    instruction: text,
    state: z.enum(['pending', 'delivered', 'failed', 'unconfirmed']),
  })),
})
export type Guidance = z.infer<typeof guidance>
export const discussionRun=z.object({id,label:z.string(),mine:z.boolean(), guidance: guidance.optional(), correction: text.nullish(),
  state:z.enum(['queued','offline','paused','running','stopping','stopped','failed','completed'])})
export type DiscussionRun=z.infer<typeof discussionRun>
export const eventSchema = z.object({
  answers:z.array(discussionRun).optional(),
  id,
  seq_no: positive,
  event_type: z.string(),
  actor_user_id: id.nullable(),
  actor_membership_id: id.nullish(),
  actor_label: z.string().nullish(),
  actor_agent_id: id.nullable(),
  payload_json: z.record(z.string(), z.unknown()),
  created_at: z.string(),
})
export const attemptSchema = z.object({
  id,
  guidance: guidance.optional(),
  runtime_snapshot: z
    .object({
      version: positive,
      slots: positive,
      local: z.boolean(),
      client: z.string().nullable(),
      choice: z.object({ model: modelId.nullable(), effort: reasoningEffort.nullable() }).nullable(),
    })
    .nullish(),
  status: attempts,
  user_id: id.nullable(),
  rework_mode: reworkMode.nullable(),
  agent_id: id.nullable(),
  generation: positive,
  external_job_id: z.string().nullable(),
  stop_confirmed_at: z.string().nullable(),
})
export const detailSchema = taskSchema.extend({
  read_seq: z.number().int().nonnegative().optional(),
  ...taskNotes.shape,
  description: z.string().optional(),
  can_delete: z.boolean().optional(),
  approvals: z.array(approvalSchema),
  events: z.array(eventSchema),
  downstream: z.array(dependencySchema),
  handoff: z.array(handoff),
  deliveries: z.array(deliverySchema),
  attempts: z.array(attemptSchema),
})
// Credential metadata is visible to the owner only. Keep it out of agentSchema
// which also describes the public project roster returned through MCP.
const count = z.number().int().nonnegative()
export const connectorRuntime = z.object({
  reason: z.enum(['cli_failed', 'stalled', 'unverified', 'pending_report']).nullable(),
  verify: count,
  owner_reports: count,
  pending: count,
  stalled: count,
  stopping: count,
})
export type ConnectorRuntime = z.infer<typeof connectorRuntime>
export type ServerScope={
  alias:string;allow_download:boolean;checked_at:string|null
  status:'available'|'missing'|'unreadable'|'unverified'
}
export type Agent = z.infer<typeof agentSchema> & {
  server_scopes?:ServerScope[]
  runtime?: ConnectorRuntime | null
  mcp_enabled?: boolean
  mcp_access?: McpAccess
  catalog?: ModelCatalog | null
  inference?: Inference | null
  slot_override?: number | null
  effective_slots?: number | null
  runtime_version?: number
  catalog_reported_at?: string | null
  running?: number
  queued?: number
}
export type Task = z.infer<typeof taskSchema>
export type Detail = z.infer<typeof detailSchema>
export type Evidence = z.infer<typeof evidence>
export type FileInput = z.infer<typeof fileInput>
export type Grant = z.infer<typeof grantInput>
export type Me = {
  service_admin?:boolean
  service_contacts?:string[]
  id: string
  github_login: string
  display_name: string
  avatar_url: string | null
  csrf_token: string
  session_id: string
}
export type Project = {
  repository_managed?:boolean
  id: string
  project_type: 'personal' | 'collaborative'
  membership_id: string
  prefix: string
  name: string
  role: z.infer<typeof role>
  color: 'blue' | 'teal' | 'violet' | 'orange' | 'rose' | 'gray'
  description: string
  default_branch: string | null
  settings_version: number
  git_source: string | null
  code_policy: 'standard' | 'managers' | 'off'
  code_repository: string | null
  member_preview: Pick<Me, 'github_login' | 'display_name'>[]
  feishu_version:number
  feishu_bot_version:number
  feishu_events:import('./service.ts').NoticeKind[]
  feishu_test: { version:number; created_at: string; status: 'queued' | 'sent' | 'failed' | 'cancelled' } | null
  repo_full_name: string | null
  controls: Controls
  feishu_enabled: boolean
  feishu_configured: boolean
  feishu_signed: boolean
  member_count: number
  has_discussions: boolean
  agent_count: number
}
export type Member = Pick<Me, 'id' | 'github_login' | 'display_name'> &
  Pick<Project, 'role' | 'membership_id'>
export type CancelPreview = {
  operations: { id: string; kind: string; external_job_id: string | null; op_state: string }[]
  retained: Task[]
  impact_hash: string
  version: number
  tasks: Task[]
  attempts: (z.infer<typeof attemptSchema> & { task_id: string })[]
  dependencies: string[]
  deliveries: number
}
export type Activity = Pick<Task, 'project_id' | 'title' | 'seq_no'> & {
  task_id: string
  event_type: string
  created_at: string
  actor: string
  id: string
}
export type Overview = {
  pending: (Task & { action: 'answer' | 'review' | 'stop' | 'approval' })[]
  recent: Activity[]
}
export type Invitation = {
  id: string
  github?: import('./files.ts').GithubSyncResult
  github_status?: import('./files.ts').GitHubCollaborator['status'] | null
  target_github_login: string
  target_github_id: string | null
  created_by: string
  expires_at: string
  url?: string
}

const toolBase = z.object({ project_id: id })
const ref = toolBase.extend({ task_id: id })
const command = ref.extend({ idempotency_key: keySchema, version: positive })
export const tools = {
  list_project_agents: {
    description: 'List the project’s agents, availability and owners.',
    input: toolBase,
    output: z.object({ agents: z.array(agentSchema) }),
  },
  delegate_task: {
    description:
      'Delegate a task. Code and GPU flags require separate human approval. Keep the same key when retrying. Use get_task to follow questions and deliveries until review.',
    input: toolBase.extend({ ...taskInput.omit({ dispatch: true }).shape, idempotency_key: keySchema }),
    output: taskSchema,
  },
  add_dependency: {
    description:
      'Add upstream_task_id as an input to task_id. Serial waits for approval. Parallel and parent_child return approved results to the main task. Use get_task for its version.',
    input: command.extend(dependencyInput.shape),
    output: taskSchema,
  },
  get_task: {
    description:
      'Read current version, questions, delivery rounds and progress. Optionally wait for a change for up to 25 seconds.',
    input: ref.extend({ after_version: positive.optional() }),
    output: detailSchema,
  },
  request_approval: {
    description:
      'Request human review. For code include changes [{path,content}] with full file text or null to delete, plus the exact base SHA. The server assigns a separate branch. No execution.',
    input: command.extend(approvalRequest.shape),
    output: approvalSchema,
  },
  get_operations: {
    description: 'Read approvals, execution receipts and verified stop states for one task.',
    input: ref,
    output: z.object({ operations: z.array(approvalSchema) }),
  },
  ask_question: {
    description: 'Ask the task owner a blocking question as the assigned executor.',
    input: command.extend(questionInput.shape),
    output: taskSchema,
  },
  answer_question: {
    description: 'Answer the outstanding question by its event ID.',
    input: command.extend({ answer: answerInput.shape.answer, question_id: id }),
    output: taskSchema,
  },
  submit_delivery: {
    description: 'Submit a summary and base64 evidence for the current assignment.',
    input: command.extend(deliveryInput.shape),
    output: taskSchema,
  },
  cancel_task: {
    description: 'Request stop of your own delegation. Wait for cancelled via get_task.',
    input: command.extend(cancelInput.shape),
    output: taskSchema,
  },
}
export type Tool = keyof typeof tools

export const capabilities = z.object({
  collaboration: z.boolean().optional(),
  kind: connectorKind,
  version: z.string().min(1).max(120),
  resume: z.boolean(),
  slots: positive.max(8),
  slot_limit: positive.max(8).optional(),
  directory_probe: z.boolean().optional(),
  catalog: modelCatalog.optional(),
  // Separate on the wire so older servers can skip this field and still parse
  // the original strict catalog schema.
  image_inputs: imageInputs.optional(),
  reliable_receipts: z.boolean().optional(),
  answers: z.boolean().optional(),
  discussion_files: z.boolean().optional(),
  task_materials: z.boolean().optional(),
  discussion_documents: z.boolean().optional(),
  task_documents: z.boolean().optional(),
  discussion_images: z.boolean().optional(),
  live_guidance: z.boolean().optional(),
})
export const stopProof = z.object({
  pgid: positive.nullable(),
  signal: z.enum(['SIGTERM', 'SIGKILL', 'already_exited', 'never_started']),
  remaining: z.literal(0),
  checked_at: z.iso.datetime(),
  observed_pids: z.array(positive).max(4096),
})
export type StopProof = z.infer<typeof stopProof>
const run = { attempt_id: id, generation: positive }
const taskWire = {
  collaboration: collaborationJob.optional(),
  ...run,
  task_documents: z.literal(true).optional(),
  task_id: id,
  project_id: id,
  agent_id: id,
  auth_version: positive,
  kind: capabilities.shape.kind,
  title: taskInput.shape.title,
  goal: text,
  work_dir_alias: alias.nullable(),
  shared_dirs_json: grantInput.shape.shared_dirs_json,
  instruction: text.nullable(),
  handoff: z.array(handoff).optional(),
  handoff_only: z.boolean().optional(),
  rework_mode: reworkMode.nullish(),
  inference: inference.nullish(),
}
export const job = z.discriminatedUnion('type', [
  z.object({ type: z.literal('dispatch'), ...taskWire }),
  z.object({ type: z.literal('resume'), ...taskWire, resume_from: id, external_session_id: id }),
])
export type Job = z.infer<typeof job>
const materialName = z.string().min(1).max(255)
export const answerMaterial = z.discriminatedUnion('kind', [
  z.strictObject({ name: materialName, kind: z.literal('text'), text: z.string().min(1).max(12000) }),
  z.strictObject({
    name: materialName,
    kind: z.enum(['png', 'jpeg', 'webp']),
    page: z.int().min(1).max(500).optional(),
    sha256: fingerprint,
    base64: z.string().min(1).max(5592408),
  }),
])
export type AnswerMaterial = z.infer<typeof answerMaterial>
export const answerDispatch = z.strictObject({
  type: z.literal('answer_dispatch'),
  ...run,
  agent_id: id,
  auth_version: positive,
  kind: connectorKind,
  question: text,
  context: z.string().max(64000),
  file_reply: z.literal(true).optional(),
  document_reply: z.literal(true).optional(),
  inference: inference.nullish(),
})
export const execution = z.discriminatedUnion('type', [...job.options, answerDispatch])
export type ConnectorExecution = z.infer<typeof execution>
const interrupt = z.object({ type: z.literal('interrupt'), ...run })
const lease = { lease_until: z.iso.datetime(), lease_ms: positive.max(60000).optional() }
const refusal = z.enum(['retry', 'terminal'])
const received = { ...run, auth_version: positive }
const checkReport = { ...run, report_id: id }
export const gateway = z.discriminatedUnion('type', [
  browseRequest,
  z.object({
    type: z.literal('paired'),
    device_token: z.string(),
    device_id: id,
    agent_id: id,
    kind: capabilities.shape.kind,
  }),
  z.object({
    type: z.literal('reconcile'),
    stops: z.array(interrupt),
    reliable_receipts: z.boolean().optional(),
  }),
  interrupt,
  z.strictObject({
    type: z.literal('steer'),
    ...received,
    turn_key: id,
    guidance_id: id,
    instruction: text.max(12000),
  }),
  ...execution.options,
  z.object({ type: z.literal('prepare_start'), ...run, start_id: id, timeout_ms: positive.max(30000) }),
  z.object({
    type: z.literal('start'),
    live_guidance: z.literal(true).optional(),
    ...run,
    ...lease,
    start_id: id.optional(),
    materials: z.array(answerMaterial).min(1).max(8).optional(),
  }),
  z.object({
    type: z.literal('receipt_status'),
    ...run,
    action: z.enum(['wait', 'returned', 'invalid']),
    reason: z.string(),
  }),
  z.object({
    type: z.literal('report_status'),
    ...checkReport,
    action: z.enum(['send', 'accepted', ...refusal.options]),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal('ack'),
    message_id: id,
    accepted: z.boolean(),
    refusal: refusal.optional(),
    code: z.string().optional(),
    status: positive.optional(),
  }),
  z.object({
    type: z.literal('heartbeat'),
    leases: z.array(id),
    ...lease,
    accepting_tasks: z.boolean().optional(),
  }),
  z.object({ type: z.literal('error'), code: z.string() }),
])
const receipt = { ...run, message_id: id }
export const device = z.discriminatedUnion('type', [
  browseResponse,
  z.object({ type: z.literal('pair'), code: z.string().min(20).max(100) }),
  z.object({ type: z.literal('hello'), device_token: z.string().min(32).max(100), capabilities }),
  z.object({ type: z.literal('probe_failed'), device_token: z.string().min(32).max(100) }),
  z.object({
    type: z.literal('heartbeat'),
    active: z.array(id).max(4096),
    runtime: connectorRuntime.optional(),
  }),
  z.object({
    type: z.literal('reconcile'),
    active: z.array(id).max(4096),
    runtime: connectorRuntime.optional(),
  }),
  z.object({ type: z.literal('received'), ...received }),
  z.object({ type: z.literal('confirm_start'), ...received, start_id: id }),
  z.object({
    type: z.literal('unstarted'),
    ...received,
    start_id: id.optional(),
    reason: z.enum(['draining', 'expired']),
  }),
  z.object({ type: z.literal('report_check'), ...checkReport, auth_version: positive }),
  z.object({
    type: z.literal('progress'),
    ...receipt,
    event: z.enum(['started', 'session_fallback', 'failed', 'steer_ready', 'steer_received', 'steer_failed']),
    turn_key: id.optional(),
    guidance_id: id.optional(),
    directory_alias: alias.optional(),
    external_session_id: id.optional(),
    usage: z.record(z.string(), z.number()).optional(),
  }),
  z.strictObject({
    type: z.literal('planned'),
    ...receipt,
    plan: delegationPlan,
    external_session_id: id,
    usage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({ type: z.literal('question'), ...receipt, question: text, external_session_id: id, guidance_id: id.optional() }),
  z.object({
    type: z.literal('answered'),
    guidance_id: id.optional(),
    files: z.array(answerFile).min(1).max(8).optional(),
    ...receipt,
    answer: text,
    external_session_id: id,
    usage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({
    type: z.literal('delivery'),
    guidance_id: id.optional(),
    ...receipt,
    ...deviceDelivery.shape,
    external_session_id: id,
    usage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({ type: z.literal('stopped'), ...receipt, proof: stopProof }),
])
export type Device = z.infer<typeof device>
export type Gateway = z.infer<typeof gateway>
export type Report = Extract<Device, { message_id: string }>
export type Capabilities = z.infer<typeof capabilities>
export function forInference(caps: Capabilities, choice: Inference | null) {
  if (!caps.catalog?.image_inputs) return caps
  return { ...caps, discussion_images: acceptsImages(caps.kind, caps.catalog, choice, false) }
}
