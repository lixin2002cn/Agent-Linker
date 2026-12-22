import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { after, before, test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { verifyWorkbook, workbook } from './office-fixture.ts'
import { WebSocket } from 'ws'
import type { AnswerFile, Device, Gateway, Report } from '@linker/contracts'
import { pair } from '../apps/connector/src/client.ts'
import { fixture, type Fixture, type Session } from './harness.ts'

type Parent = 'chat' | 'comment' | 'event'
type Packet<T extends Gateway['type']> = Extract<Gateway, { type: T }>
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const uuid = () => crypto.randomUUID()
let f: Fixture, owner: Session, peer: Session, late: Session
before(async () => {
  f = await fixture()
  owner = await f.login('author', 37101)
  peer = await f.login('reviewer', 37102)
  late = await f.login('visitor', 37103)
})
after(async () => f?.close())

// A real paired websocket that only implements the receipt and reply protocol.
// Capture original JSON packets so unrecognized fields cannot disappear in a schema parse.
async function device(
  t: TestContext,
  p: string,
  name: string,
  images = true,
  files = true,
  documents = false,
) {
  const { id } = await peer.post('/me/agents', { name, kind: 'codex' })
  await peer.post(p + '/agents', { agent_id: id })
  const { code } = await peer.post('/me/agents/' + id + '/pair-code')
  const cred = await pair(f.base.replace('http:', 'ws:'), code)
  const socket = new WebSocket(cred.url + '/api/v1/connector')
  t.after(() => socket.terminate())
  const packets: Gateway[] = []
  socket.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
  const send = (msg: Device) => socket.send(JSON.stringify(msg))
  async function next<T extends Gateway['type']>(type: T): Promise<Packet<T>> {
    const until = performance.now() + 8000
    while (performance.now() < until) {
      const i = packets.findIndex((msg) => msg.type === type)
      if (i >= 0) return packets.splice(i, 1)[0] as Packet<T>
      assert.equal(socket.readyState, WebSocket.OPEN)
      await delay(20)
    }
    assert.fail(name + ' waiting for ' + type + ', received ' + packets.map((m) => m.type))
  }
  await once(socket, 'open')
  send({
    type: 'hello',
    device_token: cred.device_token,
    capabilities: {
      kind: 'codex',
      slots: 1,
      resume: true,
      version: 'attachment-test',
      reliable_receipts: true,
      answers: true,
      discussion_files: files,
      ...(documents && { discussion_documents: true }),
      discussion_images: images,
    },
  })
  assert((await next('reconcile')).reliable_receipts)
  send({ type: 'reconcile', active: [] })
  await next('heartbeat')
  for (const action of ['allow', 'add']) {
    const { revision } = (await peer.get(p + '/room')).agents.find((a: { id: string }) => a.id === id)
    await peer.post(p + '/room/agents/' + id, { action, revision })
  }
  async function report(msg: Report) {
    send(msg)
    const ack = await next('ack')
    assert.equal(ack.message_id, msg.message_id)
    return ack
  }
  async function prepare() {
    const offer = await next('answer_dispatch')
    const { attempt_id, generation, auth_version } = offer
    const receipt = { attempt_id, generation, auth_version }
    assert.equal(offer.agent_id, id)
    assert.equal(offer.file_reply, files ? true : undefined)
    assert.equal(offer.document_reply, files && documents ? true : undefined)
    send({ type: 'received', ...receipt })
    const prepare = await next('prepare_start')
    assert.equal(prepare.attempt_id, attempt_id)
    assert.doesNotMatch(JSON.stringify([offer, prepare]), /materials|\.txt|\.png|\.pdf|PAYLOAD|base64/)
    const confirm = () => send({ type: 'confirm_start', ...receipt, start_id: prepare.start_id })
    const stop = async () => {
      assert.equal((await next('interrupt')).attempt_id, attempt_id)
      const ack = await report({
        type: 'stopped',
        attempt_id,
        generation,
        message_id: uuid(),
        proof: {
          pgid: null,
          signal: 'never_started',
          remaining: 0,
          checked_at: new Date().toISOString(),
          observed_pids: [],
        },
      })
      assert.equal(ack.accepted, true)
    }
    return { confirm, receipt, offer, stop, startId: prepare.start_id }
  }
  async function start() {
    const { confirm, receipt, offer, startId } = await prepare()
    confirm()
    const started = await next('start')
    assert.equal(started.start_id, startId)
    assert.equal(started.attempt_id, receipt.attempt_id)
    const ref = {
      attempt_id: receipt.attempt_id,
      generation: receipt.generation,
      external_session_id: uuid(),
    }
    const ack = await report({ type: 'progress', event: 'started', message_id: uuid(), ...ref })
    assert.equal(ack.accepted, true)
    const answer = (files?: AnswerFile[]) => ({
      type: 'answered' as const,
      answer: '核对完成',
      message_id: uuid(),
      files,
      ...ref,
    })
    async function finish(files?: AnswerFile[], repeat = false) {
      const msg = answer(files)
      assert.equal((await report(msg)).accepted, true)
      if (repeat) assert.equal((await report(msg)).accepted, true)
      const result = (
        await f.pool.query('SELECT status,failure FROM answer_runs WHERE id=$1', [ref.attempt_id])
      ).rows[0]
      assert.deepEqual(result, { status: 'completed', failure: null })
    }
    return { started, receipt, offer, finish, answer }
  }
  return { id, name, prepare, start, report, packets, next }
}

async function project(t: TestContext, prefix: string) {
  const { id } = await owner.post('/projects', { name: '附件往返', prefix })
  const p = '/projects/' + id
  async function invite(user: Session) {
    const { token } = await owner.post(p + '/invitations', { target_github_login: user.me.github_login })
    await user.post('/invitations/' + token + '/accept')
  }
  await invite(peer)
  async function downloadPolicy(allow_file_download: boolean) {
    await owner.request('PATCH', p, { allow_file_download }, (await owner.get(p)).settings_version)
  }
  const root = p + '/attachment-uploads'
  const route = (id: string) => p + '/attachments/' + id
  const prepare = (id: string, page?: number, status?: number) =>
    owner.post(root + '/' + id + '/prepare', { page }, undefined, status)
  async function upload(name: string, data: string | Buffer, user = owner): Promise<string> {
    const { id } = await user.post(root, { name, base64: Buffer.from(data).toString('base64') })
    return id
  }
  const cards = async (user: Session, parent: Parent, ...ids: string[]) =>
    (await user.get(p + '/attachments?parent_type=' + parent + '&ids=' + ids.join(','))).items
  const unavailable = async (user: Session, id: string) => {
    await user.get(route(id) + '/preview', 404)
    await user.get(route(id) + '/download', 404)
    await user.request('DELETE', route(id), undefined, undefined, undefined, 404)
  }
  const download = async (user: Session, id: string, name: string, data: string | Buffer) => {
    const res = await fetch(f.api + route(id) + '/download', { headers: { cookie: user.cookie } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(
      res.headers.get('content-disposition'),
      "attachment; filename*=UTF-8''" + encodeURIComponent(name),
    )
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from(data))
  }
  const add = (name: string, images = true, files = true, documents = false) =>
    device(t, p, name, images, files, documents)
  return { p, invite, downloadPolicy, root, route, prepare, upload, cards, unavailable, download, add }
}

const selected = (id: string, agent: string, page?: number) => ({
  upload_ids: [id],
  model_uploads: [id],
  model_recipients: { [id]: [agent] },
  ...(page && { model_pages: { [id]: page } }),
})
function roomAsk(...agents: { id: string; name: string }[]) {
  let body = ''
  const mentions = agents.map(({ id, name }) => {
    const start = body.length
    body += '@' + name + ' '
    return { id, start, end: body.length - 1, type: 'agent' }
  })
  return { body: body + '核对', mentions, targets: agents.map((a) => a.id) }
}
const reply = { name: '复核记录.md', content: '已确认\n结果为 42。' }
const article = { name: '复核记录.docx', title: '复核', sections: [{ text: '已确认结果为 42。' }] }
const replyWorkbook = {
  name: '复核.xlsx',
  sheets: [
    {
      name: '结果',
      rows: [
        ['名称', '数值'],
        ['结果', 42],
      ],
    },
  ],
}
const deck = { name: '汇报.pptx', slides: [{ title: '复核', points: ['确认结果为 42。'] }] }

test('private attachment and agent reply stay in the sender’s private space and do not enter a later turn', async (t) => {
  const { p, root, route, upload, cards, unavailable, download, add } = await project(t, 'PRIV')
  const a = await add('A', false, true, true)
  const name = '私密信息.txt',
    data = 'PRIVATE-PAYLOAD'
  const id = await upload(name, data, peer)
  await owner.post(root + '/' + id + '/prepare', {}, undefined, 404)
  await unavailable(owner, id)
  await peer.get(route(id) + '/preview', 404)
  await peer.post(root + '/' + id + '/prepare')
  const thread = p + '/private-threads'
  const message = {
    agent_id: a.id,
    membership_id: (await peer.get(p)).membership_id,
    body: '',
    ...selected(id, a.id),
  }
  const msg = await peer.post(thread, message, undefined, 200, 'first-private')
  assert.deepEqual(await peer.post(thread, message, undefined, 200, 'first-private'), msg)
  const url = thread + '/' + msg.thread_id
  const run = await a.start()
  assert.deepEqual(run.started.materials, [{ name, kind: 'text', text: data }])
  await run.finish([reply, article], true)
  const { messages, runs } = await peer.get(url)
  assert.equal(runs[0].requires_materials, true)
  assert.equal(messages.length, 2)
  assert.equal(messages[1].reply_to, msg.id)
  const ids = [msg.id, messages[1].id]
  const [original, output, word] = await cards(peer, 'chat', ...ids)
  assert.equal(original.id, id)
  assert.equal(output.parent_id, messages[1].id)
  assert.equal(output.content_sha256, hash(reply.content))
  assert.equal(output.removable, true)
  assert.equal((await peer.get(p + '/private-files')).length, 3)
  assert.equal(word.name, article.name)
  const doc = await fetch(f.api + route(word.id) + '/download', { headers: { cookie: peer.cookie } })
  assert.equal(doc.status, 200)
  const bytes = Buffer.from(await doc.arrayBuffer())
  assert.equal(bytes.toString('hex', 0, 4), '504b0304')
  assert.equal(hash(bytes), word.content_sha256)
  assert.deepEqual(await owner.get(p + '/private-files'), [])
  assert.deepEqual((await owner.get(p + '/room')).messages, [])
  assert.deepEqual(await cards(owner, 'chat', ...ids), [])
  await owner.get(url, 404)
  for (const file of [id, output.id, word.id]) await unavailable(owner, file)
  await download(peer, id, name, data)
  await download(peer, output.id, reply.name, reply.content)
  await peer.post(url + '/messages', { body: '继续', reply_to: messages[1].id })
  const next = await a.start()
  assert.equal(next.started.materials, undefined)
  assert(!JSON.stringify(next.offer).includes(reply.content))
  assert(!JSON.stringify(next.offer).includes(article.name))
  await next.finish()
  await peer.request('DELETE', route(output.id))
  await peer.request('DELETE', route(word.id))
  await unavailable(peer, word.id)
  await unavailable(peer, output.id)
  await peer.request('DELETE', url + '/messages/' + msg.id, undefined, msg.version)
  await unavailable(peer, id)
  assert.deepEqual(await peer.get(p + '/private-files'), [])
  assert.deepEqual(await cards(peer, 'chat', ...ids), [])
})

test('document replies require negotiation, bind once and never commit a partial batch', async (t) => {
  const { p, add, cards, route, downloadPolicy } = await project(t, 'DOCS')
  const modern = await add('QA', false, true, true)
  const legacy = await add('Old')
  const pdf = { ...article, name: '报告.pdf' }
  const png: AnswerFile = {
    name: '比对.png',
    chart: { type: 'line', title: '结果', labels: ['A', 'B'], values: [42, 52] },
  }
  const ask = async (agent: typeof modern) => {
    const message = await owner.post(p + '/room/messages', roomAsk(agent))
    const run = await agent.start()
    return { message, run }
  }
  const rejected: [typeof modern, AnswerFile[]][] = [
    [legacy, [reply, pdf]],
    [modern, [reply, pdf, { ...pdf, name: '报告.PDF' }]],
    [modern, [reply, { ...pdf, sections: [{ text: 'text' + '\n'.repeat(9000) }] }]],
  ]
  for (const [agent, batch] of rejected) {
    const { run, message } = await ask(agent)
    assert.equal((await agent.report(run.answer(batch))).accepted, true)
    const {
      rows: [status],
    } = await f.pool.query('SELECT status,lease_expires_at FROM answer_runs WHERE id=$1', [
      run.receipt.attempt_id,
    ])
    assert.deepEqual(status, { status: 'failed', lease_expires_at: null })
    assert.equal(
      (
        await f.pool.query('SELECT FROM discussion_files WHERE answer_run_id=$1', [
          run.receipt.attempt_id,
        ])
      ).rowCount,
      0,
    )
    assert.equal(
      (await f.pool.query('SELECT FROM chat_messages WHERE reply_to=$1', [message.id])).rowCount,
      0,
    )
  }
  const { run, message } = await ask(modern)
  await run.finish([pdf, reply, png], true)
  const replies = (await owner.get(p + '/room')).messages.filter(
    (m: { reply_to: string }) => m.reply_to === message.id,
  )
  assert.equal(replies.length, 1)
  const items = await cards(owner, 'chat', replies[0].id)
  assert.deepEqual(
    items.map((item: { name: string }) => item.name),
    [pdf.name, reply.name, png.name],
  )
  for (const item of items) await owner.get(route(item.id) + '/download', 403)
  const derivative = await owner.get(route(items[2].id) + '/preview')
  assert.equal(derivative.allow_download, false)
  assert.match(derivative.image, /^data:image\/png;base64,/)
  assert.notEqual(hash(Buffer.from(derivative.image.split(',')[1], 'base64')), items[2].content_sha256)
  await downloadPolicy(true)
  for (const [item, format, signature] of [
    [items[0], 'pdf', '255044462d'],
    [items[2], 'image', '89504e470d0a1a0a'],
  ] as const) {
    const view = await owner.get(route(item.id) + '/preview')
    assert.equal(view.format, format)
    assert.match(view.image, /^data:image\/png;base64,/)
    const res = await fetch(f.api + route(item.id) + '/download', { headers: { cookie: owner.cookie } })
    assert.equal(res.status, 200)
    const bytes = Buffer.from(await res.arrayBuffer())
    assert.equal(hash(bytes), item.content_sha256)
    assert.equal(bytes.length, item.size)
    assert.equal(bytes.toString('hex', 0, signature.length / 2), signature)
  }
})

test('group attachment selection isolates recipients and spectators, including a later join and a duplicate report', async (t) => {
  const { p, invite, downloadPolicy, root, route, prepare, upload, cards, unavailable, download, add } =
    await project(t, 'GRUP')
  const a = await add('B'),
    b = await add('C')
  const question = roomAsk(a, b),
    url = p + '/room/messages'
  const first = await upload('一.txt', 'A-PAYLOAD'),
    second = await upload('二.txt', 'B-PAYLOAD')
  const excluded = await upload('仅同事.txt', 'NO-PAYLOAD')
  for (const id of [first, second, excluded]) await prepare(id)
  const input = {
    ...question,
    upload_ids: [first, second, excluded],
    model_uploads: [first, second],
    model_recipients: { [first]: [a.id], [second]: [b.id] },
  }
  await peer.post(url, input, undefined, 409)
  await owner.post(url, { ...input, model_recipients: {} }, undefined, 422)
  await owner.post(url, { ...input, targets: [a.id] }, undefined, 403)
  await owner.post(url, { ...input, model_uploads: [first, first] }, undefined, 422)
  assert.deepEqual((await owner.get(p + '/room')).messages, [])
  const msg = await owner.post(url, input)
  await owner.post(url, input, undefined, 409)
  await owner.post(root + '/' + first + '/prepare', {}, undefined, 404)
  const left = await a.start(),
    right = await b.start()
  assert.deepEqual(left.started.materials, [{ name: '一.txt', kind: 'text', text: 'A-PAYLOAD' }])
  assert.deepEqual(right.started.materials, [{ name: '二.txt', kind: 'text', text: 'B-PAYLOAD' }])
  const mine = await cards(owner, 'chat', msg.id)
  assert.equal(mine.length, 3)
  assert.equal(mine[0].inputs.length, 1)
  assert(mine[0].inputs[0].label.startsWith('B '))
  assert(mine[1].inputs[0].label.startsWith('C '))
  assert.equal(mine[2].inputs, undefined)
  const visible = await cards(peer, 'chat', msg.id)
  assert.equal(visible.length, 3)
  for (const item of visible) {
    assert.equal(item.inputs, undefined)
    assert.equal(item.removable, false)
  }
  await peer.request('DELETE', route(first), undefined, undefined, undefined, 404)
  await peer.get(route(first) + '/download', 403)
  assert.equal((await peer.get(route(excluded) + '/preview')).content, 'NO-PAYLOAD')
  await left.finish([reply], true)
  await right.finish()
  const replies = (await owner.get(p + '/room')).messages.filter(
    (m: { reply_to: string }) => m.reply_to === msg.id,
  )
  assert.equal(replies.length, 2)
  const [output] = await cards(owner, 'chat', replies[0].id, replies[1].id)
  assert.equal(output.parent_id, replies[0].id)
  assert.equal(output.removable, false)
  await owner.get(route(output.id) + '/download', 403)
  await downloadPolicy(true)
  await download(owner, output.id, reply.name, reply.content)
  await invite(late)
  assert.deepEqual(await cards(late, 'chat', msg.id, output.parent_id), [])
  for (const id of [first, output.id]) await unavailable(late, id)
  await peer.request('DELETE', route(output.id))
  await unavailable(owner, output.id)
  await owner.request('DELETE', url + '/' + msg.id, undefined, msg.version)
  for (const id of [first, second, excluded]) await unavailable(peer, id)
})

// Two scanned pages painted different colors. Generate offsets here to keep
// the fixture self-contained, independent of fonts and document authoring tools.
function scans() {
  const page = (n: number) => '<< /Type /Page /Parent 2 0 R /Resources << >> /Contents ' + n + ' 0 R >>'
  const paint = (rgb: string) => {
    const data = rgb + ' rg 0 0 80 80 re f\n'
    return '<< /Length ' + data.length + ' >>\nstream\n' + data + 'endstream'
  }
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 80 80] >>',
    page(5),
    page(6),
    paint('1 0 0'),
    paint('0 0 1'),
  ]
  let doc = '%PDF-1.4\n',
    xref = 'xref\n0 7\n0000000000 65535 f \n'
  for (const [i, obj] of objects.entries()) {
    xref += String(doc.length).padStart(10, '0') + ' 00000 n \n'
    doc += String(i + 1) + ' 0 obj\n' + obj + '\nendobj\n'
  }
  return Buffer.from(
    doc + xref + 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + doc.length + '\n%%EOF\n',
  )
}

