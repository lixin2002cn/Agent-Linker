import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import type { Detail, Task } from '@linker/contracts'
import type { Fixture } from './harness.ts'

export async function watch<T>(read: () => T | Promise<T>, check: (data: T) => boolean) {
  const until = Date.now() + 20000
  for (;;) {
    const data = await read()
    if (check(data)) return data
    if (Date.now() > until) assert.fail('Timeout ' + JSON.stringify(data).slice(-2000))
    await delay(70)
  }
}
export async function team(f: Fixture, clients: Connector[]) {
  const owner = await f.login('alice', 8201)
  const partner = await f.login('bob', 8202)
  const { id } = await owner.post('/projects', { prefix: 'DAG', name: '自主协作测试' })
  const p = '/projects/' + id
  const { token } = await owner.post(p + '/invitations', { target_github_login: 'bob' })
  await partner.post('/invitations/' + token + '/accept')
  async function add(name: string) {
    const { id } = await partner.post('/me/agents', { name, kind: 'claude' })
    await partner.post(p + '/agents', {
      agent_id: id,
      shared_dirs_json: [{ key: 'secret', alias: 'hidden_alias' }],
    })
    const credentials = await pair(
      f.base.replace('http:', 'ws:'),
      (await partner.post('/me/agents/' + id + '/pair-code')).code,
    )
    const dir = join(f.root, id)
    const client = new Connector(new Inbox(dir), credentials, {
      kind: 'claude',
      slots: 1,
      executable: resolve('tests/fixtures/collaboration.mjs'),
      dirs: {},
    })
    clients.push(client)
    client.connect()
    await watch(() => client.online, Boolean)
    return {
      id,
      client,
      release: (phase: string) => writeFileSync(join(dir, 'release-' + phase), ''),
      calls: () => {
        const file = join(dir, 'calls.jsonl')
        return existsSync(file)
          ? readFileSync(file, 'utf8')
              .trim()
              .split('\n')
              .map((v) => JSON.parse(v))
          : []
      },
    }
  }
  const lead = await add('主笔')
  const first = await add('分析员')
  const second = await add('复核员')
  const request = {
    title: '样本评估',
    goal: '独立计算并核对',
    lead_agent_id: lead.id,
    agent_ids: [first.id, second.id],
    max_tasks: 3,
  }
  const detail = (id: string): Promise<Detail> => owner.get(p + '/tasks/' + id)
  const stage = (id: string, stage: Task['stage']) =>
    watch(
      () => detail(id),
      (t) => t.stage === stage,
    )
  const review = async (t: Detail, reject?: string) =>
    owner.post(
      p + '/tasks/' + t.id + '/deliveries/' + t.deliveries.length + '/review',
      reject ? { decision: 'rejected', comment: reject } : { decision: 'approved' },
      t.version,
    )
  const children = async (root: string): Promise<Task[]> =>
    ((await owner.get(p + '/tasks')) as Task[])
      .filter((t) => t.parent_task_id === root)
      .sort((a, b) => a.seq_no - b.seq_no)
  return { id, p, owner, partner, request, lead, first, second, detail, stage, review, children }
}
export async function closeClients(clients: Connector[]) {
  for (const client of clients) {
    client.disconnect()
    for (const r of client.inbox.status()) await client.adapter.interrupt(String(r.attempt_id))
    client.inbox.close()
  }
}
