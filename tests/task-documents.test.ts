import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { device, type Detail, type Device, type Gateway, type Job, type Report } from '@linker/contracts'
import { deliveryLink } from '../apps/web/src/file-links.ts'
import { collectDelivery, parseOutput } from '../apps/connector/src/delivery.ts'
import { fixture } from './harness.ts'
import { verifyWorkbook } from './office-fixture.ts'
import { originals, runDocumentTask, setupDocumentTask } from './task-documents.ts'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const receipt = (job: Job) => ({
  generation: job.generation,
  attempt_id: job.attempt_id,
  auth_version: job.auth_version,
})
const text = { name: 'note.md', content_base64: 'eA==' }
const report = (job: Job): Extract<Report, { type: 'delivery' }> => ({
  type: 'delivery',
  generation: job.generation,
  attempt_id: job.attempt_id,
  external_session_id: crypto.randomUUID(),
  message_id: crypto.randomUUID(),
  summary: '核对完成',
  files: originals(80).map((v) => ('content' in v ? text : v)),
})

test('task documents reject paths, disguised binaries and collisions before staging text', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'task-docs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = originals(80)
  assert.deepEqual(parseOutput(JSON.stringify({ summary: '完成', files })), { summary: '完成', files })
  assert.throws(() => collectDelivery(dir, { summary: '完成', files }))
  for (const invalid of [
    { name: 'x.docx', content: 'binary' },
    { name: 'x.docx', content_base64: 'eA==' },
    { ...files[0], name: '../report.docx' },
    { ...files[0], url: 'file:///tmp/data' },
    { ...files[0], name: 'CON.docx' },
    { ...files[0], name: '结果.DOCX' },
    { ...files[0], name: 'x.docx', title: 'C:\\Users\\owner\\private' },
    { ...files[0], name: 'x.pdf', title: 'sandbox:/mnt/data/f.pdf' },
    { ...files[0], name: 'x.png' },
    { name: 'x.png', base64: 'test' },
  ])
    assert.throws(() => {
      const raw = JSON.stringify({ summary: 'bad', files: [...files, invalid] })
      parseOutput(raw)
      collectDelivery(dir, JSON.parse(raw), true)
    })
  assert.throws(() =>
    collectDelivery(
      dir,
      {
        summary: 'bad',
        report: 'extra',
        files: [...files, { name: 'z.md', content: 'x' }, { name: 'a.txt', content: 'x' }],
      },
      true,
    ),
  )
  assert.deepEqual(readdirSync(dir), [])
  const wire = collectDelivery(dir, { summary: '完成', files }, true)
  assert.deepEqual(readdirSync(dir), ['原文.md'])
  assert.deepEqual(wire[0], files[0])
  assert.deepEqual(wire[1], {
    name: '原文.md',
    content_base64: Buffer.from('得分为 80').toString('base64'),
  })
})