test('a scan requires explicit page selection and image capability, only that page reaches the selected device', async (t) => {
  const { p, add, upload, prepare, route, downloadPolicy, download } = await project(t, 'PAGE')
  const a = await add('D'),
    b = await add('E', false)
  const name = '扫描件.pdf'
  const pdf = scans()
  const id = await upload(name, pdf)
  const url = p + '/room/messages'
  const input = { ...roomAsk(a, b), ...selected(id, a.id, 2) }
  await owner.post(url, input, undefined, 409)
  await prepare(id, undefined, 422)
  await prepare(id, 3, 422)
  const status = await prepare(id, 2)
  assert.deepEqual(status, { id, page: 2, mode: 'image' })
  await owner.post(url, { ...input, model_pages: { [id]: 1 } }, undefined, 409)
  await owner.post(url, { ...input, model_pages: {} }, undefined, 409)
  const reject = await owner.post(url, { ...input, ...selected(id, b.id, 2) }, undefined, 422)
  assert.equal(reject.error, 'material_unsupported')
  assert.deepEqual((await owner.get(p + '/room')).messages, [])
  await owner.post(url, input)
  const left = await a.start(),
    right = await b.start()
  assert.equal(right.started.materials, undefined)
  const one = await peer.get(route(id) + '/preview?page=1')
  const two = await peer.get(route(id) + '/preview?page=2')
  assert.equal(two.pages, 2)
  assert.equal(two.page, 2)
  assert.match(two.image, /^data:image\/png;base64,/)
  assert.notEqual(one.image, two.image)
  const base64 = two.image.split(',')[1]
  const bytes = Buffer.from(base64, 'base64')
  assert.deepEqual(left.started.materials, [{ name, kind: 'png', page: 2, base64, sha256: hash(bytes) }])
  await peer.get(route(id) + '/download', 403)
  await left.finish([reply])
  await right.finish()
  const png = await upload('原图.png', bytes)
  await prepare(png)
  const payload = { ...roomAsk(a), ...selected(png, a.id) }
  assert.equal((await owner.post(url, payload, undefined, 403)).error, 'material_download')
  await downloadPolicy(true)
  await owner.post(url, payload)
  const raw = await a.start()
  assert.deepEqual(raw.started.materials, [
    { name: '原图.png', kind: 'png', base64, sha256: hash(bytes) },
  ])
  await raw.finish()
  await download(peer, id, name, pdf)
  const revoked = await upload('收回权限.png', bytes)
  await prepare(revoked)
  await owner.post(url, { ...roomAsk(a), ...selected(revoked, a.id) })
  const pending = await a.prepare()
  await downloadPolicy(false)
  pending.confirm()
  await pending.stop()
  assert.equal(
    a.packets.some((x) => x.type === 'start'),
    false,
  )
  await peer.get(route(revoked) + '/download', 403)
})

