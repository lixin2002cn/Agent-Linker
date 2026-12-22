import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { answerDispatch } from '@linker/contracts'
import { fixture } from './harness.ts'

async function wait(check: () => Promise<boolean>) {
  const end = performance.now() + 14000
  while (!(await check())) {
    if (performance.now() > end) assert.fail('Missing answer run transition')
    await delay(50)
  }
}

test('addressed answers share a cutoff and task capacity, keep independent sessions, and stop per target', async () => {
  const f = await fixture()
  const clients: Connector[] = []
  try {
    const user = await f.login('asker', 6601)
    const { id: project } = await user.post('/projects', { name: 'Discussion', prefix: 'QA' })
    const p = '/projects/' + project
    const room = p + '/room'
    const post = (body: object) => user.post(room + '/messages', body)
    await post({ body: 'before grant' })
    const add = async (name: string) => {
      const { id } = await user.post('/me/agents', { name, kind: 'claude' })
      await user.post(p + '/agents', { agent_id: id })
      const path = '/me/agents/' + id
      const cred = await pair(
        f.base.replace('http:', 'ws:'),
        (await user.post(path + '/pair-code')).code,
      )
      const inbox = new Inbox(join(f.root, name))
      const client = new Connector(inbox, cred, {
        kind: 'claude',
        slots: 1,
        executable: resolve('tests/fixtures/cli.mjs'),
        dirs: { sensitive: join(f.root, 'private') },
      })
      clients.push(client)
      client.connect()
      await wait(async () => client.online)
      const { capabilities_json: caps } = await user.get(path)
      assert.equal(caps.answers, true)
      assert.equal(caps.live_guidance, false)
      const manage = async (action: string) => {
        const { revision } = (await user.get(room)).agents.find((a: { id: string }) => a.id === id)
        await user.post(room + '/agents/' + id, { action, revision })
      }
      await manage('allow')
      await manage('add')
      return { id, client, inbox, manage, path }
    }
    const a = await add('A')
    const b = await add('B')
    const run = async (agent: string, msg: string) =>
      (await f.pool.query('SELECT * FROM answer_runs WHERE agent_id=$1 AND message_id=$2', [agent, msg]))
        .rows[0]
    const mentions = [
      { type: 'agent', id: a.id, start: 0, end: 2 },
      { type: 'agent', id: b.id, start: 3, end: 5 },
    ]
    await post({ body: '@A @B context only', mentions })
    assert.equal((await f.pool.query('SELECT * FROM answer_runs')).rowCount, 0)
    await user.request('PATCH', a.path, { accepting_tasks: false })
    const first = await post({ body: '@A @B wait_for_gate', mentions, targets: [a.id, b.id] })
    await post({ body: 'after cutoff' })
    await wait(async () => !!(await run(b.id, first.id)).external_session_id)
    assert.equal((await run(a.id, first.id)).offered_at, null)
    await user.request('PATCH', a.path, { accepting_tasks: true })
    await wait(async () => !!(await run(a.id, first.id)).external_session_id)
    const x = await run(a.id, first.id),
      y = await run(b.id, first.id)
    assert.notEqual(x.external_session_id, y.external_session_id)
    assert.equal(x.cutoff, y.cutoff)
    assert.equal(x.context, y.context)
    assert.match(x.context, /context only/)
    assert(!x.context.includes('before grant') && !x.context.includes('after cutoff'))
    const job = a.inbox.execution(x.id)
    assert.equal(job.type, 'answer_dispatch')
    assert(!answerDispatch.safeParse({ ...job, shared_dirs_json: [] }).success)
    const prompt = JSON.parse(readFileSync(join(a.inbox.get(x.id)!.tmp_dir, 'invocations'), 'utf8')).msg
    assert(!prompt.includes('sensitive') && !prompt.includes('shared_aliases'))
    assert.equal((await f.pool.query('SELECT * FROM tasks')).rowCount, 0)
    assert.equal((await f.pool.query('SELECT * FROM attempts')).rowCount, 0)
    const task = await user.post(p + '/tasks', {
      title: 'real task',
      goal: 'after answer',
      assignee_agent_id: a.id,
      dispatch: true,
    })
    await delay(800)
    assert.equal((await user.get(p + '/tasks/' + task.id)).stage, 'queued')
    await user.post(room + '/answers/' + y.id + '/cancel')
    await wait(async () => (await run(b.id, first.id)).status === 'stopped')
    assert.equal((await run(b.id, first.id)).stop_proof_json.remaining, 0)
    assert.equal((await run(a.id, first.id)).status, 'running')
    writeFileSync(join(a.inbox.home, 'release'), 'go')
    await wait(async () => (await run(a.id, first.id)).status === 'completed')
    await wait(async () => (await user.get(p + '/tasks/' + task.id)).stage === 'in_review')
    const replies = (await f.pool.query('SELECT * FROM chat_messages WHERE reply_to=$1', [first.id]))
      .rows
    assert.equal(replies.length, 1)
    assert.equal(replies[0].author_agent_id, a.id)
    assert.equal(replies[0].body, 'verified response')
    assert.equal((await run(a.id, first.id)).context, '')
    const followup = await post({
      body: '@B wait_for_gate',
      mentions: [{ type: 'agent', id: b.id, start: 0, end: 2 }],
      targets: [b.id],
    })
    await wait(async () => !!(await run(b.id, followup.id)).external_session_id)
    await b.manage('revoke')
    await wait(async () => (await run(b.id, followup.id)).status === 'stopped')
    assert.equal(
      (await f.pool.query('SELECT * FROM chat_messages WHERE reply_to=$1', [followup.id])).rowCount,
      0,
    )
    assert(!existsSync(join(b.inbox.home, 'release')))
  } finally {
    for (const c of clients) {
      c.disconnect()
      for (const r of c.inbox.status()) await c.adapter.interrupt(String(r.attempt_id))
      c.inbox.close()
    }
    await f.close()
  }
})
