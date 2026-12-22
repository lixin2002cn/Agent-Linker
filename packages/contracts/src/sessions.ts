import type { Task } from './index.ts'

export type SessionMention = { kind: 'member' | 'agent'; id: string; label: string }
export type TaskThread = Pick<
  Task,
  | 'id'
  | 'project_id'
  | 'parent_task_id'
  | 'seq_no'
  | 'stage'
  | 'title'
  | 'updated_at'
  | 'creator_id'
  | 'assignee_agent_id'
> & {
  creator: string
  membership_id: string
  participant_ids: string[]
  participants: string[]
  read_seq: number
  first_unread_seq: number | null
  executor: string
  event_type: string
  last_seq: number
  preview: string | null
  active: boolean
  mine: boolean
  received: boolean
  unread: boolean
  agent_ids: string[]
}