test('task discussion sends the selected material and binds return files to the reply without dispatching the task', async (t) => {
  const { p, add, upload, prepare, cards, route, unavailable, downloadPolicy, download } = await project(
    t,
    'TALK',
  )
  const a = await add('F', true, true, true)
  const task = await owner.post(p + '/tasks', {
    title: '核对',
    goal: '复核',
    assignee_user_id: owner.me.id,
  })
  const path = p + '/tasks/' + task.id,
    url = path + '/session/messages'
  const id = await upload('问题.txt', 'TASK-PAYLOAD')
  await prepare(id)
  const input = {
    message: '@F 复核',
    mentions: [{ kind: 'agent', id: a.id }],
    ask: [{ id: a.id, start: 0, end: 2 }],
    ...selected(id, a.id),
  }
  await owner.post(url, input, undefined, 200, 'task-msg')
  await owner.post(url, input, undefined, 200, 'task-msg')
  const run = await a.start()
  assert.deepEqual(run.started.materials, [{ kind: 'text', name: '问题.txt', text: 'TASK-PAYLOAD' }])
  const second = { name: '结果.csv', content: 'id,score\n1,100\n' }
  await run.finish([reply, second, replyWorkbook], true)
  const after = await peer.get(path)
  assert.equal(after.stage, task.stage)
  assert.equal(after.attempts.length, 0)
  const history = after.events.filter((e: { event_type: string }) => e.event_type === 'message')
  assert.equal(history.length, 2)
  const [question, answer] = history
  assert.equal(answer.payload_json.reply_to, question.id)
  assert.equal(answer.actor_agent_id, a.id)
  const [source, output, result, excel] = await cards(owner, 'event', question.id, answer.id)
  assert.equal(source.id, id)
  assert.equal(output.parent_id, answer.id)
  assert.equal(result.parent_id, answer.id)
  assert.equal(excel.parent_id, answer.id)
  assert.deepEqual((await owner.get(route(excel.id) + '/preview')).rows, [
    ['名称', '数值'],
    ['结果', '42'],
  ])
  assert.equal((await owner.get(route(output.id) + '/preview')).content, reply.content)
  assert.deepEqual(await cards(owner, 'chat', question.id, answer.id), [])
  await downloadPolicy(true)
  await download(owner, result.id, second.name, second.content)
  const res = await fetch(f.api + route(excel.id) + '/download', { headers: { cookie: peer.cookie } })
  assert.equal(res.status, 200)
  const bytes = Buffer.from(await res.arrayBuffer())
  assert.equal(hash(bytes), excel.content_sha256)
  verifyWorkbook(bytes, replyWorkbook)
  await owner.request('DELETE', url + '/' + question.id, undefined, 1)
  await unavailable(peer, id)
  await peer.request('DELETE', route(output.id))
  await unavailable(owner, output.id)
})

