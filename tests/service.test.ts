import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { fixture } from './harness.ts'
import { waitFor } from './ops-fixture.ts'

test('service role uses numeric IDs, checks impact and version, persists narrowing and respects environment floors', async (t) => {
  const f = await fixture(false, true)
  t.after(() => f.close())
  Object.assign(f.context, { serviceAdminIds: ['9991'] })
  const admin = await f.login('ops', 9991),
    owner = await f.login('owner', 9992)
  const p = await owner.post('/projects', { name: '评测', prefix: 'SERVICE' })
  const path = '/projects/' + p.id
  assert.equal(owner.me.service_admin, false)
  assert.equal(admin.me.service_admin, true)
  assert.deepEqual(owner.me.service_contacts, ['ops'])
  await owner.get('/service', 403)
  const selected = { pause_code: true, pause_notifications: true, recovery: true }
  await owner.post('/service/preview', selected, 1, 403)
  const preview = await admin.post('/service/preview', selected, 1)
  assert.equal(preview.projects, 1)
  await admin.post('/service/apply', { ...selected, impact_hash: 'x'.repeat(64) }, 1, 409)
  const body = { ...selected, impact_hash: preview.impact_hash }
  const applied = await admin.post('/service/apply', body, 1, 200, 'service-retry')
  assert.deepEqual(await admin.post('/service/apply', body, 1, 200, 'service-retry'), applied)
  await admin.post('/service/apply', body, 1, 412)
  assert.equal(applied.version, 2)
  await owner.post(path + '/tasks', { title: '待办', goal: '复核' }, undefined, 503)
  await f.restart(false)
  const c = (await owner.get(path)).controls
  assert(c.recovery && !c.code_write && !c.feishu)
  const enabled = { pause_code: false, pause_notifications: false, recovery: false }
  const retry = await admin.post('/service/preview', enabled, 2)
  await admin.post('/service/apply', { ...enabled, impact_hash: retry.impact_hash }, 2)
  assert.equal((await owner.get(path)).controls.recovery, false)
  await owner.post(path + '/tasks', { title: '待办', goal: '复核' })
  await f.restart(true)
  f.ops.code = false
  f.ops.feishu = false
  const after = await admin.get('/service')
  assert.deepEqual(after.limits, { code: false, feishu: false, recovery: true })
  assert.equal((await owner.get(path)).controls.recovery, true)
  await owner.post(path + '/tasks', { title: '待办', goal: '复核' }, undefined, 503)
  const renamed = await f.login('renamed', 9991)
  const impostor = await f.login('ops', 9993)
  assert.equal(renamed.me.service_admin, true)
  await impostor.get('/service', 403)
})

test('Feishu rotates receipt identity on endpoint and signature changes, filters events and rejects concurrent saves', async (t) => {
  const f = await fixture(false, true)
  t.after(() => f.close())
  const seen: string[] = []
  const receiver = createServer((req, res) => {
    seen.push(req.url!)
    req.resume()
    res.end('{"code":0}')
  }).listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  t.after(() => {
    receiver.close()
  })
  const addr = receiver.address()
  assert(addr && typeof addr !== 'string')
  const base = 'http://127.0.0.1:' + addr.port
  f.ops.feishuEndpoints.push(base + '/one', base + '/two')
  const a = await f.login('maintainer', 9860)
  const p = await a.post('/projects', { name: '通知', prefix: 'NOTICE' })
  const path = '/projects/' + p.id
  const configure = (body: object, version: number, status = 200) =>
    a.request('PATCH', path, { ...body, feishu_expected_version: version }, undefined, undefined, status)
  await configure({ feishu_webhook_url: base + '/one' }, 1)
  await a.post(path + '/feishu/test', {}, 2)
  const ready = () =>
    waitFor(
      () => a.get(path),
      (r) => r.feishu_test?.status === 'sent',
    )
  const old = await ready()
  assert.equal(old.feishu_bot_version, old.feishu_test.version)
  await configure({ feishu_webhook_url: base + '/two' }, 2)
  assert.equal((await a.get(path)).feishu_test, null)
  await a.post(path + '/feishu/test', {}, 2, 412)
  await a.post(path + '/feishu/test', {}, 3)
  const newer = await ready()
  assert.notEqual(newer.feishu_test.version, old.feishu_test.version)
  assert.deepEqual(seen, ['/one', '/two'])
  await configure({ feishu_signing_secret: crypto.randomUUID() }, 3)
  assert.equal((await a.get(path)).feishu_test, null)
  await configure({ feishu_events: ['stop'] }, 4)
  await configure({ feishu_enabled: false }, 4, 412)
  const task = await a.post(path + '/tasks', { title: '范围', goal: '只提醒停工', dispatch: true })
  const route = path + '/tasks/' + task.id
  const q = await a.post(
    route + '/questions',
    { question: '还需要什么', generation: task.generation },
    task.version,
  )
  assert.equal(
    (
      await f.pool.query(
        "SELECT notice_due FROM task_events WHERE task_id=$1 AND event_type='question'",
        [task.id],
      )
    ).rows[0].notice_due,
    null,
  )
  await a.post(route + '/cancel', {}, q.version)
  const notice = (
    await f.pool.query(
      "SELECT notice_version FROM task_events WHERE task_id=$1 AND event_type='cancel_requested'",
      [task.id],
    )
  ).rows[0]
  assert.equal(notice.notice_version, (await a.get(path)).feishu_bot_version)
})

test('restored command receipts require inspection and an ownerless workspace keeps recovery on', async (t) => {
  const f = await fixture()
  t.after(f.close)
  Object.assign(f.context, { serviceAdminIds: ['9988'] })
  const admin = await f.login('operator', 9988)
  const body = { prefix: 'HOLD', name: '确认负责人' }
  const key = crypto.randomUUID()
  const project = await admin.post('/projects', body, undefined, 200, key)
  await f.pool.query('UPDATE task_events SET response_json=NULL WHERE idempotency_key=$1', [key])
  const replay = await admin.post('/projects', body, undefined, 409, key)
  assert.equal(replay.error, 'receipt_unavailable')
  const flags = { pause_notifications: true, pause_code: true, recovery: true }
  const plan = await admin.post('/service/preview', flags, 1)
  await admin.post('/service/apply', { ...flags, impact_hash: plan.impact_hash }, 1)
  await f.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1", [project.id])
  const release = { ...flags, recovery: false }
  const preview = await admin.post('/service/preview', release, 2)
  const denied = await admin.post(
    '/service/apply',
    { ...release, impact_hash: preview.impact_hash },
    2,
    409,
  )
  assert.equal(denied.error, 'ownership_review')
  assert.equal((await admin.get('/service')).recovery, true)
})