test('paired Connector freezes all five document formats alongside text across review, rework and restart', async (t) => {
  const f = await fixture()
  const { owner, peer, id, p, create, downloads, stop, inbox, agent } = await runDocumentTask(f)
  t.after(async () => {
    await stop()
    await f.close()
  })
  const stranger = await f.login('outsider', 83713)
  const task = await create()
  const path = p + '/tasks/' + task.id
  async function round(n: number) {
    for (let i = 0; i < 220; i++) {
      const detail: Detail = await owner.get(path)
      if (detail.deliveries.length === n) {
        assert.equal(detail.stage, 'in_review')
        return detail
      }
      assert.notEqual(detail.stage, 'todo', JSON.stringify(detail.events.at(-1)))
      await delay(100)
    }
    assert.fail('Missing delivery ' + n)
  }
  const first = await round(1)
  const initial = first.deliveries[0]
  const files = initial.evidence_manifest_json
  assert.deepEqual(
    files.map((file) => file.name),
    originals(80).map((file) => file.name),
  )
  assert.deepEqual(
    files.map((file) => !!file.generated),
    [true, false, true, true, true, true],
  )
  const url = (n: number, i: number, action: string) =>
    p + '/files/' + action + '?' + deliveryLink(id, 'DOC-1', n, files[i], i).split('/files/')[1]
  await stranger.get(url(1, 0, 'content'), 404)
  await peer.get(url(1, 0, 'download'), 403)
  await owner.get(path + '/deliveries/1/evidence/' + files[0].sha256, 403)
  await peer.post(path + '/deliveries/1/review', { decision: 'approved' }, first.version, 403)
  await downloads(true)
  for (const [i, file] of files.entries()) {
    const preview = await owner.get(url(1, i, 'content'))
    assert.equal(preview.preview_error, undefined, file.name + ': ' + preview.preview_error)
    assert.equal(preview.content_sha256, file.sha256)
    assert.equal(preview.format, ['docx', 'markdown', 'xlsx', 'pptx', 'pdf', 'image'][i])
    if (i === 1) assert.equal(preview.content, '得分为 80')
    else if (i === 2)
      assert.deepEqual(preview.rows, [
        ['分组', '得分'],
        ['A', '80'],
      ])
    else if (preview.content) assert.match(preview.content, /得分为 80/)
    else assert.match(preview.image, /^data:image\/png;base64,/)
    const res = await fetch(f.api + url(1, i, 'download'), { headers: { cookie: peer.cookie } })
    assert.equal(res.status, 200)
    if (file.generated)
      assert.equal(
        res.headers.get('content-disposition'),
        "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
      )
    const bytes = Buffer.from(await res.arrayBuffer())
    assert.equal(hash(bytes), file.sha256)
    assert.equal(bytes.length, file.size)
    assert.deepEqual(bytes, readFileSync(join(f.evidenceDir, file.sha256)))
    if (i === 2) verifyWorkbook(bytes, originals(80)[2])
    assert.equal(file.source_ref, 'attempt/' + initial.attempt_id)
  }
  await owner.post(
    path + '/deliveries/1/review',
    { decision: 'rejected', rework_mode: 'rerun', comment: '修订得分' },
    first.version,
  )
  const second = await round(2)
  assert.equal(second.deliveries[0].review_decision, 'rejected')
  assert.deepEqual(second.deliveries[0].evidence_manifest_json, files)
  const revised = second.deliveries[1]
  assert.equal(revised.summary, '已修订')
  assert.notEqual(revised.attempt_id, initial.attempt_id)
  for (const [i, file] of revised.evidence_manifest_json.entries())
    assert.notEqual(file.sha256, files[i].sha256)
  await owner.get(url(2, 2, 'content'), 409)
  await owner.post(path + '/deliveries/1/review', { decision: 'approved' }, second.version, 409)
  await owner.post(path + '/deliveries/2/review', { decision: 'approved' }, second.version)
  await downloads(false)
  assert.equal(inbox.ownerReports().length, 0)
  const before = readdirSync(f.evidenceDir)
  const failed = await owner.post(p + '/tasks', {
    title: '超限分段',
    goal: '逐行生成段落',
    assignee_agent_id: agent.id,
    dispatch: true,
  })
  for (let i = 0; i < 200 && !inbox.ownerReports().length; i++) await delay(100)
  const [local] = inbox.ownerReports()
  assert.equal(local?.reason, 'too_large')
  const retained = JSON.parse(inbox.ownerReport(String(local.message_id))!)
  assert.equal(retained.files[0].sections[0].text, 'x\n'.repeat(2100))
  assert.equal(retained.files.length, files.length)
  assert.equal((await owner.get(p + '/tasks/' + failed.id)).stage, 'todo')
  assert.deepEqual(readdirSync(f.evidenceDir), before)
  await f.restart(false)
  assert.equal((await owner.get(path)).stage, 'done')
  assert.equal((await owner.get(url(1, 2, 'content'))).rows[1][1], '80')
  await peer.get(url(1, 2, 'download'), 403)
  assert.equal(inbox.ownerReports().length, 1)
})

