import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { fixture } from './harness.ts'
import { grantChange } from './grants.ts'

async function until<T>(read: () => Promise<T>, matches: (value: T) => boolean, seconds = 18) {
  const end = performance.now() + 1000 * seconds
  for (;;) {
    const value = await read()
    if (matches(value)) return value
    if (performance.now() > end) assert.fail('Timed out waiting for ' + matches)
    await wait(65)
  }
}
async function setup(t: TestContext, live = false, legacy = false) {
  const f = await fixture()
  const a = await f.login('alice', 8871),
    b = await f.login('bob', 8872)
  const p = '/projects/' + (await a.post('/projects', { name: 'Guidance', prefix: 'LIVE' })).id
  const room = p + '/room'
  const { token } = await a.post(p + '/invitations', { target_github_login: 'bob' })
  await b.post('/invitations/' + token + '/accept')
  const agent = await a.post('/me/agents', { name: 'Bot', kind: 'codex' })
  await a.post(p + '/agents', { agent_id: agent.id })
  const path = '/me/agents/' + agent.id
  const cred = await pair(f.base.replace('http:', 'ws:'), (await a.post(path + '/pair-code')).code)
  const old = process.env.CODEX_HOME
  if (!live) {
    process.env.CODEX_HOME = f.root
    copyFileSync(
      legacy ? 'tests/fixtures/cli.mjs' : 'tests/fixtures/steer-codex.mjs',
      join(f.root, 'codex.js'),
    )
  }
  const client = new Connector(new Inbox(join(f.root, 'client')), cred, {
    kind: 'codex',
    slots: 2,
    dirs: live ? {} : { local: join(f.root, 'test-share') },
    effort: legacy ? undefined : 'low',
    executable: live ? 'codex' : join(f.root, 'codex.js'),
  })
  t.after(async () => {
    client.disconnect()
    for (const r of client.inbox.status()) await client.adapter.interrupt(String(r.attempt_id))
    client.inbox.close()
    if (old === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = old
    await f.close()
  })
  client.connect()
  await until(async () => client.online, Boolean)
  assert.equal((await a.get(path)).capabilities_json.live_guidance, !legacy)
  for (const action of ['allow', 'add']) {
    const { revision } = (await a.get(room)).agents.find((x: any) => x.id === agent.id)
    await a.post(room + '/agents/' + agent.id, { action, revision })
  }
  const ask = async (question: string) => {
    const m = await a.post(room + '/messages', {
      body: '@Bot ' + question,
      mentions: [{ type: 'agent', id: agent.id, start: 0, end: 4 }],
      targets: [agent.id],
    })
    const read = async () => (await a.get(room)).runs.find((x: any) => x.message_id === m.id)
    const run = await until(read, (r) => !!r.guidance?.turn_key, live ? 65 : 18)
    const url = p + '/discussion-answers/' + run.id + '/steer'
    const body = (instruction: string) => ({ instruction, turn_key: run.guidance.turn_key })
    return { m, read, run, url, body }
  }
  return { f, a, b, p, room, agent, client, ask }
}

const initial =
  'Two groups have 34/40 and 7/20 correct. Work through the sample-weighted accuracy and return the percentage with two decimals as the answer, using the specified JSON format.'
const correction =
  'Replace the earlier method. Compute macro accuracy with equal weight for each group. Return only the percentage to two decimals as the answer, preserving the JSON object.'
async function sameRun(t: TestContext, live: boolean) {
  const { a, b, room, ask, f } = await setup(t, live)
  const { read, run, url, body, m } = await ask(initial)
  const db = async () =>
    (await f.pool.query('SELECT id,external_session_id FROM answer_runs WHERE message_id=$1', [m.id]))
      .rows
  const start = await db()
  assert.equal(start.length, 1)
  assert.ok(start[0].external_session_id)
  await b.post(url, body(correction), undefined, 404)
  await a.post(url, { ...body(correction), turn_key: crypto.randomUUID() }, undefined, 409)
  const key = crypto.randomUUID()
  const entry = await a.post(url, body(correction), undefined, 200, key)
  assert.equal(entry.state, 'pending')
  assert.deepEqual(await a.post(url, body(correction), undefined, 200, key), entry)
  const done = await until(read, (r) => ['completed', 'failed'].includes(r.status), live ? 110 : 18)
  assert.equal(done.status, 'completed')
  assert.deepEqual(done.guidance.history, [{ ...entry, state: 'delivered', instruction: correction }])
  assert.equal(done.guidance.turn_key, null)
  assert.deepEqual(await db(), start)
  const replies = (await a.get(room)).messages.filter((x: any) => x.reply_to === m.id)
  assert.equal(replies.length, 1)
  assert.match(replies[0].body, /60\.00%/)
  assert.doesNotMatch(replies[0].body, /68\.33/)
  await a.post(url, body(correction), undefined, 409)
}
test('same active turn, one answer, requester only, idempotent receipt', async (t) => sameRun(t, false))
if (process.env.LINKER_LIVE_CODEX_STEER === '1')
  test('real local Codex with isolated synthetic discussion', async (t) => sameRun(t, true))

test('task corrections preserve the attempt, goal, acceptance and session', async (t) => {
  const { a, b, p, agent, f } = await setup(t)
  const task = await a.post(p + '/tasks', {
    title: 'Review',
    goal: 'A',
    acceptance: 'keep',
    assignee_agent_id: agent.id,
    dispatch: true,
  })
  const path = p + '/tasks/' + task.id
  const read = () => a.get(path)
  const first = await until(read, (t) => !!t.attempts[0]?.guidance?.turn_key)
  const attempt = first.attempts[0]
  const input = {
    goal: correction,
    attempt_id: attempt.id,
    generation: task.generation,
    turn_key: attempt.guidance.turn_key,
  }
  await b.post(path + '/guide', input, first.version, 403)
  await a.post(path + '/guide', { ...input, generation: task.generation + 1 }, first.version, 409)
  const receipt = await a.post(path + '/guide', input, first.version)
  assert.equal(receipt.state, 'pending')
  const last = await until(read, (t) => ['in_review', 'todo'].includes(t.stage))
  assert.equal(last.stage, 'in_review')
  assert.equal(last.generation, task.generation)
  assert.equal(last.attempts.length, 1)
  assert.deepEqual(last.attempts[0].guidance.history, [
    { ...receipt, state: 'delivered', instruction: correction },
  ])
  assert.equal(last.acceptance, 'keep')
  assert.equal(last.description, 'A')
  assert.equal(last.deliveries.length, 1)
  assert.equal(last.deliveries[0].summary, '60.00%')
  assert.equal(last.deliveries[0].attempt_id, attempt.id)
  assert.equal(
    (
      await f.pool.query(
        'SELECT count(DISTINCT external_session_id)::int n FROM attempts WHERE task_id=$1',
        [task.id],
      )
    ).rows[0].n,
    1,
  )
})

test('a transport acknowledgment alone is not delivery; reconnect does not replay or steer a sibling', async (t) => {
  const { a, ask, client, f, room } = await setup(t)
  const x = await ask('slow A')
  const y = await ask('independent A')
  await a.post(y.url, x.body('cross turn'), undefined, 409)
  const entry = await a.post(x.url, x.body('wait'))
  const root = f.root
  await until(async () => existsSync(join(root, 'received')), Boolean)
  assert.equal((await x.read()).guidance.history[0].state, 'pending')
  assert.deepEqual((await y.read()).guidance.history, [])
  await a.post(x.url, x.body('duplicate'), undefined, 409)
  const frame = {
    type: 'steer' as const,
    attempt_id: x.run.id,
    generation: 1,
    auth_version: client.inbox.binding(x.run.id).auth_version,
    turn_key: x.run.guidance.turn_key,
    guidance_id: entry.id,
    instruction: 'wait',
  }
  client.adapter.turns.steer(frame)
  assert.equal(readFileSync(join(root, 'received'), 'utf8'), entry.id + '\n')
  const socket = (client as unknown as { socket: { terminate(): void } }).socket
  socket.terminate()
  await until(async () => !client.online, Boolean)
  writeFileSync(join(root, 'release'), 'go')
  await until(x.read, (r) => r.status === 'completed')
  assert.equal((await x.read()).guidance.history[0].state, 'delivered')
  assert.deepEqual((await y.read()).guidance.history, [])
  await a.post(room + '/answers/' + y.run.id + '/cancel')
  await until(y.read, (r) => r.status === 'stopped')
  assert.equal(
    (await f.pool.query('SELECT FROM chat_messages WHERE author_agent_id IS NOT NULL')).rowCount,
    1,
  )
  assert.equal((await f.pool.query('SELECT FROM run_guidance')).rowCount, 1)
})

test('mismatched, refused and unobserved corrections cannot publish stale output', async (t) => {
  const { a, ask, f } = await setup(t)
  for (const correction of ['wrong', 'refused', 'unconfirmed']) {
    const x = await ask('old answer')
    await a.post(x.url, x.body(correction))
    const run = await until(x.read, (r) => r.status === 'failed')
    assert.equal(run.guidance.history[0].state, correction === 'unconfirmed' ? 'unconfirmed' : 'failed')
    assert.equal(run.guidance.turn_key, null)
  }
  assert.equal(
    (await f.pool.query('SELECT FROM chat_messages WHERE author_agent_id IS NOT NULL')).rowCount,
    0,
  )
})

test('an early final without the accepted revision is refused by the server', async (t) => {
  const { a, ask, client, f } = await setup(t)
  const x = await ask('revision check')
  const queue = client.inbox.queue.bind(client.inbox)
  client.inbox.queue = (r) => queue(r.type === 'answered' ? { ...r, guidance_id: undefined } : r)
  await a.post(x.url, x.body(correction))
  const run = await until(x.read, (r) => r.status === 'failed')
  assert.equal(run.guidance.history[0].state, 'delivered')
  assert.equal(
    (await f.pool.query('SELECT FROM chat_messages WHERE author_agent_id IS NOT NULL')).rowCount,
    0,
  )
})

test('private, task and file discussions stay on the source; guidance only affects the selected answer', async (t) => {
  const { a, b, p, agent, room } = await setup(t)
  const correct = async (run: any, instruction: string) => {
    const url = p + '/discussion-answers/' + run.id + '/steer'
    const body = { turn_key: run.guidance.turn_key, instruction }
    await b.post(url, body, undefined, 404)
    await a.post(url, body)
  }
  const root = p + '/private-threads'
  const priv = await a.post(root, {
    membership_id: (await a.get(p)).membership_id,
    agent_id: agent.id,
    body: 'private question',
  })
  const path = root + '/' + priv.thread_id
  const read = async () => (await a.get(path)).runs[0]
  const active = await until(read, (r) => !!r?.guidance?.turn_key)
  await correct(active, 'interim')
  await until(read, (r) => r.guidance.history.at(-1)?.state === 'delivered')
  await correct(active, 'private direction')
  const last = await until(read, (r) => r.status === 'completed')
  assert.deepEqual(
    last.guidance.history.map((g: any) => g.instruction),
    ['interim', 'private direction'],
  )
  await b.get(path, 404)
  assert.doesNotMatch(JSON.stringify(await b.get(room)), /private direction/)
  const task = await a.post(p + '/tasks', { title: 'Check', goal: 'A', assignee_user_id: a.me.id })
  const url = p + '/tasks/' + task.id
  const ask = [{ id: agent.id, start: 0, end: 4 }]
  await a.post(url + '/session/messages', {
    message: '@Bot task',
    mentions: [{ kind: 'agent', id: agent.id }],
    ask,
  })
  const event = async () =>
    (await a.get(url)).events.find((x: any) => x.payload_json.message === '@Bot task').answers[0]
  await correct(await until(event, (r) => !!r.guidance?.turn_key), 'task direction')
  assert.equal(
    (await until(event, (r) => r.state === 'completed')).guidance.history[0].state,
    'delivered',
  )
  const space = (await a.get(p + '/files')).sources.find((s: any) => s.scope === 'project')
  const ref = { source_type: 'space', source_ref: space.source_ref, file_path: 'review.md' }
  await a.post(p + '/space-files', {
    space_id: ref.source_ref,
    file_path: ref.file_path,
    mode: 'upload',
    audience: 'project',
    content_base64: Buffer.from('sample').toString('base64'),
  })
  const comment = await a.post(p + '/comments', {
    ...ref,
    body: '@Bot file',
    mentions_json: [{ type: 'agent', id: agent.id }],
    anchor_json: { type: 'text', quote: 'sample' },
    ask,
  })
  const answer = async () =>
    (await a.get(p + '/comments?' + new URLSearchParams(ref))).find((x: any) => x.id === comment.id)
      .answers[0]
  await correct(await until(answer, (r) => !!r.guidance?.turn_key), 'file direction')
  assert.equal(
    (await until(answer, (r) => r.state === 'completed')).guidance.history[0].state,
    'delivered',
  )
  assert.equal((await a.get(room)).messages.length, 0)
})

if (process.env.LINKER_TEST_GUIDANCE_WEB === '1')
  test('browser only shows delivery after Codex observes the prompt, on mobile and desktop', async (t) => {
    const { build } = await import('vite')
    const { chromium } = await import('playwright-core')
    const { f, a, p, agent, ask, client } = await setup(t)
    const outDir = join(f.root, 'web')
    await build({ root: 'apps/web', mode: 'test', envFile: false, logLevel: 'error', build: { outDir } })
    const browser = await chromium.launch({ channel: 'chrome', headless: true })
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 860 }, locale: 'zh-CN' })
      const origin = f.context.origin
      const root = origin + '/#/p/' + p.split('/').at(-1) + '/sessions/'
      page.setDefaultTimeout(12000)
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.context().addCookies([
        {
          name: 'linker',
          value: a.cookie.split('=')[1],
          domain: 'localhost',
          path: '/',
          httpOnly: true,
          sameSite: 'Lax',
        },
      ])
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url())
        if (url.origin !== origin) return route.abort()
        if (url.pathname.startsWith('/api/')) return route.continue()
        if (url.pathname === '/') return route.fulfill({ path: join(outDir, 'index.html') })
        if (/^\/assets\/[\w.-]+$/.test(url.pathname))
          return route.fulfill({ path: join(outDir, url.pathname) })
        return route.abort()
      })
      const guide = async (text: string) => {
        await page.getByRole('button', { name: '本轮引导', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: /引导 Bot/ })
        await dialog.getByLabel('更正要求').fill(text)
        await dialog.getByRole('button', { name: '发送到本轮' }).click()
        await dialog.waitFor({ state: 'hidden' })
      }
      const x = await ask('Please steer the answer')
      const dir = f.root
      await page.goto(root + 'room')
      await guide('wait')
      await page.getByText('等待本轮接收', { exact: true }).waitFor()
      assert.equal(await page.getByText('已送达本轮', { exact: true }).count(), 0)
      writeFileSync(join(dir, 'release'), 'go')
      await page.getByText('已送达本轮', { exact: true }).waitFor()
      await page.getByText('60.00%', { exact: true }).waitFor()
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const task = await a.post(p + '/tasks', {
        title: 'Test task',
        goal: 'A',
        assignee_agent_id: agent.id,
        dispatch: true,
      })
      await page.setViewportSize({ width: 1400, height: 900 })
      await page.goto(root + task.id)
      await guide('B')
      await page.getByText('已送达本轮', { exact: true }).waitFor()
      await page.locator('.chat-feed').getByText('60.00%', { exact: true }).first().waitFor()
      // Another client ends this turn while its correction is still being written.
      const latest = await ask('Hold this question for review')
      await page.goto(root + 'room')
      await page.getByRole('button', { name: '本轮引导', exact: true }).click()
      const pending = page.getByRole('dialog', { name: /引导 Bot/ })
      await pending.getByLabel('更正要求').fill('未发送的新要求')
      await a.post(latest.url, latest.body('finish'))
      await pending.getByText(/原轮次已结束或变更/).waitFor()
      assert.equal(await pending.getByLabel('更正要求').inputValue(), '未发送的新要求')
      assert(await pending.getByRole('button', { name: '发送到本轮' }).isDisabled())
      await pending.getByRole('button', { name: '关闭' }).click()
      assert.equal((await latest.read()).guidance.history.length, 1)
      assert.deepEqual(errors, [])
    } finally {
      await browser.close()
    }
  })