test('anchored comment and return file retain source access rules and stop resolving after the source is withdrawn', async (t) => {
  const { p, add, upload, prepare, cards, route, unavailable } = await project(t, 'NOTE')
  const a = await add('G', true, true, true)
  const space = (await owner.get(p + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const ref = { source_type: 'space', source_ref: space.source_ref, file_path: '草稿.md' }
  const original = await owner.post(p + '/space-files', {
    mode: 'upload',
    space_id: space.source_ref,
    file_path: ref.file_path,
    audience: 'project',
    content_base64: Buffer.from('选中段落\n未选段落').toString('base64'),
  })
  const id = await upload('旁注.txt', 'NOTE-PAYLOAD')
  await prepare(id)
  const url = p + '/comments'
  const msg = await owner.post(url, {
    ...ref,
    body: '@G 复核',
    anchor_json: { type: 'text', quote: '选中段落' },
    mentions_json: [{ type: 'agent', id: a.id }],
    ask: [{ id: a.id, start: 0, end: 2 }],
    ...selected(id, a.id),
  })
  const run = await a.start()
  assert.match(run.offer.context, /选中段落/)
  assert.doesNotMatch(run.offer.context, /未选段落|草稿.md/)
  assert.deepEqual(run.started.materials, [{ kind: 'text', name: '旁注.txt', text: 'NOTE-PAYLOAD' }])
  await run.finish([reply, deck])
  const history = await peer.get(url + '?' + new URLSearchParams(ref))
  assert.equal(history.length, 2)
  assert.equal(history[1].parent_comment_id, msg.id)
  const ids = [msg.id, history[1].id]
  const [input, output, ppt] = await cards(peer, 'comment', ...ids)
  assert.equal(ppt.parent_id, history[1].id)
  assert.equal(ppt.name, deck.name)
  assert.equal(input.id, id)
  assert.equal(output.parent_id, history[1].id)
  assert.equal((await owner.get(route(output.id) + '/preview')).content, reply.content)
  await owner.request('DELETE', p + '/space-files/' + original.id, {
    content_sha256: original.content_sha256,
    membership_id: (await owner.get(p)).membership_id,
  })
  assert.deepEqual(await cards(peer, 'comment', ...ids), [])
  await unavailable(owner, ppt.id)
  await unavailable(peer, id)
  await unavailable(owner, output.id)
})

test('withdrawal between receipt and confirmation delivers no bytes, stops execution and blocks retry', async (t) => {
  const { p, add, upload, prepare, route, cards, unavailable } = await project(t, 'STOP')
  const a = await add('H')
  const id = await upload('撤回.txt', 'EARLY-PAYLOAD')
  await prepare(id)
  const msg = await owner.post(p + '/room/messages', { ...roomAsk(a), ...selected(id, a.id) })
  const run = await a.prepare()
  await owner.request('DELETE', route(id))
  run.confirm()
  assert.equal((await a.next('receipt_status')).action, 'wait')
  await run.stop()
  assert.equal(
    a.packets.some((x) => x.type === 'start'),
    false,
  )
  assert.deepEqual(await cards(owner, 'chat', msg.id), [])
  await unavailable(peer, id)
  const retry = p + '/room/answers/' + run.receipt.attempt_id + '/retry'
  assert.equal((await owner.get(p + '/room')).runs[0].requires_materials, true)
  assert.equal((await owner.post(retry, {}, undefined, 409)).error, 'material_retry')
  assert.equal(
    (await f.pool.query('SELECT FROM discussion_preparations WHERE file_id=$1', [id])).rowCount,
    0,
  )
  assert.equal((await owner.get(p + '/room')).messages.length, 1)
})

test('a running question loses its lease on withdrawal, late replies and files stay unpublished', async (t) => {
  const { p, add, upload, prepare, route } = await project(t, 'LATE')
  const a = await add('I')
  const id = await upload('撤回.txt', 'LATE-PAYLOAD')
  await prepare(id)
  await owner.post(p + '/room/messages', { ...roomAsk(a), ...selected(id, a.id) })
  const run = await a.start()
  await owner.request('DELETE', route(id))
  const { attempt_id, generation } = run.receipt
  const stopped = (
    await f.pool.query('SELECT status,lease_expires_at,question,context FROM answer_runs WHERE id=$1', [
      attempt_id,
    ])
  ).rows[0]
  assert.deepEqual(stopped, { status: 'stopping', lease_expires_at: null, question: '', context: '' })
  const ack = await a.report(run.answer([reply]))
  assert.equal(ack.accepted, false)
  assert.equal(ack.refusal, 'terminal')
  assert.equal((await a.next('interrupt')).attempt_id, attempt_id)
  const proof = {
    signal: 'already_exited' as const,
    pgid: 9991,
    remaining: 0 as const,
    checked_at: new Date().toISOString(),
    observed_pids: [],
  }
  assert.equal(
    (await a.report({ type: 'stopped', attempt_id, generation, message_id: uuid(), proof })).accepted,
    true,
  )
  assert.equal(
    (await f.pool.query('SELECT FROM discussion_files WHERE answer_run_id=$1', [attempt_id])).rowCount,
    0,
  )
  assert.equal((await owner.get(p + '/room')).messages.length, 1)
})

test('wrong device is rejected and an invalid batch cannot publish a partial answer or occupy a slot', async (t) => {
  const { p, add, upload, prepare } = await project(t, 'BATCH')
  const a = await add('J'),
    b = await add('K', false, false)
  const id = await upload('输入.txt', 'BATCH-PAYLOAD')
  await prepare(id)
  const url = p + '/room/messages'
  assert.equal(
    (await owner.post(url, { ...roomAsk(b), ...selected(id, b.id) }, undefined, 422)).error,
    'material_unsupported',
  )
  await owner.post(url, { ...roomAsk(a), ...selected(id, a.id) })
  const run = await a.start()
  const wrong = await b.report(run.answer([reply]))
  assert.equal(wrong.accepted, false)
  assert.equal(wrong.refusal, 'terminal')
  const invalid = run.answer([reply, { name: 'CON.txt', content: 'invalid on Windows' }])
  // Acknowledgement means the report was handled. Inspect the outcome, not just the ACK.
  assert.equal((await a.report(invalid)).accepted, true)
  const { attempt_id } = run.receipt
  const state = (
    await f.pool.query('SELECT status,failure,lease_expires_at FROM answer_runs WHERE id=$1', [
      attempt_id,
    ])
  ).rows[0]
  assert.deepEqual(state, { status: 'failed', failure: 'answer_invalid', lease_expires_at: null })
  assert.equal((await owner.get(p + '/room')).messages.length, 1)
  assert.equal(
    (await f.pool.query('SELECT FROM discussion_files WHERE answer_run_id=$1', [attempt_id])).rowCount,
    0,
  )
  await owner.post(url, roomAsk(a))
  const fresh = await a.start()
  assert.equal(fresh.started.materials, undefined)
  await fresh.finish([reply])
})

test('draft reservations are scoped to one membership and project, a race binds once, rejoin cannot reopen history', async (t) => {
  const { p, invite, root, upload, route, cards, unavailable } = await project(t, 'DRAFT')
  const alt = await owner.post('/projects', { prefix: 'OTHER', name: '另一项目' })
  const other = '/projects/' + alt.id
  const id = await upload('共享.txt', 'ATTACHMENT')
  const payload = { body: '', upload_ids: [id] }
  const url = p + '/room/messages'
  await owner.post(other + '/attachment-uploads/' + id + '/prepare', {}, undefined, 404)
  await owner.post(other + '/room/messages', payload, undefined, 409)
  await peer.post(url, payload, undefined, 409)
  await late.post(root, { name: 'x.txt', base64: 'YQ==' }, undefined, 404)
  const attempt = () =>
    fetch(f.api + url, {
      method: 'POST',
      headers: {
        cookie: owner.cookie,
        'Idempotency-Key': uuid(),
        'Content-Type': 'application/json',
        'X-CSRF-Token': owner.me.csrf_token,
      },
      body: JSON.stringify(payload),
    })
  const attempts = await Promise.all([attempt(), attempt()])
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409])
  await Promise.all(attempts.map((r) => r.json()))
  const { messages } = await peer.get(p + '/room')
  assert.equal(messages.length, 1)
  assert.equal(messages[0].body, '分享了附件')
  assert.equal((await cards(peer, 'chat', messages[0].id))[0].id, id)
  await owner.request('DELETE', route(id) + '?draft=1', undefined, undefined, undefined, 404)
  await owner.get(other + '/attachments/' + id + '/preview', 404)
  assert.equal(
    (await f.pool.query('SELECT FROM answer_runs WHERE message_id=$1', [messages[0].id])).rowCount,
    0,
  )
  const draft = await upload('未发.txt', 'UNSENT', peer)
  const member = p + '/members/' + peer.me.id
  const { impact } = await owner.get(member + '/impact')
  await owner.post(member + '/change', { action: 'remove', impact, replacement: owner.me.id })
  await peer.get(route(id) + '/preview', 404)
  await invite(peer)
  await unavailable(peer, id)
  assert.deepEqual(await cards(peer, 'chat', messages[0].id), [])
  await peer.post(
    url,
    { membership_id: (await peer.get(p)).membership_id, body: '', upload_ids: [draft] },
    undefined,
    409,
  )
  await peer.post(root + '/' + draft + '/prepare', {}, undefined, 404)
  const row = (
    await f.pool.query('SELECT withdrawn_at,bytes FROM discussion_files WHERE id=$1', [draft])
  ).rows[0]
  assert(row.withdrawn_at)
  assert.equal(row.bytes, null)
})

