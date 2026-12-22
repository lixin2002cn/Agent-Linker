import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { FileIndex, FilePreview, HistoryGraph } from '@linker/contracts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { materials } from './files.ts'
import { fixture, type Fixture, type Session } from './harness.ts'

let f: Fixture, owner: Session, peer: Session
const folder = '评测 结果'
const filename = '模板 A+B #1.md'
const file_path = folder + '/' + filename
const hash = (content: string) => createHash('sha256').update(content).digest('hex')
const query = (ref: Record<string, string>) => '?' + new URLSearchParams(ref)

before(async () => {
  f = await fixture()
  owner = await f.login('alice', 1)
  peer = await f.login('bob', 2)
})
after(async () => f?.close())

async function project(prefix: string) {
  const { id } = await owner.post('/projects', { prefix, name: '双端文件复核' })
  const path = '/projects/' + id
  const invite = await owner.post(path + '/invitations', { target_github_login: 'bob' })
  await peer.post('/invitations/' + invite.token + '/accept')
  const configure = async (settings: object) => owner.request('PATCH', path, settings, (await owner.get(path)).settings_version)
  return { id, path, configure }
}

async function verifyFile(path: string, ref: Record<string, string>, expected?: string) {
  const preview: FilePreview = await peer.get(path + '/files/content' + query(ref))
  assert.equal(preview.file_path, ref.file_path)
  if (ref.commit_sha) assert.equal(preview.commit_sha, ref.commit_sha)
  assert(preview.content)
  if (expected !== undefined) assert.equal(preview.content, expected)
  const sha256 = hash(preview.content)
  assert.equal(preview.content_sha256, sha256)
  const download = path + '/files/download' + query({ ...ref, sha256 })
  const response = await fetch(f.api + download, { headers: { cookie: peer.cookie } })
  assert.equal(response.status, 200)
  const name = encodeURIComponent(basename(ref.file_path))
  assert.equal(response.headers.get('content-disposition'), "attachment; filename*=UTF-8''" + name)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.deepEqual(bytes, Buffer.from(preview.content))
  assert.equal(bytes.length, preview.size)
  return { sha256, bytes: bytes.length }
}

test('one Chinese path with spaces, + and # keeps separate downloads and discussions per commit', async () => {
  const { id, path, configure } = await project('VERS')
  const repo = materials(f, id)
  mkdirSync(join(repo.gitDir, folder))
  const revisions = ['旧版 0.83', '新版 0.91'].map((content) => {
    repo.write(file_path, content)
    return { content, commit_sha: repo.commit(content) }
  })
  const gitRoot = join(f.root, '项目 仓库')
  renameSync(repo.gitDir, gitRoot)
  f.fileSources[id].git.lab = gitRoot
  await configure({ git_source: 'lab', allow_file_download: true })
  const ref = { source_type: 'github', source_ref: 'lab', file_path }
  const graph: HistoryGraph = await peer.get(path + '/git/graph' + query({ file_path }))
  const [old, current] = revisions
  assert.deepEqual(
    graph.commits.map((r) => r.sha),
    [current.commit_sha, old.commit_sha],
  )
  for (const { content, commit_sha } of revisions) {
    await owner.post(path + '/comments', {
      ...ref,
      commit_sha,
      content_sha256: hash(content),
      body: '复核 ' + content,
      anchor_json: { type: 'text', quote: content },
    })
  }
  for (const { content, commit_sha } of revisions) {
    const at = { ...ref, commit_sha }
    const tree = await peer.get(path + '/files' + query({ ...at, file_path: folder }))
    assert.deepEqual(tree.entries, [{ name: filename, kind: 'file' }])
    await verifyFile(path, at, content)
    const comments = await peer.get(path + '/comments' + query(at))
    assert.equal(comments.length, 1)
    assert.equal(comments[0].body, '复核 ' + content)
    assert.equal(comments[0].anchor_json.quote, content)
    assert.equal(comments[0].commit_sha, commit_sha)
  }
  await peer.get(path + '/files/download' + query({ ...ref, sha256: hash(old.content) }), 409)
})

