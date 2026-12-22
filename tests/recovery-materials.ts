import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { Pool } from 'pg'
import { WebSocket } from 'ws'
import type { Detail, Device, Gateway, Report, Source, TaskMaterialCatalog } from '@linker/contracts'
import { pair } from '../apps/connector/src/client.ts'
import { hash } from '../apps/server/src/db.ts'
import { fileQuery } from '../apps/web/src/file-links.ts'
import { fixture, type Session } from './harness.ts'
import { waitFor } from './ops-fixture.ts'
import { nativeRecovery } from './recovery-fixture.ts'
import { originals, runDocumentTask } from './task-documents.ts'

// Leave one guidance packet offered but unacknowledged, with other work
// waiting behind it. The socket never calls a provider or starts a process.
async function device(socket: WebSocket, device_token: string) {
  const packets: Gateway[] = []
  socket.on('message', (bytes) => packets.push(JSON.parse(bytes.toString())))
  const send = (msg: Device) => socket.send(JSON.stringify(msg))
  async function next<T extends Gateway['type']>(type: T) {
    const i = await waitFor(
      async () => packets.findIndex((p) => p.type === type),
      (i) => i >= 0,
    )
    return packets.splice(i, 1)[0] as Extract<Gateway, { type: T }>
  }
  await once(socket, 'open')
  const hello: Device = {
    type: 'hello',
    device_token,
    capabilities: {
      kind: 'codex',
      version: 'recovery',
      slots: 1,
      resume: true,
      reliable_receipts: true,
      answers: true,
      discussion_images: true,
      discussion_files: true,
      discussion_documents: true,
      task_materials: true,
      collaboration: true,
      live_guidance: true,
    },
  }
  send(hello)
  await next('reconcile')
  send({ type: 'reconcile', active: [] })
  await next('heartbeat')
  async function report(message: Report) {
    send(message)
    const ack = await next('ack')
    assert.equal(ack.message_id, message.message_id)
    assert(ack.accepted, JSON.stringify(ack))
  }
  async function start(type: 'dispatch' | 'answer_dispatch') {
    const { attempt_id, generation, auth_version } = await next(type)
    const receipt = { attempt_id, generation, auth_version }
    send({ type: 'received', ...receipt })
    send({ type: 'confirm_start', ...receipt, start_id: (await next('prepare_start')).start_id })
    assert.equal((await next('start')).attempt_id, attempt_id)
    const run = { attempt_id, generation, external_session_id: crypto.randomUUID() }
    await report({ type: 'progress', event: 'started', ...run, message_id: crypto.randomUUID() })
    return run
  }
  return { next, start, report, hello }
}

