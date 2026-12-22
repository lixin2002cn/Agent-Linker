import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { answerDispatch, type Detail, type Report, type Gateway, type Device } from '@linker/contracts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { fixture } from './harness.ts'

async function wait<T>(fn: () => Promise<T>, done: (result: T) => boolean) {
  const until = performance.now() + 12000
  for (;;) {
    const result = await fn()
    if (done(result)) return result
    if (performance.now() > until) assert.fail('No expected transition ' + JSON.stringify(result))
    await delay(50)
  }
}
async function setup(t: TestContext, title = 'Review') {
  const f = await fixture()
  const user = await f.login('operator', 8119)
  const p = '/projects/' + (await user.post('/projects', { name: 'Recovery', prefix: 'REC' })).id
  const { id } = await user.post('/me/agents', { name: 'Sample', kind: 'claude' })
  const path = '/me/agents/' + id
  await user.post(p + '/agents', { agent_id: id })
  const credential = await pair(
    f.base.replace('http:', 'ws:'),
    (await user.post(path + '/pair-code')).code,
  )
  const home = join(f.root, 'device')
  const inbox = new Inbox(home)
  const client = new Connector(inbox, credential, {
    slots: 1,
    kind: 'claude',
    dirs: {},
    executable: resolve('tests/fixtures/cli.mjs'),
  })
  t.after(async () => {
    client.disconnect()
    for (const r of inbox.status()) await client.adapter.interrupt(String(r.attempt_id))
    await delay(60)
    inbox.close()
    await f.close()
  })
  client.connect()
  await wait(async () => client.online, Boolean)
  const room = p + '/room'
  const manage = async (action: string) => {
    const { revision } = (await user.get(room)).agents.find((agent: { id: string }) => agent.id === id)
    await user.post(room + '/agents/' + id, { action, revision })
  }
  await manage('allow')
  await manage('add')
  const source = await user.post(room + '/messages', { body: 'unrelated raw text' })
  const proposal = await user.post(p + '/decisions', {
    message_id: source.id,
    version: source.version,
    body: 'sample policy',
  })
  const decision = p + '/decisions/' + proposal.id
  await user.post(decision + '/confirm')
  const task = await user.post(p + '/tasks', {
    title,
    goal: 'Study samples',
    acceptance: 'List sources',
    assignee_agent_id: id,
    dispatch: true,
  })
  const route = p + '/tasks/' + task.id
  const stage = (target: Detail['stage']) =>
    wait<Detail>(
      () => user.get(route),
      (d) => d.stage === target,
    )
  const preview = () => user.get(route + '/recovery-preview')
  const reject = (d: Detail, digest?: string, comment = 'continue', status = 200) =>
    user.post(
      route + '/deliveries/' + d.deliveries.length + '/review',
      { decision: 'rejected', comment, recovery_digest: digest },
      d.version,
      status,
    )
  const local = (d: Detail) => inbox.get(d.attempts.at(-1)!.id)!
  const calls = (d: Detail) =>
    readFileSync(join(local(d).tmp_dir, 'invocations'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return {
    f,
    user,
    p,
    path,
    home,
    route,
    manage,
    local,
    calls,
    stage,
    reject,
    preview,
    client,
    credential,
    room,
    id,
    inbox,
    withdraw: () => user.post(decision + '/withdraw'),
  }
}

test('a withdrawn decision cannot re-enter a native CLI session through an earlier turn', async (t) => {
  const w = await setup(t)
  const initial = await w.stage('in_review')
  const { digest } = await w.preview()
  await w.reject(initial, digest)
  const next = await w.stage('in_review')
  assert.equal(w.local(initial).external_session_id, w.local(next).external_session_id)
  assert.match(w.calls(next)[0].msg, /sample policy/)
  assert.doesNotMatch(w.calls(next)[0].msg, /unrelated raw text/)
  // An older deployment could have resumed this session again without opt-in.
  await w.reject(next, digest)
  const legacy = await w.stage('in_review')
  assert.equal(w.local(legacy).external_session_id, w.local(next).external_session_id)
  await w.f.pool.query('UPDATE attempts SET recovery_digest=NULL WHERE id=$1', [
    w.local(legacy).attempt_id,
  ])
  await w.withdraw()
  await w.reject(legacy, digest, 'stale confirmation', 409)
  await w.reject(legacy)
  const clean = await w.stage('in_review')
  assert.notEqual(w.local(clean).external_session_id, w.local(legacy).external_session_id)
  assert(!w.calls(clean)[0].args.includes('--resume'))
  assert.doesNotMatch(w.calls(clean)[0].msg, /sample policy|Study samples/)
})
test('explicit question recovery survives a missing local session and includes only the approved minimum', async (t) => {
  const w = await setup(t, 'clarify')
  const pending = await w.stage('waiting_answer')
  const q = pending.events.findLast((e) => e.event_type === 'question')!
  const { digest, content } = await w.preview()
  assert.match(content, /Which file\?/)
  unlinkSync(join(w.home, 'session-' + w.local(pending).external_session_id))
  await w.user.post(
    w.route + '/questions/' + q.id + '/answer',
    { answer: 'Appendix A', recovery_digest: digest },
    pending.version,
  )
  const done = await w.stage('in_review')
  assert.notEqual(w.local(done).external_session_id, w.local(pending).external_session_id)
  const calls = w.calls(done)
  assert.equal(calls.length, 2)
  const prompt = JSON.parse(calls.at(-1).msg.trim().split('\n').at(-1))
  assert.equal(prompt.approved_follow_up, 'Appendix A\n\n' + content)
  assert.match(content, /Study samples/)
  assert.match(content, /List sources/)
  assert.match(content, /sample policy/)
  assert.doesNotMatch(content, /unrelated raw text/)
  assert.deepEqual(prompt.approved_results, [])
  assert.deepEqual(prompt.shared_aliases, [])
  assert.doesNotMatch((await w.preview()).content, /Which file\?/)
})
test('a changed room grant before offer drops the approved packet and the native session', async (t) => {
  const w = await setup(t)
  const initial = await w.stage('in_review')
  await w.user.request('PATCH', w.path, { accepting_tasks: false })
  await w.reject(initial, (await w.preview()).digest)
  await w.manage('revoke')
  await w.user.request('PATCH', w.path, { accepting_tasks: true })
  const clean = await w.stage('in_review')
  assert.notEqual(w.local(clean).external_session_id, w.local(initial).external_session_id)
  assert(!w.calls(clean)[0].args.includes('--resume'))
  assert.doesNotMatch(w.calls(clean)[0].msg, /sample policy|Study samples/)
})
test('new project readers narrow the audience for decisions in later task recoveries', async (t) => {
  const w = await setup(t)
  const initial = await w.stage('in_review')
  const original = await w.preview()
  assert.match(original.content, /sample policy/)
  const later = await w.f.login('later', 8120)
  const invite = await w.user.post(w.p + '/invitations', { target_github_login: later.me.github_login })
  await later.post('/invitations/' + invite.token + '/accept')
  const current = await w.preview()
  assert.doesNotMatch(current.content, /sample policy/)
  await w.reject(initial, original.digest, 'stale', 409)
  await w.reject(initial, current.digest)
  const clean = await w.stage('in_review')
  assert.doesNotMatch(w.calls(clean)[0].msg, /sample policy/)
})
test('revoking a running scoped turn requests and verifies an actual stop', async (t) => {
  const w = await setup(t)
  const initial = await w.stage('in_review')
  await w.reject(initial, (await w.preview()).digest, 'wait_for_gate')
  const running = await w.stage('in_progress')
  await wait(async () => existsSync(join(w.local(running).tmp_dir, 'ready')), Boolean)
  await w.withdraw()
  const done = await wait<Detail>(
    () => w.user.get(w.route),
    (d) => d.stage === 'todo' && d.attempts.at(-1)?.status === 'stopped',
  )
  assert.equal(done.deliveries.length, 1)
  assert.equal(w.local(running).state, 'stopped')
})

test('revocation between receipt and start invalidates the outstanding challenge', async (t) => {
  const w = await setup(t)
  const initial = await w.stage('in_review')
  w.client.disconnect()
  const socket = new WebSocket(w.credential.url + '/api/v1/connector')
  const packets: Gateway[] = []
  const send = (data: Device) => socket.send(JSON.stringify(data))
  socket.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
  function next<K extends Gateway['type']>(kind: K) {
    return wait(async () => packets.find((p) => p.type === kind), Boolean) as Promise<
      Extract<Gateway, { type: K }>
    >
  }
  try {
    await once(socket, 'open')
    send({
      type: 'hello',
      device_token: w.credential.device_token,
      capabilities: {
        kind: 'claude',
        slots: 1,
        resume: true,
        version: 'fixture',
        reliable_receipts: true,
      },
    })
    await next('reconcile')
    send({ type: 'reconcile', active: [] })
    await next('heartbeat')
    await w.reject(initial, (await w.preview()).digest)
    const { attempt_id, generation, auth_version } = await next('resume')
    send({ type: 'received', attempt_id, generation, auth_version })
    const { start_id } = await next('prepare_start')
    await w.withdraw()
    send({ type: 'confirm_start', attempt_id, generation, auth_version, start_id })
    assert.equal((await next('interrupt')).attempt_id, attempt_id)
    assert(!packets.some((p) => p.type === 'start'))
    assert.equal((await w.stage('todo')).attempts.at(-1)?.status, 'stopping')
    send({
      type: 'stopped',
      attempt_id,
      generation,
      message_id: crypto.randomUUID(),
      proof: {
        signal: 'never_started',
        remaining: 0,
        pgid: null,
        observed_pids: [],
        checked_at: new Date().toISOString(),
      },
    })
    assert.equal((await next('ack')).accepted, true)
  } finally {
    socket.terminate()
  }
})

test('deleting a question while the answer is offline discards the pending reply on reconciliation', async (t) => {
  const w = await setup(t)
  await w.stage('in_review')
  const q = await w.user.post(w.room + '/messages', {
    body: '@Sample wait_for_gate',
    mentions: [{ type: 'agent', id: w.id, start: 0, end: 7 }],
    targets: [w.id],
  })
  const state = async () =>
    (await w.f.pool.query('SELECT * FROM answer_runs WHERE message_id=$1', [q.id])).rows[0]
  const run = await wait(state, (row) => !!row?.external_session_id)
  w.client.disconnect()
  writeFileSync(join(w.home, 'release'), 'go')
  await wait(async () => w.inbox.pending().some((r) => r.type === 'answered'), Boolean)
  assert.equal(w.inbox.get(run.id)?.job_json, null)
  await w.user.request('DELETE', w.room + '/messages/' + q.id, undefined, q.version)
  const next = new Connector(w.inbox, w.credential, w.client.adapter.config)
  try {
    next.connect()
    await wait(state, (row) => row?.status === 'stopped')
    await wait(
      async () => w.inbox.pending().length,
      (count) => count === 0,
    )
    assert.equal(w.inbox.get(run.id)?.job_json, null)
    assert.deepEqual(w.inbox.ownerReports(), [])
    assert.equal(
      (await w.f.pool.query('SELECT FROM chat_messages WHERE reply_to=$1', [q.id])).rowCount,
      0,
    )
  } finally {
    next.disconnect()
  }
})

test('answer retries retain only the pending response, never an exportable copy after invalidation or upgrade', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'answer-privacy-'))
  let inbox = new Inbox(home)
  t.after(() => {
    inbox.close()
    rmSync(home, { force: true, recursive: true })
  })
  const initial = () => {
    const request = answerDispatch.parse({
      type: 'answer_dispatch',
      attempt_id: crypto.randomUUID(),
      agent_id: crypto.randomUUID(),
      kind: 'claude',
      auth_version: 1,
      generation: 1,
      question: 'private question',
      context: 'private history',
    })
    const { attempt_id, generation } = request
    const row = inbox.receive(request)
    inbox.begin(attempt_id)
    mkdirSync(row.tmp_dir, { recursive: true })
    writeFileSync(join(row.tmp_dir, 'input'), 'private prompt')
    const reply: Report = {
      type: 'answered',
      attempt_id,
      generation,
      message_id: crypto.randomUUID(),
      external_session_id: crypto.randomUUID(),
      answer: 'private reply',
    }
    return { attempt_id, generation, request, reply, row }
  }
  const a = initial()
  inbox.queue(a.reply)
  assert.equal(inbox.get(a.attempt_id)?.job_json, null)
  assert(!existsSync(a.row.tmp_dir))
  inbox.refuse(a.reply.message_id, 'lease_required', true)
  inbox.close()
  inbox = new Inbox(home)
  assert.deepEqual(inbox.pending(), [a.reply])
  inbox.refuse(a.reply.message_id, 'revoked_or_stale', false)
  assert.deepEqual(inbox.pending(), [])
  assert.deepEqual(inbox.ownerReports(), [])
  const b = initial()
  inbox.queue(b.reply)
  inbox.queue({
    type: 'stopped',
    attempt_id: b.attempt_id,
    generation: b.generation,
    message_id: crypto.randomUUID(),
    proof: {
      signal: 'already_exited',
      remaining: 0,
      pgid: 2,
      observed_pids: [],
      checked_at: new Date().toISOString(),
    },
  })
  assert.deepEqual(
    inbox.pending().map((x) => x.type),
    ['stopped'],
  )
  assert.deepEqual(inbox.ownerReports(), [])
  const c = initial()
  inbox.db.prepare("UPDATE inbox SET state='finished' WHERE attempt_id=?").run(c.attempt_id)
  inbox.db
    .prepare("INSERT INTO owner_reports VALUES(?,?,'answered',?,'stopped')")
    .run(c.reply.message_id, c.attempt_id, JSON.stringify(c.reply))
  inbox.close()
  inbox = new Inbox(home)
  assert.equal(inbox.get(c.attempt_id)?.job_json, null)
  assert.deepEqual(inbox.ownerReports(), [])
  const d = initial()
  assert.deepEqual(inbox.invalidateAnswers(), [d.attempt_id])
  assert.equal(inbox.get(d.attempt_id)?.job_json, null)
})
