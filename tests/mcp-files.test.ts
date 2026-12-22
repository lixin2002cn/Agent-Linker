import { grantChange } from './grants.ts'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { textLimit } from '@linker/contracts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { fileTools } from '../apps/server/src/mcp-files.ts'
import { fixture, type Session, type Fixture } from './harness.ts'
import { materials } from './files.ts'
import { mcpClient } from './mcp-client.ts'

type Name = keyof typeof fileTools
let f: Fixture,
  owner: Session,
  peer: Session,
  project_id: string,
  p: string,
  other: string,
  agent: string,
  repo: ReturnType<typeof materials>,
  client: Awaited<ReturnType<typeof mcpClient>>
const shared = { source_type: 'server_dir', source_ref: '资料' }
const git = { source_type: 'github', source_ref: 'lab' }

async function run<T extends Name>(
  name: T,
  args: Record<string, unknown> = {},
): Promise<z.infer<(typeof fileTools)[T]['output']>> {
  const out = await client.callTool({ name, arguments: { project_id, ...args } })
  assert(!out.isError, JSON.stringify(out))
  assert(out.structuredContent)
  assert(!JSON.stringify(out).includes(f.root))
  return fileTools[name].output.parse(out.structuredContent) as z.infer<(typeof fileTools)[T]['output']>
}
async function denied(name: Name, args: Record<string, unknown>, status: number) {
  const out = await client.callTool({ name, arguments: { project_id, ...args } })
  assert(out.isError, JSON.stringify(out))
  assert(!out.structuredContent)
  assert(JSON.stringify(out.content).includes(String(status)), JSON.stringify(out))
}

before(async () => {
  f = await fixture()
  owner = await f.login('researcher', 8101)
  peer = await f.login('reviewer', 8102)
  project_id = (await owner.post('/projects', { name: '语言评测', prefix: 'LANG' })).id
  other = (await owner.post('/projects', { name: '其他研究', prefix: 'OTH' })).id
  p = '/projects/' + project_id
  const invitation = await owner.post(p + '/invitations', { target_github_login: peer.me.github_login })
  await peer.post('/invitations/' + invitation.token + '/accept')
  agent = (await owner.post('/me/agents', { name: '接入测试', kind: 'codex', mode: 'connector' })).id
  await owner.post(p + '/agents', { agent_id: agent, work_dir_alias: 'privateWorkspace' })
  const { token } = await owner.post('/me/agents/' + agent + '/mcp-token', { access: 'read' })
  client = await mcpClient(f.base, token)
  repo = materials(f, project_id)
  await owner.request('PATCH', p, { git_source: 'lab', server_dirs_json: ['资料'] }, (await owner.get(p)).settings_version)
})
after(async () => {
  await client?.close()
  await f?.close()
})

