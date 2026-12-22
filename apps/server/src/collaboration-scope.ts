import { type CollaborationJob, type Task } from '@linker/contracts'
import { check, type Db } from './db.ts'

type Participant = {
  id: string
  name: string
  kind: string
  auth_version: number
  device_id: string
  membership_id: string
}
type Scope = {
  root_task_id: string
  plan_attempt_id: string | null
  roster: Participant[]
  max_tasks: number
  authorized: boolean
}

// Always called under the project's command lock. Pin the grant, device and
// owner's current membership, even if the same agent is granted again later.
export async function roster(db: Db, project: string, ids: string[]) {
  const { rows } = await db.query<Participant>(
    `SELECT a.id,a.name,a.kind,pa.auth_version,a.device_id,m.membership_id
       FROM agents a JOIN project_agents pa ON pa.agent_id=a.id
       JOIN project_members m ON m.project_id=pa.project_id AND m.user_id=a.owner_id
      WHERE pa.project_id=$1 AND a.id=ANY($2::uuid[]) AND pa.enabled AND a.mode='connector'
        AND a.deleted_at IS NULL AND a.device_id IS NOT NULL AND a.accepting_tasks
        AND a.capabilities_json @> '{"collaboration":true,"reliable_receipts":true}'
      ORDER BY a.id FOR UPDATE OF a,pa`,
    [project, ids],
  )
  check(rows.length === ids.length, 'forbidden')
  return ids.map((id) => rows.find((a) => a.id === id.toLowerCase())!)
}
export async function scopeOf(db: Db, t: Pick<Task, 'id' | 'parent_task_id'>) {
  return (
    await db.query<Scope>(
      `SELECT c.*,EXISTS(SELECT FROM project_members pm JOIN tasks root ON root.id=c.root_task_id
       WHERE pm.membership_id=c.requester_membership_id AND pm.user_id=root.owner_id
         AND root.stage NOT IN ('cancelled','cancelling','done')) authorized
       FROM task_collaborations c WHERE root_task_id=$1`,
      [t.parent_task_id ?? t.id],
    )
  ).rows[0]
}

export function sameGrant(a: Participant, b: Participant) {
  return (
    a.id === b.id &&
    a.auth_version === b.auth_version &&
    a.device_id === b.device_id &&
    a.membership_id === b.membership_id
  )
}

export async function collaborationFor(db: Db, t: Task): Promise<CollaborationJob | undefined> {
  const scope = await scopeOf(db, t)
  if (!scope) return
  const [lead, ...workers] = scope.roster
  const assigned = t.parent_task_id ? workers.find((w) => w.id === t.assignee_agent_id) : lead
  check(scope.authorized && assigned && assigned.id === t.assignee_agent_id, 'forbidden')
  const grant = (
    await db.query<Participant>(
      `SELECT a.id,pa.auth_version,a.device_id,m.membership_id FROM agents a
       JOIN project_agents pa ON pa.agent_id=a.id JOIN project_members m
         ON m.project_id=pa.project_id AND m.user_id=a.owner_id
       WHERE pa.project_id=$1 AND pa.enabled AND a.id=$2 AND a.deleted_at IS NULL`,
      [t.project_id, assigned.id],
    )
  ).rows[0]
  check(grant && sameGrant(assigned, grant), 'forbidden')
  if (t.parent_task_id) return { phase: 'work' }
  if (scope.plan_attempt_id) return { phase: 'synthesize' }
  return {
    phase: 'plan',
    max_tasks: scope.max_tasks,
    workers: workers.map(({ name, kind }) => ({ name, kind })),
  }
}
