import assert from 'node:assert/strict'
import { chromium, type Page } from 'playwright-core'
import { checkReaderLayout } from './reader-layout.ts'
import { fixture } from './harness.ts'
import { answerConfirmation } from './confirmation.ts'
import { fileLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
try {
  const owner = await f.login('navigation', 147001)
  const project = await owner.post('/projects', {
    name: '一个非常长的项目名称用以测试紧凑布局的展示效果——模型对齐研究',
    prefix: 'LOCAL',
  })
  const path = '/projects/' + project.id
  const space = (await owner.get(path + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const { origin } = f.context
  const urls: string[] = []
  for (const name of ['first.md', 'last.md']) {
    const filename =
      name === 'first.md' ? '很长的文件名-0243-模型对齐评测12-22-final-1222-8502.md' : name
    await owner.post(path + '/space-files', {
      space_id: space.source_ref,
      file_path: filename,
      content_base64: Buffer.from('# ' + name).toString('base64'),
      mode: 'upload',
      audience: 'project',
    })
    urls.push(
      origin +
        '/' +
        fileLink(project.id, {
          source_type: 'space',
          source_ref: space.source_ref,
          file_path: filename,
        }),
    )
  }
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 944 } })
    context.setDefaultTimeout(6000)
    await context.addCookies([
      { url: origin, name: 'linker', value: owner.cookie.split('=')[1], httpOnly: true },
    ])
    const logouts: string[] = [],
      errors: string[] = []
    context.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)))
    context.on('dialog', async (d) => {
      errors.push(d.type())
      await d.dismiss()
    })
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.pathname.endsWith('/auth/logout')) logouts.push(route.request().method())
      return url.origin === origin ? route.continue() : route.abort()
    })
    const localFiles = async (page: Page) => {
      await page.locator('.file-sources input[type=file]').setInputFiles(
        ['A', 'B'].map((letter) => ({
          name: 'same.md',
          mimeType: 'text/markdown',
          buffer: Buffer.from('# ' + letter),
        })),
      )
      const input = page.getByLabel('本地批注', { exact: true })
      const file = page.getByLabel('本地文件', { exact: true })
      await input.fill('第一条临时批注')
      await page.getByRole('button', { name: '添加批注', exact: true }).click()
      await input.fill('未发 A')
      await file.selectOption('1')
      await input.fill('未发 B')
      return async () => {
        assert.equal(await input.inputValue(), '未发 B')
        await file.selectOption('0')
        assert.equal(await input.inputValue(), '未发 A')
        await page.getByText('第一条临时批注', { exact: true }).waitFor()
        await file.selectOption('1')
      }
    }
    const page = await context.newPage()
    const board = origin + '/#/p/' + project.id
    await checkReaderLayout(page, origin, urls[0])
    // A full-screen reader is a top-layer dialog. Hiding the workspace alone
    // must not leave a second, still-readable copy above the session lock.
    await page.getByRole('button', { name: '全屏阅读', exact: true }).click()
    const reader = page.locator('dialog.full-reader')
    await reader.waitFor()
    await page.route('**/auth/session', (r) => r.fulfill({ status: 503 }))
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    const lock = page.getByRole('dialog', { name: '连接中断' })
    await lock.waitFor()
    assert.equal(await reader.isVisible(), false)
    await page.keyboard.press('Escape')
    assert.equal(await lock.isVisible(), true)
    await page.unroute('**/auth/session')
    await lock.getByRole('button', { name: '重新连接' }).click()
    await reader.waitFor()
    await page.keyboard.press('Escape')
    await reader.waitFor({ state: 'detached' })
    await page.locator('.project-crumb').click()
    await page.waitForURL(board)
    await page.goto(urls[1])
    await page.getByRole('heading', { name: 'last.md' }).waitFor()
    const check = await localFiles(page)
    const logout = page.getByRole('button', { name: '退出登录', exact: true })
    const loss = /1 条临时批注和 2 份草稿/
    await logout.click()
    assert.match(await answerConfirmation(page, false), loss)
    assert.deepEqual(logouts, [])
    await check()

    // Both cancellations must preserve the board entry and the newer file.
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.goBack()
      await page.getByRole('alertdialog').waitFor()
      assert.equal(page.url(), board)
      assert.match(await answerConfirmation(page, false), loss)
      await page.waitForURL(urls[1])
      await check()
    }
    await page.goBack()
    assert.match(await answerConfirmation(page), loss)
    await page.locator('button[aria-label="切换项目板块，当前为看板"]').waitFor()
    assert.equal(page.url(), board)
    await page.goBack()
    await page.getByRole('heading', { name: 'first.md' }).waitFor()
    const first = await localFiles(page)
    await page.evaluate(() => history.go(2))
    assert.match(await answerConfirmation(page, false), loss)
    await page.waitForURL(urls[0])
    await first()
    await page.goForward()
    assert.match(await answerConfirmation(page), loss)
    await page.waitForURL(board)
    await page.locator('button[aria-label="切换项目板块，当前为看板"]').waitFor()
    await page.goForward()
    await page.getByRole('heading', { name: 'last.md' }).waitFor()

    // A voluntary logout asks for consent. An invalidated session in another
    // tab cannot remain visible behind a second loss-of-drafts prompt.
    await localFiles(page)
    const peer = await context.newPage()
    await peer.goto(urls[0])
    await localFiles(peer)
    await page.bringToFront()
    await logout.click()
    assert.match(await answerConfirmation(page), loss)
    for (const tab of [page, peer]) {
      await tab.getByRole('heading', { name: '登录工作区' }).waitFor()
      assert.equal(await tab.locator('dialog[open],.file-reader').count(), 0)
    }
    assert.deepEqual(logouts, ['POST'])
    assert.deepEqual(errors, [])
    console.log('Local drafts, cancelled history traversal, voluntary and cross-tab logout passed')
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