test('text limits apply per attachment and receiver, shared preparations survive until the last authorized start', async (t) => {
  const { p, add, upload, prepare } = await project(t, 'QUOTA')
  const a = await add('L'),
    b = await add('M')
  const values = ['A'.repeat(12000), 'B'.repeat(12000), 'C'.repeat(8000), 'D']
  const ids: string[] = []
  await prepare(await upload('过长.txt', 'x'.repeat(12001)), undefined, 413)
  for (const [i, value] of values.entries()) {
    const id = await upload(i + '.txt', value)
    ids.push(id)
    assert.equal((await prepare(id)).characters, value.length)
  }
  const input = {
    ...roomAsk(a, b),
    upload_ids: ids,
    model_uploads: ids,
    model_recipients: Object.fromEntries(ids.map((id) => [id, [a.id]])),
  }
  const url = p + '/room/messages'
  await owner.post(url, input, undefined, 413)
  assert.deepEqual((await owner.get(p + '/room')).messages, [])
  input.model_recipients[ids[0]] = [a.id, b.id]
  input.model_recipients[ids[3]] = [b.id]
  await owner.post(url, input)
  const prepared = async () =>
    (
      await f.pool.query('SELECT file_id FROM discussion_preparations WHERE file_id=ANY($1::uuid[])', [
        ids,
      ])
    ).rows
      .map((r) => r.file_id)
      .sort()
  const material = (i: number) => ({ kind: 'text', name: i + '.txt', text: values[i] })
  const left = await a.start()
  assert.deepEqual(left.started.materials, [material(0), material(1), material(2)])
  await left.finish()
  assert.deepEqual(await prepared(), [ids[0], ids[3]].sort())
  const right = await b.start()
  assert.deepEqual(right.started.materials, [material(0), material(3)])
  await right.finish()
  assert.deepEqual(await prepared(), [])
})

