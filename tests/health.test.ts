import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from 'pg'
import { fixture } from './harness.ts'

test('liveness survives DB refusal, readiness and authenticated reads recover without restart', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const user = await f.login('owner', 15)
  async function check(name: string, status: number, expected: string) {
    const r = await fetch(f.base + '/health/' + name)
    assert.equal(r.status, status)
    assert.equal(r.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await r.json(), { status: expected })
  }
  await check('ready', 200, 'ready')
  const { host, port, user: admin, password } = f.pool.options
  assert.equal(host, '127.0.0.1')
  assert(port && password)
  const maintenance = new Pool({ host, port, user: admin, password, database: 'template1' })
  try {
    await maintenance.query('ALTER DATABASE postgres ALLOW_CONNECTIONS false')
    await maintenance.query(
      "SELECT pg_terminate_backend(pid,1000) FROM pg_stat_activity WHERE datname='postgres' AND backend_type='client backend'",
    )
    await check('live', 200, 'live')
    await check('ready', 503, 'unavailable')
  } finally {
    await maintenance.query('ALTER DATABASE postgres ALLOW_CONNECTIONS true')
    await maintenance.end()
  }
  await check('ready', 200, 'ready')
  assert.equal((await user.get('/me')).id, user.me.id)
})

test('simultaneous readiness checks time out together when the pool is saturated', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const clients = await Promise.all(Array.from({ length: f.pool.options.max! }, () => f.pool.connect()))
  try {
    const rows = await Promise.all(
      Array.from({ length: 15 }, () =>
        fetch(f.base + '/health/ready', { signal: AbortSignal.timeout(2800) }),
      ),
    )
    for (const result of rows) assert.equal(result.status, 503)
    assert(f.pool.waitingCount <= 3, 'at most one probe plus background work')
    assert.equal((await fetch(f.base + '/health/live')).status, 200)
  } finally {
    clients.forEach((client) => client.release())
  }
  assert.equal((await fetch(f.base + '/health/ready')).status, 200)
})
