import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { id } from '@linker/contracts'
import { audit, check, command, hash, token, type Context, type Db } from './db.ts'
import { params, requestCommand } from './projects.ts'

export const linkPath = '/api/v1/connector/link'
export const directoryPath = '/api/v1/connector/directory'
const agentPath = '/api/v1/me/agents/:id'
const challenge = z.string().regex(/^[0-9a-f]{64}$/)
const registration = z.strictObject({
  agent_id: id,
  challenge,
  ticket: z.string().length(43).optional(),
})
type Link = {
  agent: string
  ticket: string
  expires: number
  previous: string | null
  approved: boolean
}

export function deviceLinks(app: FastifyInstance, c: Context) {
  const registrations = new Map<string, { until: number; count: number }>()
  function allowRegistration(ip: string) {
    const now = performance.now()
    const item = registrations.get(ip)
    if (item && item.until > now) return ++item.count <= 32
    for (const [key, old] of registrations) if (old.until <= now) registrations.delete(key)
    if (registrations.size >= 1024) return false
    registrations.set(ip, { count: 1, until: now + 10000 })
    return true
  }
  // Authenticate and list the owner's Agents in one read. No WebSocket handshake,
  // lease renewal or status update, even when the paired device is offline.
  app.get(directoryPath, { exposeHeadRoute: false }, async (req) => {
    const credential = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
    check(credential, 'unauthorized')
    const { rows } = await c.pool.query(
      `SELECT d.id device_agent_id, a.id, a.name, a.kind, a.mode, a.device_id IS NOT NULL paired, a.status
       FROM agents d JOIN agents a ON a.owner_id=d.owner_id AND a.deleted_at IS NULL
       WHERE d.device_token_hash=$1 AND d.mode='connector' AND d.device_id IS NOT NULL AND d.deleted_at IS NULL
       ORDER BY a.name,a.id`,
      [hash(credential)],
    )
    check(rows.length, c.recovery ? 'unavailable' : 'unauthorized')
    return {
      device_agent_id: rows[0].device_agent_id,
      agents: rows.map(({ device_agent_id, ...agent }) => agent),
    }
  })

  // A restart discards pending links. Only the short-lived hash of an approved
  // code reaches PostgreSQL, and the normal WebSocket exchange consumes it once.
  const links = new Map<string, Link>()
  function pending(agent: string, key: string) {
    const link = links.get(key)
    check(link && link.agent === agent && link.expires > Date.now(), 'not_found')
    return link
  }

  // No browser session here. The private polling ticket never enters the URL.
  app.post(linkPath, { bodyLimit: 512 }, async (req, reply) => {
    const { agent_id: agent, challenge: key, ticket } = registration.parse(req.body)
    if (ticket) {
      const link = pending(agent, key)
      check(link.ticket === ticket, 'forbidden')
      if (!link.approved) return { approved: false }
      // The owner may have revoked or replaced the code before the next poll.
      const active = await c.pool.query(
        `SELECT 1 FROM agents WHERE id=$1 AND pairing_code_hash=$2
         AND pairing_expires_at>clock_timestamp() AND device_id IS NULL AND deleted_at IS NULL`,
        [agent, key],
      )
      check(active.rowCount, 'conflict')
      return { approved: true }
    }
    const now = Date.now()
    for (const [k, link] of links) if (link.expires <= now) links.delete(k)
    check(!links.has(key), 'conflict')
    const full = () =>
      links.size >= 1024 || [...links.values()].filter((l) => l.agent === agent).length >= 8
    if (!allowRegistration(req.ip) || full())
      return reply.code(429).header('Retry-After', '10').send({ error: 'unavailable' })
    const { rows } = await c.pool.query(
      `SELECT pairing_code_hash FROM agents WHERE id=$1 AND mode='connector'
       AND device_id IS NULL AND deleted_at IS NULL`,
      [agent],
    )
    check(rows.length && rows[0].pairing_code_hash !== key, 'conflict')
    check(!links.has(key), 'conflict')
    check(!full(), 'unavailable')
    const expires = now + 600_000
    const secret = token()
    links.set(key, {
      agent,
      ticket: secret,
      expires,
      previous: rows[0].pairing_code_hash,
      approved: false,
    })
    return { ticket: secret, expires_at: new Date(expires) }
  })

  async function owner(db: Db | Context['pool'], agent: string, user: string, lock = false) {
    const { rows } = await db.query(
      `SELECT mode,device_id,pairing_code_hash FROM agents
       WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
      [agent, user],
    )
    check(rows.length, 'forbidden')
    check(rows[0].mode === 'connector' && !rows[0].device_id, 'conflict')
    return rows[0].pairing_code_hash as string | null
  }

  app.get(agentPath + '/link/:challenge', async (req) => {
    const agent = id.parse(params(req).id)
    const key = challenge.parse(params(req).challenge)
    const current = await owner(c.pool, agent, req.actor.user)
    const link = pending(agent, key)
    check(current === (link.approved ? key : link.previous), 'conflict')
    return { expires_at: new Date(link.expires), approved: link.approved }
  })

  app.post(agentPath + '/authorize-device', async (req) => {
    const agent = id.parse(params(req).id)
    const { challenge: key } = z.strictObject({ challenge }).parse(req.body)
    const link = pending(agent, key)
    const result = await command(c, requestCommand(req), async (db) => {
      const current = await owner(db, agent, req.actor.user, true)
      // Recheck after the row lock. A concurrent grant, cancellation or manual
      // code rotation must never be overwritten by an older application.
      check(!link.approved && current === link.previous && current !== key, 'conflict')
      check(link.expires > Date.now(), 'not_found')
      const expires = new Date(link.expires)
      await db.query('UPDATE agents SET pairing_code_hash=$2,pairing_expires_at=$3 WHERE id=$1', [
        agent,
        key,
        expires,
      ])
      await audit(db, req.actor, undefined, 'authorize-device', 'agent', agent)
      return { expires_at: expires }
    })
    link.approved = true
    return result
  })
}
