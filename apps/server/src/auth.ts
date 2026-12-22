import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { check, derive, hash, token, type Actor, type Context } from './db.ts'
import { id, login } from '@linker/contracts'

const session = z.object({ user: id, issued: z.number(), nonce: z.string() })
const maxAge = 7 * 86400
function cookies(c: Context) {
  const secure = c.origin.startsWith('https://')
  const prefix = secure ? '__Host-' : ''
  return {
    loginKey: prefix + 'login',
    sessionKey: prefix + 'linker',
    options: { path: '/', httpOnly: true, secure, sameSite: 'lax' as const, signed: true },
  }
}
declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor
    csrf: string
    sessionId: string
  }
}
function unpack(req: FastifyRequest, key: string) {
  const cookie = req.cookies[key]
  check(cookie, 'unauthorized')
  const decoded = req.unsignCookie(cookie)
  check(decoded.valid && decoded.value, 'unauthorized')
  return JSON.parse(Buffer.from(decoded.value, 'base64url').toString())
}
const pack = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
export async function authenticate(c: Context, req: FastifyRequest) {
  if (req.headers.origin) check(req.headers.origin === c.origin, 'csrf')
  const auth = req.headers.authorization
  if (req.routeOptions.url === '/api/v1/mcp') {
    check(auth && auth.startsWith('Bearer ') && auth.length > 7, 'unauthorized')
    const digest = hash(auth.slice(7))
    const a = (
      await c.pool.query(
        'SELECT id,owner_id,mcp_access FROM agents WHERE mcp_token_hash=$1 AND deleted_at IS NULL',
        [digest],
      )
    ).rows[0]
    check(a, 'unauthorized')
    req.actor = { user: a.owner_id, agent: a.id, mcp: { access: a.mcp_access, digest } }
    return
  }
  // A bearer credential can never act as a browser, even alongside a valid cookie.
  if (auth) check(false, 'forbidden')
  const data = session.parse(unpack(req, cookies(c).sessionKey))
  check(data.issued + maxAge * 1000 > Date.now(), 'unauthorized')
  const digest = hash(data.nonce)
  const ok = await c.pool.query(
    `SELECT 1 FROM users WHERE id=$1
      AND (session_revoked_at IS NULL OR session_revoked_at<to_timestamp($2::double precision/1000))
      AND NOT EXISTS(SELECT FROM revoked_sessions WHERE digest=$3)`,
    [data.user, data.issued, digest],
  )
  check(ok.rowCount, 'unauthorized')
  // Browser reads from a stale tab must never run with another account's cookie.
  const expected = req.headers['x-linker-session']
  if (expected !== undefined) check(expected === digest, 'unauthorized')
  req.actor = { user: data.user }
  req.sessionId = digest
  req.csrf = derive(c, 'csrf:' + data.nonce)
  if (!['GET', 'HEAD'].includes(req.method)) check(req.headers['x-csrf-token'] === req.csrf, 'csrf')
}
export function authRoutes(app: FastifyInstance, c: Context) {
  const callback = c.origin + '/api/v1/auth/github/callback'
  app.get('/api/v1/auth/github', async (_req, res) => {
    const { loginKey, options } = cookies(c)
    const state = token()
    res.setCookie(loginKey, pack({ state, until: Date.now() + 600000 }), {
      ...options,
      maxAge: 600,
    })
    return res.redirect(
      'https://github.com/login/oauth/authorize?' +
        new URLSearchParams({
          client_id: c.githubId,
          state,
          redirect_uri: callback,
          scope: 'read:user',
        }),
    )
  })
  app.get('/api/v1/auth/github/callback', async (req, res) => {
    const { loginKey, sessionKey, options } = cookies(c)
    const { code, state } = z.object({ code: z.string().min(1), state: z.string() }).parse(req.query)
    const pending = unpack(req, loginKey)
    res.clearCookie(loginKey, options)
    check(state === pending.state && pending.until > Date.now(), 'csrf')
    const data = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: c.githubId,
        client_secret: c.githubSecret,
        redirect_uri: callback,
        code,
      }),
      signal: AbortSignal.timeout(15000),
    })
    check(data.ok, 'unavailable')
    const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await data.json())
    const profile = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: 'Bearer ' + access_token,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Agent-Linker',
      },
      signal: AbortSignal.timeout(15000),
    })
    check(profile.ok, 'unauthorized')
    const u = z
      .object({
        id: z.number().int().positive(),
        login,
        name: z.string().nullish(),
        avatar_url: z.string().nullish(),
      })
      .parse(await profile.json())
    const {
      rows: [user],
    } = await c.pool.query(
      `INSERT INTO users(github_id,github_login,display_name,avatar_url) VALUES($1,$2,$3,$4)
  ON CONFLICT(github_id) DO UPDATE SET github_login=excluded.github_login,display_name=excluded.display_name,avatar_url=excluded.avatar_url
  RETURNING id,(extract(epoch from clock_timestamp())*1000)::double precision issued`,
      [u.id, u.login, u.name || u.login, u.avatar_url],
    )
    res.setCookie(sessionKey, pack({ user: user.id, issued: Number(user.issued), nonce: token() }), {
      ...options,
      maxAge,
    })
    return res.redirect('/')
  })
  const identity = async (req: FastifyRequest) => ({
    ...(
      await c.pool.query(`SELECT id,github_login,display_name,avatar_url,
           github_id::text=ANY($2::text[]) service_admin,
           ARRAY(SELECT u.github_login FROM users u WHERE u.github_id::text=ANY($2::text[]) ORDER BY u.github_login LIMIT 5) service_contacts
         FROM users WHERE id=$1`, [
        req.actor.user,c.serviceAdminIds??[],
      ])
    ).rows[0],
    csrf_token: req.csrf,
    session_id: req.sessionId,
  })
  app.get('/api/v1/me', identity)
  app.get('/api/v1/auth/session', identity)
  app.post('/api/v1/auth/logout', async (req, res) => {
    const { sessionKey, options } = cookies(c)
    const { scope } = z
      .strictObject({ scope: z.enum(['current', 'all']).default('current') })
      .parse(req.body ?? {})
    if (scope === 'all') {
      await c.pool.query('UPDATE users SET session_revoked_at=clock_timestamp() WHERE id=$1', [
        req.actor.user,
      ])
    } else {
      const data = session.parse(unpack(req, sessionKey))
      await c.pool.query(
        `INSERT INTO revoked_sessions(digest,expires_at)
         VALUES($1,to_timestamp($2::double precision/1000)) ON CONFLICT DO NOTHING`,
        [hash(data.nonce), data.issued + maxAge * 1000],
      )
    }
    await c.pool.query('DELETE FROM revoked_sessions WHERE expires_at<clock_timestamp()')
    res.clearCookie(sessionKey, options)
    return { ok: true }
  })
}