test('legacy clients stop and confirm before a replacement private or discussion answer starts', async (t) => {
  const { a, p, agent, f, client } = await setup(t, false, true)
  const root = p + '/private-threads'
  const body = '@Bot wait_for_gate'
  const priv = await a.post(root, {
    membership_id: (await a.get(p)).membership_id,
    agent_id: agent.id,
    body,
  })
  const path = root + '/' + priv.thread_id
  const read = async () => (await a.get(path)).runs[0]
  const active = await until(
    read,
    (r) => r.status === 'running' && !!client.inbox.get(r.id)?.external_session_id,
  )
  assert.equal(active.guidance.turn_key, null)
  await a.post(
    p + '/discussion-answers/' + active.id + '/steer',
    { turn_key: crypto.randomUUID(), instruction: 'B' },
    undefined,
    409,
  )
  const task = await a.post(p + '/tasks', {
    title: 'Discussion',
    goal: 'Review',
    assignee_user_id: a.me.id,
  })
  const url = p + '/tasks/' + task.id
  await a.post(url + '/session/messages', {
    message: body,
    mentions: [{ kind: 'agent', id: agent.id }],
    ask: [{ id: agent.id, start: 0, end: 4 }],
  })
  const event = async () =>
    (await a.get(url)).events.find((x: any) => x.payload_json.message === body).answers[0]
  const other = await until(
    event,
    (r) => r.state === 'running' && !!client.inbox.get(r.id)?.external_session_id,
  )
  await a.post(path + '/answers/' + active.id + '/guide', { instruction: 'B private' })
  await a.post(p + '/discussion-answers/' + other.id + '/guide', { instruction: 'B discussion' })
  const rows = async () =>
    (
      await f.pool.query(
        `SELECT prev.stop_confirmed_at<=next.started_at confirmed,prev.stop_proof_json proof,
       prev.external_session_id AS previous,next.external_session_id current_session,next.status
       FROM answer_runs next JOIN answer_runs prev ON prev.id=next.predecessor`,
      )
    ).rows
  await until(rows, (r) => r.length === 2 && r.every((s) => s.status === 'running'))
  writeFileSync(join(client.inbox.home, 'release'), 'go')
  for (const r of await until(rows, (r) => r.every((s) => s.status === 'completed'))) {
    assert.equal(r.confirmed, true)
    assert.equal(r.proof.remaining, 0)
    assert.notEqual(r.previous, r.current_session)
  }
  assert.equal((await a.get(path)).runs.find((r: any) => r.id === active.id).superseded, true)
  const eventState = (await a.get(url)).events.find((x: any) => x.payload_json.message === body).answers
  assert.equal(eventState[1].correction, 'B discussion')
  assert.equal((await f.pool.query('SELECT FROM run_guidance')).rowCount, 0)
})

