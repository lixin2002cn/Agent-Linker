import { z } from 'zod'

export const sourceType = z.enum(['github', 'server_dir', 'agent_dir', 'delivery', 'space'])
export const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
export const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const key = z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u)
export const repoName = z
  .string()
  .regex(/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9_][\w.-]*$/)
  .max(200)
export const fileSettings = z.strictObject({
  feishu_webhook_url: z.string().max(1024).nullish(),
  feishu_signing_secret: z.string().trim().min(1).max(512).nullish(),
  feishu_enabled: z.boolean().optional(),
  feishu_expected_version:z.int().positive().optional(),
  feishu_events:z.array(z.enum(['approval','delivery','blocked','stop'])).min(1).max(4).optional(),
  git_source: key.nullish(),
  repo_full_name: repoName.nullish(),
  server_dirs_json: z.array(key).max(32).optional(),
  allow_file_download: z.boolean().optional(),
  allow_html_scripts: z.boolean().optional(),
})
export const catalogSchema = z.record(
  z.uuid(),
  z.object({
    git: z.record(key, z.string().min(1)).default({}),
    github: z.array(repoName).default([]),
    server: z.record(key, z.string().min(1)).default({}),
  }),
)
export type Catalog = z.infer<typeof catalogSchema>
export const fileRef = z.object({
  source_type: sourceType,
  source_ref: z.string().min(1).max(240),
  file_path: z.string().max(2048),
  commit_sha: revision.nullish(),
  binding_id: z.uuid().optional(),
  content_sha256: fingerprint.optional(),
})
export type FileRef = z.infer<typeof fileRef>
export type FileThread = FileRef & {
  id: string
  membership_id: string
  participant_ids: string[]
  participants: string[]
  mine: boolean
  unread_comment: string | null
  author: string
  body: string | null
  updated_at: string
  resolved: boolean
  agent_ids: string[]
  linked_task_id: string | null
}
export type FileStats = {
  watching: string[]
  counts: { file_path: string; commit_sha: string | null; threads: number; open: number }[]
}
export type FileAlert = FileRef & {
  project_id: string
  prefix: string
  comment_id: string
  event_id: string
  event_type: string
  author: string
  created_at: string
  seen: boolean
}
export type FileFeed = { watching: number; unread: number; items: FileAlert[] }
export type Source = Pick<FileRef, 'source_type' | 'source_ref' | 'binding_id'> & {
  reused?: boolean
  scope?: 'project' | 'private' | 'member'
  writable?: boolean
  label: string
  allow_download: boolean
  online: boolean
  agent_id?: string
  auth_version?: number
}
export const entry = z.object({
  name: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^/\\\x00-\x1f]+$/)
    .refine((n) => n !== '.' && n !== '..'),
  kind: z.enum(['file', 'directory']),
})
export type Entry = z.infer<typeof entry> & { label?: string }
export type FileIndex = {
  sources: Source[]
  default_branch?: string | null
  entries?: Entry[]
  commit_sha?: string
  allow_file_download: boolean
  allow_html_scripts: boolean
  settings?: {
    settings_version: number
    git_source: string | null
    repo_full_name: string | null
    server_dirs_json: string[]
    git: string[]
    github: string[]
    server: string[]
  }
  delivery?: { task_id: string; seq_no: number; round: number; summary: string; title: string }
}
export type Commit = {
  sha: string
  parents: string[]
  author: string
  date: string
  subject: string
  changed_files: string[]
}
export type HistoryGraph = {
  head: string | null
  branches: { name: string; sha: string }[]
  commits: Commit[]
  next_page: number | null
}
export { textLimit, mediaLimit, downloadLimit } from './file-limits.ts'
export type FilePreview = FileRef & {
  size: number
  content_sha256: string
  mime: string
  format:
    | 'code'
    | 'html'
    | 'markdown'
    | 'latex'
    | 'pdf'
    | 'image'
    | 'csv'
    | 'docx'
    | 'pptx'
    | 'xlsx'
    | 'audio'
    | 'video'
    | 'binary'
  allow_download: boolean
  allow_html_scripts: boolean
  too_large: boolean
  content?: string
  image?: string
  audio?: string
  rendered_text?: string
  rows?: string[][]
  total_rows?: number
  total_columns?: number
  truncated?: boolean
  // For XLSX, page is the 1-based index into the visible sheets.
  sheets?: string[]
  row_numbers?: number[]
  column_letters?: string[]
  // Merged regions use 1-based visible row/column positions in rows.
  merges?: { row: number; column: number; rows: number; columns: number }[]
  pages?: number
  page?: number
  preview_error?: string
  preview_notice?: string
}
const unit = z.number().min(0).max(1)
export const rect = z
  .object({ x: unit, y: unit, w: unit.gt(0), h: unit.gt(0) })
  .refine((b) => b.x + b.w <= 1.000001 && b.y + b.h <= 1.000001)