const f = await fixture()
let socket: WebSocket | undefined
let stop: (() => Promise<void>) | undefined
let copy: Pool | undefined
try {
  const { db, backup, verify } = nativeRecovery(f)
  const setup = await runDocumentTask(f)
  stop = setup.stop
  const { owner, peer, id, p, create, agent } = setup
  const task = await create()
  const detail = p + '/tasks/' + task.id
  const delivered: Detail = await waitFor(
    () => owner.get(detail),
    (d) => d.stage === 'in_review',
    20000,
  )
  const files = delivered.deliveries[0].evidence_manifest_json
  const formats = ['docx', 'xlsx', 'pptx', 'pdf', 'png']
  assert.deepEqual(
    files.filter((file) => file.generated).map((file) => file.name.split('.').at(-1)),
    formats,
  )
  await stop()
  stop = undefined

  const { id: agent_id } = await peer.post('/me/agents', { name: 'Check', kind: 'codex' })
  await peer.post(p + '/agents', { agent_id })
  const { code } = await peer.post('/me/agents/' + agent_id + '/pair-code')
  const credentials = await pair(f.base.replace('http:', 'ws:'), code)
  socket = new WebSocket(credentials.url + '/api/v1/connector')
  const reader = await device(socket, credentials.device_token)
  for (const action of ['allow', 'add']) {
    const { revision } = (await peer.get(p + '/room')).agents.find(
      (a: { id: string }) => a.id === agent_id,
    )
    await peer.post(p + '/room/agents/' + agent_id, { action, revision })
  }
  const membership_id = (await owner.get(p)).membership_id
  const memory = (body: string) => owner.post(p + '/memories', { membership_id, scope: 'private', body })
  const saved = await memory('kept-note')
  const removed = await memory('removed-note')
  const edited = await memory('edited-note')

  const dir = join(f.root, 'reference')
  await mkdir(dir)
  const file_path = 'external-only.txt'
  await writeFile(join(dir, file_path), 'external reference')
  f.fileSources[id] = { github: [], git: {}, server: { lab: dir } }
  await owner.request('PATCH', p, { server_dirs_json: ['lab'] })
  const sources: Source[] = (await owner.get(p + '/files')).sources
  const server = sources.find((s) => s.source_type === 'server_dir')!
  const space = sources.find((s) => s.scope === 'project')!
  const { size, ...ref } = await owner.get(p + '/files/reference?' + fileQuery({ ...server, file_path }))
  for (const message of ['keep', 'delete']) {
    await owner.post(detail + '/session/messages', { message, directory_refs: [ref] })
  }
  const event = ((await owner.get(detail)) as Detail).events
    .filter((e) => e.event_type === 'message')
    .at(-1)!

  const canvas = createCanvas(100, 80)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'red'
  ctx.fillRect(0, 0, 100, 80)
  ctx.fillStyle = 'blue'
  ctx.fillRect(25, 20, 50, 40)
  const bytes = Buffer.concat([canvas.toBuffer('image/png'), Buffer.from('outside-metadata')])
  const crop = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }
  const prepare = async (user: Session) => {
    const path = p + '/attachment-uploads'
    const { id } = await user.post(path, { name: 'unshared.png', base64: bytes.toString('base64') })
    await user.post(path + '/' + id + '/prepare', { crop })
    return { id, selection_only: true, crop }
  }
  const entry = await prepare(owner)
  const message = await owner.post(p + '/room/messages', {
    body: '@Check 复核',
    targets: [agent_id],
    mentions: [{ type: 'agent', id: agent_id, start: 0, end: 6 }],
    upload_ids: [entry],
    model_uploads: [entry.id],
    model_recipients: { [entry.id]: [agent_id] },
  })
  const answer = await reader.start('answer_dispatch')
  await reader.report({
    type: 'answered',
    ...answer,
    answer: '已复核',
    message_id: crypto.randomUUID(),
    files: originals(82).filter((x) => !('content' in x)),
  })
  const outputs = (
    await f.pool.query(
      'SELECT id,name,content_sha256,bytes FROM discussion_files WHERE answer_run_id=$1 ORDER BY ordinal',
      [answer.attempt_id],
    )
  ).rows
  assert.deepEqual(
    outputs.map((x) => x.name.split('.').at(-1)),
    formats,
  )
  const catalog: TaskMaterialCatalog = await owner.get(p + '/task-materials/chat/' + message.id)
  assert.equal(catalog.items[0].detached, true)
  const work = await owner.post(
    p + '/room/messages/' + message.id + '/to-task',
    {
      title: '审阅选区',
      goal: '核对颜色',
      assignee_agent_id: agent_id,
      dispatch: true,
      task_materials: {
        agent_id,
        version: catalog.version,
        keys: [catalog.items[0].key],
        recipient_binding: catalog.recipients.find((x) => x.agent_id === agent_id)!.recipient_binding,
      },
    },
    message.version,
  )
  const run = await reader.start('dispatch')
  const turn_key = crypto.randomUUID()
  await reader.report({
    type: 'progress',
    ...run,
    event: 'steer_ready',
    turn_key,
    message_id: crypto.randomUUID(),
  })
  const path = p + '/tasks/' + work.id
  const guidance = await owner.post(
    path + '/guide',
    {
      goal: 'pending-instruction',
      attempt_id: run.attempt_id,
      generation: run.generation,
      turn_key,
    },
    (await owner.get(path)).version,
  )
  assert.equal((await reader.next('steer')).guidance_id, guidance.id)

  const collaboration = await owner.post(p + '/collaborations', {
    title: '核对交付',
    goal: '分别核查',
    lead_agent_id: agent_id,
    agent_ids: [agent.id],
    max_tasks: 1,
  })
  const privateEntry = await prepare(peer)
  const privateMessage = await peer.post(p + '/private-threads', {
    agent_id,
    membership_id: (await peer.get(p)).membership_id,
    body: 'delete-private',
    upload_ids: [privateEntry],
    model_uploads: [privateEntry.id],
    model_recipients: { [privateEntry.id]: [agent_id] },
  })
  const source = await owner.post(p + '/space-files', {
    mode: 'upload',
    audience: 'project',
    space_id: space.source_ref,
    file_path: 'pinned.png',
    content_base64: canvas.toBuffer('image/png').toString('base64'),
  })
  const anchor = { type: 'image', rect: crop }
  await owner.post(p + '/comments', {
    source_type: 'space',
    source_ref: space.source_ref,
    binding_id: space.binding_id,
    file_path: source.file_path,
    content_sha256: source.content_sha256,
    body: '@Check 复核',
    mentions_json: [{ type: 'agent', id: agent_id }],
    ask: [{ id: agent_id, start: 0, end: 6 }],
    anchor_json: anchor,
    share_selection: { anchor, recipients: [agent_id] },
  })
  await prepare(owner)
  const disposable = await owner.post(p + '/room/messages', {
    body: 'withdraw',
    upload_ids: [await prepare(owner)],
  })
  const fileFor = async (msg: string) =>
    (
      await f.pool.query(
        'SELECT id,content_sha256,bytes,space_file_id FROM discussion_files WHERE chat_id=$1 AND selection_only',
        [msg],
      )
    ).rows[0]
  const withdrawn = await fileFor(disposable.id)
  const retained = await fileFor(message.id)
  const privateFile = await fileFor(privateMessage.id)
  assert(privateFile.space_file_id && !privateFile.bytes)
  assert.equal(
    (await f.pool.query('SELECT FROM discussion_selections WHERE payload IS NOT NULL')).rowCount,
    1,
  )
  const folder = await backup()
  const report = await verify(true, '--backup', folder)
  assert.equal(report.state, 'restore_verified')
  for (const [table, n] of Object.entries({
    task_material_grants: 1,
    task_collaborations: 1,
    run_guidance: 1,
    directory_references: 2,
    memories: 3,
    discussion_file_runs: 2,
    discussion_selections: 1,
    discussion_preparations: 2,
  }))
    assert.equal(report.counts[table], n, table)
  assert.equal(report.originals.length, files.length)
  assert(
    report.external.some(
      (s: { kind: string; source: string }) => s.kind === 'server_dir' && s.source === 'lab',
    ),
  )

  socket.terminate()
  await owner.post(path + '/materials', { revoke: true }, (await owner.get(path)).version)
  assert.equal((await owner.get(path + '/materials')).grant.active, false)
  await peer.request(
    'DELETE',
    p + '/private-threads/' + privateMessage.thread_id + '/messages/' + privateMessage.id,
    undefined,
    privateMessage.version,
  )
  await owner.request('DELETE', p + '/attachments/' + withdrawn.id)
  await owner.request('DELETE', p + '/memories/' + removed.id, undefined, 1)
  await owner.request('PATCH', p + '/memories/' + edited.id, { body: 'changed-later' }, 1)
  await owner.request('DELETE', detail + '/session/messages/' + event.id, undefined, 1)
  await owner.request('PATCH', p, { server_dirs_json: [] })
  const changes = join(f.root, 'changes.json')
  const destination = join(f.root, 'restored')
  await verify(true, '--changes', folder, changes)
  const boundary = await readFile(changes, 'utf8')
  assert.doesNotMatch(
    boundary + JSON.stringify(report),
    /outside-metadata|unshared.png|kept-note|removed-note|edited-note|changed-later|delete-private|pending-instruction|external-only.txt/,
  )
  const restored = await verify(true, '--restore', folder, changes, destination)
  assert.equal(restored.state, 'isolated_restore')
  assert.equal(restored.policy.recovery, true)
  assert.equal(restored.policy.pending_stops, 1)
  assert.equal(restored.restored_counts.discussion_preparations, 0)
  copy = new Pool({ ...db, password: db.password, database: restored.database })
  const rows = async (sql: string, values: unknown[] = []) => (await copy!.query(sql, values)).rows
  assert.deepEqual(await rows('SELECT id FROM memories'), [{ id: saved.id }])
  assert.deepEqual(await rows('SELECT content_sha256,size::int FROM directory_references'), [
    { content_sha256: ref.content_sha256, size },
  ])
  assert.deepEqual(await rows('SELECT FROM file_source_bindings WHERE retired_at IS NULL'), [])
  assert.deepEqual(await rows('SELECT FROM task_material_grants WHERE revoked_at IS NULL'), [])
  assert.deepEqual(await rows('SELECT FROM discussion_selections WHERE payload IS NOT NULL'), [])
  assert.deepEqual(
    await rows(
      'SELECT FROM discussion_files WHERE ordinal IS NULL AND (withdrawn_at IS NULL OR bytes IS NOT NULL)',
    ),
    [],
  )
  assert.deepEqual(
    await rows(
      'SELECT FROM discussion_files WHERE id=ANY($1) AND (withdrawn_at IS NULL OR bytes IS NOT NULL)',
      [[privateFile.id, withdrawn.id]],
    ),
    [],
  )
  assert.deepEqual(
    await rows('SELECT size FROM space_files WHERE id=$1 AND withdrawn_at IS NOT NULL', [
      privateFile.space_file_id,
    ]),
    [{ size: 0 }],
  )
  assert.deepEqual(
    await rows('SELECT FROM chat_messages WHERE id=$1 AND (deleted_at IS NULL OR body IS NOT NULL)', [
      privateMessage.id,
    ]),
    [],
  )
  const images = await rows(
    'SELECT id,content_sha256,bytes FROM discussion_files WHERE selection_only AND withdrawn_at IS NULL',
  )
  assert.equal(images.length, 1)
  const [image] = images
  assert.equal(image.id, retained.id)
  assert.deepEqual(image.bytes, retained.bytes)
  assert(!image.bytes.includes('outside-metadata'))
  assert.equal(hash(image.bytes), retained.content_sha256)
  const decoded = await loadImage(image.bytes)
  assert.deepEqual([decoded.width, decoded.height], [50, 40])
  assert.deepEqual(
    await rows(
      'SELECT id,name,content_sha256,bytes FROM discussion_files WHERE answer_run_id=$1 ORDER BY ordinal',
      [answer.attempt_id],
    ),
    outputs,
  )
  assert.deepEqual(
    await rows('SELECT evidence_manifest_json FROM deliveries WHERE task_id=$1', [task.id]),
    [{ evidence_manifest_json: files }],
  )
  for (const file of files) {
    const original = await readFile(join(destination, 'evidence', file.sha256))
    assert.equal(original.length, file.size)
    assert.equal(hash(original), file.sha256)
  }
  assert.deepEqual(await rows('SELECT state FROM run_guidance WHERE id=$1', [guidance.id]), [
    { state: 'unconfirmed' },
  ])
  assert.deepEqual(
    await rows('SELECT status,stop_confirmed_at FROM attempts WHERE id=$1', [run.attempt_id]),
    [{ status: 'stopping', stop_confirmed_at: null }],
  )
  assert.deepEqual(
    await rows("SELECT status,stop_proof_json->>'signal' signal FROM attempts WHERE task_id=$1", [
      collaboration.id,
    ]),
    [{ status: 'stopped', signal: 'never_offered' }],
  )
  assert.deepEqual(
    await rows(
      "SELECT FROM attempts WHERE status IN ('queued','running') OR lease_expires_at IS NOT NULL OR turn_key IS NOT NULL OR awaiting_release",
    ),
    [],
  )
  assert.deepEqual(
    await rows(
      "SELECT FROM answer_runs WHERE status IN ('queued','running') OR question<>'' OR context<>'' OR turn_key IS NOT NULL OR lease_expires_at IS NOT NULL",
    ),
    [],
  )
  assert.deepEqual(await rows('SELECT FROM project_agents WHERE enabled'), [])
  assert.deepEqual(
    await rows('SELECT FROM agents WHERE accepting_tasks OR device_token_hash IS NOT NULL'),
    [],
  )
  await f.restart(true, copy, join(destination, 'evidence'))
  socket = new WebSocket(credentials.url + '/api/v1/connector')
  await once(socket, 'open')
  const first = once(socket, 'message', { signal: AbortSignal.timeout(5000) })
  socket.send(JSON.stringify(reader.hello))
  assert.deepEqual(JSON.parse((await first)[0].toString()), { type: 'error', code: 'unauthorized' })
  await owner.get(p, 401)
  const reviewer = await f.login('reviewer', 83711)
  assert.equal((await reviewer.get(detail)).deliveries.length, 1)
  assert.equal((await reviewer.get(path + '/materials')).grant.active, false)
  await reviewer.get(p + '/attachments/' + withdrawn.id + '/preview', 404)
  assert.equal((await reviewer.get(p + '/attachments/' + retained.id + '/preview')).format, 'image')
  await reviewer.post(
    p + '/tasks',
    { title: '检查', goal: '不派发', assignee_agent_id: agent_id, dispatch: true },
    undefined,
    503,
  )
  assert.equal((await f.pool.query('SELECT recovery FROM service_settings')).rows[0].recovery, false)
  // Corrupt only the disposable source after the restored copy is running.
  // A fresh batch still passes pg_restore and SHA256SUMS. Its application
  // records must independently fail the source, turn and directory checks.
  await f.pool.query(`
    UPDATE task_material_grants SET message_id=gen_random_uuid();
    UPDATE run_guidance SET state='pending',turn_key=gen_random_uuid();
    UPDATE directory_references SET binding_id=gen_random_uuid();
  `)
  const invalid = await verify(false, '--backup', await backup())
  assert.equal(invalid.state, 'incomplete')
  assert.deepEqual(invalid.issues.map((i: { kind: string }) => i.kind).sort(), [
    'brokenDirectoryReferences',
    'brokenGuidance',
    'brokenTaskMaterials',
  ])
  console.log(
    'Isolated restore verified five generated discussion and task formats, selection-only PNG, private withdrawal, consent, guidance, collaboration, memories and directory revocation, with no replay',
  )
} finally {
  socket?.terminate()
  if (stop) await stop()
  if (copy && copy !== f.context.pool) await copy.end()
  await f.close()
}
