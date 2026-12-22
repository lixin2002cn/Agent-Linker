import type { Db, Context } from './db.ts'
import type { DiscussionRun } from '@linker/contracts'
import { guidanceFields } from './guidance.ts'

// Only enrich records that have already passed their original read path.
// This projection has no prompts, runtime preferences or local device IDs.
export async function loadDiscussionState(
  db: Db | Context['pool'],
  p: string,
  user: string,
  origin: 'task' | 'file',
  entries: { id: string; answers?: DiscussionRun[]; selection_recipients?: string[] }[],
) {
  if (!entries.length) return
  const messages = new Map(entries.map((e) => [e.id, e]))
  if (origin === 'file') {
    // Historical consent is visible only to the requester in this membership.
    // Never reconstruct a grant by looking at an edited or reattached anchor.
    const { rows: grants } = await db.query<{ message_id: string; label: string }>(
      `SELECT x.message_id,x.author_label label FROM answer_runs x
       JOIN discussion_selections s ON s.run_id=x.id AND s.project_id=x.project_id
       JOIN project_members m ON m.project_id=x.project_id AND m.user_id=$2
         AND m.membership_id=x.requester_membership_id
       WHERE x.project_id=$1 AND x.origin='file' AND x.message_id=ANY($3::uuid[])
       ORDER BY x.created_at,x.id`,
      [p, user, [...messages.keys()]],
    )
    for (const { message_id, label } of grants) {
      const note = messages.get(message_id)!
      note.selection_recipients ??= []
      if (!note.selection_recipients.includes(label)) note.selection_recipients.push(label)
    }
  }
  const { rows } = await db.query<DiscussionRun & { message_id: string }>(
    `SELECT x.id,x.message_id,x.correction,x.author_label label,x.requester_membership_id=m.membership_id mine,${guidanceFields('answer','x')},
       CASE WHEN x.status<>'queued' THEN x.status WHEN a.status='offline' THEN 'offline'
         WHEN NOT a.accepting_tasks THEN 'paused' ELSE x.status END AS state
     FROM answer_runs x JOIN agents a ON a.id=x.agent_id
     JOIN project_members m ON m.project_id=x.project_id AND m.user_id=$2
     WHERE x.project_id=$1 AND x.origin=$3 AND x.message_id=ANY($4::uuid[])
       AND (x.origin<>'task' OR EXISTS(SELECT FROM task_events e WHERE e.id=x.message_id
         AND e.payload_json->>'deleted' IS DISTINCT FROM 'true'))
       AND (x.origin<>'file' OR EXISTS(SELECT FROM file_comments f WHERE f.id=x.message_id AND f.deleted_at IS NULL))
       AND (x.status<>'completed' OR x.correction IS NOT NULL OR EXISTS(SELECT FROM run_guidance g WHERE g.answer_id=x.id)) ORDER BY x.created_at,x.id`,
    [p, user, origin, [...messages.keys()]],
  )
  for (const { message_id, ...run } of rows) {
    const target = messages.get(message_id)!
    target.answers ??= []
    target.answers.push(run)
  }
}
