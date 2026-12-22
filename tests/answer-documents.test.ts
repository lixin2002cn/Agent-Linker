import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { answerFile, type AnswerFile } from '@linker/contracts'
import { Adapter } from '../apps/connector/src/adapter.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { renderOutputs } from '../apps/server/src/answer-outputs.ts'
import { sheetPreview } from '../apps/server/src/office.ts'
import { pdfPageText } from '../apps/server/src/preview.ts'
import { verifyWorkbook } from './office-fixture.ts'

const untrusted = 'A < B & "C" </x>'
const article = { title: '中文实验小结', sections: [{ heading: '结果', text: untrusted }] }
const samples: AnswerFile[] = [
  { name: '小结.docx', ...article },
  { name: '小结.pdf', ...article },
  {
    name: '组别.xlsx',
    sheets: [
      {
        name: '结果',
        rows: [
          ['组别', '分数', '达标'],
          ['A', 82, false],
          ['B', 91, true],
        ],
      },
      { name: '备注', rows: [[untrusted], ['=1+2']] },
    ],
  },
  {
    name: '汇报.pptx',
    slides: [
      { title: '概述', points: ['实验结果'] },
      { title: '结论', points: [untrusted] },
    ],
  },
  {
    name: '绘图.png',
    width: 100,
    height: 100,
    shapes: [
      { type: 'rect', x: 10, y: 20, width: 10, height: 10, color: '#003355' },
      { type: 'text', x: 20, y: 30, text: '说明', size: 18, color: '#111111' },
    ],
  },
  { name: '图表.png', chart: { type: 'bar', title: '得分', labels: ['A', 'B'], values: [82, 91] } },
  { name: '笔记.md', content: '原始数据' },
]

test('answer specs reject extension spoofing, paths, markup fields, bad cells and unbounded drawings', () => {
  const reject = [
    { name: 'record.docx', content: 'not a docx' },
    { name: '../data.xlsx', sheets: [{ name: '表', rows: [[1]] }] },
    { name: 'image.png', base64: 'iVBORw0KGgo=' },
    { ...samples[0], source: '/tmp/private' },
    { ...samples[0], name: 'file.docm' },
    { ...samples[1], sections: [{ text: 'hello\u0000' }] },
    { ...samples[2], sheets: [{ name: '表', rows: [[{ type: 'Formula', value: '=1' }]] }] },
    {
      ...samples[2],
      sheets: [
        { name: 'A', rows: [[1]] },
        { name: 'a', rows: [[2]] },
      ],
    },
    {
      ...samples[2],
      sheets: [{ name: '表', rows: [['x'.repeat(4000)]].flatMap((r) => Array(19).fill(r)) }],
    },
    { ...samples[3], slides: [{ title: '幻灯片', points: [], xml: '<link/>' }] },
    { ...samples[4], width: 1234567 },
    { ...samples[4], shapes: [{ type: 'image', url: 'file:///tmp/data.png' }] },
    { ...samples[5], chart: { type: 'line', title: 'A', labels: ['A', 'B'], values: [1] } },
  ]
  for (const input of reject) assert.equal(answerFile.safeParse(input).success, false)
})

test('read-only CLI documents survive the outbox, render as editable Office, searchable PDF and raster graphics', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'linker-docs-'))
  const inbox = new Inbox(home)
  t.after(() => {
    inbox.close()
    rmSync(home, { recursive: true, force: true })
  })
  const adapter = new Adapter(inbox, {
    kind: 'claude',
    executable: resolve('tests/fixtures/cli.mjs'),
    slots: 1,
    dirs: {},
  })
  adapter.probe()
  assert.equal((await adapter.capabilities()).discussion_documents, true)
  async function run(context: string, rich = true) {
    await adapter.start({
      type: 'answer_dispatch',
      attempt_id: crypto.randomUUID(),
      agent_id: crypto.randomUUID(),
      generation: 1,
      auth_version: 1,
      kind: 'claude',
      question: 'test document reply',
      context,
      file_reply: true,
      ...(rich && { document_reply: true as const }),
    })
    return inbox.pending().at(-1)
  }
  const raw = JSON.stringify({ answer: '完成', files: samples })
  const report = await run(raw)
  assert(report?.type === 'answered' && report.files)
  assert.deepEqual(report.files, samples)
  inbox.refuse(report.message_id, 'retry', true)
  assert.deepEqual(inbox.report(report.message_id), report)
  const outputs = await renderOutputs(report.files)
  assert.deepEqual(
    outputs.map((f) => f.name),
    samples.map((f) => f.name),
  )
  const [word, pdf, xlsx, ppt, png, chart, md] = outputs.map((f) => f.bytes)
  verifyWorkbook(xlsx, samples[2])
  // Reuse the production OOXML preflight, including its external reference
  // and macro checks. Confirm that the model text is text, not XML.
  for (const [input, kind, part] of [
    [word, 'docx', 'word/document.xml'],
    [ppt, 'pptx', 'ppt/slides/slide2.xml'],
    [xlsx, 'xlsx', 'xl/worksheets/sheet2.xml'],
  ] as const) {
    const inspected = execFileSync(
      '/usr/bin/python3',
      [
        '-I',
        '-B',
        '-c',
        [
          'import runpy,sys,xml.etree.ElementTree as ET',
          'm=runpy.run_path("apps/server/src/office_worker.py")',
          'parts=m["package"](sys.argv[1], True)',
          'root=ET.fromstring(parts[sys.argv[2]])',
          'assert root.find(".//{*}f") is None',
          'print("".join(root.itertext()))',
        ].join('\n'),
        kind,
        part,
      ],
      { input },
    ).toString()
    if (kind !== 'xlsx') assert(inspected.includes(untrusted))
  }
  const first = await sheetPreview(xlsx, 1)
  assert.deepEqual(first.rows, [
    ['组别', '分数', '达标'],
    ['A', '82', 'FALSE'],
    ['B', '91', 'TRUE'],
  ])
  assert.deepEqual((await sheetPreview(xlsx, 2)).rows, [[untrusted], ['=1+2']])
  const text = (await pdfPageText(pdf, 1)).text
  assert.match(text, /中文实验小结/)
  assert(text.includes(untrusted))
  const ctx = createCanvas(100, 100).getContext('2d')
  ctx.drawImage(await loadImage(png), 0, 0)
  assert.deepEqual([...ctx.getImageData(11, 21, 1, 1).data], [0, 51, 85, 255])
  const bars = await loadImage(chart)
  assert.equal(bars.width, 1200)
  assert.equal(bars.height, 720)
  assert.equal(md.toString(), '原始数据')
  inbox.ack(report.message_id)
  assert(!inbox.report(report.message_id))
  for (const invalid of [
    await run(raw, false),
    await run(raw.slice(0, -7)),
    await run(JSON.stringify({ answer: home + '/local-file.xlsx' })),
    await run(JSON.stringify({ answer: '[报告](sandbox:/mnt/data/file.docx)' })),
    await run(
      JSON.stringify({ answer: '完成', files: [{ ...samples[0], title: 'C:\\Users\\owner\\private' }] }),
    ),
  ]) {
    assert(invalid?.type === 'progress' && invalid.event === 'failed')
  }
  const legacy = await run(JSON.stringify({ answer: '完成', files: [samples.at(-1)] }), false)
  assert(legacy?.type === 'answered' && legacy.files?.length === 1)
})