export const selection = z.object({
  type: z.literal('text'),
  quote: z.string().min(1).max(1000),
  prefix: z.string().max(96).default(''),
  suffix: z.string().max(96).default(''),
  offset: z.number().int().nonnegative().optional(),
  view: z.enum(['source', 'read']).default('read'),
})
export const anchor = z.discriminatedUnion('type', [
  selection,
  z.object({ type: z.literal('image'), rect }),
  z.object({ type: z.literal('pdf'), page: z.number().int().positive(), rect: rect.optional() }),
  z.strictObject({ type: z.literal('docx'), page: z.int().positive().max(500) }),
  z.strictObject({ type: z.literal('pptx'), page: z.int().positive().max(500) }),
  // Page indexes the visible sheets. Cell uses the original worksheet axes,
  // even when hidden rows/columns are absent from the preview.
  z.strictObject({
    type: z.literal('xlsx'),
    page: z.int().positive().max(256),
    sheet: z.string().min(1).max(255).regex(/^[^\x00-\x1f]+$/),
    cell: z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,6}$/),
  }),
])
export const mention = z.object({ type: z.enum(['member', 'agent']), id: z.uuid() })
export const highlightColor = z.enum(['yellow', 'green', 'blue'])
export type HighlightColor = z.infer<typeof highlightColor>
const editable = {
  highlight_color: highlightColor.optional(),
  body: z.string().trim().max(16000).optional(),
  anchor_json: anchor.optional(),
  content_sha256: fingerprint.optional(),
  mentions_json: z.array(mention).max(64).default([]),
}
export const newComment = fileRef.extend({ ...editable, parent_comment_id: z.uuid().nullish() })
export const editComment = z.strictObject({ ...editable, mark_hidden: z.boolean().optional() })
export type Mention = z.infer<typeof mention>
export type Anchor = z.infer<typeof anchor>
export type CellAnchor = Extract<Anchor, { type: 'xlsx' }>
export type OfficeAnchor = Extract<Anchor, { type: 'xlsx' | 'docx' | 'pptx' }>
export type SelectionAnchor = z.infer<typeof selection>
export type Rect = z.infer<typeof rect>
export type FileComment = FileRef & {
  selection_recipients?: string[]
  answers?:import('./index.ts').DiscussionRun[]
  id: string
  unread_event: string | null
  parent_comment_id: string | null
  root_comment_id: string | null
  author_id: string
  author_membership_id: string | null
  author_display_name: string
  author_agent_id: string | null
  author_agent_name: string | null
  author: string
  body: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
  undo_expires_at: string | null
  version: number
  anchor_json: Anchor | null
  content_sha256: string
  mark_hidden: boolean
  highlight_color: HighlightColor
  resolved: boolean
  mentions_json: Mention[]
  linked_task_id: string | null
  task?: {
    title: string
    stage: import('./index.ts').Stage
    seq_no: number
    deliveries: { round: number; summary: string; review_decision: string }[]
  } | null
}
export const browseRequest = z.object({
  type: z.literal('browse'),
  request_id: z.uuid(),
  agent_id: z.uuid(),
  project_id: z.uuid(),
  auth_version: z.number().int().positive(),
  operation: z.enum(['list', 'read', 'download']),
  probe: z.boolean().optional(),
  file_path: z.string().max(2048),
  work_dir_alias: key.nullable(),
  mount: z.object({ key, alias: key, allow_download: z.boolean() }),
})
export const browseResponse = z.object({
  type: z.literal('browse_result'),
  request_id: z.uuid(),
  error: z.enum(['forbidden', 'not_found', 'too_large', 'unavailable']).optional(),
  entries: z.array(entry).max(5000).optional(),
  chunk: z
    .base64()
    .max(1024 * 1024)
    .optional(),
  size: z.number().int().nonnegative().optional(),
  content_sha256: fingerprint.optional(),
  done: z.boolean(),
})
export type BrowseRequest = z.infer<typeof browseRequest>
export type BrowseResponse = z.infer<typeof browseResponse>
export type DiskResult = { entries?: Entry[]; size?: number; content_sha256?: string; bytes?: Buffer }

export type GitHubCollaborator = {
  user_id?: string | null
  account_id: string
  login: string
  site: 'member' | 'invited' | 'removed'
  status: 'pending' | 'granted' | 'external' | 'revoked' | 'failed' | 'review' | 'none'
  owned: boolean
  invitation_id?: string | null
  observed_invitation_id?: string | null
  observed_access?: string | null
  review_hash?: string | null
  last_error?: string
  checked_at?: string
}
export type GithubSyncResult = Pick<GitHubCollaborator, 'status' | 'last_error' | 'observed_access'>
export type GitHubStatus = {
  settings_version: number
  allowed: string[]
  can_create: boolean
  can_manage: boolean
  can_sync: boolean
  connected: boolean
  readable: boolean
  last_error?: string
  current?: {
    id: string
    generation: number
    repo_id: string
    full_name: string
    private: boolean
    personal?: boolean
    principal: string
    admin: boolean
    default_branch: string
    checked_at: string
  }
  members: GitHubCollaborator[]
  operations: {
    id: string
    operation: string
    target: string
    created_at: string
    account_id?: string
    invitation_id?: string
    repo_id?: string
  }[]
}
export type GitHubChange = {
  action: 'connect' | 'create' | 'disconnect'
  repository?: string
  branch?: string
  write_repository?: string
}
export type GitHubPlan = {
  impact_hash: string
  before: { read: string | null; write: string | null }
  after: {
    read: string | null
    write: string | null
    private?: boolean
    repo_id?: string
    branch?: string
  }
  tasks: { seq_no: number; title: string; stage: string }[]
  approvals: { id: string; status: string; op_state: string; repo: string }[]
  invites: { id: string; login: string }[]
  grants: GitHubCollaborator[]
  review: number
}

export type HistoricalRepository = {
  binding_id: string
  repo_id: string
  generation: number
  full_name: string
  retired_at: string
  comments: number
}
export type RepositoryNote = Pick<
  FileComment,
  | 'id'
  | 'author'
  | 'author_agent_name'
  | 'created_at'
  | 'body'
  | 'parent_comment_id'
  | 'file_path'
  | 'content_sha256'
  | 'anchor_json'
  | 'mark_hidden'
  | 'highlight_color'
  | 'deleted_at'
> & { commit_sha: string }