test('a restart preserves committed bytes and draft state, paused features still permit read and withdrawal', async (t) => {
  const { p, root, upload, prepare, route, cards, download, downloadPolicy, unavailable, add } =
    await project(t, 'RESET')
  const flags = ['LINKER_ATTACHMENT_UPLOADS', 'LINKER_ATTACHMENT_INPUTS', 'LINKER_ATTACHMENT_OUTPUTS']
  for (const key of flags) {
    const original = process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  await downloadPolicy(true)
  const policy = async () => (await owner.get(p + '/my-workspace')).capacity
  const name = '原始数据.bin',
    max = 4 * 1024 * 1024
  const bytes = Buffer.alloc(max, 0xa5)
  const big = await upload(name, bytes)
  await owner.post(root, { name, base64: Buffer.alloc(max + 1).toString('base64') }, undefined, 413)
  const input = await upload('提取.txt', 'abc')
  await prepare(input)
  const msg = await owner.post(p + '/room/messages', { body: '', upload_ids: [big] })
  assert.equal((await policy()).used, max + 3)
  // Simulate an upgrade from the first page constraint without changing existing rows.
  await f.pool.query(`ALTER TABLE discussion_file_runs DROP CONSTRAINT discussion_input_page,
    ADD CONSTRAINT discussion_file_runs_check CHECK (page BETWEEN 1 AND 500 AND kind='png') NOT VALID`)
  await f.restart(false)
  assert.equal((await prepare(input)).characters, 3)
  assert.equal((await cards(peer, 'chat', msg.id))[0].content_sha256, hash(bytes))
  const agent = await add('N')
  const text = await upload('升级.txt', 'UPGRADE-PAYLOAD')
  await prepare(text)
  await owner.post(p + '/room/messages', { ...roomAsk(agent), ...selected(text, agent.id) })
  const run = await agent.start()
  assert.deepEqual(run.started.materials, [{ name: '升级.txt', kind: 'text', text: 'UPGRADE-PAYLOAD' }])
  process.env.LINKER_ATTACHMENT_OUTPUTS = ''
  assert.equal((await agent.report(run.answer([reply]))).accepted, true)
  assert.equal(
    (await f.pool.query('SELECT status FROM answer_runs WHERE id=$1', [run.receipt.attempt_id])).rows[0]
      .status,
    'failed',
  )
  assert.equal((await owner.get(p + '/room')).messages.length, 2)
  for (const key of flags) process.env[key] = ''
  await owner.post(root, { name, base64: 'YQ==' }, undefined, 503)
  await prepare(input, undefined, 503)
  await owner.post(p + '/room/messages', { body: '', upload_ids: [input] }, undefined, 503)
  await download(peer, big, name, bytes)
  await owner.request('DELETE', route(input) + '?draft=1')
  await owner.request('DELETE', route(big))
  await owner.request('DELETE', route(text))
  await unavailable(peer, big)
  assert.equal((await policy()).used, 0)
  assert.equal((await policy()).items, 0)
})

const mid = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }
function splitImage() {
  const canvas = createCanvas(120, 80)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ff0000'
  ctx.fillRect(0, 0, 120, 80)
  ctx.fillStyle = '#00ff00'
  ctx.fillRect(30, 20, 60, 40)
  return canvas.toBuffer('image/png')
}
async function assertPixels(m: unknown, w: number, h: number, channels: number[]) {
  assert.ok(
    m &&
      typeof m === 'object' &&
      'kind' in m &&
      m.kind === 'png' &&
      'base64' in m &&
      typeof m.base64 === 'string' &&
      'sha256' in m,
  )
  const b = Buffer.from(m.base64, 'base64')
  assert.equal(m.sha256, hash(b))
  const img = await loadImage(b)
  assert.deepEqual([img.width, img.height], [w, h])
  const ctx = createCanvas(w, h).getContext('2d')
  ctx.drawImage(img, 0, 0)
  const { data } = ctx.getImageData(0, 0, w, h)
  assert.ok(
    data.every((v, i) => v === channels[i % 4]),
    'a pixel from outside the selected area or wrong page reached the agent',
  )
}
async function assertMaterialLedger() {
  const { catalogSql } = await import(new URL('../scripts/backup-catalog.mjs', import.meta.url).href)
  const { rows } = await f.pool.query(`SELECT tablename name FROM pg_tables WHERE schemaname='public'
    UNION ALL SELECT table_name||'.'||column_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name IN ('space_files','discussion_preparations','discussion_file_runs')`)
  const schema = rows.map((r) => r.name)
  const report = (await f.pool.query(catalogSql(schema))).rows[0].jsonb_build_object
  assert.deepEqual(report.brokenDiscussionMaterials, [])
  assert.deepEqual(report.brokenDiscussionSelections, [])
  assert.throws(() => catalogSql(schema.filter((s) => s !== 'discussion_file_runs.crop')), /incomplete/)
  // Run the actual restore boundary on this isolated fixture with a final
  // rollback. A restored copy must not be able to replay temporary data.
  const { captureSql, restrictSql } = await import(
    new URL('../scripts/recovery-boundary.mjs', import.meta.url).href
  )
  const cut = (await f.pool.query(captureSql(schema))).rows[0].jsonb_build_object
  const restricted = restrictSql(cut, schema)
  assert.match(restricted, /COMMIT;$/)
  const db = await f.pool.connect()
  try {
    await db.query(restricted.slice(0, -'COMMIT;'.length))
    assert.equal(
      (await db.query('SELECT FROM discussion_selections WHERE payload IS NOT NULL')).rowCount,
      0,
    )
    assert.equal((await db.query('SELECT FROM discussion_preparations')).rowCount, 0)
    const after = (await db.query(catalogSql(schema))).rows[0].jsonb_build_object
    assert.deepEqual(after.brokenDiscussionMaterials, [])
    assert.deepEqual(after.brokenDiscussionSelections, [])
  } finally {
    await db.query('ROLLBACK')
    db.release()
  }
  const old = schema.filter((s) => !s.endsWith('.crop') && s !== 'discussion_selections')
  assert.doesNotMatch(catalogSql(old), /p\.crop|FROM discussion_selections/)
}

