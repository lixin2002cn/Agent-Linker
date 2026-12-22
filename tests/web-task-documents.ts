import { answerConfirmation } from './confirmation.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import type { Detail } from '@linker/contracts'
import { fixture } from './harness.ts'
import { runDocumentTask } from './task-documents.ts'
import { deliveryLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
try {
  const outDir = join(f.root, 'web')
  await build({ root: 'apps/web', mode: 'test', logLevel: 'error', envFile: false, build: { outDir } })
  const { owner, peer, agent, id, p, stop, downloads } = await runDocumentTask(f)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    await downloads(true)
    const origin = f.base.replace('127.0.0.1', 'localhost')
    const project = origin + '/#/p/' + id
    const errors: string[] = []
    async function open(cookie: string, width: number) {
      const page = await browser.newPage({ viewport: { width, height: 920 }, locale: 'zh-CN' })
      page.setDefaultTimeout(14000)
      page.on('pageerror', (error) => errors.push(error.message))
      page.on('response', (res) => {
        if (res.status() >= 400) errors.push(res.status() + ' ' + res.url())
      })
      await page.context().addCookies([
        {
          name: 'linker',
          value: cookie.split('=')[1],
          domain: 'localhost',
          path: '/',
          httpOnly: true,
          sameSite: 'Lax',
        },
      ])
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url())
        if (url.origin !== origin) return route.abort()
        if (url.pathname.startsWith('/api/')) return route.continue()
        if (url.pathname === '/') return route.fulfill({ path: join(outDir, 'index.html') })
        if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname))
          return route.fulfill({ path: join(outDir, url.pathname) })
        return route.abort()
      })
      return page
    }
    const page = await open(owner.cookie, 1440)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto(project + '/tasks')
    await button('新建任务').last().click()
    await page.locator('[name=title]').fill('交付五种文档')
    await page.locator('[name=goal]').fill('交付 Word、Excel、PowerPoint、PDF、PNG 与原文')
    await page.locator('[name=executor]').selectOption('agent/' + agent.id)
    await page.getByText(/可要求交付 Word、Excel、PPT、PDF、PNG/).waitFor()
    await button('创建任务').click()
    await page.locator('.delivery').getByText('初次交付', { exact: true }).waitFor()
    const task = page.url()
    const taskId = task.split('/').at(-1)!
    const first: Detail = await owner.get(p + '/tasks/' + taskId)
    const files = first.deliveries[0].evidence_manifest_json
    assert.equal(files.length, 6)
    await button('查看校验值 结果.docx').click()
    await page.getByText(files[0].sha256, { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    for (const [idx, file] of files.entries()) {
      if (!file.generated) continue
      const link = page.getByRole('link', { name: '在文件工作区打开 ' + file.name })
      assert.equal(await link.getAttribute('href'), deliveryLink(id, 'DOC-1', 1, file, idx))
      await link.click()
      if (/\.(docx|pptx)$/.test(file.name)) {
        await page
          .locator('img.office-page')
          .or(page.locator('.document-scroll article').filter({ hasText: '得分为 80' }))
          .waitFor()
        await button('全屏阅读').click()
        const full = page.locator('.full-reader')
        await full
          .locator('.fr-paper img')
          .or(full.locator('article').filter({ hasText: '得分为 80' }))
          .waitFor()
        await button('关闭阅读器').click()
      } else if (file.name.endsWith('xlsx'))
        await page.locator('[data-cell=B2]').filter({ hasText: '80' }).waitFor()
      else await page.locator('.media-reader img').waitFor()
      const download = page.waitForEvent('download')
      await page.getByRole('link', { name: '下载原件' }).click()
      const saved = await download
      assert.equal(saved.suggestedFilename(), file.name)
      assert.equal(
        createHash('sha256')
          .update(readFileSync(await saved.path()))
          .digest('hex'),
        file.sha256,
      )
      await page.goto(task)
    }
    await page.locator('.delivery summary').filter({ hasText: '打回重做' }).click()
    await page.locator('[name=comment]').fill('修订得分')
    await button('打回并重新派发').click()
    await page.locator('.delivery').getByText('已修订', { exact: true }).waitFor()
    await button('验收通过').click()
    await answerConfirmation(page)
    await page.locator('.delivery').getByText('已通过', { exact: true }).waitFor()
    const other = await open(peer.cookie, 390)
    await other.goto(project + '/sessions/' + taskId)
    const books = other.locator('.chat-proof a').filter({ hasText: '数据.xlsx' })
    await books.last().waitFor()
    assert.equal(await books.count(), 2)
    await books.first().click()
    await other.locator('[data-cell=B2]').filter({ hasText: '80' }).waitFor()
    await other.goto(task)
    await other.getByLabel('交付轮次').selectOption('1')
    await other.locator('.delivery').getByText('已打回', { exact: true }).waitFor()
    assert.equal(await other.getByRole('button', { name: '验收通过' }).count(), 0)
    assert(
      await other.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          [...document.querySelectorAll('.delivery-file')].every(
            (node) => node.scrollWidth <= node.clientWidth + 1,
          ),
      ),
    )
    assert.deepEqual(errors, [])
    console.log(
      'Chrome desktop dispatch, previews and five exact downloads, rework, approval, mobile peer version links passed',
    )
  } finally {
    await browser.close()
    await stop()
  }
} finally {
  await f.close()
}
