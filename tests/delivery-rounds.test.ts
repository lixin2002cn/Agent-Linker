import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from './harness.ts'
import { migrate } from '../apps/server/src/db.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { collectDelivery, parseOutput } from '../apps/connector/src/delivery.ts'
import type { Detail, Evidence } from '@linker/contracts'
import { deliveryLink } from '../apps/web/src/file-links.ts'

const text = '合成评测结果'
const files = [
  { name: '评测报告.md', content: text },
  { name: '表.csv', content: 'a,b\n1,2' },
]
const bundle = { summary: '核对完毕', files }
test('multi-original response rejects unsafe, malformed and oversized bundles before writing any entry', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'originals-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const entry of [
    ...['../a.md', '/a.md', 'x\\b.csv', 'a.html:stream.md', '.env.txt', 'con.md', 'a.pdf', '表.CSV'].map(
      (name) => ({ name, content: 'x' }),
    ),
    { name: 'a.txt', content: 'a\0b' },
    { name: '错误.json', content: 'not JSON' },
    { name: 'b.txt', content: 'x'.repeat(4194305) },
  ])
    assert.throws(() => collectDelivery(dir, { summary: 'fail', files: [...files, entry] }))
  assert.throws(() =>
    collectDelivery(dir, {
      summary: 'fail',
      files: ['a', 'b'].map((n) => ({ name: n + '.md', content: 'x'.repeat(3 * 1024 * 1024) })),
    }),
  )
  for (const bad of [
    { files: [] },
    { summary: 'a', files: [{ name: 'x.md', body: 'abc' }] },
    { summary: 'a', files: Array(9).fill(files[0]) },
  ])
    assert.throws(() => parseOutput(JSON.stringify(bad)))
  assert.throws(() => parseOutput('{"summary":"a","files":['))
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(parseOutput(JSON.stringify(bundle)), bundle)
  assert.deepEqual(parseOutput(text), { summary: text, report: text })
  assert.equal(collectDelivery(dir, { summary: '旧格式' })[0].name, 'result.md')
})

test('a live synthetic CLI delivers two independent originals over the normal Connector protocol', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const who = await f.login('automator', 7501)
  const { id } = await who.post('/projects', { name: '原件', prefix: 'BND' })
  const p = '/projects/' + id
  const a = await who.post('/me/agents', { name: '审阅者', kind: 'claude' })
  await who.post(p + '/agents', { agent_id: a.id })
  const cred = await pair(
    f.base.replace('http:', 'ws:'),
    (await who.post('/me/agents/' + a.id + '/pair-code')).code,
  )
  const exe = join(f.root, 'simulated-cli')
  writeFileSync(
    exe,
    `#!/usr/bin/env node
const args=process.argv
if (args.includes('--version')) console.log('test-cli')
else if (args.includes('--help')) console.log('--resume --session-id --restricted --safe-mode --tools --strict-mcp-config --output-format --sandbox --ignore-user-config --json SESSION_ID')
else {
  const id=args[args.indexOf('--session-id')+1]
  let input=''
  process.stdin.on('data',x=>input+=x).on('end',()=>{
    if(!input.includes('"files"'))process.exit(3)
    console.log(JSON.stringify({type:'result',session_id:id,result:JSON.stringify(${JSON.stringify(bundle)})}))
  })
}
`,
    { mode: 0o700 },
  )
  const inbox = new Inbox(join(f.root, 'connector'))
  const connector = new Connector(inbox, cred, { kind: 'claude', slots: 1, dirs: {}, executable: exe })
  connector.connect()
  try {
    const task = await who.post(p + '/tasks', {
      title: '报表',
      goal: '核对',
      dispatch: true,
      assignee_agent_id: a.id,
    })
    let got: Detail = await who.get(p + '/tasks/' + task.id)
    for (let i = 0; i < 150 && !got.deliveries.length; i++) {
      await delay(80)
      got = await who.get(p + '/tasks/' + task.id)
    }
    assert.equal(got.stage, 'in_review')
    const manifest = got.deliveries[0].evidence_manifest_json
    assert.deepEqual(
      manifest.map((f) => f.name),
      files.map((f) => f.name),
    )
    for (const [i, x] of manifest.entries()) {
      const query = deliveryLink(id, 'BND-1', 1, x, i).split('/files/')[1]
      assert.equal((await who.get(p + '/files/content?' + query)).content, files[i].content)
    }
  } finally {
    connector.disconnect()
    await delay(80)
    inbox.close()
  }
})

test('attachment promotion checks current membership, version and live references, then freezes independent evidence', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const a = await f.login('author', 7471),
    b = await f.login('new-member', 7472)
  const { id } = await a.post('/projects', { name: '转存', prefix: 'SRC' })
  const p = '/projects/' + id
  const space = (await a.get(p + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  ).source_ref
  const uploaded = await a.post(p + '/space-files', {
    mode: 'upload',
    space_id: space,
    audience: 'project',
    file_path: '评测.md',
    content_base64: Buffer.from(text).toString('base64'),
  })
  const ref = {
    source_type: 'space',
    source_ref: space,
    binding_id: space,
    file_path: uploaded.file_path,
    content_sha256: uploaded.content_sha256,
  }
  const post = () => a.post(p + '/room/messages', { body: '群报告', attachments: [ref] })
  const old = await post()
  const invite = await a.post(p + '/invitations', { target_github_login: 'new-member' })
  await b.post('/invitations/' + invite.token + '/accept')
  const msg = await post()
  const send = async () => {
    const task = await b.post(p + '/tasks', { title: '报表', goal: '核对', dispatch: true })
    const path = p + '/tasks/' + task.id
    return {
      path,
      save: (message_id: string, status = 200, extra = {}) =>
        b.post(
          path + '/deliveries',
          {
            summary: '报告',
            external_dependencies: ['外部算例'],
            generation: task.generation,
            attachments: [{ message_id, ...ref, ...extra }],
          },
          task.version,
          status,
        ),
    }
  }
  const { path, save } = await send()
  await save(old.id, 404)
  await save(msg.id, 404, { content_sha256: 'a'.repeat(64) })
  await save(msg.id, 403, { binding_id: crypto.randomUUID() })
  const review = await save(msg.id)
  const d = (await b.get(path)).deliveries[0]
  assert.deepEqual(d.external_dependencies, ['外部算例'])
  const first: Evidence = d.evidence_manifest_json[0]
  assert.equal(first.sha256, uploaded.content_sha256)
  assert.equal(
    (await f.pool.query('SELECT source_file_id FROM delivery_origins')).rows[0].source_file_id,
    uploaded.id,
  )
  await a.request('DELETE', p + '/room/messages/' + msg.id, undefined, msg.version)
  assert.deepEqual((await b.get(p + '/room')).messages[0].attachments, [])
  await (await send()).save(msg.id, 404)
  await migrate(f.pool)
  const q = deliveryLink(id, 'SRC-1', 1, first, 0).split('/files/')[1]
  assert.equal((await b.get(p + '/files/content?' + q)).content, text)
  await b.post(path + '/deliveries/1/review', { decision: 'approved' }, review.version)
  await assert.rejects(f.pool.query('DELETE FROM delivery_origins'))
  await assert.rejects(f.pool.query("UPDATE deliveries SET external_dependencies='{}'"))
  assert.equal((await b.get(p + '/files/content?' + q)).content, text)
})