test('only the selected image pixels reach one device; a changed region never falls back to the original', async (t) => {
  const { p, add, root, upload, cards, downloadPolicy } = await project(t, 'BOX')
  await downloadPolicy(false)
  const a = await add('RA'),
    b = await add('RB')
  const bytes = splitImage()
  const fid = await upload('private-outside.png', bytes)
  const draft = root + '/' + fid,
    route = p + '/room/messages'
  await peer.post(draft + '/preview', { page: 1 }, undefined, 404)
  assert.equal((await owner.post(draft + '/preview', { page: 1 })).format, 'image')
  await owner.post(draft + '/prepare', { crop: { ...mid, x: 0.8 } }, undefined, 422)
  await owner.post(draft + '/prepare', { crop: mid, page: 1 }, undefined, 422)
  await owner.post(draft + '/prepare', { crop: mid })
  const m = { ...roomAsk(a, b), ...selected(fid, a.id) }
  await owner.post(route, m, undefined, 409)
  await owner.post(route, { ...m, model_crops: { [fid]: { ...mid, y: 0 } } }, undefined, 409)
  const ask = await owner.post(route, { ...m, model_crops: { [fid]: mid } })
  await owner.post(draft + '/preview', { page: 1 }, undefined, 404)
  await assertMaterialLedger()
  const l = await a.start(),
    r = await b.start()
  assert.equal(l.started.materials?.length, 1)
  assert.doesNotMatch(JSON.stringify(l.started), /private-outside/)
  await assertPixels(l.started.materials?.[0], 60, 40, [0, 255, 0, 255])
  assert.equal(r.started.materials, undefined)
  await l.finish()
  await r.finish()
  assert.deepEqual((await cards(owner, 'chat', ask.id))[0].inputs[0].crop, mid)
  assert.equal(
    (await f.pool.query('select 1 from discussion_preparations where file_id=$1', [fid])).rowCount,
    0,
  )
})
test('PDF crop retains the requested page, strips the file name and cannot be changed after preparation', async (t) => {
  const { p, add, upload, root } = await project(t, 'PDFA')
  const a = await add('PageAgent')
  const id = await upload('private-outside.pdf', scans())
  const data = { ...roomAsk(a), ...selected(id, a.id, 2), model_crops: { [id]: mid } }
  const path = root + '/' + id
  assert.equal((await owner.post(path + '/preview', { page: 2 })).page, 2)
  await owner.post(path + '/prepare', { crop: mid }, undefined, 422)
  await owner.post(path + '/prepare', { page: 2, crop: mid })
  await owner.post(p + '/room/messages', { ...data, model_pages: { [id]: 1 } }, undefined, 409)
  await owner.post(p + '/room/messages', data)
  const { started, finish } = await a.start()
  assert.doesNotMatch(JSON.stringify(started), /private-outside/)
  const [out] = started.materials!
  assert.ok(out.kind === 'png' && out.page === 2)
  await assertPixels(out, 720, 720, [0, 0, 255, 255])
  await finish()
})
test('selection-only note publishes a detached PNG without model inputs and retires its draft atomically', async (t) => {
  const { p, upload, root, route, cards, unavailable, downloadPolicy, download } = await project(
    t,
    'CUT',
  )
  await downloadPolicy(true)
  const before = process.env.LINKER_ATTACHMENT_INPUTS
  t.after(() => {
    if (before === undefined) delete process.env.LINKER_ATTACHMENT_INPUTS
    else process.env.LINKER_ATTACHMENT_INPUTS = before
  })
  process.env.LINKER_ATTACHMENT_INPUTS = 'off'
  const capacity = async () => (await owner.get(p + '/my-workspace')).capacity
  const bytes = Buffer.concat([splitImage(), Buffer.from('OUTSIDE-METADATA')])
  const id = await upload('secret-original.png', bytes)
  const draft = root + '/' + id
  const url = p + '/room/messages'
  const entry = { id, selection_only: true, crop: mid }
  const message = { body: '', upload_ids: [entry] }
  await owner.post(url, message, undefined, 409)
  await owner.post(draft + '/preview', {})
  await owner.post(draft + '/prepare', {}, undefined, 503)
  await owner.post(draft + '/prepare', { crop: mid })
  await peer.post(url, message, undefined, 409)
  await owner.post(url, { ...message, upload_ids: [entry, id] }, undefined, 422)
  await owner.post(
    url,
    { ...message, upload_ids: [{ ...entry, crop: { ...mid, x: 0 } }] },
    undefined,
    409,
  )
  // A later binding failure must leave the same crop available for retry.
  await owner.post(url, { ...message, upload_ids: [entry, uuid()] }, undefined, 409)
  assert.equal((await capacity()).used, bytes.length)
  assert.equal((await owner.get(p + '/room')).messages.length, 0)
  const sent = await owner.post(url, message, undefined, 200, 'cut-commit')
  assert.deepEqual(await owner.post(url, message, undefined, 200, 'cut-commit'), sent)
  await owner.post(url, { ...message, upload_ids: [id] }, undefined, 409)
  await owner.post(draft + '/preview', {}, undefined, 404)
  for (const user of [owner, peer]) await unavailable(user, id)
  const [file] = await cards(peer, 'chat', sent.id)
  assert(file.selection_only && file.allow_download && file.id !== id)
  assert.match(file.name, /^selection-[a-f0-9]{8}\.png$/)
  const preview = await peer.get(route(file.id) + '/preview')
  assert.equal(preview.format, 'image')
  const base64 = preview.image.split(',')[1]
  const png = Buffer.from(base64, 'base64')
  assert(!png.includes('OUTSIDE-METADATA'))
  await assertPixels({ kind: 'png', base64, sha256: file.content_sha256 }, 60, 40, [0, 255, 0, 255])
  await download(peer, file.id, file.name, png)
  const quote = await peer.post(url, { body: '收到', reply_to: sent.id })
  assert.deepEqual(await cards(peer, 'chat', quote.id), [])
  const visible = JSON.stringify([file, preview, await peer.get(p + '/room')])
  for (const hidden of [id, hash(bytes), 'secret-original']) assert(!visible.includes(hidden))
  assert.equal((await capacity()).used, png.length)
  assert.equal((await capacity()).items, 1)
  const draftRow = (
    await f.pool.query('SELECT bytes,ordinal,withdrawn_at FROM discussion_files WHERE id=$1', [id])
  ).rows[0]
  assert(draftRow.withdrawn_at && !draftRow.bytes && draftRow.ordinal === null)
  assert.equal(
    (
      await f.pool.query('SELECT FROM discussion_preparations WHERE file_id=ANY($1::uuid[])', [
        [id, file.id],
      ])
    ).rowCount,
    0,
  )
  assert.equal(
    (await f.pool.query('SELECT FROM answer_runs WHERE message_id=$1', [sent.id])).rowCount,
    0,
  )
  await owner.request('DELETE', route(file.id))
  await unavailable(peer, file.id)
  assert.equal((await capacity()).items, 0)
})

test('selection-only PDF shares exactly the same crop with readers and two devices under a download ban', async (t) => {
  const { p, add, upload, root, cards, route, downloadPolicy, download, unavailable } = await project(
    t,
    'CUTPDF',
  )
  await downloadPolicy(false)
  const a = await add('CutA'),
    b = await add('CutB'),
    c = await add('NoGrant')
  const pdf = scans()
  const id = await upload('secret-other-pages.pdf', pdf)
  const entry = { id, selection_only: true, crop: mid, page: 2 }
  const url = p + '/room/messages'
  const msg = {
    ...roomAsk(a, b, c),
    upload_ids: [entry],
    model_uploads: [id],
    model_recipients: { [id]: [a.id, b.id] },
  }
  await owner.post(root + '/' + id + '/prepare', { page: 2, crop: mid })
  await owner.post(url, { ...msg, upload_ids: [{ ...entry, page: 1 }] }, undefined, 409)
  await owner.post(url, { ...msg, model_pages: { [id]: 1 } }, undefined, 422)
  await owner.post(url, { ...msg, model_recipients: { [id]: [uuid()] } }, undefined, 403)
  const ask = await owner.post(url, msg)
  await unavailable(peer, id)
  const [file] = await cards(peer, 'chat', ask.id)
  assert(file.selection_only && !file.allow_download && !file.inputs)
  await peer.get(route(file.id) + '/download', 403)
  const preview = await peer.get(route(file.id) + '/preview?page=1')
  assert.equal(preview.format, 'image')
  assert(preview.image && !preview.pages && !preview.page)
  const ownerFile = (await cards(owner, 'chat', ask.id))[0]
  assert.equal(ownerFile.inputs.length, 2)
  assert(ownerFile.inputs.every((i: { crop?: unknown; page: unknown }) => !i.crop && !i.page))
  await assertMaterialLedger()
  const [left, right, skipped] = await Promise.all([a.start(), b.start(), c.start()])
  assert.equal(skipped.started.materials, undefined)
  assert.deepEqual(left.started.materials, right.started.materials)
  const [out] = left.started.materials!
  assert(out.kind === 'png' && !out.page && out.name === file.name)
  assert.equal(file.content_sha256, out.sha256)
  await assertPixels(out, 720, 720, [0, 0, 255, 255])
  const visible = JSON.stringify([
    file,
    ownerFile,
    preview,
    left.started,
    right.started,
    skipped.started,
  ])
  for (const hidden of [id, hash(pdf), 'secret-other-pages']) assert(!visible.includes(hidden))
  await left.finish()
  await right.finish()
  await skipped.finish()
  await downloadPolicy(true)
  await download(peer, file.id, file.name, Buffer.from(out.base64, 'base64'))
  await owner.request('DELETE', url + '/' + ask.id, undefined, ask.version)
  await unavailable(peer, file.id)
})

