import { safePath } from '@linker/contracts/disk'
import { handoff, type Dependency, type Task } from '@linker/contracts'
import { ApiError, check, hash, type Actor, type Db } from './db.ts'
import { waitingOverview } from './task-waits.ts'

export const closed = (t: Task) => ['cancelling', 'cancelled', 'done'].includes(t.stage)
export function canPlan(actor: Actor, role: string, t: Task & { creator_agent_id: string | null }) {
  return actor.agent
    ? t.assignee_agent_id === actor.agent ||
        (t.owner_id === actor.user && t.creator_agent_id === actor.agent)
    : t.owner_id === actor.user || role === 'owner'
}

// command() holds the project row lock from permission check through commit.
// Parent, parallel and serial edges all point in the direction results travel.
async function assertAcyclic(db: Db, from: Task, to: Task) {
  const { rows } = await db.query<Dependency>(
    'SELECT upstream_task_id,downstream_task_id FROM task_dependencies WHERE project_id=$1',
    [to.project_id],
  )
  const children = new Map<string, string[]>()
  for (const { upstream_task_id: u, downstream_task_id: d } of rows) {
    if (!children.has(u)) children.set(u, [])
    children.get(u)!.push(d)
  }
  const via = new Map<string, string>([[to.id, '']])
  for (const node of via.keys()) {
    if (node === from.id) {
      const path = [to.id]
      for (let n = node; n; n = via.get(n)!) path.unshift(n)
      const cycle = (
        await db.query(
          'SELECT seq_no FROM unnest($1::uuid[]) WITH ORDINALITY p(id,ord) JOIN tasks t USING(id) ORDER BY ord',
          [path],
        )
      ).rows
      throw new ApiError(
        'dependency_cycle',
        to.version,
        cycle.map((r) => r.seq_no),
      )
    }
    for (const next of children.get(node) ?? []) if (!via.has(next)) via.set(next, node)
  }
}

export async function changeEdge(
  db: Db,
  actor: Actor,
  role: string,
  to: Task,
  input: Pick<Dependency, 'upstream_task_id' | 'dep_type'>,
  remove = false,
) {
  const { upstream_task_id: uid, dep_type: type } = input
  const from = (
    await db.query('SELECT * FROM tasks WHERE id=$1 AND project_id=$2 FOR UPDATE', [uid, to.project_id])
  ).rows[0]
  check(from, 'not_found')
  // Only the authenticated planner's atomic graph build may connect a
  // collaboration task. Manual edits and MCP cannot add inputs or delegates.
  if (!actor.device) {
    const managed = await db.query(
      'SELECT FROM task_collaborations WHERE root_task_id=ANY($1::uuid[])',
      [[from.parent_task_id ?? from.id, to.parent_task_id ?? to.id]],
    )
    check(!managed.rowCount, 'forbidden')
  }
  if (!remove) {
    check(!['cancelling', 'cancelled'].includes(from.stage), 'invalid_transition')
    await assertAcyclic(db, from, to)
  }
  check(!closed(to), 'invalid_transition')
  if (type === 'serial') check(['todo', 'queued'].includes(to.stage), 'invalid_transition')
  // Once offered, the durable device envelope cannot be edited under its ID.
  check(
    !(
      await db.query(
        "SELECT 1 FROM attempts WHERE task_id=$1 AND status='queued' AND offered_at IS NOT NULL",
        [to.id],
      )
    ).rowCount,
    'conflict',
  )
  if (type === 'parent_child') {
    check(
      canPlan(actor, role, from) || (actor.agent && from.creator_agent_id === actor.agent),
      'forbidden',
    )
    if (!remove) check(!from.parent_task_id && !closed(from), 'invalid_transition')
    await db.query('UPDATE tasks SET parent_task_id=$2 WHERE id=$1', [uid, remove ? null : to.id])
  }
  const values = [to.project_id, uid, to.id, type]
  const {
    rows: [edge],
  } = await db.query<Dependency>(
    remove
      ? 'DELETE FROM task_dependencies WHERE project_id=$1 AND upstream_task_id=$2 AND downstream_task_id=$3 AND dep_type=$4 RETURNING *'
      : 'INSERT INTO task_dependencies(project_id,upstream_task_id,downstream_task_id,dep_type) VALUES($1,$2,$3,$4) RETURNING *',
    values,
  )
  check(edge, 'not_found')
  return edge
}

export async function outgoing(db: Db, id: string) {
  return (
    await db.query<Dependency>(
      'SELECT * FROM task_dependencies WHERE upstream_task_id=$1 ORDER BY downstream_task_id',
      [id],
    )
  ).rows
}
export async function overview(db: Db | import('pg').Pool, p: string, tid: string, recovery = false) {
  const t = (await db.query(waitingOverview(recovery) + ' WHERE t.project_id=$1 AND t.id=$2', [p, tid]))
    .rows[0]
  check(t, 'not_found')
  return t
}

// No conversations, delivery bodies, local paths or device identifiers enter a handoff.
export async function approvedInputs(db: Db, t: Task) {
  const { rows } = await db.query(
    `SELECT u.id task_id,u.seq_no,d.round,d.summary,d.evidence_manifest_json evidence,e.dep_type
     FROM task_dependencies e JOIN tasks u ON u.id=e.upstream_task_id
     JOIN deliveries d ON d.task_id=u.id AND d.review_decision='approved'
     WHERE e.project_id=$1 AND e.downstream_task_id=$2 AND u.stage='done' ORDER BY u.id`,
    [t.project_id, t.id],
  )
  return rows.map((row) =>
    handoff.parse({
      ...row,
      evidence: row.evidence.filter((file: { name: string }) => safePath(file.name)),
    }),
  )
}

export async function readiness(db: Db, t: Task) {
  const { blocked_by, pending_stops, collaboration_root } = await overview(db, t.project_id, t.id)
  const inputs = await approvedInputs(db, t)
  // Keep evidence metadata in the project review UI, outside the device envelope.
  if (collaboration_root) for (const input of inputs) input.evidence = []
  const branches = inputs.filter((i) => i.dep_type !== 'serial')
  const joinKey =
    !blocked_by.length && branches.length
      ? hash(JSON.stringify([t.generation, inputs.map((i) => [i.task_id, i.round, i.dep_type])]))
      : null
  return { inputs, joinKey, blocked: !!blocked_by.length || !!pending_stops }
}
