import assert from 'node:assert/strict'
import { chromium, type Locator } from 'playwright-core'
import { fixture } from './harness.ts'
import { fileLink } from '../apps/web/src/file-links.ts'
import { workbook } from './office-fixture.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const owner = await f.login('mark-reader', 774411)
  const { id } = await owner.post('/projects', { name: '标注复核', prefix: 'MARK' })
  const path = '/projects/' + id
  const origin = f.context.origin
  const space = (await owner.get(path + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const chart = await browser.newPage({ viewport: { width: 610, height: 440 } })
  await chart.setContent('<h1>Review 1</h1><h1 style="break-before:page">Review 2</h1>')
  const contents = {
    'chart.png': await chart.screenshot(),
    'report.pdf': await chart.pdf({ format: 'A4' }),
    'sheet.xlsx': workbook(true),
    'notes.md': Buffer.from('# Review notes\nAlpha Bravo Charlie Delta'),
    'report.html': Buffer.from('<p>Alpha Bravo Charlie Delta</p>'),
  }
  await chart.close()
  for (const [file_path, bytes] of Object.entries(contents))
    await owner.post(path + '/space-files', {
      space_id: space.source_ref,
      file_path,
      content_base64: bytes.toString('base64'),
      mode: 'upload',
      audience: 'project',
    })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 930 } })
  page.setDefaultTimeout(8000)
  await page
    .context()
    .addCookies([{ url: origin, name: 'linker', value: owner.cookie.split('=')[1], httpOnly: true }])
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  const errors: string[] = []
  const posts: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/comments')) posts.push(r.postDataJSON().file_path)
  })
  const open = async (file_path: keyof typeof contents) => {
    await page.goto(
      origin + '/' + fileLink(id, { source_type: 'space', source_ref: space.source_ref, file_path }),
    )
    await page.locator('.file-path', { hasText: file_path }).waitFor()
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.locator('dialog.full-reader[open]')
  const fullButton = (name: string) => dialog.getByRole('button', { name, exact: true })
  const draft = page.locator('.draft-quote')
  const comment = page.getByLabel('文件评论')
  // Use native drags. Move once more after Escape to catch a late pointerup
  // or a selection recreated by the browser while the button is still held.
  const drag = async (node: Locator, kind: 'text' | 'region', cancel = true) => {
    await node.hover({ trial: true })
    const box =
      kind === 'text'
        ? await node.evaluate((el) => {
            const range = new Range()
            range.selectNodeContents(el)
            const { x, y } = range.getClientRects()[0]
            return { x, y }
          })
        : (await node.boundingBox())!
    const x = box.x + 2,
      y = box.y + 8
    const dy = kind === 'text' ? 0 : 58
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 80, y + dy, { steps: 6 })
    if (kind === 'text') assert(await page.evaluate(() => getSelection()?.toString().trim()))
    else await page.locator('.pending-box, .fr-rect').waitFor()
    if (cancel) await page.keyboard.press('Escape')
    await page.mouse.move(x + 84, y + dy)
    await page.mouse.up()
    if (cancel) {
      assert.equal(await draft.count(), 0)
      assert.equal(await page.locator('.pending-box, .fr-rect').count(), 0)
    }
  }

  await open('chart.png')
  await button('高亮').click()
  await button('绿色').click()
  await page.locator('.region img').evaluate((img: HTMLImageElement) => img.decode())
  await drag(page.locator('.region'), 'region')
  await open('report.pdf')
  await button('全屏阅读').click()
  await fullButton('高亮').click()
  await drag(dialog.locator('.fr-selection'), 'region')
  await fullButton('下一页').click()
  await dialog.getByAltText('report.pdf · 第 2 页').waitFor()
  await fullButton('评论').click()
  await drag(dialog.locator('.fr-selection'), 'region')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await page.locator('.media-reader .pager', { hasText: '第 2 / 2 页' }).waitFor()

  await open('report.html')
  await button('高亮').click()
  await drag(page.locator('.file-reader .source-code'), 'text')
  await open('notes.md')
  await button('高亮').click()
  await drag(page.locator('.file-reader .markdown p'), 'text')
  await button('源码').click()
  await button('评论').click()
  const source = page.locator('.file-reader .source-code')
  await drag(source, 'text')
  await drag(source, 'text', false)
  const quote = await draft.innerText()
  assert.match(quote, /^# Review/)
  await comment.fill('保留源码定位')
  await open('report.html')
  assert.equal(await comment.inputValue(), '')
  assert.equal(await draft.count(), 0)
  await open('notes.md')
  await page.reload()
  assert.equal(await comment.inputValue(), '保留源码定位')
  assert.equal(await draft.innerText(), quote)
  assert.equal(await button('源码').getAttribute('aria-pressed'), 'true')
  await page.waitForFunction(() => CSS.highlights.get('pending-note')?.size === 1)

  await page.locator('.file-sources input[type=file]').setInputFiles({
    name: 'local.html',
    mimeType: 'text/html',
    buffer: contents['report.html'],
  })
  await button('全屏阅读').click()
  await fullButton('高亮').click()
  await drag(dialog.locator('.markdown p'), 'text')
  await fullButton('关闭阅读器').click()
  assert.equal(await page.locator('.local-discussion .discussion-note').count(), 0)
  await button('关闭本地预览').click()
  await page.locator('.local-layout').waitFor({ state: 'detached' })
  assert.deepEqual(posts, [])

  await open('sheet.xlsx')
  await button('高亮').click()
  await button('蓝色').click()
  const cell = 'td[data-cell="A1"]'
  await page.locator(cell).dblclick({ delay: 90 })
  await page.locator(cell + '[data-mark="blue"]').waitFor()
  await button('全屏阅读').click()
  await fullButton('复核').click()
  await dialog.locator(cell).dblclick({ delay: 90 })
  await dialog.locator(cell + '[data-mark="blue"]').waitFor()
  assert.deepEqual(posts, ['sheet.xlsx', 'sheet.xlsx'])
  const saved = await f.pool.query(
    'SELECT anchor_json FROM file_comments WHERE project_id=$1 ORDER BY created_at',
    [id],
  )
  assert.deepEqual(
    saved.rows.map((r) => r.anchor_json),
    [
      { type: 'xlsx', page: 1, sheet: '初次', cell: 'A1' },
      { type: 'xlsx', page: 2, sheet: '复核', cell: 'A1' },
    ],
  )
  assert.deepEqual(errors, [])
  console.log(
    'Chrome verified cancelled marks, source draft position and one highlight per spreadsheet double click',
  )
} finally {
  await browser.close()
  await f.close()
}