test('first offer gates task documents, failed batches release slots, and durable replays keep one original', async (t) => {
  const f = await fixture()
  const { owner, p, create, cred } = await setupDocumentTask(f)
  const sockets: WebSocket[] = []
  t.after(async () => {
    for (const s of sockets) s.terminate()
    await f.close()
  })
  async function connect(documents: boolean) {
    const ws = new WebSocket(cred.url + '/api/v1/connector')
    sockets.push(ws)
    const packets: Gateway[] = []
    ws.on('message', (raw) => packets.push(JSON.parse(raw.toString())))
    const send = (msg: Device) => ws.send(JSON.stringify(msg))
    async function next<T extends Gateway['type']>(type: T) {
      for (let i = 0; i < 650; i++) {
        const index = packets.findIndex((msg) => msg.type === type)
        if (index >= 0) return packets.splice(index, 1)[0] as Extract<Gateway, { type: T }>
        await delay(20)
      }
      assert.fail('Missing ' + type + ', received ' + packets.map((msg) => msg.type))
    }
    await once(ws, 'open')
    send({
      type: 'hello',
      device_token: cred.device_token,
      capabilities: {
        kind: 'claude',
        version: 'test',
        slots: 1,
        resume: true,
        reliable_receipts: true,
        discussion_documents: true,
        ...(documents && { task_documents: true }),
      },
    })
    await next('reconcile')
    send({ type: 'reconcile', active: [] })
    await next('heartbeat')
    const start = async (job: Job) => {
      send({ type: 'received', ...receipt(job) })
      send({ type: 'confirm_start', ...receipt(job), start_id: (await next('prepare_start')).start_id })
      assert.equal((await next('start')).attempt_id, job.attempt_id)
      return report(job)
    }
    const deliver = async (msg: Report) => {
      send(msg)
      const ack = await next('ack')
      assert.equal(ack.message_id, msg.message_id)
      return ack
    }
    return { send, next, start, deliver, ws }
  }
  const old = await connect(false)
  await create()
  const legacy = await old.next('dispatch')
  assert.equal(legacy.task_documents, undefined)
  old.ws.close()
  const active = await connect(true)
  assert.deepEqual(await active.next('dispatch'), legacy)
  const previous = await active.start(legacy)
  assert.equal((await active.deliver(previous)).code, 'forbidden')
  assert.equal(
    (await active.deliver({ ...previous, message_id: crypto.randomUUID(), files: [text] })).accepted,
    true,
  )
  const failed = await create()
  const badOffer = await active.next('dispatch')
  assert.equal(badOffer.task_documents, true)
  const bad = await active.start(badOffer)
  assert(!device.safeParse({ ...bad, files: [{ ...bad.files[0], content_base64: 'eA==' }] }).success)
  const forged = { ...bad, files: [{ ...text, name: 'x.pdf' }] }
  assert.equal((await active.deliver(forged)).accepted, false)
  const before = readdirSync(f.evidenceDir)
  const tooLarge = {
    ...bad,
    files: [text, { name: 'long.docx', title: 'x', sections: [{ text: 'x\n'.repeat(2100) }] }],
  }
  const failure = await active.deliver(tooLarge)
  assert.equal(failure.refusal, 'terminal')
  assert.equal(failure.code, 'too_large')
  assert.deepEqual(await active.deliver(tooLarge), failure)
  assert.deepEqual(readdirSync(f.evidenceDir), before)
  const rejected = await owner.get(p + '/tasks/' + failed.id)
  assert.equal(rejected.stage, 'todo')
  assert.equal(rejected.deliveries.length, 0)
  // Device-provided text alone fits the limit. The rendered chart puts
  // the whole batch over 5 MiB and must roll back both text originals.
  await create()
  const full = await active.start(await active.next('dispatch'))
  const sized = (mib: number) => ({
    name: mib + '.txt',
    content_base64: Buffer.alloc(mib * 1024 * 1024, 'x').toString('base64'),
  })
  const exceeded = await active.deliver({ ...full, files: [sized(4), sized(1), full.files[5]] })
  assert.equal(exceeded.code, 'too_large')
  assert.deepEqual(readdirSync(f.evidenceDir), before)

  const paused = await create()
  const held = await active.start(await active.next('dispatch'))
  const policy = process.env.LINKER_ATTACHMENT_OUTPUTS
  try {
    process.env.LINKER_ATTACHMENT_OUTPUTS = 'off'
    assert.equal((await active.deliver(held)).code, 'forbidden')
    assert.equal((await owner.get(p + '/tasks/' + paused.id)).stage, 'todo')
    assert.deepEqual(readdirSync(f.evidenceDir), before)
    await create()
    const limited = await active.next('dispatch')
    assert.equal(limited.task_documents, undefined)
    const plain = await active.start(limited)
    assert((await active.deliver({ ...plain, files: [text] })).accepted)
  } finally {
    if (policy === undefined) delete process.env.LINKER_ATTACHMENT_OUTPUTS
    else process.env.LINKER_ATTACHMENT_OUTPUTS = policy
  }
  const next = await create()
  const offer = await active.next('dispatch')
  const msg = await active.start(offer)
  f.context.recovery = true
  assert.equal((await active.deliver(msg)).refusal, 'retry')
  assert.deepEqual(readdirSync(f.evidenceDir), before)
  f.context.recovery = false
  assert((await active.deliver(msg)).accepted)
  const saved = readdirSync(f.evidenceDir)
  assert((await active.deliver(msg)).accepted)
  assert.equal((await active.deliver({ ...msg, summary: 'changed' })).code, 'conflict')
  active.send({ type: 'report_check', ...receipt(offer), report_id: msg.message_id })
  assert.equal((await active.next('report_status')).action, 'accepted')
  assert.equal((await owner.get(p + '/tasks/' + next.id)).deliveries.length, 1)
  assert.deepEqual(readdirSync(f.evidenceDir), saved)
})
