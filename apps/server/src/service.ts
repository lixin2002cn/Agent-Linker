import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import type { ServiceFlags } from '@linker/contracts'
import { canonical, check, command, hash, audit, tx, type Context, type Db, type Actor } from './db.ts'
import { requestCommand } from './projects.ts'

const root = '/api/v1/service'
const flags = z.strictObject({
  pause_code: z.boolean(),
  pause_notifications: z.boolean(),
  recovery: z.boolean(),
})
const select =
  'SELECT version,pause_code,pause_notifications,recovery FROM service_settings WHERE singleton'

async function authorized(db: Db, actor: Actor, source: Context) {
  check(
    !actor.agent &&
      !actor.device &&
      (
        await db.query('SELECT FROM users WHERE id=$1 AND github_id::text=ANY($2::text[])', [
          actor.user,
          source.serviceAdminIds ?? [],
        ])
      ).rowCount,
    'forbidden',
  )
}
async function preview(db: Db, next: ServiceFlags, version: number) {
  const {
    rows: [impact],
  } = await db.query(
    `SELECT (SELECT count(*)::int FROM projects WHERE archived_at IS NULL) projects,
      (SELECT count(*)::int FROM approvals WHERE kind='code_write' AND status IN ('approved','pending')) approvals,
      (SELECT count(*)::int FROM approvals WHERE status='used' AND op_state IN ('submitting','running')) active,
      (SELECT count(*)::int FROM task_events WHERE notice_due IS NOT NULL) notices,
      (SELECT count(*)::int FROM attempts WHERE status IN ('queued','running'))+
      (SELECT count(*)::int FROM answer_runs WHERE status IN ('queued','running')) tasks`,
  )
  return { ...impact, impact_hash: hash(canonical({ impact, next, version })) }
}

// Keep the deployment limits live and independent from the persistent switches.
// Every service (HTTP, queues, MCP and running operation checks) receives this
// same narrowed context, including when a database is restored.
export async function serviceContext(app: FastifyInstance, source: Context): Promise<Context> {
  let state = (await source.pool.query(select)).rows[0]
  const limits = () => ({
    code: !!source.ops?.code,
    feishu: !!source.ops?.feishu,
    recovery: source.recovery,
  })
  const ops =
    source.ops &&
    Object.create(source.ops, {
      code: { enumerable: true, get: () => !!source.ops?.code && !state.pause_code },
      feishu: { enumerable: true, get: () => !!source.ops?.feishu && !state.pause_notifications },
    })
  const c: Context = Object.create(source, {
    recovery: { enumerable: true, get: () => source.recovery || state.recovery },
    ops: { enumerable: true, value: ops },
    serviceStatus: { value: () => ({ ...state, limits: limits() }) },
  })
  const apply = (next: typeof state) => {
    if (next.version > state.version) state = next
  }
  app.get(root, (req) =>
    tx(c.pool, async (db) => {
      await authorized(db, req.actor, source)
      apply((await db.query(select)).rows[0])
      return { ...state, limits: limits() }
    }),
  )
  app.post(root + '/preview', (req) =>
    tx(c.pool, async (db) => {
      await authorized(db, req.actor, source)
      const current = (await db.query(select)).rows[0]
      check(requestCommand(req).version === current.version, 'stale_version', current.version)
      return preview(db, flags.parse(req.body), current.version)
    }),
  )
  app.post(root + '/apply', async (req) => {
    const cmd = requestCommand(req)
    const receipt = await command(c, cmd, async (db) => {
      await authorized(db, req.actor, source)
      const { impact_hash, ...next } = flags
        .extend({ impact_hash: z.string().length(64) })
        .parse(req.body)
      const current = (await db.query(select + ' FOR UPDATE')).rows[0]
      check(cmd.version === current.version, 'stale_version', current.version)
      check((await preview(db, next, current.version)).impact_hash === impact_hash, 'conflict')
      if (current.recovery && !next.recovery)
        check(
          !(await db.query("SELECT FROM workspace_gaps WHERE reason='missing_owner' LIMIT 1")).rowCount,
          'ownership_review',
        )
      const {
        rows: [updated],
      } = await db.query(
        `UPDATE service_settings SET version=version+1,pause_code=$1,pause_notifications=$2,recovery=$3,
          updated_at=clock_timestamp(),updated_by=$4 WHERE singleton RETURNING version`,
        [next.pause_code, next.pause_notifications, next.recovery, req.actor.user],
      )
      await audit(db, req.actor, undefined, 'service.update', 'service', req.actor.user, updated.version)
      await db.query(
        `INSERT INTO task_events(project_id,event_type,actor_user_id)
        SELECT id,'service.changed',$1 FROM projects WHERE archived_at IS NULL`,
        [req.actor.user],
      )
      return updated
    })
    apply((await c.pool.query(select)).rows[0])
    return receipt
  })
  return c
}