if (process.env.LINKER_LIVE_CODEX_STEER === '1')
  test('real Codex task changes direction in place before one delivery', async (t) => {
    const { a, p, agent, f } = await setup(t, true)
    const task = await a.post(p + '/tasks', {
      title: 'Synthetic assessment',
      goal: initial + ' Do not read any files. Return JSON with a short summary and a one-line report.',
      assignee_agent_id: agent.id,
      dispatch: true,
    })
    const path = p + '/tasks/' + task.id
    const read = () => a.get(path)
    const first = await until(read, (t) => !!t.attempts[0]?.guidance?.turn_key, 65)
    const attempt = first.attempts[0]
    const session = async () =>
      (await f.pool.query('SELECT external_session_id FROM attempts WHERE id=$1', [attempt.id])).rows[0]
        .external_session_id
    const sid = await session()
    const receipt = await a.post(
      path + '/guide',
      {
        attempt_id: attempt.id,
        generation: task.generation,
        goal: 'Use the unweighted mean of the two group accuracies instead. Put only the percentage with two decimals in summary and the calculation in report. Use the original JSON format. No tools or file reads.',
        turn_key: attempt.guidance.turn_key,
      },
      first.version,
    )
    const last = await until(read, (t) => ['todo', 'in_review'].includes(t.stage), 120)
    assert.equal(last.stage, 'in_review')
    assert.equal(last.attempts.length, 1)
    assert.equal(last.attempts[0].guidance.history[0].state, 'delivered')
    assert.equal(last.attempts[0].guidance.history[0].id, receipt.id)
    assert.equal(last.deliveries.length, 1)
    assert.equal(last.deliveries[0].attempt_id, attempt.id)
    assert.equal(last.deliveries[0].summary, '60.00%')
    assert.ok(sid && (await session()) === sid)
  })

