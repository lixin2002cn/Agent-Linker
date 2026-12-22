import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium, type Locator } from 'playwright-core'
import type { Rect } from '@linker/contracts'
import { fixture } from './harness.ts'
import { fileLink, fileQuery } from '../apps/web/src/file-links.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, locale: 'zh-CN' })
const origin = f.context.origin
const errors: string[] = []
const shot = async (name: string) => {
  if (process.env.WEB_ARTIFACTS)
    await page.screenshot({
      path: join(process.env.WEB_ARTIFACTS, name + '.png'),
      animations: 'disabled',
    })
}
try {
  const author = await f.login('annotator', 9711)
  const { id } = await author.post('/projects', { prefix: 'CROP', name: '选区授权' })
  const path = '/projects/' + id
  const root = origin + '/#/p/' + id
  async function agent(name: string, images: boolean) {
    const { id } = await author.post('/me/agents', { name, kind: 'codex' })
    await author.post(path + '/agents', { agent_id: id })
    await f.pool.query(
      'UPDATE agents SET device_id=gen_random_uuid(),capabilities_json=$2 WHERE id=$1',
      [
        id,
        { answers: true, reliable_receipts: true, discussion_files: true, discussion_images: images },
      ],
    )
    for (const action of ['allow', 'add']) {
      const { revision } = (await author.get(path + '/room')).agents.find(
        (a: { id: string }) => a.id === id,
      )
      await author.post(path + '/room/agents/' + id, { action, revision })
    }
    return id
  }
  const visual = await agent('看图助手', true)
  const chart = await browser.newPage({ viewport: { width: 800, height: 480 } })
  await chart.setContent(
    '<style>body{margin:0}div{height:480px;background:linear-gradient(to right,#179469 50%,#d85440 50%)}div+div{break-before:page;background:#298ac6}</style><div></div><div></div>',
  )
  const png = { name: '数据.png', mimeType: 'image/png', buffer: await chart.screenshot() }
  const pdf = {
    name: '报告.pdf',
    mimeType: 'application/pdf',
    buffer: await chart.pdf({ width: '800px', height: '480px', printBackground: true }),
  }
  await chart.close()

  const prepares: { page?: number; crop?: Rect }[] = []
  let uploads = 0,
    previewFailure = true,
    omitCrop = true,
    failSend = true
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    if (req.method() === 'POST') {
      if (url.pathname.endsWith('/attachment-uploads')) uploads++
      if (omitCrop && url.pathname.endsWith('/prepare')) {
        omitCrop = false
        // A successful response without the requested boundary cannot authorize an original.
        return route.fulfill({ json: { id: url.pathname.split('/').at(-2), mode: 'image' } })
      }
      if (url.pathname.endsWith('/prepare')) prepares.push(req.postDataJSON())
      if (previewFailure && url.pathname.endsWith('/preview')) {
        previewFailure = false
        return route.fulfill({ status: 503, json: { error: 'unavailable' } })
      }
      if (failSend && url.pathname.endsWith('/private-threads')) {
        failSend = false
        return route.fulfill({ status: 409, json: { error: 'conflict' } })
      }
    }
    return route.continue()
  })
  await page
    .context()
    .addCookies([{ name: 'linker', value: author.cookie.split('=')[1], url: origin, httpOnly: true }])
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.locator('dialog.full-reader[open]')
  const tray = page.locator('.df-pending')
  const grant = tray.getByRole('checkbox').first()
  const pick = (file: typeof png) => page.locator('input.df-choose').setInputFiles(file)
  const crop = () => tray.locator('.df-crop button').first().click()
  const area = dialog.locator('.fr-selection.drawing')
  const draw = async (x = 0.1, commenting = false) => {
    await area.waitFor()
    await area.hover({ trial: true })
    const box = (await area.boundingBox())!
    await page.mouse.move(box.x + box.width * (x + 0.3), box.y + box.height * 0.65)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * x, box.y + box.height * 0.15, { steps: 4 })
    await page.mouse.up()
    if (!commenting) await dialog.locator('.fr-rect').waitFor()
    return { x, y: 0.15, w: 0.3, h: 0.5 }
  }
  const assertArea = (actual: Rect | undefined, expected: Rect) => {
    assert(actual)
    for (const k of ['x', 'y', 'w', 'h'] as const)
      assert(Math.abs(actual[k] - expected[k]) < 0.01, JSON.stringify(actual))
  }
  const assertFits = async () => {
    const overflow = await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          'html,.full-reader,.fr-bar,.fr-selection-tools,.df-tray,.df-pending,.df-card',
        ),
      ]
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className),
    )
    assert.deepEqual(overflow, [])
  }
  const scope = (text: string) => page.locator('.df-scope').filter({ hasText: text }).last()
  const mention = async (input: Locator, name = '看图助手') => {
    await input.press('End')
    await input.pressSequentially('@' + name)
    await page
      .getByRole('option', { name: new RegExp(name) })
      .first()
      .click()
  }

  await page.goto(root + '/sessions')
  await page.locator('.new-private').click()
  await page.getByLabel('私人消息').fill('只核对选区')
  await pick(png)
  await grant.check()
  assert.equal(uploads, 0)
  await crop()
  await button('重新读取').click()
  await area.waitFor()
  await page.keyboard.press('Escape')
  assert(!(await grant.isChecked()))
  await crop()
  await area.click()
  assert(await button('应用选区').isDisabled())
  await draw()
  await button('清除选区').click()
  assert(await button('应用选区').isDisabled())
  await draw()
  await button('应用选区').click()
  await grant.check()
  await tray.getByRole('button', { name: '清除 数据.png 的选区' }).click()
  assert(!(await grant.isChecked()))
  await grant.check()
  await crop()
  const first = await draw()
  await button('适宽').click()
  await button('应用选区').click()
  assert(await grant.isChecked())
  await button('发送').click()
  await page.locator('.room-input .error').filter({ hasText: '原文已更新' }).waitFor()
  assert(failSend)
  await button('发送').click()
  await page.locator('.room-input .error').filter({ hasText: '记录已存在' }).waitFor()
  assertArea(prepares[0].crop, first)
  assert.equal(prepares[0].page, undefined)
  await crop()
  const second = await draw(0.55)
  await shot('crop-image')
  await button('应用选区').click()
  await button('发送').click()
  await scope('图片选区').waitFor()
  const privateURL = page.url()
  assertArea(prepares[1].crop, second)
  assert.equal(uploads, 1)
  await page
    .locator('.df-card')
    .locator('.df-primary')
    .filter({ has: page.getByText(png.name, { exact: true }) })
    .click()
  await dialog.locator('.fr-rect').waitFor()
  assert.equal(await area.count(), 0)
  await button('关闭阅读器').click()
  console.log(
    'Image crop preview retry, explicit clear, adjustment after failed send and read-only grant passed',
  )

  await agent('文字助手', false)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(root + '/sessions/room')
  await page.reload()
  const room = page.getByLabel('群聊消息')
  await mention(room)
  await pick(pdf)
  await grant.check()
  await tray.getByRole('combobox').selectOption('page')
  await tray.getByRole('spinbutton').fill('2')
  await crop()
  const selected = await draw()
  await assertFits()
  await shot('crop-pdf-phone')
  assert.equal(await dialog.getByLabel('转到页码').inputValue(), '2')
  await dialog.getByRole('button', { name: '上一页' }).click()
  await area.waitFor()
  assert(await button('应用选区').isDisabled())
  await dialog.getByRole('button', { name: '下一页' }).click()
  await dialog.locator('.fr-rect').waitFor()
  await button('应用选区').click()
  await assertFits()
  await button('仅留言').click()
  await button('请 Agent 回答').click()
  assert(!(await grant.isChecked()))
  await grant.check()
  await mention(room, '文字助手')
  assert(!(await grant.isChecked()))
  assert(await tray.getByRole('checkbox', { name: /文字助手/ }).isDisabled())
  await tray.getByRole('checkbox', { name: /看图助手/ }).check()
  await assertFits()
  await shot('crop-recipients-phone')
  const only = tray.getByRole('checkbox', { name: '仅分享选区' })
  assert(!(await only.isChecked()))
  await button('请 2 个 Agent 回答').click()
  await scope('第 2 页选区').waitFor()
  assertArea(prepares[2].crop, selected)
  assert.equal(prepares[2].page, 2)
  await page
    .locator('.df-card')
    .locator('.df-primary')
    .filter({ has: page.getByText(pdf.name, { exact: true }) })
    .click()
  await dialog.locator('.fr-rect').waitFor()
  assert.equal(await dialog.getByLabel('转到页码').inputValue(), '2')
  await button('上一页').click()
  await button('返回选区').click()
  await dialog.locator('.fr-rect').waitFor()
  await button('关闭阅读器').click()
  console.log('Mobile PDF crop, per-recipient access, page switch and return to selection passed')

  await page.setViewportSize({ width: 1360, height: 860 })
  const task = await author.post(path + '/tasks', {
    title: '核对样本',
    goal: '检查批次',
    dispatch: true,
  })
  const project = (await author.get(path + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const file = await author.post(path + '/space-files', {
    mode: 'upload',
    space_id: project.source_ref,
    file_path: pdf.name,
    audience: 'project',
    content_base64: pdf.buffer.toString('base64'),
  })
  for (const [url, field] of [
    [root + '/sessions/' + task.id, '会话输入框'],
    [origin + '/' + fileLink(id, file), '文件评论'],
  ]) {
    await page.goto(url)
    await mention(page.getByLabel(field, { exact: true }))
    await pick(png)
    await crop()
    await draw()
    await button('应用选区').click()
    await grant.check()
    await page.getByLabel(field, { exact: true }).press('Enter')
    assert(await grant.isChecked())
    await button('请 1 个 Agent 回答').click()
    await scope('图片选区').waitFor()
  }
  await button('全屏阅读').click()
  await dialog.getByRole('button', { name: '下一页' }).click()
  await dialog.locator('.fr-paper img').waitFor()
  assert.equal(await area.count(), 0)
  assert.equal(await dialog.getByRole('button', { name: '评论第 2 页' }).count(), 0)
  await dialog.getByRole('button', { name: '评论', exact: true }).click()
  await dialog.getByRole('button', { name: '评论第 2 页' }).waitFor()
  const workspace = await draw(0.1, true)
  await dialog.waitFor({ state: 'detached' })
  await page
    .locator('.media-reader .pager')
    .filter({ hasText: /第 2 \/ 2 页/ })
    .waitFor()
  await page.locator('.media-reader .pending-box').waitFor()
  await mention(page.getByLabel('文件评论', { exact: true }))
  const region = page.getByRole('group', { name: '选区授权' })
  await region.getByText('仅发送第 2 页框选区域').waitFor()
  const receiver = region.getByRole('checkbox', { name: /看图助手/ })
  assert(!(await receiver.isChecked()))
  await receiver.check()
  await page.getByLabel('文件评论', { exact: true }).press('Enter')
  assert(await receiver.isChecked())
  await shot('crop-workspace')
  const sent = page.waitForResponse(
    (r) => r.url().endsWith(path + '/comments') && r.request().method() === 'POST',
  )
  await button('请 1 个 Agent 回答').click()
  const response = await sent
  const request = response.request().postDataJSON()
  assert.deepEqual(request.share_selection.recipients, [visual])
  assert.deepEqual(request.share_selection.anchor, request.anchor_json)
  assert.equal(request.anchor_json.type, 'pdf')
  assert.equal(request.anchor_json.page, 2)
  assertArea(request.anchor_json.rect, workspace)
  assert(response.ok(), await response.text())
  assert.equal((await f.pool.query('SELECT FROM discussion_selections')).rowCount, 1)
  const rows = (
    await f.pool.query(`SELECT i.crop,i.page,r.agent_id,r.origin,t.rendered FROM discussion_file_runs i
    JOIN answer_runs r ON i.run_id=r.id JOIN discussion_preparations t ON i.file_id=t.file_id`)
  ).rows
  assert.equal(rows.length, 4)
  assert.deepEqual(rows.map((r) => r.origin).sort(), ['chat', 'chat', 'file', 'task'])
  for (const r of rows) {
    assert.equal(r.agent_id, visual)
    assert(r.rendered)
    assert(r.crop)
  }
  await page.locator('.selection-sent').filter({ hasText: '看图助手' }).first().waitFor()
  const media = page.locator('.media-reader')
  const exerciseLock = async (kind: 'image' | 'pdf' | 'page') => {
    await media.getByText('已锁定原批注位置').waitFor()
    const frame = media.locator('.region')
    if (kind !== 'page') await frame.locator('.chosen').waitFor()
    if (kind !== 'image') {
      assert(await media.getByRole('button', { name: '上一页' }).isDisabled())
      assert(await media.getByRole('button', { name: '下一页' }).isDisabled())
      assert.equal(await media.getByText('评论第 2 页').count(), 0)
    }
    await frame.dragTo(frame, { sourcePosition: { x: 8, y: 8 }, targetPosition: { x: 115, y: 65 } })
    assert.equal(await frame.locator('.pending-box').count(), 0)
    await button('全屏阅读').click()
    await dialog.locator('.fr-meta', { hasText: '原批注位置' }).waitFor()
    assert.equal(await dialog.getByText(/Agent 授权范围/).count(), 0)
    assert.equal(await area.count(), 0)
    assert.equal(await dialog.getByRole('button', { name: '批注选区' }).count(), 0)
    if (kind !== 'image') {
      assert.equal(await dialog.getByLabel('转到页码').count(), 0)
      await page.keyboard.press('ArrowLeft')
      await dialog.getByAltText(pdf.name + ' · 第 2 页').waitFor()
    }
    if (kind !== 'page') await dialog.locator('.fr-rect').waitFor()
    else assert.equal(await dialog.locator('.fr-rect').count(), 0)
    await button('关闭阅读器').click()
  }
  const pdfNote = await response.json()
  await media.getByRole('button', { name: '上一页' }).click()
  await media.locator('.pager', { hasText: /第 1 \/ 2 页/ }).waitFor()
  await page
    .locator('#comment-' + pdfNote.id)
    .getByRole('button', { name: '回复' })
    .click()
  await media.locator('.pager', { hasText: /第 2 \/ 2 页/ }).waitFor()
  await mention(page.getByLabel('文件评论', { exact: true }))
  await receiver.check()
  await exerciseLock('pdf')
  assert(await receiver.isChecked())
  const follow = page.waitForResponse(
    (r) => r.url().endsWith(path + '/comments') && r.request().method() === 'POST',
  )
  await button('请 1 个 Agent 回答').click()
  const reply = await follow
  assert(reply.ok(), await reply.text())
  assert.deepEqual(reply.request().postDataJSON().share_selection.anchor, request.anchor_json)
  assert.equal(reply.request().postDataJSON().parent_comment_id, pdfNote.id)
  await media.getByText('已锁定原批注位置').waitFor({ state: 'detached' })
  const whole = await author.post(path + '/comments', {
    ...file,
    body: '整页核对',
    anchor_json: { type: 'pdf', page: 2 },
  })
  await page
    .locator('#comment-' + whole.id)
    .getByRole('button', { name: '回复' })
    .click()
  await exerciseLock('page')
  await button('清除选区或取消编辑').click()
  // The protected PNG preview must work even on a host without FFmpeg.
  const picture = await author.post(path + '/space-files', {
    mode: 'upload',
    space_id: project.source_ref,
    file_path: png.name,
    audience: 'project',
    content_base64: png.buffer.toString('base64'),
  })
  const protectedView = await author.get(path + '/files/content?' + fileQuery(picture))
  assert.equal(protectedView.allow_download, false)
  assert.match(protectedView.image, /^data:image\/png;base64,/)
  assert.notEqual(protectedView.image.split(',')[1], png.buffer.toString('base64'))
  const imageNote = await author.post(path + '/comments', {
    ...picture,
    body: '图片核对',
    anchor_json: { type: 'image', rect: workspace },
  })
  await page.goto(origin + '/' + fileLink(id, picture))
  for (const action of ['编辑', '回复']) {
    await page
      .locator('#comment-' + imageNote.id)
      .getByRole('button', { name: action })
      .click()
    await exerciseLock('image')
    await button('清除选区或取消编辑').click()
  }
  assert.deepEqual(errors, [])
  console.log('Task, file discussion, workspace annotation and persisted grants passed')

  const sanitized = page.locator('.df-card').filter({ hasText: '仅选区 ·' })
  // The chosen 30% × 50% region on the 800 × 480 fixture is square.
  // Check the actual preview after sending, including the page and side.
  const checkPublishedImage = async (rgb: number[]) => {
    const sample = await dialog.locator('.fr-paper img').evaluate(async (node: HTMLImageElement) => {
      await node.decode()
      const ctx = document.createElement('canvas').getContext('2d')!
      ctx.drawImage(node, 0, 0, 1, 1)
      return {
        ratio: node.naturalWidth / node.naturalHeight,
        color: Array.from(ctx.getImageData(0, 0, 1, 1).data),
      }
    })
    assert(Math.abs(sample.ratio - 1) < 0.05, JSON.stringify(sample))
    assert(
      rgb.every((v, i) => Math.abs(v - sample.color[i]) < 4),
      JSON.stringify(sample),
    )
  }
  const prepareOnly = async (attachment: typeof png) => {
    await pick(attachment)
    await crop()
    if (attachment === pdf) await dialog.getByRole('button', { name: '下一页' }).click()
    await draw()
    await button('应用选区').click()
    assert(!(await only.isChecked()))
    await tray.getByText(/消息读者可查看原件/).waitFor()
    await only.check()
    await tray.getByText(/消息只附裁剪图/).waitFor()
    assert(await tray.getByRole('button', { name: /清除 .* 的选区/ }).isDisabled())
    await assertFits()
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(root + '/sessions/room')
  const hidden = { ...png, name: 'confidential.png' }
  await prepareOnly(hidden)
  await crop()
  await draw(0.55)
  await page.keyboard.press('Escape')
  assert(await only.isChecked())
  await shot('selection-only-note-phone')
  const baseline = uploads
  const messages = '**/room/messages'
  await page.route(messages, (route) => route.fulfill({ status: 409, json: { error: 'conflict' } }), {
    times: 1,
  })
  await button('发送').click()
  await page.locator('.room-input .error').filter({ hasText: '记录已存在' }).waitFor()
  assert(await only.isChecked())
  await button('发送').click()
  await sanitized.waitFor()
  assert.equal(uploads, baseline)
  assert.equal(await sanitized.locator('.df-scope').count(), 0)
  await sanitized.locator('.df-primary').click()
  await checkPublishedImage([23, 148, 105])
  assert.equal(await dialog.locator('.fr-rect').count(), 0)
  assert(!(await dialog.innerText()).includes(hidden.name))
  await button('关闭阅读器').click()
  await sanitized.getByRole('button', { name: /撤回 selection-/ }).click()
  await sanitized.getByRole('button', { name: '确认撤回' }).click()
  await sanitized.waitFor({ state: 'detached' })
  await prepareOnly(hidden)
  const removed = page.waitForResponse(
    (r) => r.url().endsWith('?draft=1') && r.request().method() === 'DELETE',
  )
  await button('移除 ' + hidden.name).click()
  assert((await removed).ok())
  await tray.waitFor({ state: 'detached' })
  console.log(
    'Selection-only mobile note, cancelled adjustment, retry, withdrawal and draft removal passed',
  )

  await page.setViewportSize({ width: 1360, height: 860 })
  for (const [url, field] of [
    [privateURL, '私人消息'],
    [root + '/sessions/' + task.id, '会话输入框'],
    [origin + '/' + fileLink(id, file), '文件评论'],
  ]) {
    await page.goto(url)
    await page.getByLabel(field, { exact: true }).fill('只分享框内内容')
    await prepareOnly(pdf)
    if (url === privateURL) {
      await grant.check()
      await shot('selection-only-private')
    }
    await button('发送').click()
    await sanitized.waitFor()
    assert(!(await sanitized.innerText()).includes(pdf.name))
    await sanitized.locator('.df-primary').click()
    await checkPublishedImage([41, 138, 198])
    assert.equal(await dialog.getByLabel('转到页码').count(), 0)
    await button('关闭阅读器').click()
    if (url === privateURL) {
      const files = await author.get(path + '/private-files')
      assert(files.some((f: { file_path: string }) => /^selection-.*\.png$/.test(f.file_path)))
      assert(!JSON.stringify(files).includes(pdf.name))
      await sanitized.locator('.df-scope').filter({ hasText: '仅选区' }).waitFor()
    }
  }
  const published = await f.pool.query(`SELECT chat_id,comment_id,event_id,space_file_id
    FROM discussion_files WHERE selection_only AND withdrawn_at IS NULL`)
  assert.equal(published.rowCount, 3)
  assert(published.rows.some((r) => r.chat_id && r.space_file_id))
  assert(published.rows.some((r) => r.comment_id))
  assert(published.rows.some((r) => r.event_id))
  // Reopen the same composer while the first of two files is staging. A
  // subsequent edit must not widen what the already sent message shares.
  await page.goto(root + '/sessions/room')
  await pick({ name: 'intro.txt', mimeType: 'text/plain', buffer: Buffer.from('公开简介') })
  await prepareOnly(hidden)
  let releaseUpload!: () => void
  const hold = new Promise<void>((resolve) => {
    releaseUpload = resolve
  })
  const started = page.waitForRequest('**/attachment-uploads')
  await page.route(
    '**/attachment-uploads',
    async (route) => {
      await hold
      await route.continue()
    },
    { times: 1 },
  )
  const sharing = page.waitForResponse(
    (r) => r.url().endsWith('/room/messages') && r.request().method() === 'POST',
  )
  await button('发送').click()
  await started
  try {
    await page.goto(root)
    await tray.first().waitFor({ state: 'detached' })
    await page.goto(root + '/sessions/room')
    assert(await only.isChecked())
    await only.uncheck()
  } finally {
    releaseUpload()
  }
  const responseAfterReopen = await sharing
  assert(responseAfterReopen.ok(), await responseAfterReopen.text())
  assert.equal(responseAfterReopen.request().postDataJSON().upload_ids[1].selection_only, true)
  await sanitized.waitFor()
  assert(!(await sanitized.innerText()).includes(hidden.name))
  assert.deepEqual(errors, [])
  console.log('Selection-only PDF passed in private chat, task discussion and file comments')
} catch (error) {
  console.error(errors, (await page.locator('body').innerText()).slice(-1600))
  throw error
} finally {
  await browser.close()
  await f.close()
}
