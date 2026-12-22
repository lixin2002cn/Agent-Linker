import type { FastifyInstance } from 'fastify'
import { collaborationInput, withinDelegation, type Report } from '@linker/contracts'
import { asError, check, command, currentMember, type Actor, type Context, type Db } from './db.ts'
import { P, projectId, requestCommand } from './projects.ts'
import { advance, canDeleteDraft, createTask, enqueue, locked } from './tasks.ts'
import { overview } from './graph.ts'
import { changed } from './rooms.ts'
import { collaborationFor, roster, sameGrant, scopeOf } from './collaboration-scope.ts'

export function collaborationRoutes(app: FastifyInstance, c: Context) {
  app.post(P + '/collaborations', async (req) => {
    const project = projectId(req)
    const cmd = requestCommand(req, project)
    const { actor } = cmd
    check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')
    check(!c.recovery, 'unavailable')
    const input = collaborationInput.parse(cmd.body)
    return command(c, cmd, async (db, role) => {
      const { membership_id } = await currentMember(db, actor, project)
      const agents = await roster(db, project, [input.lead_agent_id, ...input.agent_ids])
      let root
      if (input.task_id) {
        const draft = await locked(db, project, input.task_id)
        check(draft.version === cmd.version, 'stale_version', draft.version)
        check(await canDeleteDraft(db, actor, draft), 'forbidden')
        check(
          !draft.requires_code_write &&
            !draft.requires_gpu &&
            draft.title === input.title &&
            draft.goal === input.goal,
          'invalid_transition',
        )
        check(
          !(await db.query('SELECT FROM task_material_grants WHERE task_id=$1', [draft.id])).rowCount,
          'forbidden',
        )
        root = (
          await db.query(
            'UPDATE tasks SET assignee_agent_id=$2,assignee_user_id=NULL WHERE id=$1 RETURNING *',
            [draft.id, agents[0].id],
          )
        ).rows[0]
      } else
        root = await createTask(db, actor, project, role, {
          title: input.title,
          goal: input.goal,
          assignee_agent_id: agents[0].id,
        })
      if (input.message_id) {
        // Only link a message the requester can still see. No transcript,
        // attachments, prior answers or other room state enters the task.
        const link = await db.query(
          `UPDATE chat_messages msg SET linked_task_id=$1 FROM member_workspaces w, project_rooms r
            WHERE w.project_id=$2 AND w.membership_id=$3 AND r.project_id=w.project_id
              AND msg.project_id=w.project_id AND msg.room_id=r.id AND msg.seq>w.room_start
              AND msg.id=$4 AND msg.version=$5 AND msg.linked_task_id IS NULL AND msg.deleted_at IS NULL`,
          [root.id, project, membership_id, input.message_id, cmd.version],
        )
        check(link.rowCount, 'conflict')
        await changed(db, project, actor)
      }
      await db.query(
        `INSERT INTO task_collaborations(project_id,root_task_id,requester_membership_id,max_tasks,roster)
         VALUES($1,$2,$3,$4,$5)`,
        [project, root.id, membership_id, input.max_tasks, JSON.stringify(agents)],
      )
      await enqueue(db, actor, root, 'collaboration_started', undefined, undefined, undefined, {
        max_tasks: input.max_tasks,
        agent_ids: agents.slice(1).map((a) => a.id),
      })
      return overview(db, project, root.id)
    })
  })
}

// Called only after the normal device, lease, session, generation and receipt
// checks. No plan is a delivery. Synthesis is a fresh attempt on the root.
export async function applyPlan(
  db: Db,
  actor: Actor,
  root: Awaited<ReturnType<typeof locked>>,
  msg: Extract<Report, { type: 'planned' }>,
) {
  const scope = await scopeOf(db, root)
  check(
    actor.device &&
      scope &&
      !scope.plan_attempt_id &&
      root.id === scope.root_task_id &&
      root.assignee_agent_id === actor.agent &&
      scope.roster[0].id === actor.agent,
    'forbidden',
  )
  await db.query('SAVEPOINT plan_graph')
  try {
    const job = await collaborationFor(db, root)
    check(job && withinDelegation(msg.plan, job), 'invalid')
    // Lock the lead and selected workers in the same order across projects.
    const selected = [
      scope.roster[0],
      ...new Set(msg.plan.tasks.map((task) => scope.roster[task.worker])),
    ]
    const current = await roster(
      db,
      root.project_id,
      selected.map((a) => a.id),
    )
    check(
      current.every((a, i) => sameGrant(a, selected[i])),
      'forbidden',
    )
    const updated = await db.query(
      `UPDATE attempts SET status='completed',lease_expires_at=NULL,external_session_id=$2
        WHERE id=$1 AND task_id=$3 AND status='running' AND collaboration->>'phase'='plan'
        AND (external_session_id IS NULL OR external_session_id=$2)`,
      [msg.attempt_id, msg.external_session_id, root.id],
    )
    check(updated.rowCount, 'invalid_transition')
    const children: string[] = []
    for (const step of msg.plan.tasks) {
      const child = await createTask(db, actor, root.project_id, 'member', {
        title: step.title,
        goal: step.goal,
        assignee_agent_id: scope.roster[step.worker].id,
        parent_task_id: root.id,
        depends_on: step.depends_on.map((n) => children[n - 1]),
        dispatch: true,
      })
      children.push(child.id)
    }
    const recorded = await db.query(
      'UPDATE task_collaborations SET plan_attempt_id=$2 WHERE root_task_id=$1 AND plan_attempt_id IS NULL',
      [root.id, msg.attempt_id],
    )
    check(recorded.rowCount, 'conflict')
    await enqueue(
      db,
      actor,
      await locked(db, root.project_id, root.id),
      'collaboration_planned',
      undefined,
      undefined,
      undefined,
      { plan_attempt_id: msg.attempt_id, children, usage: msg.usage },
    )
  } catch (e) {
    const error = asError(e)
    if (!error || error.status >= 500) throw e
    // Authorization can change while the planner is running. Settle its
    // receipt even on refusal, without leaking a partial graph or auto-retrying.
    await db.query('ROLLBACK TO SAVEPOINT plan_graph')
    await db.query("UPDATE attempts SET status='failed',lease_expires_at=NULL WHERE id=$1", [
      msg.attempt_id,
    ])
    await advance(db, actor, root, 'todo', 'collaboration_refused', {
      attempt_id: msg.attempt_id,
      reason: error.code,
    })
    return error.code
  }
}