test('authorized read loops retain the corrected session and cannot steer a later turn by accident', async (t) => {
  const { a, p, f, agent } = await setup(t)
  mkdirSync(join(f.root, 'test-share'))
  writeFileSync(join(f.root, 'test-share', 'a.txt'), 'synthetic')
  await grantChange(a, p, { agent_id: agent.id, shared_dirs_json: [{ alias: 'notes', key: 'local' }] })
  const task = await a.post(p + '/tasks', {
    title: 'Read',
    goal: 'A',
    assignee_agent_id: agent.id,
    dispatch: true,
  })
  const url = p + '/tasks/' + task.id
  const read = () => a.get(url)
  const first = await until(read, (t) => !!t.attempts[0]?.guidance?.turn_key)
  const attempt = first.attempts[0]
  const session = async () =>
    (await f.pool.query('SELECT external_session_id FROM attempts WHERE id=$1', [attempt.id])).rows[0]
      .external_session_id
  const sid = await session()
  const payload = {
    attempt_id: attempt.id,
    generation: task.generation,
    goal: 'read',
    turn_key: attempt.guidance.turn_key,
  }
  await a.post(url + '/guide', payload, first.version)
  const last = await until(read, (t) => ['in_review', 'todo'].includes(t.stage))
  assert.equal(last.stage, 'in_review')
  assert.equal(last.deliveries[0].summary, 'resumed')
  assert.equal(last.attempts[0].guidance.history[0].state, 'delivered')
  assert.equal(last.events.filter((e: any) => e.event_type === 'steer_ready').length, 2)
  assert.equal(last.events.filter((e: any) => e.event_type === 'started').length, 1)
  assert.ok(sid && (await session()) === sid)
  await a.post(url + '/guide', payload, last.version, 409)
})

test('a tool event fails closed, and revocation cancels pending guidance without publishing', async (t) => {
  const { a, ask, p, agent, room, f } = await setup(t)
  const x = await ask('hold for revocation')
  await a.post(x.url, x.body('wait'))
  await until(async () => existsSync(join(f.root, 'received')), Boolean)
  const { revision } = (await a.get(room)).agents.find((entry: any) => entry.id === agent.id)
  await a.post(room + '/agents/' + agent.id, { action: 'revoke', revision })
  const stopped = await until(x.read, (r) => r.status === 'stopped')
  assert.equal(stopped.guidance.history[0].state, 'unconfirmed')
  await a.post(x.url, x.body('old'), undefined, 409)
  const priv = await a.post(p + '/private-threads', {
    membership_id: (await a.get(p)).membership_id,
    agent_id: agent.id,
    body: 'unsafe',
  })
  const path = p + '/private-threads/' + priv.thread_id
  await until(
    async () => (await a.get(path)).runs[0],
    (r) => r.status === 'failed',
  )
  assert.equal(
    (await f.pool.query('SELECT FROM chat_messages WHERE author_agent_id IS NOT NULL')).rowCount,
    0,
  )
})
