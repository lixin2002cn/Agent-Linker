import { after, before, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createCanvas, loadImage, PDFDocument } from '@napi-rs/canvas'
import type {
  Device,
  Gateway,
  TaskMaterialCatalog,
  TaskMaterialOrigin,
  TaskMaterialConsent,
} from '@linker/contracts'
import { pair } from '../apps/connector/src/client.ts'
import { materialDevice } from './task-material-device.ts'
import { fixture, type Fixture, type Session } from './harness.ts'
import { workbook } from './office-fixture.ts'
import { hash } from '../apps/server/src/db.ts'

let f: Fixture, owner: Session, peer: Session
before(async () => {
  f = await fixture()
  owner = await f.login('author', 67479)
  peer = await f.login('modeler', 67480)
})
after(async () => f?.close())
async function setup(prefix: string) {
  const { id } = await owner.post('/projects', { prefix, name: '授权与版本' })
  const p = '/projects/' + id
  const { token } = await owner.post(p + '/invitations', { target_github_login: 'modeler' })
  await peer.post('/invitations/' + token + '/accept')
  const upload = async (name: string, data: string | Buffer) =>
    (await owner.post(p + '/attachment-uploads', { name, base64: Buffer.from(data).toString('base64') }))
      .id as string
  const space = (await owner.get(p + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const file = async (file_path: string, bytes: Buffer) => {
    const { id } = await owner.post(p + '/space-files', {
      space_id: space.source_ref,
      file_path,
      audience: 'project',
      mode: 'upload',
      content_base64: bytes.toString('base64'),
    })
    return {
      file_id: id,
      source_type: 'space',
      source_ref: space.source_ref,
      binding_id: space.binding_id,
      file_path,
      content_sha256: hash(bytes),
    }
  }
  const choices = async (origin: TaskMaterialOrigin, id: string): Promise<TaskMaterialCatalog> =>
    owner.get(p + '/task-materials/' + origin + '/' + id)
  const send = (ids: string[]) =>
    owner.post(p + '/room/messages', { body: 'UNSENT-CHAT', upload_ids: ids })
  const task = (origin: TaskMaterialOrigin, id: string) =>
    p + (origin === 'chat' ? '/room/messages/' : '/comments/') + id + '/to-task'
  return { p, id, file, upload, choices, send, task }
}
const consent = (
  catalog: TaskMaterialCatalog,
  agent_id: string,
  ...items: number[]
): TaskMaterialConsent => {
  const recipient = catalog.recipients.find((x) => x.agent_id === agent_id)
  assert(recipient, JSON.stringify(catalog))
  return {
    agent_id,
    recipient_binding: recipient.recipient_binding,
    version: catalog.version,
    keys: items.map((i) => catalog.items[i].key),
  }
}
const input = (agent: string, task_materials?: TaskMaterialConsent, dispatch = true) => ({
  title: '核对',
  goal: '项目公开目标',
  assignee_agent_id: agent,
  task_materials,
  dispatch,
})
async function prepareAgent(p: string, name: string, kind = 'codex') {
  const { id } = await peer.post('/me/agents', { name, kind })
  await peer.post(p + '/agents', { agent_id: id })
  const { code } = await peer.post('/me/agents/' + id + '/pair-code')
  const cred = await pair(f.base.replace('http:', 'ws:'), code)
  async function joinRoom() {
    for (const action of ['allow', 'add']) {
      const { revision } = (await peer.get(p + '/room')).agents.find((a: { id: string }) => a.id === id)
      await peer.post(p + '/room/agents/' + id, { action, revision })
    }
  }
  return { id, cred, joinRoom }
}
async function device(t: TestContext, p: string, name: string) {
  const { id, cred, joinRoom } = await prepareAgent(p, name)
  const socket = new WebSocket(cred.url + '/api/v1/connector')
  t.after(() => socket.terminate())
  const packets: Gateway[] = []
  socket.on('message', (b) => packets.push(JSON.parse(b.toString())))
  await once(socket, 'open')
  const send = (msg: Device) => socket.send(JSON.stringify(msg))
  async function next<K extends Gateway['type']>(type: K) {
    for (let i = 0; i < 350; i++) {
      const idx = packets.findIndex((m) => m.type === type)
      if (idx >= 0) return packets.splice(idx, 1)[0] as Extract<Gateway, { type: K }>
      await delay(20)
    }
    assert.fail('Expected ' + type + ' received ' + JSON.stringify(packets))
  }
  send({
    type: 'hello',
    device_token: cred.device_token,
    capabilities: {
      kind: 'codex',
      version: 'grant-test',
      resume: true,
      slots: 1,
      reliable_receipts: true,
      answers: true,
      discussion_files: true,
      discussion_images: true,
      task_materials: true,
    },
  })
  await next('reconcile')
  send({ type: 'reconcile', active: [] })
  await next('heartbeat')
  await joinRoom()
  async function prepare() {
    const job = await next('dispatch')
    const { attempt_id, generation, auth_version } = job
    send({ type: 'received', attempt_id, generation, auth_version })
    const challenge = await next('prepare_start')
    assert.doesNotMatch(
      JSON.stringify([job, challenge]),
      /base64|materials|UNSENT|SECRET|\.txt|\.xlsx|\.png/,
    )
    return {
      job,
      confirm: () =>
        send({
          type: 'confirm_start',
          start_id: challenge.start_id,
          attempt_id,
          generation,
          auth_version,
        }),
    }
  }
  async function start() {
    const { job, confirm } = await prepare()
    confirm()
    const run = await next('start')
    assert.equal(run.attempt_id, job.attempt_id)
    async function finish() {
      send({
        type: 'delivery',
        attempt_id: job.attempt_id,
        generation: job.generation,
        external_session_id: crypto.randomUUID(),
        summary: '完成',
        files: [{ name: 'result.md', content_base64: 'eA==' }],
        message_id: crypto.randomUUID(),
      })
      assert((await next('ack')).accepted)
    }
    return { job, run, finish }
  }
  return { id, prepare, start, send, next, packets }
}

test('room transfer pins exact items, a fresh recipient and a single execution, including draft and rework', async (t) => {
  const { p, upload, send, choices, task, file } = await setup('MPIN')
  const a = await device(t, p, 'first'),
    b = await device(t, p, 'second')
  const first = await upload('first.txt', 'A-SECRET'),
    hidden = await upload('omitted.txt', 'B-SECRET')
  const shared = await file('shared.txt', Buffer.from('SHARED'))
  const msg = await owner.post(p + '/room/messages', {
    body: 'UNSENT',
    attachments: [shared],
    upload_ids: [first, hidden],
  })
  const list = await choices('chat', msg.id),
    url = task('chat', msg.id)
  assert.deepEqual(
    list.items.map((x) => x.name),
    ['shared.txt', 'first.txt', 'omitted.txt'],
  )
  const other: TaskMaterialCatalog = await peer.get(p + '/task-materials/chat/' + msg.id)
  assert.equal(other.items[1].disabled, '仅原上传者可授权')
  await peer.post(url, input(a.id, consent(other, a.id, 1)), msg.version, 403)
  const grant = consent(list, a.id, 1, 0)
  await owner.post(url, input(b.id, grant), msg.version, 403)
  await owner.post(url, input(a.id, { ...grant, keys: ['0'.repeat(64)] }), msg.version, 409)
  await owner.post(url, input(b.id, { ...grant, agent_id: b.id }), msg.version, 403)
  const taskRow = await owner.post(url, input(a.id, grant, false), msg.version, 200, 'draft-task')
  assert.equal(taskRow.stage, 'todo')
  assert.equal(
    (await owner.post(url, input(a.id, grant, false), msg.version, 200, 'draft-task')).id,
    taskRow.id,
  )
  const path = p + '/tasks/' + taskRow.id
  assert.equal((await owner.get(path + '/materials')).seq, msg.seq)
  assert.equal((await peer.get(path + '/materials')).grant, undefined)
  assert.doesNotMatch(JSON.stringify(await peer.get(path)), /UNSENT|SECRET|\.txt/)
  await owner.post(path + '/dispatch', {}, taskRow.version)
  const got = await a.start()
  assert.deepEqual(got.job.shared_dirs_json, [])
  assert.deepEqual(got.run.materials, [
    { kind: 'text', name: 'first.txt', text: 'A-SECRET' },
    { kind: 'text', name: 'shared.txt', text: 'SHARED' },
  ])
  assert(!b.packets.some((x) => x.type === 'start'))
  await got.finish()
  const done = await owner.get(path)
  await owner.post(
    path + '/deliveries/1/review',
    { decision: 'rejected', rework_mode: 'rerun', comment: '重新核对' },
    done.version,
  )
  const again = await a.start()
  assert(!again.run.materials)
  assert(again.job.handoff_only)
  await again.finish()
  const m = await send([await upload('ignored.txt', 'UNSENT')])
  await owner.post(task('chat', m.id), input(a.id), m.version)
  const plain = await a.start()
  assert.equal(plain.run.materials, undefined)
  await plain.finish()
})
test('explicitly reauthorizing one item per answer or rework always starts a clean session', async (t) => {
  const { p, upload, send, choices, task } = await setup('MRENEW')
  const a = await device(t, p, 'renew')
  const m = await send([await upload('first.txt', 'ONE'), await upload('second.txt', 'TWO')])
  const list = await choices('chat', m.id)
  const row = await owner.post(task('chat', m.id), input(a.id, consent(list, a.id, 0)), m.version)
  const path = p + '/tasks/' + row.id
  const initial = await a.start()
  const { attempt_id, generation } = initial.job
  assert.deepEqual(initial.run.materials, [{ name: 'first.txt', kind: 'text', text: 'ONE' }])
  a.send({
    type: 'question',
    attempt_id,
    generation,
    message_id: crypto.randomUUID(),
    external_session_id: crypto.randomUUID(),
    question: '继续？',
  })
  assert((await a.next('ack')).accepted)
  const waiting = await owner.get(path)
  const question = waiting.events.findLast((e: { event_type: string }) => e.event_type === 'question')
  async function renew(index: number) {
    await owner.post(
      path + '/materials',
      {
        origin: 'chat',
        message_id: m.id,
        assignee_agent_id: a.id,
        task_materials: consent(list, a.id, index),
      },
      (await owner.get(path)).version,
    )
    return (await owner.get(path)).version
  }
  await owner.post(path + '/questions/' + question.id + '/answer', { answer: '继续' }, await renew(1))
  const answer = await a.start()
  assert.deepEqual(answer.run.materials, [{ name: 'second.txt', kind: 'text', text: 'TWO' }])
  assert(!answer.job.handoff_only)
  await answer.finish()
  const version = await renew(0)
  const review = path + '/deliveries/1/review'
  await owner.post(
    review,
    { decision: 'rejected', rework_mode: 'clarify_only', comment: '澄清' },
    version,
    409,
  )
  await owner.post(review, { decision: 'rejected', rework_mode: 'rerun', comment: '再检查' }, version)
  const rework = await a.start()
  assert.deepEqual(rework.run.materials, initial.run.materials)
  assert(!rework.job.handoff_only)
  await rework.finish()
  const approve = await renew(1)
  await owner.post(path + '/deliveries/2/review', { decision: 'approved', comment: '完成' }, approve)
  assert.equal((await owner.get(path + '/materials')).grant.active, false)
})
test('a reply transfers one fixed Excel cell and an independently selected upload, never its neighbors', async (t) => {
  const { p, upload, choices, task, file } = await setup('MCELL')
  const a = await device(t, p, 'cell')
  const source = await file('private-name.xlsx', workbook(true))
  const anchor_json = { type: 'xlsx', sheet: '复核', page: 2, cell: 'AA51' }
  const root = await owner.post(p + '/comments', { ...source, anchor_json, body: 'UNSENT' })
  const note = await owner.post(p + '/comments', {
    ...source,
    parent_comment_id: root.id,
    body: 'UNSENT',
    upload_ids: [await upload('note.txt', 'APPROVED')],
  })
  const list = await choices('comment', note.id)
  assert.deepEqual(list.items[0].selection, anchor_json)
  const url = task('comment', note.id)
  const grant = consent(list, a.id, 0, 2)
  await owner.post(url, input(a.id, consent(list, a.id, 0, 1)), note.version, 422)
  const row = await owner.post(url, input(a.id, grant), note.version)
  const got = await a.start()
  assert.deepEqual(got.run.materials, [
    {
      name: 'cell.json',
      kind: 'text',
      text: JSON.stringify({ sheet: '复核', cell: 'AA51', value: '92' }),
    },
    { name: 'note.txt', kind: 'text', text: 'APPROVED' },
  ])
  assert.doesNotMatch(JSON.stringify([got.job, got.run]), /9999|46\+46|private-name|内部|UNSENT/)
  assert.equal(
    (await owner.get(p + '/comments?task_id=' + row.id))[0].content_sha256,
    source.content_sha256,
  )
  await got.finish()
})

const rect = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }
function picture() {
  const canvas = createCanvas(120, 80),
    ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ff0000'
  ctx.fillRect(0, 0, 120, 80)
  ctx.fillStyle = '#00ff00'
  ctx.fillRect(30, 20, 60, 40)
  return canvas.toBuffer('image/png')
}
async function pixels(b64: string) {
  const image = await loadImage(Buffer.from(b64, 'base64'))
  assert.deepEqual([image.width, image.height], [60, 40])
  const ctx = createCanvas(60, 40).getContext('2d')
  ctx.drawImage(image, 0, 0)
  const data = ctx.getImageData(0, 0, 60, 40).data
  assert(data.every((v, i) => v === (i % 2 === 1 ? 255 : 0)))
}
test('the paired Connector sends only the crop and selected text to a CLI and removes its image', async (t) => {
  const { p, file, upload, task, choices } = await setup('MCLI')
  const cli = await materialDevice(f, peer, p)
  t.after(cli.stop)
  const source = await file('UNSENT-name.png', picture())
  const ids = [await upload('pick.txt', 'PERMITTED'), await upload('UNSENT.txt', 'SECRET')]
  const msg = await owner.post(p + '/comments', {
    ...source,
    body: 'UNSENT-BODY',
    anchor_json: { type: 'image', rect },
    upload_ids: ids,
  })
  const list = await choices('comment', msg.id)
  assert.equal(list.items[1].disabled, '未开放原图下载')
  const row = await owner.post(
    task('comment', msg.id),
    input(cli.id, consent(list, cli.id, 0, 2)),
    msg.version,
  )
  const path = p + '/tasks/' + row.id
  let detail = await owner.get(path)
  for (let i = 0; i < 100 && detail.stage !== 'in_review'; i++) {
    await delay(100)
    detail = await owner.get(path)
    assert.notEqual(detail.stage, 'todo', JSON.stringify(detail.events.at(-1)))
  }
  assert.equal(detail.stage, 'in_review')
  const out = cli.inspect()
  assert.match(out.input, /PERMITTED/)
  assert.doesNotMatch(out.input, /UNSENT|SECRET/)
  assert.equal(out.images.length, 1)
  await pixels(out.images[0])
  assert(!existsSync(out.paths[0]))
  assert.doesNotMatch(
    JSON.stringify(cli.inbox.execution(detail.attempts[0].id)),
    /PERMITTED|SECRET|UNSENT/,
  )
  assert.doesNotMatch(JSON.stringify(detail), /PERMITTED|SECRET|UNSENT/)
})
test('revocation between prepare and confirm interrupts without bytes, a later run needs a fresh grant', async (t) => {
  const { p, upload, choices, send, task } = await setup('MSTOP')
  const a = await device(t, p, 'stopping')
  const msg = await send([await upload('one.txt', 'HIDDEN')])
  const list = await choices('chat', msg.id)
  const row = await owner.post(task('chat', msg.id), input(a.id, consent(list, a.id, 0)), msg.version)
  const path = p + '/tasks/' + row.id
  const prepared = await a.prepare()
  await peer.post(path + '/materials', { revoke: true }, row.version, 403)
  await owner.post(path + '/materials', { revoke: true }, row.version)
  prepared.confirm()
  const { attempt_id, generation } = await a.next('interrupt')
  assert.equal(attempt_id, prepared.job.attempt_id)
  assert(!a.packets.some((x) => x.type === 'start'))
  a.send({
    type: 'stopped',
    message_id: crypto.randomUUID(),
    attempt_id,
    generation,
    proof: {
      pgid: null,
      signal: 'never_started',
      remaining: 0,
      checked_at: new Date().toISOString(),
      observed_pids: [],
    },
  })
  assert((await a.next('ack')).accepted)
  const draft = await owner.get(path)
  assert.equal(draft.stage, 'todo')
  assert.equal((await owner.get(path + '/materials')).grant.active, false)
  await owner.post(
    path + '/materials',
    {
      origin: 'chat',
      message_id: msg.id,
      assignee_agent_id: a.id,
      task_materials: consent(list, a.id, 0),
    },
    draft.version,
  )
  await owner.post(path + '/dispatch', {}, (await owner.get(path)).version)
  const got = await a.start()
  assert.equal(got.run.materials?.[0].name, 'one.txt')
  await got.finish()
})
test('draft reassignment and withdrawal never transfer consent, an active lease stops on source removal', async (t) => {
  const { p, upload, choices, send, task } = await setup('MNEW')
  const a = await device(t, p, 'old'),
    b = await device(t, p, 'new')
  const fid = await upload('one.txt', 'ONE')
  const msg = await send([fid])
  const list = await choices('chat', msg.id)
  const row = await owner.post(
    task('chat', msg.id),
    input(a.id, consent(list, a.id, 0), false),
    msg.version,
  )
  const path = p + '/tasks/' + row.id
  await owner.post(path + '/reassign', { assignee_agent_id: b.id, dispatch: true }, row.version)
  const got = await b.start()
  assert(!got.run.materials)
  assert(!a.packets.some((x) => x.type === 'dispatch'))
  await got.finish()
  const fid2 = await upload('two.txt', 'TWO')
  const msg2 = await send([fid2])
  const active = await owner.post(
    task('chat', msg2.id),
    input(a.id, consent(await choices('chat', msg2.id), a.id, 0)),
    msg2.version,
  )
  const current = await a.start()
  await owner.request('DELETE', p + '/attachments/' + fid2)
  a.send({
    type: 'delivery',
    attempt_id: current.job.attempt_id,
    generation: current.job.generation,
    external_session_id: crypto.randomUUID(),
    summary: 'STALE',
    files: [{ name: 'result.md', content_base64: 'eA==' }],
    message_id: crypto.randomUUID(),
  })
  assert.equal((await a.next('ack')).accepted, false)
  assert.equal((await a.next('interrupt')).attempt_id, current.job.attempt_id)
  const stopped = await owner.get(p + '/tasks/' + active.id)
  assert.equal(stopped.stage, 'todo')
  assert.equal(stopped.pending_stops, 1)
  assert.equal(stopped.deliveries.length, 0)
})
test('PDF page two is the only page rasterized for the task, group crop authorization cannot carry over', async (t) => {
  const { p, upload, choices, task, file } = await setup('MPAGE')
  const a = await device(t, p, 'page'),
    b = await device(t, p, 'crop')
  const doc = new PDFDocument()
  for (const color of ['#ff0000', '#0000ff']) {
    const ctx = doc.beginPage(80, 80)
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 80, 80)
    doc.endPage()
  }
  const source = await file('sensitive.pdf', doc.close())
  const note = await owner.post(p + '/comments', {
    ...source,
    anchor_json: { type: 'pdf', page: 2 },
    body: 'UNSENT',
  })
  const pageChoices = await choices('comment', note.id)
  await owner.post(task('comment', note.id), input(a.id, consent(pageChoices, a.id, 0)), note.version)
  const page = await a.start()
  const png = page.run.materials?.[0]
  assert(png?.kind === 'png' && png.page === 2)
  assert.equal(page.run.materials?.length, 1)
  const bitmap = await loadImage(Buffer.from(png.base64, 'base64'))
  const ctx = createCanvas(1, 1).getContext('2d')
  ctx.drawImage(bitmap, 0, 0, 1, 1)
  assert.deepEqual([...ctx.getImageData(0, 0, 1, 1).data], [0, 0, 255, 255])
  assert.doesNotMatch(JSON.stringify(page.run), /sensitive/)
  await page.finish()
  const fid = await upload('outside.png', picture())
  await owner.post(p + '/attachment-uploads/' + fid + '/prepare', { crop: rect })
  const msg = await owner.post(p + '/room/messages', {
    body: '@page 识图',
    targets: [a.id],
    mentions: [{ type: 'agent', id: a.id, start: 0, end: 5 }],
    upload_ids: [fid],
    model_uploads: [fid],
    model_recipients: { [fid]: [a.id] },
    model_crops: { [fid]: rect },
  })
  const old = await a.next('answer_dispatch')
  const receipt = {
    attempt_id: old.attempt_id,
    generation: old.generation,
    auth_version: old.auth_version,
  }
  a.send({ type: 'received', ...receipt })
  a.send({ type: 'confirm_start', ...receipt, start_id: (await a.next('prepare_start')).start_id })
  await a.next('start')
  const sid = crypto.randomUUID()
  a.send({
    type: 'progress',
    event: 'started',
    message_id: crypto.randomUUID(),
    external_session_id: sid,
    ...receipt,
  })
  assert((await a.next('ack')).accepted)
  a.send({
    type: 'answered',
    message_id: crypto.randomUUID(),
    external_session_id: sid,
    answer: '完成',
    ...receipt,
  })
  assert((await a.next('ack')).accepted)
  assert.equal(
    (await f.pool.query('SELECT FROM discussion_preparations WHERE file_id=$1', [fid])).rowCount,
    0,
  )
  const list = await choices('chat', msg.id)
  assert.deepEqual(list.items[0].selection, { type: 'image', rect })
  await owner.post(task('chat', msg.id), input(b.id, consent(list, b.id, 0)), msg.version)
  const crop = await b.start()
  const region = crop.run.materials?.[0]
  assert(region?.kind === 'png')
  await pixels(region.base64)
  assert(!a.packets.some((x) => x.type === 'dispatch'))
  assert.doesNotMatch(JSON.stringify(crop.run), /outside/)
  await crop.finish()
})
test('a replaced directory file blocks start even when its path and binding are unchanged', async (t) => {
  const { p, id, choices, task } = await setup('MSHA')
  const a = await device(t, p, 'pinned')
  const dir = join(f.root, 'task-source')
  mkdirSync(dir)
  f.fileSources[id] = { git: {}, github: [], server: { dataset: dir } }
  await owner.request(
    'PATCH',
    p,
    { server_dirs_json: ['dataset'] },
    (await owner.get(p)).settings_version,
  )
  const src = (await owner.get(p + '/files')).sources.find(
    (s: { source_type: string }) => s.source_type === 'server_dir',
  )
  writeFileSync(join(dir, 'report.txt'), 'PINNED')
  const ref = {
    source_type: 'server_dir',
    source_ref: 'dataset',
    binding_id: src.binding_id,
    file_path: 'report.txt',
    content_sha256: hash('PINNED'),
  }
  const msg = await owner.post(p + '/room/messages', { body: 'UNSENT', attachments: [ref] })
  const list = await choices('chat', msg.id)
  const row = await owner.post(task('chat', msg.id), input(a.id, consent(list, a.id, 0)), msg.version)
  const prepared = await a.prepare()
  writeFileSync(join(dir, 'report.txt'), 'REPLACED')
  prepared.confirm()
  assert.equal((await a.next('interrupt')).attempt_id, prepared.job.attempt_id)
  assert(!a.packets.some((x) => x.type === 'start'))
  assert.equal((await owner.get(p + '/tasks/' + row.id)).stage, 'todo')
})
test('late joiners get no historical message link or consent and the original authorization expires', async (t) => {
  const { p, upload, choices, send, task } = await setup('MFLOOR')
  const a = await device(t, p, 'early')
  const m = await send([await upload('item.txt', 'HIDDEN')])
  const list = await choices('chat', m.id)
  const row = await owner.post(task('chat', m.id), input(a.id, consent(list, a.id, 0)), m.version)
  const prepared = await a.prepare()
  const later = await f.login('late', 67482)
  const { token } = await owner.post(p + '/invitations', { target_github_login: 'late' })
  await later.post('/invitations/' + token + '/accept')
  await later.get(p + '/task-materials/chat/' + m.id, 404)
  assert.deepEqual(await later.get(p + '/tasks/' + row.id + '/materials'), {})
  prepared.confirm()
  assert.equal((await a.next('interrupt')).attempt_id, prepared.job.attempt_id)
  assert(!a.packets.some((x) => x.type === 'start'))
})

