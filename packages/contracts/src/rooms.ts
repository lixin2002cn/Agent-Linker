import type { FileRef } from './files.ts'
export type RoomSummary = {
  id: string
  project_id: string
  membership_id: string
  last_seq: number
  read_seq: number
  unread: number
  muted: boolean
  last_body: string | null
  updated_at: string | null
  authors: { membership_id: string; seq: number; labels?: string[]; agent_ids?: string[] }[]
}
export type ChatAttachment = FileRef & { content_sha256: string; file_id?:string;size?:number }
export type ChatMention = { type: 'member' | 'agent'; id: string; start: number; end: number }
export type ChatMessage = {
  can_reply?: boolean
  quote?: { state: 'visible'; seq: number } | { state: 'deleted' | 'unavailable' }
  protected_attachments?: number[]
  unavailable_attachments?: number
  id: string
  seq: number
  author_membership_id: string
  author_agent_id: string | null
  author_label: string
  created_at: string
  edited_at: string | null
  deleted_at: string | null
  version: number
  body: string | null
  linked_task_id?: string | null
  reply_to: string | null
  mentions: ChatMention[]
  attachments: ChatAttachment[]
}
export type RoomAgent = {
  device_hint?: string | null
  id: string
  name: string
  github_login: string
  kind: string
  mine: boolean
  online: boolean
  paired: boolean
  accepting_tasks: boolean
  capable: boolean
  granted: boolean
  joined: boolean
  reply_after: number | null
  revision: string | null
}
export type RoomPage = {
  audience_start: number
  space_labels: Record<string, string>
  runs: {
    requires_materials?: boolean
    guidance?: import('./index.ts').Guidance
    id: string
    message_id: string
    agent_id: string
    author_label: string
    status: 'queued' | 'running' | 'stopping' | 'stopped' | 'failed' | 'completed'
    turn: number
    superseded?: boolean
    mine: boolean
  }[]
  id: string
  membership_id: string
  read_seq: number
  last_seq: number
  muted: boolean
  messages: ChatMessage[]
  agents: RoomAgent[]
  before: boolean
  after: boolean
}

export type PrivateSummary = {
  id:string
  project_id:string
  membership_id:string
  agent_id:string
  agent_label:string
  last_seq:number
  read_seq:number
  preview:string|null
  updated_at:string
  unread:boolean
  enabled:boolean
}
export type PrivatePage=PrivateSummary & Pick<RoomPage,'messages'|'runs'>
export type DecisionDigest={
  sources:{id:string;seq:number;version:number;author_label:string;excerpt:string;files:{file_path:string;content_sha256:string}[]}[]
  decisions:{id:string;body:string;proposed_by:string;state:'proposed'|'confirmed';message_id:string;message_version:number;seq:number}[]
}
