import { z } from 'zod'

export const delegationLimit = 8
const slot = z.int().min(1).max(delegationLimit)
const title = z.string().trim().min(1).max(240)
const goal = z.string().trim().min(1).max(16000)
export const collaborationInput = z
  .strictObject({
    title,
    goal,
    lead_agent_id: z.uuid(),
    agent_ids: z.array(z.uuid()).min(1).max(delegationLimit),
    max_tasks: slot,
    message_id: z.uuid().optional(),
    task_id: z.uuid().optional(),
  })
  .refine((input) => !(input.task_id && input.message_id))
  .refine(
    ({ lead_agent_id, agent_ids }) =>
      new Set([lead_agent_id, ...agent_ids].map((id) => id.toLowerCase())).size === agent_ids.length + 1,
  )

// The model gets local, one-based indexes. It cannot name a project resource,
// an existing task, or an agent outside the supplied roster.
export const collaborationJob = z.discriminatedUnion('phase', [
  z.strictObject({
    phase: z.literal('plan'),
    max_tasks: slot,
    workers: z
      .array(z.strictObject({ name: z.string().min(1).max(100), kind: z.string().min(1).max(32) }))
      .min(1)
      .max(delegationLimit),
  }),
  z.strictObject({ phase: z.literal('work') }),
  z.strictObject({ phase: z.literal('synthesize') }),
])
export const delegationPlan = z
  .strictObject({
    tasks: z
      .array(
        z.strictObject({
          worker: slot,
          title,
          goal: goal.max(4000),
          depends_on: z.array(slot).max(delegationLimit - 1),
        }),
      )
      .min(1)
      .max(delegationLimit),
  })
  .refine(({ tasks }) =>
    tasks.every(
      ({ depends_on }, index) =>
        new Set(depends_on).size === depends_on.length && depends_on.every((n) => n <= index),
    ),
  )
export type CollaborationJob = z.infer<typeof collaborationJob>
export type DelegationPlan = z.infer<typeof delegationPlan>
export function withinDelegation(plan: DelegationPlan, scope: CollaborationJob) {
  return (
    scope.phase === 'plan' &&
    plan.tasks.length <= scope.max_tasks &&
    plan.tasks.every((task) => task.worker <= scope.workers.length)
  )
}