test('recovery invalidates both a draft and a started authorization without copying input bytes', async (t) => {
  const { p, upload, send, choices, task } = await setup('MCUT')
  const a = await device(t, p, 'restore')
  async function create(dispatch: boolean) {
    const msg = await send([await upload('cut.txt', 'NEVER-COPY')])
    const catalog = await choices('chat', msg.id)
    return owner.post(
      task('chat', msg.id),
      input(a.id, consent(catalog, a.id, 0), dispatch),
      msg.version,
    )
  }
  const draft = await create(false),
    started = await create(true)
  await a.start()
  const { captureSql, restrictSql } = await import(
    new URL('../scripts/recovery-boundary.mjs', import.meta.url).href
  )
  const { catalogSql } = await import(new URL('../scripts/backup-catalog.mjs', import.meta.url).href)
  const schema = (
    await f.pool.query(`SELECT tablename name FROM pg_tables WHERE schemaname='public'
     UNION ALL SELECT table_name||'.'||column_name FROM information_schema.columns WHERE table_schema='public'`)
  ).rows.map((r) => r.name)
  const db = await f.pool.connect()
  try {
    const report = (await db.query(catalogSql(schema))).rows[0].jsonb_build_object
    assert.deepEqual(report.brokenTaskMaterials, [])
    const active = async () =>
      (
        await db.query(
          'SELECT items FROM task_material_grants WHERE task_id=ANY($1) AND revoked_at IS NULL',
          [[draft.id, started.id]],
        )
      ).rows
    const pins = await active()
    assert.equal(pins.length, 2)
    const snapshot = (await db.query(captureSql(schema))).rows[0].jsonb_build_object
    assert.doesNotMatch(JSON.stringify([pins, snapshot]), /NEVER-COPY|cut\.txt/)
    const sql = restrictSql(snapshot, schema)
    assert.match(sql, /COMMIT;$/)
    await db.query(sql.slice(0, -'COMMIT;'.length))
    assert.deepEqual(await active(), [])
    assert.deepEqual(
      (await db.query(catalogSql(schema))).rows[0].jsonb_build_object.brokenTaskMaterials,
      [],
    )
  } finally {
    await db.query('ROLLBACK')
    db.release()
  }
})
