import { answerConfirmation } from './confirmation.ts'
import assert from 'node:assert/strict'
import { workbook } from './office-fixture.ts'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { fileLink } from '../apps/web/src/file-links.ts'

const desktop = { width: 1440, height: 900 }
const phone = { width: 390, height: 844 }
const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const page = await browser.newPage({ viewport: desktop, locale: 'zh-CN' })
const output = process.env.READER_SHOTS
const shots: string[] = []
const failures: string[] = []
const requests: string[] = []
const origin = f.context.origin
const shot = async (name: string) => {
  if (!output) return
  const file = name + '.png'
  await page.screenshot({ path: join(output, file), animations: 'disabled' })
  shots.push(file)
}
try {
  if (output) await mkdir(output, { recursive: true })
  const owner = await f.login('writer', 9101)
  const other = await f.login('peer', 9102)
  const { id } = await owner.post('/projects', { prefix: 'READ', name: '分组复核' })
  const path = '/projects/' + id
  const base = origin + '/#/p/' + id
  const grantDownload = async (allow_file_download: boolean) =>
    owner.request('PATCH', path, { allow_file_download }, (await owner.get(path)).settings_version)
  await grantDownload(true)
  const invite = await owner.post(path + '/invitations', { target_github_login: 'peer' })
  await other.post('/invitations/' + invite.token + '/accept')
  const agent = await owner.post('/me/agents', { name: '复核助手', kind: 'codex' })
  await owner.post(path + '/agents', { agent_id: agent.id })
  // A paired device record allows private conversations. No connector runs.
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true,"discussion_files":true}' WHERE id=$1`,
    [agent.id],
  )

  const chart = await browser.newPage({ viewport: { width: 900, height: 480 } })
  await chart.setContent(`<style>body{font:22px system-ui;margin:50px;color:#172e48}h1{font-size:34px}p{color:#51667c}section+section{break-before:page}b{display:inline-block;margin:0 20px;height:20px;background:#168776;border-radius:5px}</style>
    ${['各组样本数量', '初次复核', '交叉复核'].map((label, i) => `<section><p>样本核对记录　/　0${i + 1}</p><h1>${label}</h1>${[68, 81, 94].map((n, j) => `<p>第 ${j + 1} 组<b style="width:${(n - i) * 4}px"></b>${n - i}</p>`).join('')}</section>`).join('')}`)
  const pdf = {
    name: '样本核对记录.pdf',
    mimeType: 'application/pdf',
    buffer: await chart.pdf({ format: 'A4', printBackground: true }),
  }
  await chart.addStyleTag({ content: 'section+section{display:none}' })
  const png = { name: '各组样本.png', mimeType: 'image/png', buffer: await chart.screenshot() }
  await chart.close()
  const md = {
    name: '分组规则.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# 复核规则\n\n按样本编号去重。'),
  }
  const csv = {
    name: '分组明细.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('分组,样本数量\n甲,68\n乙,81\n丙,94'),
  }
  const html = { name: '报告.html', mimeType: 'text/html', buffer: Buffer.from('<h2>复核记录</h2>') }
  const xlsx = {
    name: '复核明细.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: workbook(),
  }

  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => failures.push(e.message))
  page.on('response', (r) => {
    if (r.status() >= 400) failures.push(r.status() + ' ' + r.url())
  })
  await page.route('**/*', (r) => {
    const url = new URL(r.request().url())
    if (url.origin !== origin) {
      failures.push('External request ' + url.origin)
      return r.abort()
    }
    requests.push(url.pathname + url.search)
    return r.continue()
  })
  await page
    .context()
    .addCookies([{ url: origin, name: 'linker', value: owner.cookie.split('=')[1], httpOnly: true }])

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const upload = async (...items: (typeof pdf)[]) => {
    const picker = page.waitForEvent('filechooser')
    await button('从电脑添加附件').click()
    await (await picker).setFiles(items)
    for (const item of items) await card(item, true).waitFor()
  }
  const dialog = page.locator('dialog.full-reader[open]')
  const card = (file: typeof pdf, pending = false) =>
    page
      .locator(pending ? '.df-pending' : '.df-card')
      .locator('.df-primary')
      .filter({ has: page.getByText(file.name, { exact: true }) })
  const open = async (file: typeof pdf, pending = false) => {
    const from = page.url()
    const item = card(file, pending)
    await item.scrollIntoViewIfNeeded()
    const before = await item.boundingBox()
    await item.click()
    await page.getByRole('dialog', { name: '阅读 ' + file.name, exact: true }).waitFor()
    await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => {}))
    assert.deepEqual(await dialog.boundingBox(), { x: 0, y: 0, ...page.viewportSize() })
    return async (esc = false) => {
      if (esc) await page.keyboard.press('Escape')
      else await button('关闭阅读器').click()
      await dialog.waitFor({ state: 'detached' })
      assert.equal(page.url(), from)
      assert.deepEqual(await item.boundingBox(), before)
      assert(await item.evaluate((el) => document.activeElement === el))
    }
  }
  const image = async (alt: string) => {
    const img = dialog.getByAltText(alt, { exact: true })
    await img.waitFor()
    await img.evaluate((el) => (el as HTMLImageElement).decode())
    return img
  }
  const fit = async () => {
    const overflow = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll(
          'html,.full-reader,.fr-bar,.fr-tools,.fr-actions,.df-card,.df-pending,.df-tray,.df-cards',
        ),
      )
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map((el) => [el.className, el.clientWidth, el.scrollWidth]),
    )
    assert.deepEqual(overflow, [])
  }

  await page.goto(base + '/sessions/room')
  const room = page.getByLabel('群聊消息')
  await room.fill('请对照图表核查数字。')
  await upload(pdf, png, md)
  const local = await open(png, true)
  await image(png.name)
  await local(true)
  const pendingPDF = await open(pdf, true)
  const blob = await dialog.getByRole('link', { name: '在浏览器中打开本地 PDF' }).getAttribute('href')
  assert(blob?.startsWith('blob:' + origin))
  await pendingPDF()
  assert.equal(requests.filter((r) => r.includes('/attachment-uploads')).length, 0)
  assert.equal(await room.inputValue(), '请对照图表核查数字。')
  await button('发送').click()
  await card(pdf).waitFor()
  await page.reload()
  await card(pdf).waitFor()
  assert(!requests.some((r) => r.includes('/preview?') || r.endsWith('/download')))
  await room.fill('保留这份未发送的草稿。')
  await shot('room-desktop')
  const closePdf = await open(pdf)
  const pdfImage = (n: number) => image(pdf.name + ' · 第 ' + n + ' 页')
  await pdfImage(1)
  await fit()
  const pageNumber = dialog.getByLabel('转到页码')
  const downloaded = page.waitForEvent('download')
  await dialog.getByRole('link', { name: '下载原件' }).click()
  const copy = await downloaded
  assert.equal(copy.suggestedFilename(), pdf.name)
  assert.deepEqual(await readFile(await copy.path()), pdf.buffer)
  await button('下一页').click()
  await pdfImage(2)
  await dialog.locator('.fr-strip button img').nth(2).waitFor()
  await shot('pdf-desktop')
  await button('第 3 页').click()
  await pdfImage(3)
  assert(await button('下一页').isDisabled())
  await pageNumber.fill('1')
  await pageNumber.press('Enter')
  await pdfImage(1)
  assert(await button('上一页').isDisabled())
  await button('适宽').click()
  assert(await dialog.locator('.fr-view').evaluate((el) => el.scrollHeight > el.clientHeight))
  await button('整页').click()
  await closePdf(true)
  assert.equal(await room.inputValue(), '保留这份未发送的草稿。')
  await page.setViewportSize(phone)
  await shot('room-mobile')
  const mobilePdf = await open(pdf)
  await pdfImage(1)
  await button('下一页').click()
  await pdfImage(2)
  await fit()
  await shot('pdf-mobile')
  await mobilePdf()
  const closeImage = await open(png)
  const img = await image(png.name)
  const width = (await img.boundingBox())!.width
  await button('放大').click()
  assert((await img.boundingBox())!.width > width)
  await button('原始大小').click()
  assert.equal((await img.boundingBox())!.width, 900)
  await button('整页').click()
  await fit()
  await shot('image-mobile')
  await closeImage()
  const closeMD = await open(md)
  await dialog.getByRole('heading', { name: '复核规则' }).waitFor()
  await button('源码').click()
  await dialog
    .locator('pre')
    .getByText(/# 复核规则/)
    .waitFor()
  await button('阅读').click()
  await closeMD(true)
  assert.equal(await room.inputValue(), '保留这份未发送的草稿。')
  console.log('Room, pending files, fullscreen PDF / image / Markdown, close and draft passed')
  await page.setViewportSize(desktop)
  await page.goto(base + '/sessions')
  await page.locator('.new-private').click()
  await page.getByLabel('私人消息').fill('请保留原分组。')
  await upload(csv)
  assert(!(await page.locator('.df-tray input[type=checkbox]').isChecked()))
  await button('发送').click()
  await card(csv).waitFor()
  await shot('private-card')
  const closeCsv = await open(csv)
  await dialog.getByRole('cell', { name: '81' }).waitFor()
  await button('源码').click()
  await dialog.locator('pre').getByText(/乙,81/).waitFor()
  await button('阅读').click()
  await shot('private-csv')
  await closeCsv()
  assert.deepEqual(await other.get('/me/private-threads'), [])
  console.log('Private CSV passed')

  const space = (await owner.get(path + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const subject = await owner.post(path + '/space-files', {
    mode: 'upload',
    space_id: space.source_ref,
    file_path: '抽样方案.md',
    audience: 'project',
    content_base64: md.buffer.toString('base64'),
  })
  await page.goto(origin + '/' + fileLink(id, subject))
  await page.getByLabel('文件评论').fill('附上图表。')
  await upload(png)
  await button('发送').click()
  await card(png).waitFor()
  await shot('comment-card')
  const closeComment = await open(png)
  await image(png.name)
  await shot('comment-image')
  await closeComment()
  console.log('File comment passed')

  const sharedPdf = await owner.post(path + '/space-files', {
    mode: 'upload',
    space_id: space.source_ref,
    file_path: pdf.name,
    audience: 'project',
    content_base64: pdf.buffer.toString('base64'),
  })
  await page.goto(origin + '/' + fileLink(id, sharedPdf))
  await button('下一页').click()
  await page
    .locator('.media-reader .pager')
    .filter({ hasText: /第 2 \/ 3 页/ })
    .waitFor()
  await page.getByLabel('文件评论').fill('批注草稿')
  await button('全屏阅读').click()
  await pdfImage(2)
  await dialog.getByRole('button', { name: '下一页' }).click()
  await pdfImage(3)
  await shot('workspace-pdf')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  assert.equal(await page.getByLabel('文件评论').inputValue(), '批注草稿')
  await page
    .locator('.media-reader .pager')
    .filter({ hasText: /第 3 \/ 3 页/ })
    .waitFor()
  await button('全屏阅读').click()
  await pdfImage(3)
  await button('关闭阅读器').click()
  assert.equal(await page.getByLabel('文件评论').inputValue(), '批注草稿')
  await page.locator('.file-sources input[type=file]').setInputFiles([md, csv])
  const localFile = page.getByLabel('本地文件', { exact: true })
  await page.getByLabel('本地批注').fill('本地批注草稿')
  await button('全屏阅读').click()
  await dialog.getByRole('heading', { name: '复核规则' }).waitFor()
  await button('关闭阅读器').click()
  assert.equal(await page.getByLabel('本地批注').inputValue(), '本地批注草稿')
  await localFile.selectOption('1')
  await page.getByLabel('本地批注').fill('第二份草稿')
  await localFile.selectOption('0')
  assert.equal(await page.getByLabel('本地批注').inputValue(), '本地批注草稿')
  await button('保存到项目').click()
  await button('保存到我的文件').click()
  await page.getByText(/已保存 分组规则.md/).waitFor()
  await localFile.selectOption('1')
  assert.equal(await page.getByLabel('本地批注').inputValue(), '第二份草稿')
  const indexURL = origin + '/api/v1' + path + '/files'
  await page.route(indexURL, (r) => r.abort())
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.getByText('项目文件源暂时不可用，本地预览已保留。').waitFor()
  assert.equal(await page.getByLabel('本地批注').inputValue(), '第二份草稿')
  await page.unroute(indexURL)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.getByText('项目文件源暂时不可用，本地预览已保留。').waitFor({ state: 'detached' })
  assert.equal(await page.getByLabel('本地批注').inputValue(), '第二份草稿')
  const localUrl = page.url()
  const unloadPrevented = () =>
    page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))
  assert.equal(await unloadPrevented(), true)
  await page.getByRole('link', { name: '返回上一级' }).click()
  assert.match(await answerConfirmation(page, false), /2 份草稿/)
  assert.equal(page.url(), localUrl)
  await page.getByLabel('文件源', { exact: true }).selectOption({ index: 1 })
  assert.match(await answerConfirmation(page, false), /2 份草稿/)
  assert.equal(page.url(), localUrl)
  await localFile.selectOption('0')
  assert.equal(await page.getByLabel('本地批注').inputValue(), '本地批注草稿')
  await localFile.selectOption('1')
  await button('关闭本地预览').click()
  assert.match(await answerConfirmation(page, false), /2 份草稿/)
  assert.equal(await page.getByLabel('本地批注').inputValue(), '第二份草稿')
  await button('关闭本地预览').click()
  await answerConfirmation(page)
  await localFile.waitFor({ state: 'detached' })
  assert.equal(await unloadPrevented(), false)
  console.log('Workspace and local reader passed')

  const task = await owner.post(path + '/tasks', {
    title: '复核第三组',
    goal: '核对附件数字',
    dispatch: true,
  })
  await page.goto(base + '/sessions/' + task.id)
  await page.getByLabel('会话输入框').waitFor()
  await upload(html, xlsx)
  await button('发送').click()
  await card(html).waitFor()
  const closeTask = await open(html)
  assert.equal(await dialog.locator('pre').textContent(), html.buffer.toString())
  assert.equal(await dialog.locator('iframe,h2').count(), 0)
  await closeTask()
  const closeSheet = await open(xlsx)
  await dialog.getByRole('gridcell', { name: '94' }).waitFor()
  await button('复核').click()
  await dialog.getByRole('gridcell', { name: '92' }).waitFor()
  const route = path + '/tasks/' + task.id
  const message = '第三组有两个重复编号。'
  await other.post(route + '/session/messages', { message })
  const update = page.locator('.chat-feed article').filter({ hasText: message })
  await update.waitFor()
  const seq = Number(await update.getAttribute('data-seq'))
  // A task comment behind the modal must remain unread through the 140 ms debounce.
  await page.waitForTimeout(400)
  const taskRead = (await owner.get(route)).read_seq
  assert(taskRead < seq)
  await dialog.getByRole('gridcell', { name: '92' }).waitFor()
  await shot('task-sheet')
  await closeSheet()
  await page.goto(base + '/tasks/' + task.id)
  await page.getByPlaceholder('留言不会触发执行').fill('附上样本核对记录。')
  await upload(pdf)
  await button('发送留言').click()
  await card(pdf).waitFor()
  await card(html).waitFor()
  await shot('task-card')
  // Hold one desktop thumbnail across closing the dialog and changing policy.
  // A stale request must be cancelled by the reader, even on a slow connection.
  const thumbnail = /\/attachments\/[^/]+\/preview\?page=2$/
  let release!: () => void
  const blocked = new Promise<void>((done) => {
    release = done
  })
  await page.route(
    thumbnail,
    async (route) => {
      await blocked
      await route.fallback()
    },
    { times: 1 },
  )
  const background = page.waitForRequest(thumbnail)
  const closeDetail = await open(pdf)
  await pdfImage(1)
  const loading = await background
  await closeDetail()
  await grantDownload(false)
  release()
  assert.equal(await loading.response(), null)
  assert.match(loading.failure()?.errorText ?? '', /ERR_ABORTED/)
  console.log('Task session, task detail and thumbnail cancellation passed')
  await page.goto(base + '/sessions/room')
  await page.setViewportSize(phone)
  await card(pdf).waitFor()
  assert.equal(await page.getByRole('link', { name: '下载 ' + pdf.name, exact: true }).count(), 0)
  const beforeRestricted = requests.length
  const closeRestricted = await open(pdf)
  await pdfImage(1)
  assert.equal(await dialog.getByRole('link', { name: '下载原件' }).count(), 0)
  await button('下一页').click()
  await pdfImage(2)
  await shot('restricted-pdf')
  const reader = await dialog.elementHandle()
  const body = '第二组已核对。'.repeat(40)
  const next = await other.post(path + '/room/messages', { body })
  await page.locator('.room-scroll').getByText(body, { exact: true }).waitFor()
  await card(pdf).waitFor()
  assert(await reader?.evaluate((el) => el.isConnected))
  assert.equal(await pageNumber.inputValue(), '2')
  // Allow the background 200 ms read-cursor debounce to fire before checking.
  await page.waitForTimeout(500)
  const roomRead = (await owner.get(path + '/room')).read_seq
  assert(roomRead < next.seq)
  await closeRestricted()
  assert.deepEqual(
    requests
      .slice(beforeRestricted)
      .filter((path) => path.includes('/preview?'))
      .map((path) => path.split('?')[1]),
    ['page=1', 'page=2'],
  )
  await shot('room-return')
  await page.getByRole('button', { name: '撤回 ' + pdf.name, exact: true }).click()
  await button('确认撤回').click()
  await card(pdf).waitFor({ state: 'detached' })
  await page.reload()
  await card(md).waitFor()
  assert.equal(await card(pdf).count(), 0)
  console.log('Download policy, active reader on room update and withdrawal passed')
  await room.clear()
  const broken = {
    name: '不完整的样本记录.pdf',
    mimeType: pdf.mimeType,
    buffer: pdf.buffer.subarray(0, 48),
  }
  await upload(broken)
  await button('发送').click()
  const closeBroken = await open(broken)
  const error = dialog.getByRole('status').filter({ hasText: '无法读取该 PDF 页' })
  await error.waitFor()
  const retry = page.waitForResponse((r) => r.url().includes('/preview?page=1'))
  await button('重新读取').click()
  assert((await retry).ok())
  await error.waitFor()
  assert.equal(await dialog.locator('a[download]').count(), 0)
  await shot('invalid-pdf')
  await closeBroken(true)
  assert.equal((await f.pool.query('SELECT FROM discussion_file_runs')).rowCount, 0)
  console.log('Broken PDF retry and no implicit model materials passed')
  assert.deepEqual(failures, [])
  if (output)
    await writeFile(
      join(output, 'browser.json'),
      JSON.stringify(
        {
          chrome: browser.version(),
          bundle: requests.find((r) => r.match(/\/assets\/index-.*\.js/)),
          result: 'passed',
          viewports: [desktop, phone],
          currentWhileReading: {
            task: { read: taskRead, newMessage: seq, sheet: '复核' },
            room: { read: roomRead, newMessage: next.seq, page: 2 },
          },
          verifiedDownloadSha256: createHash('sha256').update(pdf.buffer).digest('hex'),
          shots,
          uploads: requests.filter((r) => r.endsWith('/attachment-uploads')).length,
          previews: requests.filter((r) => r.includes('/preview?')).length,
          failures,
        },
        null,
        2,
      ) + '\n',
    )
} catch (err) {
  console.error(failures, (await page.locator('body').innerText()).slice(-1200))
  await shot('failure')
  throw err
} finally {
  await browser.close()
  await f.close()
}
