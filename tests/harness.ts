import EmbeddedPostgres from 'embedded-postgres'
import { Pool } from 'pg'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import type { OperationsConfig } from '../apps/server/src/controls.ts'
import { build } from '../apps/server/src/app.ts'
import type { Me, Catalog } from '@linker/contracts'

export async function fixture(secure = false, operations = false) {
  const root = await mkdtemp(join(tmpdir(), 'linker-'))
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  assert(address && typeof address !== 'string')
  const port = address.port
  socket.close()
  await once(socket, 'close')
  const password = crypto.randomUUID()
  const pg = new EmbeddedPostgres({
    databaseDir: join(root, 'db'),
    port,
    password,
    user: 'postgres',
    persistent: false,
    authMethod: 'scram-sha-256',
    initdbFlags: ['--locale=C', '--encoding=UTF8'],
    postgresFlags: ['-h', '127.0.0.1', '-k', root],
    onLog: () => {},
    onError: console.error,
  })
  await pg.initialise()
  await pg.start()
  const pool = new Pool({ host: '127.0.0.1', port, password, database: 'postgres', user: 'postgres' })
  const evidenceDir = join(root, 'evidence')
  const ops: OperationsConfig = {
    code: operations,
    gpu: operations,
    feishu: operations,
    projects: {},
    jobsDir: join(root, 'jobs'),
    feishuEndpoints: [],
  }
  const c = {
    ops,
    pool,
    evidenceDir,
    fileSources: {} as Catalog,
    mirrorDir: join(root, 'mirrors'),
    origin: 'https://localhost',
    secret: crypto.randomUUID(),
    githubId: 'app',
    githubSecret: crypto.randomUUID(),
    recovery: false,
  }
  let app = await build(c)
  const base = await app.listen({ host: '127.0.0.1', port: 0 })
  if (!secure) c.origin = base.replace('127.0.0.1', 'localhost')
  const prefix = secure ? '__Host-' : ''
  const api = base + '/api/v1'
  const restart = async (recovery: boolean, db = pool, dir = evidenceDir) => {
    await app.close()
    c.pool = db
    c.evidenceDir = dir
    c.recovery = recovery
    app = await build(c)
    await app.listen({ host: '127.0.0.1', port: Number(new URL(base).port) })
  }
  const close = async () => {
    await app.close()
    if (c.pool !== pool) await c.pool.end()
    await pool.end()
    await pg.stop()
    await rm(root, { recursive: true, force: true })
  }
  const login = async (name: string, githubId: number) => {
    const start = await app.inject('/api/v1/auth/github')
    assert.equal(start.cookies[0].name, prefix + 'login')
    assert.equal(!!start.cookies[0].secure, secure)
    assert(start.cookies[0].httpOnly && start.cookies[0].sameSite === 'Lax')
    const state = new URL(start.headers.location!).searchParams.get('state')
    const original = globalThis.fetch
    globalThis.fetch = async (url) => {
      if (String(url) === 'https://github.com/login/oauth/access_token')
        return Response.json({ access_token: crypto.randomUUID() })
      assert.equal(String(url), 'https://api.github.com/user')
      return Response.json({ id: githubId, login: name, name })
    }
    const end = await app
      .inject({
        url: '/api/v1/auth/github/callback?code=oauth&state=' + state,
        cookies: { [prefix + 'login']: start.cookies[0].value },
      })
      .finally(() => {
        globalThis.fetch = original
      })
    assert.equal(end.statusCode, 302, end.body)
    const session = end.cookies.find((c) => c.name === prefix + 'linker')!
    assert(session.httpOnly && !!session.secure === secure && session.sameSite === 'Lax')
    const cookie = session.name + '=' + encodeURIComponent(session.value)
    const res = await fetch(api + '/me', { headers: { cookie } })
    assert.equal(res.status, 200)
    const me = (await res.json()) as Me
    async function request(
      method: string,
      path: string,
      body?: unknown,
      version?: number,
      key: string = crypto.randomUUID(),
      status?: number,
    ) {
      const response = await fetch(api + path, {
        method,
        headers: {
          cookie,
          'X-CSRF-Token': me.csrf_token,
          'Idempotency-Key': key,
          ...(version ? { 'If-Match': '"' + version + '"' } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      const data = await response.text()
      if (status) assert.equal(response.status, status, method + ' ' + path + ' ' + data)
      else assert(response.ok, method + ' ' + path + ' ' + response.status + ' ' + data)
      return data ? JSON.parse(data) : null
    }
    const get = (path: string, status?: number) =>
      request('GET', path, undefined, undefined, undefined, status)
    const post = (path: string, body: unknown = {}, version?: number, status?: number, key?: string) =>
      request('POST', path, body, version, key, status)
    return { me, cookie, request, get, post }
  }
  console.log('PostgreSQL', (await pool.query('SHOW server_version')).rows[0].server_version)
  return {
    ops,
    context: c,
    restart,
    fileSources: c.fileSources,
    root,
    api,
    base,
    pool,
    app,
    login,
    close,
    evidenceDir,
  }
}
export type Fixture = Awaited<ReturnType<typeof fixture>>
export type Session = Awaited<ReturnType<Fixture['login']>>
