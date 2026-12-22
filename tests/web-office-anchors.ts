import { answerConfirmation } from './confirmation.ts'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import type { FileComment } from '@linker/contracts'
import { fileLink, fileQuery } from '../apps/web/src/file-links.ts'
import { workbook } from './office-fixture.ts'

// Stub only the Linux-isolated LibreOffice conversion. Feed a real two-page
// PDF through Poppler, the authorized content + comments APIs and the browser.
// XLSX always uses the actual OOXML reader.
const hook = registerHooks({
  resolve(specifier, context, next) {
    const original = next(specifier, context)
    if (specifier !== './office.ts' || !context.parentURL?.endsWith('/preview.ts')) return original
    const module =
      'export * from ' +
      JSON.stringify(original.url) +
      '; export async function officePdf(kind, bytes) { return bytes }'
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(module) }
  },
})
const { fixture } = await import('./harness.ts')
hook.deregister()
const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 920 } })
const faults: string[] = []
page.on('pageerror', (e) => faults.push(e.message))
page.on('response', (r) => {
  if (r.status() >= 400) faults.push(r.status() + ' ' + r.url())
})
page.setDefaultTimeout(8000)
try {
  const owner = await f.login('reviewer', 8621)
  const { id } = await owner.post('/projects', { name: '文档复核', prefix: 'BOOK' })
  const path = '/projects/' + id
  const origin = f.context.origin
  const { id: visual } = await owner.post('/me/agents', { name: '复核助手', kind: 'codex' })
  await owner.post(path + '/agents', { agent_id: visual })
  await f.pool.query('UPDATE agents SET device_id=gen_random_uuid(),capabilities_json=$2 WHERE id=$1', [
    visual,
    { answers: true, reliable_receipts: true, discussion_files: true, discussion_images: true },
  ])
  async function shot(name: string) {
    if (process.env.WEB_ARTIFACTS)
      await page.screenshot({
        path: join(process.env.WEB_ARTIFACTS, name + '.png'),
        animations: 'disabled',
      })
  }
  const server = join(f.root, 'shared')
  mkdirSync(server)
  f.fileSources[id] = { git: {}, server: { 资料: server }, github: [] }
  await owner.request(
    'PATCH',
    path,
    { server_dirs_json: ['资料'] },
    (await owner.get(path)).settings_version,
  )
  const book = '复核.xlsx'
  writeFileSync(join(server, book), workbook(true))
  const chart = await browser.newPage()
  await chart.setContent('<h1>Review 1</h1><h1 style="break-before:page">Review 2</h1>')
  const pages = await chart.pdf({ format: 'A4' })
  await chart.close()
  for (const name of ['复核.docx', '复核.pptx']) writeFileSync(join(server, name), pages)
  const ref = (file_path: string) =>
    ({ source_type: 'server_dir', source_ref: '资料', file_path }) as const
  const url = (name: string) => origin + '/' + fileLink(id, ref(name))
  const notes = (name: string): Promise<FileComment[]> =>
    owner.get(path + '/comments?' + fileQuery(ref(name)))
  const reopen = async (n: FileComment) => {
    await page.goto(origin + '/' + fileLink(id, n, n.id))
    await page.reload()
    await page.locator('#comment-' + n.id + '.highlighted').waitFor()
  }
  await page
    .context()
    .addCookies([{ url: origin, name: 'linker', value: owner.cookie.split('=')[1], httpOnly: true }])
  const reader = page.locator('.file-reader')
  const cell = (address: string) => reader.locator('td[data-cell="' + address + '"]')
  const submit = async (body: string) => {
    const input = page.getByLabel('文件评论')
    await input.fill(body)
    await input.press('Enter')
    await page.locator('.discussion-note').getByText(body, { exact: true }).waitFor()
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.locator('dialog.full-reader')
  const draft = page.locator('.draft-quote')
  await page.goto(url(book))
  await reader.getByLabel('工作表').selectOption({ label: '复核' })
  await cell('AA51').click()
  assert.equal(await draft.count(), 0)
  assert.deepEqual(await notes(book), [])
  await button('评论').click()
  await cell('C1').press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await draft.textContent(), '复核 · A3')
  // Reading another worksheet must not move the unsent comment.
  const fullButton = (name: string) => dialog.getByRole('button', { name, exact: true })
  await button('全屏阅读').click()
  await fullButton('初次').click()
  await dialog.locator('td[data-cell="B1"]').waitFor()
  await fullButton('放大').click()
  const zoom = await fullButton('原始大小').textContent()
  assert.equal(zoom, '120%')
  await fullButton('关闭阅读器').click()
  await cell('B1').waitFor()
  assert.equal(await draft.textContent(), '复核 · A3')
  await button('全屏阅读').click()
  await dialog.locator('td[data-cell="B1"]').waitFor()
  assert.equal(await fullButton('初次').getAttribute('aria-pressed'), 'true')
  assert.equal(await fullButton('原始大小').textContent(), zoom)
  await fullButton('复核').click()
  await dialog.locator('td[data-cell="AA51"]').waitFor()
  await page.keyboard.press('Escape')
  await reader.locator('td[data-cell="A3"][aria-selected="true"]').waitFor()
  assert.equal(await draft.textContent(), '复核 · A3')
  assert.deepEqual(await notes(book), [])
  await cell('AA51').click()
  assert.equal(await draft.textContent(), '复核 · A3')
  await button('清除选区或取消编辑').click()
  await cell('AA51').click()
  assert.equal(await cell('A3').getAttribute('rowspan'), '2')
  assert.equal(await cell('A3').getAttribute('colspan'), '3')
  assert.equal(await cell('B1').count(), 0)
  assert.equal(await cell('A2').count(), 0)
  assert.equal(await cell('C3').count(), 0)
  assert.equal(await draft.textContent(), '复核 · AA51')
  await page.reload()
  await reader.locator('td[data-cell="AA51"][aria-selected="true"]').waitFor()
  assert.equal(await draft.textContent(), '复核 · AA51')
  await button('绿色').click()
  await submit('核对该组缓存值')
  const marker = reader.locator('td[data-cell="AA51"][data-mark="green"]')
  await marker.waitFor()
  await shot('office-excel')
  await button('回复').click()
  assert.match((await draft.textContent())!, /复核 · AA51/)
  await cell('Z51').click()
  assert.equal(await marker.getAttribute('aria-selected'), 'true')
  await submit('已核对')
  const [root, reply] = await notes(book)
  assert.equal(reply.root_comment_id, root.id)
  assert.deepEqual(root.anchor_json, { type: 'xlsx', sheet: '复核', page: 2, cell: 'AA51' })
  await reopen(reply)
  await marker.waitFor()
  assert.equal(await marker.getAttribute('aria-selected'), 'true')
  assert(
    await marker.evaluate((td) => {
      const frame = td.closest('.document-scroll')!.getBoundingClientRect()
      const rect = td.getBoundingClientRect()
      // Scroll positions are whole CSS pixels, but borders can be fractional.
      return (
        rect.x >= frame.x - 1 &&
        rect.right <= frame.right + 1 &&
        rect.y >= frame.y - 1 &&
        rect.bottom <= frame.bottom + 1
      )
    }),
  )
  await reader.getByLabel('工作表').selectOption({ label: '初次' })
  await cell('B1').waitFor()
  assert.equal(await reader.locator('td[data-mark]').count(), 0)
  await page.locator('.discussion-note.reply .quote').click()
  await marker.waitFor()
  await button('移除高亮').click()
  await marker.waitFor({ state: 'detached' })
  await button('恢复高亮').click()
  await marker.waitFor()
  await page.locator('#comment-' + root.id + ' > .note-tools .danger').click()
  await answerConfirmation(page)
  await marker.waitFor({ state: 'detached' })
  assert.equal(await page.locator('.discussion-note .quote').count(), 0)
  await button('撤销删除').click()
  await marker.waitFor()

  await button('全屏阅读').click()
  await dialog.getByRole('button', { name: '初次', exact: true }).click()
  await dialog.locator('td[data-cell="B1"]').click()
  assert.equal(await draft.count(), 0)
  await dialog.getByRole('button', { name: '评论', exact: true }).click()
  await dialog.locator('td[data-cell="B1"]').click()
  await dialog.waitFor({ state: 'detached' })
  await reader.locator('td[data-cell="B1"][aria-selected="true"]').waitFor()
  assert.equal(await draft.textContent(), '初次 · B1')
  await button('清除选区或取消编辑').click()
  await button('高亮').click()
  await button('蓝色').click()
  await cell('B1').click()
  await reader.locator('td[data-cell="B1"][data-mark=blue]').waitFor()
  assert.equal(await draft.count(), 0)

  for (const type of ['docx', 'pptx']) {
    const name = '复核.' + type
    await page.goto(url(name))
    await reader.locator('img.office-page').waitFor()
    if (type === 'docx') {
      const jump = reader.getByLabel('转到页码')
      await jump.fill('2')
      await jump.press('Enter')
      await reader.getByAltText(name + ' · 第 2 页').waitFor()
      assert.equal(await button('高亮').count(), 0)
      assert.equal(await button('评论第 2 页').count(), 0)
      await button('评论').click()
      await button('评论第 2 页').click()
    } else {
      await button('全屏阅读').click()
      await dialog.getByRole('button', { name: '下一页', exact: true }).click()
      await fullButton('原始大小').click()
      await fullButton('放大').click()
      await fullButton('关闭阅读器').click()
      await reader.getByAltText(name + ' · 第 2 页').waitFor()
      assert.equal(await draft.count(), 0)
      await button('全屏阅读').click()
      await dialog.locator('.fr-pager input').waitFor()
      assert.equal(await dialog.locator('.fr-pager input').inputValue(), '2')
      assert.equal(await fullButton('原始大小').textContent(), '120%')
      await dialog.getByRole('button', { name: '评论', exact: true }).click()
      await dialog.getByRole('button', { name: '评论第 2 页' }).click()
    }
    await reader.getByAltText(name + ' · 第 2 页').waitFor()
    assert.equal(await draft.textContent(), '第 2 页')
    await submit('请复核第二页')
    await button('回复').click()
    await submit('这里已确认')
    const [note, followup] = await notes(name)
    assert.deepEqual(note.anchor_json, { type, page: 2 })
    await reopen(followup)
    await reader.locator('img.office-page[data-mark][data-active]').waitFor()
    assert.equal(await reader.getByLabel('转到页码').inputValue(), '2')
    await shot('office-' + type)
    await button('上一页').click()
    await reader.getByAltText(name + ' · 第 1 页').waitFor()
    assert.equal(await reader.locator('img[data-mark]').count(), 0)
    await page.locator('.discussion-note.reply .quote').click()
    await reader.getByAltText(name + ' · 第 2 页').waitFor()
    for (const anchor_json of [
      { type, page: 3 },
      { type, page: 0 },
      { type, page: 2, rect: {} },
    ])
      await owner.post(
        path + '/comments',
        {
          ...ref(name),
          content_sha256: note.content_sha256,
          binding_id: note.binding_id,
          anchor_json,
        },
        undefined,
        422,
      )
    // A reply grant must be independent of the current preview and preserve
    // the exact second-page raster. Compare to both pages, not just the index.
    await page
      .locator('#comment-' + followup.id)
      .getByRole('button', { name: '回复' })
      .click()
    const input = page.getByLabel('文件评论', { exact: true })
    await input.pressSequentially('@复核助手')
    await page
      .getByRole('option', { name: /复核助手/ })
      .first()
      .click()
    const recipient = page.getByRole('group', { name: '选区授权' }).getByRole('checkbox')
    assert(!(await recipient.isChecked()))
    await recipient.check()
    await button('请 1 个 Agent 回答').click()
    await page.locator('.selection-sent').filter({ hasText: '复核助手' }).first().waitFor()
    const {
      rows: [prepared],
    } = await f.pool.query(
      `SELECT s.payload,s.anchor FROM discussion_selections s JOIN answer_runs r ON r.id=s.run_id
       WHERE r.room_id=$1 AND r.agent_id=$2`,
      [note.id, visual],
    )
    assert.deepEqual(prepared.anchor, { type, page: 2 })
    const imageOf = async (n: number) =>
      (await owner.get(path + '/files/content?' + fileQuery(ref(name)) + '&page=' + n)).image
    const sent = 'data:image/png;base64,' + prepared.payload.toString('base64')
    assert.equal(sent, await imageOf(2))
    assert.notEqual(sent, await imageOf(1))
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await reopen(reply)
  await page.locator('.discussion-note.reply .quote').click()
  await marker.waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  writeFileSync(join(server, book), workbook())
  await page.goto(url(book))
  await page.reload()
  await button('讨论').click()
  await page.getByText('历史版本的讨论').waitFor()
  assert(await page.locator('.discussion-note.reply .quote').isDisabled())
  assert.equal(await reader.locator('td[data-mark]').count(), 0)
  assert.deepEqual(faults, [])
  console.log(
    'Office anchors: Excel, Word, PowerPoint, full-screen, replies, drafts, versions and mobile passed',
  )
} finally {
  await browser.close()
  await f.close()
}