test('MCP source discovery, bounded text, path search and refusal to read original binaries or unshared files', async () => {
  const names = (await client.listTools()).tools.map((t) => t.name)
  for (const key of Object.keys(fileTools)) assert(names.includes(key))
  const inventory = await run('list_files')
  assert.deepEqual(
    inventory.sources?.map((s) => s.source_ref),
    ['lab', '资料'],
  )
  assert(!JSON.stringify(inventory).includes('privateWorkspace'))
  assert(!inventory.sources?.some((s) => s.allow_download))
  await denied('list_files', { project_id: other }, 404)
  const dir = join(repo.server, '评测')
  mkdirSync(dir)
  const file_path = '评测/抽样.md'
  const ref = { ...shared, file_path }
  writeFileSync(join(repo.server, file_path), '分组🐼采样结果')
  writeFileSync(join(repo.server, 'binary.bin'), Buffer.from([0, 1, 2]))
  writeFileSync(join(repo.server, 'private.pem'), 'not visible')
  writeFileSync(join(repo.server, 'big.txt'), Buffer.alloc(textLimit + 10, 65))
  symlinkSync(join(f.root, 'not-authorized'), join(repo.server, 'link'))
  const listing = await run('list_files', { ...shared, limit: 1 })
  assert.equal(listing.next_offset, 1)
  assert.equal(listing.total, 3)
  const found = await run('search_files', { ...shared, query: '.MD' })
  assert.equal(found.entries?.[0].file_path, file_path)
  assert.equal(found.incomplete, false)
  const first = await run('read_file', { ...ref, max_chars: 3 })
  assert.equal(first.content, '分组🐼')
  const next = await run('read_file', {
    ...ref,
    offset: first.next_offset,
    sha256: first.content_sha256,
  })
  assert.equal(next.content, '采样结果')
  assert.equal(next.next_offset, null)
  writeFileSync(join(repo.server, file_path), 'changed')
  await denied('read_file', { ...ref, sha256: first.content_sha256 }, 409)
  for (const file_path of ['../.env', '/tmp/a', 'x/../b', 'link', 'private.pem'])
    await denied('read_file', { ...shared, file_path }, 403)
  for (const file_path of ['binary.bin', 'big.txt']) {
    const out = await run('read_file', { ...shared, file_path })
    assert(out.unavailable)
    assert(!out.content)
  }
  await denied('read_file', { ...ref, download: true }, 422)
  for (let i = 0; i < 24; i++) {
    const folder = join(repo.server, 'batch', String(i).padStart(2, '0'))
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'eval.csv'), 'a,b')
  }
  const batch = await run('search_files', { ...shared, file_path: 'batch', query: 'eval.csv', limit: 2 })
  assert.equal(batch.incomplete, true)
  assert.equal(batch.total, 23)
  assert.equal(batch.next_offset, 2)
  const last = await run('search_files', { ...shared, file_path: 'batch/23', query: 'eval.csv' })
  assert.equal(last.incomplete, false)
  assert.equal(last.entries?.[0].file_path, 'batch/23/eval.csv')
  await owner.request('PATCH', p, { server_dirs_json: [] })
  await denied('read_file', ref, 403)
  await denied('search_files', { ...shared, query: '.md' }, 403)
})

test('MCP follows Git snapshots, inspects a merge, compares a single file and hides symbolic links and secrets', async () => {
  const { added, removed, merged, token } = repo.branch()
  const result = await run('list_commits', { limit: 2 })
  assert.equal(result.next_page, 2)
  assert.equal(result.head, merged)
  assert.equal(result.commits[0].parents.length, 2)
  const matching = await run('search_files', { ...git, query: 'blind', commit_sha: added })
  assert.equal(matching.entries?.[0].file_path, 'blind.txt')
  assert.equal(matching.commit_sha, added)
  const ref = { file_path: 'blind.txt', commit_sha: added }
  assert.equal((await run('get_file_at_commit', ref)).content, token)
  await denied('get_file_at_commit', { ...ref, commit_sha: removed }, 404)
  await denied('get_file_at_commit', { ...ref, commit_sha: 'HEAD' }, 422)
  const changes = await run('compare_commits', {
    base_sha: repo.initial,
    head_sha: merged,
    file_path: 'notes/计划.md',
  })
  assert.deepEqual(changes.changes, [{ file_path: 'notes/计划.md', status: 'modified' }])
  assert(changes.patch?.includes('-复核评测集') && changes.patch.includes('+校验模板版本'))
  const deletion = { base_sha: added, head_sha: removed }
  const del = await run('compare_commits', deletion)
  assert.deepEqual(del.changes, [{ file_path: 'blind.txt', status: 'deleted' }])
  assert(
    (await run('compare_commits', { ...deletion, file_path: 'blind.txt' })).patch?.includes('-' + token),
  )
  await denied('compare_commits', { ...deletion, head_sha: 'f'.repeat(40) }, 404)
  const secret = crypto.randomUUID()
  repo.write('.env', secret)
  symlinkSync(secret, join(repo.gitDir, 'link'))
  const head_sha = repo.commit('检查过滤')
  const pair = { base_sha: merged, head_sha }
  assert.deepEqual((await run('compare_commits', pair)).changes, [])
  assert(!(await run('compare_commits', { ...pair, file_path: 'link' })).patch)
  await denied('compare_commits', { ...pair, file_path: '.env' }, 403)
  await denied('read_file', { ...git, file_path: '.env' }, 403)
  await denied('list_commits', { source_ref: 'not-bound' }, 404)
  repo.write('same', 'initial text')
  const single = repo.commit('文件')
  repo.git('rm', '--quiet', 'same')
  mkdirSync(join(repo.gitDir, 'same'))
  repo.write('same/.env', secret)
  const subtree = repo.commit('同名目录')
  await denied('compare_commits', { base_sha: single, head_sha: subtree, file_path: 'same' }, 403)
  await denied('compare_commits', { base_sha: subtree, head_sha: single, file_path: 'same' }, 403)
  await owner.request('PATCH', p, { git_source: null }, (await owner.get(p)).settings_version)
  await denied('list_commits', {}, 404)
  await denied('compare_commits', pair, 404)
})

