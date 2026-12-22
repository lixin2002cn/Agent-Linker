import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, type Session } from './harness.ts'
import { tx } from '../apps/server/src/db.ts'
import { answerAllowed, publishAnswer } from '../apps/server/src/answers.ts'

async function setup(t: TestContext) {
  const f = await fixture()
  t.after(() => f.close())
  const a = await f.login('manager', 8101),
    b = await f.login('maker', 8102)
  const project = await a.post('/projects', { name: '复核', prefix: 'QC' })
  const p = '/projects/' + project.id
  async function invite(who: Session) {
    const inv = await a.post(p + '/invitations', { target_github_login: who.me.github_login })
    await who.post('/invitations/' + inv.token + '/accept')
  }
  await invite(b)
  const member = (await b.get(p)).membership_id
  const agent = await b.post('/me/agents', { name: '复核', kind: 'codex' })
  await b.post(p + '/agents', { agent_id: agent.id })
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true}' WHERE id=$1`,
    [agent.id],
  )
  const start = { membership_id: member, agent_id: agent.id, body: '私稿保密\n\n仅发送这一段' }
  const root = p + '/private-threads'
  return { f, a, b, project, p, root, start, invite, member, agent }
}
test('first private send stays bound to the selected pairing when the same Agent changes device', async (t) => {
  const { f, a, b, p, root, start, agent } = await setup(t)
  const [before] = await b.get(p + '/agents')
  assert.match(before.pairing_fingerprint, /^[a-f0-9]{64}$/)
  const [peerView] = await a.get(p + '/agents')
  assert.equal(peerView.pairing_fingerprint, before.pairing_fingerprint)
  assert(!('device_id' in peerView) && !('device_id' in before))
  const another = await b.post('/projects', { name: '另一个项目', prefix: 'PAIR' })
  const elsewhere = '/projects/' + another.id + '/agents'
  await b.post(elsewhere, { agent_id: agent.id })
  assert.notEqual((await b.get(elsewhere))[0].pairing_fingerprint, before.pairing_fingerprint)
  const draft = {
    ...start,
    auth_version: before.auth_version,
    pairing_fingerprint: before.pairing_fingerprint,
  }
  await b.request('DELETE', '/me/agents/' + agent.id + '/device')
  assert.equal((await b.get(p + '/agents'))[0].pairing_fingerprint, undefined)
  const {
    rows: [device],
  } = await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true}'
     WHERE id=$1 RETURNING device_id`,
    [agent.id],
  )
  const [after] = await b.get(p + '/agents')
  assert.equal(after.auth_version, before.auth_version)
  assert.notEqual(after.pairing_fingerprint, before.pairing_fingerprint)
  await b.post(root, draft, undefined, 403)
  assert.deepEqual(await b.get('/me/private-threads'), [])
  assert.equal((await f.pool.query('SELECT FROM answer_runs')).rowCount, 0)
  const sent = await b.post(root, { ...draft, pairing_fingerprint: after.pairing_fingerprint })
  const run = await f.pool.query('SELECT device_id FROM answer_runs WHERE message_id=$1', [sent.id])
  assert.deepEqual(run.rows, [device])
})
test('new private thread commits one answer with original grant and reply, no shared preview or replay to a new membership', async (t) => {
  const { f, a, b, project, p, root, start, invite, member, agent } = await setup(t)
  await a.post(root, { ...start, membership_id: (await a.get(p)).membership_id }, undefined, 403)
  const msg = await b.post(root, start, undefined, 200, 'create-private')
  assert.deepEqual(await b.post(root, start, undefined, 200, 'create-private'), msg)
  const url = root + '/' + msg.thread_id
  await a.get(url, 404)
  assert.deepEqual(await a.get('/me/private-threads'), [])
  assert.equal((await b.get('/me/private-threads?project_id=' + project.id))[0].preview, start.body)
  assert.deepEqual((await a.get(p + '/room')).messages, [])
  const {
    rows: [run],
    rowCount,
  } = await f.pool.query("UPDATE answer_runs SET status='running' WHERE message_id=$1 RETURNING *", [
    msg.id,
  ])
  assert.equal(rowCount, 1)
  await tx(f.pool, async (db) => {
    assert.equal(await answerAllowed(db, run.id), true)
    await publishAnswer(db, run.id, '只回复本人')
    await db.query("UPDATE answer_runs SET status='completed' WHERE id=$1", [run.id])
  })
  const page = await b.get(url)
  assert.equal(page.runs[0].requires_materials, false)
  assert.equal(page.messages.length, 2)
  assert.equal(page.messages[1].reply_to, msg.id)
  assert.equal(page.unread, true)
  await b.post(url + '/read', { membership_id: member, seq: 2 })
  await b.post(url + '/read', { membership_id: member, seq: 1 })
  assert.equal((await b.get(url)).read_seq, 2)
  const next = await b.post(url + '/messages', { body: '接着讨论', reply_to: page.messages[1].id })
  const context = async () =>
    (await f.pool.query('SELECT * FROM answer_runs WHERE message_id=$1', [next.id])).rows[0]
  assert.match((await context()).context, /只回复本人/)
  await b.request('DELETE', url + '/messages/' + msg.id, undefined, 1)
  assert.equal((await context()).context, '')
  assert.equal((await context()).status, 'stopped')
  await f.pool.query('UPDATE project_agents SET auth_version=auth_version+1 WHERE agent_id=$1', [
    agent.id,
  ])
  assert.equal((await b.get(url)).enabled, false)
  await b.post(url + '/messages', { body: '不能续接旧授权' }, undefined, 403)
  await b.post(root, { ...start, auth_version: run.auth_version }, undefined, 403)
  const fresh = await b.post(root, start)
  assert.notEqual(msg.thread_id, fresh.thread_id)
  assert.equal(
    (await f.pool.query('SELECT context FROM answer_runs WHERE message_id=$1', [fresh.id])).rows[0]
      .context,
    '',
  )
  const impact = p + '/members/' + b.me.id
  const effect = await a.get(impact + '/impact')
  await a.post(impact + '/change', { action: 'remove', impact: effect.impact, replacement: a.me.id })
  await b.get(url, 404)
  await invite(b)
  assert.deepEqual(await b.get('/me/private-threads'), [])
  await b.get(url, 404)
  await b.post(root, start, undefined, 403)
})
test('publish selected excerpts and verified private files into a different project as independent shared records', async (t) => {
  const { f, a, b, p, root, start, project, member } = await setup(t)
  const dest = await b.post('/projects', { name: '另一组', prefix: 'NEXT' })
  const target = '/projects/' + dest.id
  const msg = await b.post(root, start)
  const url = root + '/' + msg.thread_id + '/publish'
  const hidden = (
    await f.pool.query(
      "SELECT id FROM project_spaces WHERE project_id=$1 AND membership_id=$2 AND scope='private'",
      [project.id, member],
    )
  ).rows[0]
  const file = await b.post(p + '/space-files', {
    space_id: hidden.id,
    file_path: '我的目录/最终结果.txt',
    mode: 'upload',
    content_base64: 'YQ==',
    audience: 'me',
  })
  assert.equal((await b.get(p + '/private-files'))[0].id, file.id)
  assert.deepEqual(await a.get(p + '/private-files'), [])
  assert.deepEqual(await a.get(p + '/members/' + member + '/shared-files'), [])
  const payload = {
    audience: 'project',
    destination_project_id: dest.id,
    destination_membership_id: (await b.get(target)).membership_id,
    message_id: msg.id,
    version: msg.version,
    excerpts: [{ start: start.body.indexOf('仅发送'), end: start.body.length }],
    files: [{ id: file.id, content_sha256: file.content_sha256, name: '结果.txt' }],
  }
  await b.post(url, { ...payload, version: 2 }, undefined, 409)
  await b.post(
    url,
    { ...payload, files: [{ ...payload.files[0], content_sha256: '0'.repeat(64) }] },
    undefined,
    404,
  )
  const published = await b.post(url, payload, undefined, 200, 'publish-selected')
  assert.deepEqual(await b.post(url, payload, undefined, 200, 'publish-selected'), published)
  const room = await b.get(target + '/room')
  assert.equal(room.messages.length, 1)
  const [result] = room.messages
  assert.equal(result.body, '仅发送这一段')
  assert.equal(result.reply_to, null)
  assert.deepEqual(result.mentions, [])
  assert.equal(result.attachments[0].file_path, '结果.txt')
  assert.notEqual(result.attachments[0].source_ref, hidden.id)
  assert(!JSON.stringify(room).includes('我的目录'))
  assert.equal(
    (await b.get(target + '/members/' + payload.destination_membership_id + '/shared-files'))[0]
      .content_sha256,
    file.content_sha256,
  )
  assert.equal((await b.get(target + '/room/summary')).sources[0].files.length, 1)
  assert.deepEqual((await a.get(p + '/room')).messages, [])
  await b.request('DELETE', root + '/' + msg.thread_id + '/messages/' + msg.id, undefined, 1)
  assert.equal((await b.get(target + '/room')).messages[0].body, result.body)
  assert.equal((await f.pool.query('SELECT FROM tasks')).rowCount, 0)
})
test('room summaries and decisions respect join boundaries, require owner confirmation and invalidate on edit', async (t) => {
  const { f, a, b, p, invite } = await setup(t)
  const msg = await a.post(p + '/room/messages', { body: '本轮方案' })
  const input = { message_id: msg.id, version: msg.version, body: '确认方案' }
  const later = await f.login('later', 8103)
  await invite(later)
  await later.post(p + '/decisions', input, undefined, 404)
  const proposal = await b.post(p + '/decisions', input)
  const action = p + '/decisions/' + proposal.id
  await b.post(action + '/confirm', {}, undefined, 403)
  await a.post(action + '/confirm', {})
  assert.deepEqual(await later.get(p + '/room/summary'), { sources: [], decisions: [] })
  assert.equal((await b.get(p + '/room/summary')).decisions[0].state, 'confirmed')
  await a.request('PATCH', p + '/room/messages/' + msg.id, { body: '换方案' }, msg.version)
  const refreshed = await b.get(p + '/room/summary')
  assert.equal(refreshed.sources[0].excerpt, '换方案')
  assert.deepEqual(refreshed.decisions, [])
  assert.equal(
    (await f.pool.query('SELECT body FROM project_decisions WHERE id=$1', [proposal.id])).rows[0].body,
    null,
  )
  const decision = await b.post(p + '/decisions', { ...input, version: 2 })
  await a.post(p + '/decisions/' + decision.id + '/confirm')
  await a.post(p + '/decisions/' + decision.id + '/withdraw')
  await a.request('DELETE', p + '/room/messages/' + msg.id, undefined, 2)
  assert.deepEqual(await a.get(p + '/room/summary'), { sources: [], decisions: [] })
})

test('recovery preview is opt-in and rechecks the exact task, grant and current decision versions', async (t) => {
  const { recoveryContext, resumeInstruction } = await import('../apps/server/src/recovery-context.ts')
  const { f, a, b, project, p, agent } = await setup(t)
  const task = await a.post(p + '/tasks', {
    title: '只读核对',
    goal: '比较样本',
    acceptance: '说明误差',
    assignee_agent_id: agent.id,
    dispatch: true,
  })
  const url = p + '/tasks/' + task.id + '/recovery-preview'
  await b.get(url, 403)
  const baseline = await a.get(url)
  assert.match(baseline.content, /说明误差/)
  const room = p + '/room'
  await b.post(room + '/agents/' + agent.id, { action: 'allow', revision: null })
  const grant = (await b.get(room)).agents.find((x: { id: string }) => x.id === agent.id)
  await b.post(room + '/agents/' + agent.id, { action: 'add', revision: grant.revision })
  const item = await a.post(room + '/messages', { body: '原始讨论不会进入执行内容' })
  const proposal = await b.post(p + '/decisions', {
    message_id: item.id,
    version: item.version,
    body: '采用口径 A',
  })
  const decision = p + '/decisions/' + proposal.id
  assert(!(await a.get(url)).content.includes('口径 A'))
  await a.post(decision + '/confirm')
  const preview = await a.get(url)
  assert.match(preview.content, /口径 A/)
  assert(!preview.content.includes('原始讨论'))
  const instruction = () =>
    tx(f.pool, (db) => resumeInstruction(db, project.id, task.id, '核对', preview.digest))
  assert.match(await instruction(), /口径 A/)
  await a.post(decision + '/withdraw')
  assert(!(await instruction()).includes('口径 A'))
  const next = await tx(f.pool, (db) => recoveryContext(db, project.id, task.id))
  assert.notEqual(next.digest, preview.digest)
})
