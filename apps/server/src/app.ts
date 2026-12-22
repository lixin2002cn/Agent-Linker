import { discussionFileRoutes } from './discussion-files.ts'
import { materialRoutes } from './discussion-materials.ts'
import { taskMaterialRoutes } from './task-material-routes.ts'
import { feishuRoutes } from './feishu.ts'
import { operationRoutes } from './operations.ts'
import { commentRoutes } from './comments.ts'
import { Files, sourceRoutes } from './sources.ts'
import { previewRoutes } from './preview.ts'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import ws from '@fastify/websocket'
import serve from '@fastify/static'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { asError, check, migrate, type Context } from './db.ts'
import { authenticate, authRoutes } from './auth.ts'
import { projects } from './projects.ts'
import { taskRoutes } from './http.ts'
import { collaborationRoutes } from './collaborations.ts'
import { sessionRoutes } from './sessions.ts'
import { devices } from './gateway.ts'
import { deviceLinks, directoryPath, linkPath } from './pair.ts'
import { mcp } from './mcp.ts'
import { healthRoutes } from './health.ts'
import { roomRoutes } from './rooms.ts'
import { privateRoutes } from './private-chat.ts'
import { memoryRoutes } from './memories.ts'
import {serviceContext} from './service.ts'

export async function build(c: Context) {
  check(c.secret.length >= 32 && c.githubId && c.githubSecret && new URL(c.origin).origin === c.origin)
  check(
    c.origin.startsWith('https://') ||
      (c.origin.startsWith('http://') && new URL(c.origin).hostname === 'localhost'),
  )
  await migrate(c.pool)
  await c.pool.query("UPDATE agents SET status='offline' WHERE status='online'")
  const app = Fastify({ bodyLimit: 8 * 1024 * 1024, logger: { level: 'warn' } })
  await app.register(cookie, { secret: c.secret })
  await app.register(ws, { options: { maxPayload: 8 * 1024 * 1024 } })
  app.setErrorHandler((e, req, res) => {
    const err = asError(e)
    // Public sign-in screen can discover an absent session without triggering
    // a browser HTTP error. All identity data still requires authenticate().
    if (err?.code === 'unauthorized' && req.routeOptions.url === '/api/v1/auth/session')
      return res.code(200).send(null)
    if (err)
      return res.code(err.status).send({ error: err.code, version: err.version, cycle: err.cycle })
    if (
      e instanceof Error &&
      'statusCode' in e &&
      typeof e.statusCode === 'number' &&
      e.statusCode < 500
    )
      return res.code(e.statusCode).send({ error: 'invalid' })
    req.log.error({ err: e }, 'Request failed')
    return res.code(500).send({ error: 'internal' })
  })
  app.addHook('onRequest', async (req, res) => {
    res
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('Cache-Control', 'no-store')
    res.header(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src ${c.origin}/api/v1/preview/; media-src 'self' data:; img-src 'self' data: https://avatars.githubusercontent.com`,
    )
    const route = req.routeOptions.url
    if (req.method === 'POST' && route === linkPath) {
      check(!c.recovery, 'unavailable')
      check(!req.headers.origin, 'forbidden')
      return
    }
    if (req.method === 'GET' && route === directoryPath) {
      check(!req.headers.origin, 'forbidden')
      return // Authenticated by the paired device token in the directory handler.
    }
    if (
      !route?.startsWith('/api/v1/') ||
      ['/api/v1/auth/github', '/api/v1/auth/github/callback', '/api/v1/connector'].includes(route)
    )
      return
    await authenticate(c, req)
    if (
      c.recovery &&
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      route !== '/api/v1/mcp' &&
      route !== '/api/v1/auth/logout' && route!=='/api/v1/service/preview' && route!=='/api/v1/service/apply'
    ) {
      check(route.endsWith('/cancel') || route.endsWith('/confirm-manual'), 'unavailable')
    }
  })
  c=await serviceContext(app,c)
  healthRoutes(app, c.pool)
  authRoutes(app, c)
  projects(app, c)
  deviceLinks(app, c)
  const files = new Files(c, devices(app, c))
  taskRoutes(app, c, files)
  collaborationRoutes(app, c)
  sessionRoutes(app, c, files)
  privateRoutes(app, c, files)
  memoryRoutes(app, c)
  operationRoutes(app, c)
  feishuRoutes(app, c)
  roomRoutes(app,c,files)
  sourceRoutes(app, files)
  previewRoutes(app, files)
  discussionFileRoutes(app, files)
  materialRoutes(app,c)
  taskMaterialRoutes(app,files)
  commentRoutes(app, files)
  mcp(app, files)
  const root = fileURLToPath(new URL('../../web/dist', import.meta.url))
  if (existsSync(root)) await app.register(serve, { root })
  await app.ready()
  return app
}