test('MCP reads an immutable delivery by task, round and file ordinal without exposing storage paths', async () => {
  const t = await owner.post(p + '/tasks', { title: '样本对照', goal: '抽样', dispatch: true })
  const body = { task_id: t.id }
  const path = p + '/tasks/' + t.id
  const deliver = (v: number, text: string) =>
    owner.post(
      path + '/deliveries',
      {
        generation: 1,
        summary: text,
        files: [{ name: '样本.md', content_base64: Buffer.from(text).toString('base64') }],
      },
      v,
    )
  const first = await deliver(t.version, '初始数据')
  const rejected = await owner.post(
    path + '/deliveries/1/review',
    { decision: 'rejected', comment: '重新抽取' },
    first.version,
  )
  await deliver(rejected.version, '最终数据')
  const latest = await run('read_delivery', body)
  assert.equal(latest.round, 2)
  assert(!latest.file)
  assert(!JSON.stringify(latest).includes('attempt/'))
  const initial = await run('read_delivery', { ...body, round: 1, file_index: 1 })
  assert.equal(initial.review_comment, '重新抽取')
  assert.equal(initial.file?.content, '初始数据')
  const item = await run('read_file', {
    source_type: 'delivery',
    source_ref: 'deliveries',
    file_path: latest.files[0].file_path,
  })
  assert.equal(item.content, '最终数据')
  await denied('read_delivery', { ...body, round: 3 }, 404)
  await denied('read_delivery', { ...body, file_index: 2 }, 404)
  await owner.post('/projects/' + other + '/agents', { agent_id: agent })
  await denied('read_delivery', { ...body, project_id: other }, 404)
})

test('MCP reads a second user’s live Connector share and loses access on grant withdrawal', async () => {
  const a = await peer.post('/me/agents', { name: '第二台电脑', kind: 'codex' })
  const { code } = await peer.post('/me/agents/' + a.id + '/pair-code')
  const credentials = await pair(f.base.replace('http:', 'ws:'), code)
  const root = join(f.root, 'review')
  mkdirSync(join(root, 'shared'), { recursive: true })
  writeFileSync(join(root, 'private.txt'), 'private')
  writeFileSync(join(root, 'shared', 'report.md'), '分享的评测报告')
  const grant = (yes: boolean) =>
    grantChange(peer, p, {
      agent_id: a.id,
      work_dir_alias: 'privateBase',
      shared_dirs_json: yes ? [{ key: 'privateShare', alias: 'reports', allow_download: false }] : [],
    })
  await grant(true)
  const source = async () => (await run('list_files')).sources!.find((s) => s.agent_id === a.id)!
  const dev = await source()
  assert(!JSON.stringify(dev).includes('private'))
  const ref = { source_type: 'agent_dir', source_ref: dev.source_ref, file_path: 'report.md' }
  await denied('read_file', ref, 503)
  const inbox = new Inbox(join(f.root, 'connector'))
  const connector = new Connector(inbox, credentials, {
    kind: 'codex',
    slots: 1,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs: { privateBase: root, privateShare: 'shared' },
  })
  connector.connect()
  try {
    for (let i = 0; i < 70 && !(await source()).online; i++) await delay(100)
    assert((await source()).online)
    assert.equal((await run('read_file', ref)).content, '分享的评测报告')
    await denied('read_file', { ...ref, file_path: '../private.txt' }, 403)
    await grant(false)
    await denied('read_file', ref, 403)
    await grant(true)
    assert.notEqual((await source()).source_ref, ref.source_ref)
    await denied('read_file', ref, 403)
    await grantChange(owner, p, { agent_id: agent }, true)
    await denied('list_files', {}, 404)
  } finally {
    connector.disconnect()
    inbox.close()
  }
})
