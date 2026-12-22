import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'

// Idle clients may still emit errors after Fastify closes and while pg is
// draining. The tail listener must not retain the application across rebuilds.
function drainedPoolError() {
  console.warn('Database connection closed while draining')
}
export function healthRoutes(app: FastifyInstance, pool: Pool) {
  let pending: Promise<boolean> | undefined
  let degraded = false
  function unavailable() {
    if (!degraded) app.log.warn('Database connection unavailable')
    degraded = true
  }
  pool.off('error', drainedPoolError)
  pool.on('error', unavailable)
  app.addHook('onClose', async () => {
    pool.off('error', unavailable)
    if (!pool.listenerCount('error')) pool.on('error', drainedPoolError)
  })

  app.get('/health/live', async () => ({ status: 'live' }))
  app.get('/health/ready', async (_req, reply) => {
    // Bound the HTTP wait even while acquiring a client. Keep a single outstanding
    // query until pg releases it, so repeated probes cannot fill a busy pool.
    const probe = { text: 'SELECT 1 AS ok', query_timeout: 1000 }
    pending ??= pool
      .query(probe)
      .then(
        ({ rows }) => rows[0]?.ok === 1,
        () => false,
      )
      .finally(() => {
        pending = undefined
      })
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), 1400)
    })
    const ready = await Promise.race([pending, deadline]).finally(() => clearTimeout(timer))
    if (!ready) {
      unavailable()
      return reply.code(503).send({ status: 'unavailable' })
    }
    if (degraded) app.log.info('Database connection restored')
    degraded = false
    return { status: 'ready' }
  })
}