test('server and paired Codex shares resolve identical paths separately and go offline independently', async () => {
  const { id, path, configure } = await project('PAIR')
  const server = join(f.root, '服务器 资料')
  const work = join(f.root, '本机 私有')
  const share = '允许 共享'
  const shared = join(work, share)
  for (const dir of [server, shared]) mkdirSync(join(dir, folder), { recursive: true })
  writeFileSync(join(server, file_path), '项目原件')
  writeFileSync(join(shared, file_path), '本机原件')
  writeFileSync(join(work, filename), '工作目录未授权')
  f.fileSources[id] = { git: {}, github: [], server: { 资料: server } }
  await configure({ server_dirs_json: ['资料'], allow_file_download: true })
  const serverRef = { source_type: 'server_dir', source_ref: '资料', file_path }
  const agent = await owner.post('/me/agents', { name: '设备', kind: 'codex' })
  const { code } = await owner.post('/me/agents/' + agent.id + '/pair-code')
  const credentials = await pair(f.base.replace('http:', 'ws:'), code)
  await owner.post(path + '/agents', {
    agent_id: agent.id,
    work_dir_alias: 'privateBase',
    shared_dirs_json: [{ alias: '公开', key: 'privateShare', allow_download: true }],
  })
  async function source(online: boolean) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const index: FileIndex = await peer.get(path + '/files')
      assert.doesNotMatch(JSON.stringify(index), /privateBase|privateShare|本机 私有|允许 共享/)
      const device = index.sources.find((s) => s.agent_id === agent.id)
      if (device?.online === online) {
        if (!online) return device.source_ref
        // The agent appears online just before the Connector finishes reconciling.
        const dir = { source_type: 'agent_dir', source_ref: device.source_ref, file_path: folder }
        const result = await fetch(f.api + path + '/files' + query(dir), {
          headers: { cookie: peer.cookie },
        })
        const tree = await result.json()
        if (result.status !== 503) {
          assert.equal(result.status, 200)
          assert.deepEqual(tree.entries, [{ name: filename, kind: 'file' }])
          return device.source_ref
        }
      }
      await delay(50)
    }
    assert.fail('Timed out waiting for Connector status')
  }
  const deviceRef = { source_type: 'agent_dir', source_ref: await source(false), file_path }
  const inbox = new Inbox(join(f.root, 'device-inbox'))
  const client = new Connector(inbox, credentials, {
    kind: 'codex',
    slots: 1,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs: { privateBase: work, privateShare: share },
  })
  try {
    client.connect()
    assert.equal(await source(true), deviceRef.source_ref)
    await verifyFile(path, serverRef, '项目原件')
    await verifyFile(path, deviceRef, '本机原件')
    for (const file_path of [filename, '../' + filename]) {
      await peer.get(path + '/files/download' + query({ ...deviceRef, file_path }), 403)
    }
  } finally {
    client.disconnect()
    inbox.close()
  }
  assert.equal(await source(false), deviceRef.source_ref)
  await peer.get(path + '/files/download' + query(deviceRef), 503)
  await verifyFile(path, serverRef, '项目原件')
})

// Keep the normal test suite offline. Opt in with LINKER_LIVE_GITHUB=1.
if (process.env.LINKER_LIVE_GITHUB === '1')
  test('a real public GitHub mirror serves a member through the project download policy', async () => {
    const { id, path, configure } = await project('LIVE')
    const repo = 'octocat/Hello-World'
    f.fileSources[id] = { git: {}, github: [repo], server: {} }
    await configure({ repo_full_name: repo, allow_file_download: false })
    const graph: HistoryGraph = await peer.get(path + '/git/graph?refresh=1')
    assert(graph.head && graph.branches.some((b) => b.sha === graph.head))
    const ref = { source_type: 'github', source_ref: repo, commit_sha: graph.head, file_path: 'README' }
    const download = path + '/files/download' + query(ref)
    await peer.get(download, 403)
    await configure({ allow_file_download: true })
    const verified = await verifyFile(path, ref)
    console.log('Public GitHub mirror via project download', { repo, head: graph.head, ...verified })
    await configure({ repo_full_name: null })
    await peer.get(download, 403)
  })
