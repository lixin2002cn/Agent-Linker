import { runtimeWaits } from './runtime-waits.ts'

// Keep the base view stable across older migrations. This projection reports
// simultaneous reasons without using a display label as a scheduler decision.
export const waitingOverview = (recovery = false) => `SELECT t.*,
  (SELECT root_task_id FROM task_collaborations WHERE root_task_id=coalesce(t.parent_task_id,t.id)) collaboration_root,
  array_remove(ARRAY[
  CASE WHEN t.stage='waiting_answer' THEN 'answer' END,
  CASE WHEN cardinality(t.blocked_by)>0 THEN 'dependency' END,
  CASE WHEN t.pending_stops>t.active_operations THEN 'stop' END,
  CASE WHEN t.stage='waiting_approval' THEN 'approval' END,
  CASE WHEN t.stage='queued' AND NOT a.accepting_tasks THEN 'paused' END,
  CASE WHEN ${recovery} AND t.stage='queued' THEN 'recovery' END,
  ${runtimeWaits}
]::text[],NULL) wait_reasons FROM task_overview t
LEFT JOIN agents a ON a.id=t.assignee_agent_id
LEFT JOIN attempts x ON x.task_id=t.id AND x.generation=t.generation AND x.status='queued'`