test('mixed attachments replace reservations at the item limit and cannot claim a crop by filename', async (t) => {
  const { p, add, upload, root, route, prepare, cards, downloadPolicy } = await project(t, 'MIXED')
  const agent = await add('Checked')
  await downloadPolicy(false)
  const original = await upload('selection-12345678.png', splitImage())
  const id = await upload('unshared.png', splitImage())
  const entry = { id, selection_only: true, crop: mid }
  await prepare(original)
  await owner.post(root + '/' + id + '/prepare', { crop: mid })
  const capacity = async () => (await owner.get(p + '/my-workspace')).capacity
  const { max_items, items } = await capacity()
  await f.pool.query(
    `INSERT INTO discussion_files(project_id,created_by,name,size,bytes,content_sha256)
     SELECT project_id,created_by,'filler.txt',0,''::bytea,encode(sha256(''::bytea),'hex')
     FROM discussion_files CROSS JOIN generate_series(1,$2::int) WHERE id=$1`,
    [id, max_items - items],
  )
  const url = p + '/room/messages'
  const both = { ...roomAsk(agent), upload_ids: [entry, original] }
  await owner.post(url, { ...selected(original, agent.id), ...both }, undefined, 403)
  assert.equal((await capacity()).items, max_items)
  const sent = await owner.post(url, { ...selected(id, agent.id), ...both })
  const [first, second] = await cards(peer, 'chat', sent.id)
  assert(first.selection_only && first.id !== id && !second.selection_only && second.id === original)
  assert.equal((await capacity()).items, max_items)
  assert.equal((await capacity()).used, first.size + second.size)
  const pending = await agent.prepare()
  await owner.request('DELETE', route(first.id))
  pending.confirm()
  await pending.stop()
  assert.equal(
    agent.packets.some((x) => x.type === 'start'),
    false,
  )
  assert.equal((await capacity()).items, max_items - 1)
})

test('workspace crop grant follows a pinned root and needs renewed consent on every reply', async (t) => {
  const { p, add } = await project(t, 'SECTION')
  const a = await add('K')
  const space = (await owner.get(p + '/files')).sources.find(
    (x: { scope: string }) => x.scope === 'project',
  )
  const bytes = splitImage()
  await owner.post(p + '/space-files', {
    mode: 'upload',
    space_id: space.source_ref,
    file_path: 'private-outside.png',
    audience: 'project',
    content_base64: bytes.toString('base64'),
  })
  const anchor = { type: 'image', rect: mid }
  const route = p + '/comments'
  const q = {
    source_type: 'space',
    source_ref: space.source_ref,
    binding_id: space.binding_id,
    file_path: 'private-outside.png',
    content_sha256: hash(bytes),
    body: '@K 复核',
    mentions_json: [{ type: 'agent', id: a.id }],
    ask: [{ id: a.id, start: 0, end: 2 }],
  }
  const share_selection = { anchor, recipients: [a.id] }
  await owner.post(
    route,
    {
      ...q,
      anchor_json: anchor,
      share_selection: { ...share_selection, anchor: { ...anchor, rect: { ...mid, x: 0 } } },
    },
    undefined,
    409,
  )
  const root = await owner.post(route, { ...q, anchor_json: anchor, share_selection })
  const first = await a.start()
  assert.doesNotMatch(JSON.stringify([first.offer, first.started]), /private-outside/)
  await assertPixels(first.started.materials?.[0], 60, 40, [0, 255, 0, 255])
  await assertMaterialLedger()
  await first.finish()
  const record = (
    await f.pool.query('select payload,anchor from discussion_selections where run_id=$1', [
      first.receipt.attempt_id,
    ])
  ).rows[0]
  assert.equal(record.payload, null)
  assert.deepEqual(record.anchor, anchor)
  const historyUrl =
    route +
    '?' +
    new URLSearchParams({ source_type: q.source_type, source_ref: q.source_ref, file_path: q.file_path })
  assert.deepEqual((await owner.get(historyUrl))[0].selection_recipients, ['K · @reviewer'])
  assert.equal((await peer.get(historyUrl))[0].selection_recipients, undefined)
  await assertMaterialLedger()
  await owner.post(route, { ...q, parent_comment_id: root.id })
  const noConsent = await a.start()
  assert.equal(noConsent.started.materials, undefined)
  await noConsent.finish()
  await owner.post(route, { ...q, parent_comment_id: root.id, share_selection })
  const again = await a.start()
  await assertPixels(again.started.materials?.[0], 60, 40, [0, 255, 0, 255])
  await again.finish()
})
test('workspace cell grants expose one cached value only, never adjacent or hidden cells', async (t) => {
  const { p, add } = await project(t, 'CELL')
  const a = await add('X')
  const space = (await owner.get(p + '/files')).sources.find(
    (x: { scope: string }) => x.scope === 'project',
  )
  const bytes = workbook(true)
  await owner.post(p + '/space-files', {
    mode: 'upload',
    space_id: space.source_ref,
    file_path: 'sensitive-title.xlsx',
    audience: 'project',
    content_base64: bytes.toString('base64'),
  })
  const source = {
    source_type: 'space',
    source_ref: space.source_ref,
    binding_id: space.binding_id,
    file_path: 'sensitive-title.xlsx',
    content_sha256: hash(bytes),
  }
  const route = p + '/comments'
  const ask = {
    ...source,
    body: '@X 复核',
    mentions_json: [{ type: 'agent', id: a.id }],
    ask: [{ id: a.id, start: 0, end: 2 }],
  }
  const anchor_json = { type: 'xlsx', sheet: '复核', page: 2, cell: 'AA51' }
  const req = (cell: string) => ({
    ...ask,
    anchor_json: { ...anchor_json, cell },
    share_selection: { anchor: { ...anchor_json, cell }, recipients: [a.id] },
  })
  await owner.post(route, req('E3'), undefined, 422)
  await owner.post(route, req('AA51'))
  const { offer, started, finish } = await a.start()
  assert.doesNotMatch(JSON.stringify([offer, started]), /sensitive-title|内部|9999|46\+46/)
  assert.deepEqual(started.materials, [
    {
      kind: 'text',
      name: 'cell.json',
      text: JSON.stringify({ sheet: '复核', cell: 'AA51', value: '92' }),
    },
  ])
  await finish()
})
