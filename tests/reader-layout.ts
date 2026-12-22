import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'
import { mkdir } from 'node:fs/promises'

// Exercise both sides of the homepage and reader breakpoints. The center of
// each visible control must still receive pointer input after a menu closes.
export async function checkReaderLayout(p: Page, origin: string, url: string) {
  if (process.env.WEB_ARTIFACTS) await mkdir(process.env.WEB_ARTIFACTS, { recursive: true })
  const b = (name: string) => p.getByRole('button', { name, exact: true })
  await p.goto(origin)
  await b('快速记录').waitFor()
  for (const width of [390, 979, 980, 981, 1050, 1051, 1440]) {
    await p.setViewportSize({ width, height: 900 })
    await p.waitForFunction(() => document.documentElement.scrollWidth === innerWidth)
    await b('快速记录').click()
    await p.getByRole('dialog', { name: '快速记录' }).waitFor()
    await p.keyboard.press('Escape')
    await p.locator('dialog').waitFor({ state: 'detached' })
  }
  await p.goto(url)
  await b('全屏阅读').waitFor()
  await p.locator('article').waitFor()
  await b('高亮').click()
  for (const width of [
    320, 360, 390, 441, 640, 666, 768, 912, 979, 980, 981, 1024, 1050, 1051, 1100, 1200, 1280, 1366,
    1440, 1920,
  ]) {
    await p.setViewportSize({ width, height: 800 })
    const menu = p.locator('.project-switcher>button')
    await menu.press('ArrowDown')
    const list = p.locator('#project-sections')
    await list.waitFor()
    assert.equal(await list.locator('[role=menuitem]').count(), 8)
    await p.waitForFunction(() => document.activeElement?.hasAttribute('aria-current'))
    const box = await list.boundingBox()
    assert(box && box.x >= 0 && box.x + box.width <= width)
    await p.keyboard.press('End')
    assert.equal(await p.evaluate(() => document.activeElement?.textContent), '项目设置')
    await p.keyboard.press('Escape')
    assert(await menu.evaluate((m) => m === document.activeElement))
    const res = await p.evaluate(() => {
      const outside = [
        ...document.querySelectorAll(
          'header button, .file-bar :is(button,a),.file-sources :is(button,a,select)',
        ),
      ].flatMap((b) => {
        const r = b.getBoundingClientRect()
        const item = b.getAttribute('aria-label') || b.textContent?.slice(0, 16)
        if (!r.width || !r.height) return []
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return r.x < 0 || r.right > innerWidth || !b.contains(top)
          ? [[item, r.x, r.width, top?.className]]
          : []
      })
      return {
        outside,
        over: document.documentElement.scrollWidth - innerWidth,
        body: document.querySelector('article')?.getBoundingClientRect().y,
      }
    })

    assert.deepEqual(res.outside, [], 'obscured controls at ' + width)
    assert.equal(res.over, 0, 'horizontal overflow at ' + width)
    if (width === 1051) {
      await p.locator('.file-layout.tree-open.notes-open').waitFor()
      const bar = await p.locator('.file-reader .file-bar').boundingBox()
      assert(bar && bar.height <= 92, 'toolbar should fit two rows when both panels first open')
      if (process.env.WEB_ARTIFACTS)
        await p.screenshot({ path: process.env.WEB_ARTIFACTS + '/reader-1051.png' })
    }
    console.log(width, res.body)
  }
  await b('全屏阅读').hover()
  await p.locator('.control-hint', { hasText: '全屏阅读' }).waitFor({ timeout: 1500 })
  await p.keyboard.press('Escape')
  await p.locator('.control-hint').waitFor({ state: 'detached' })
  await b('指针').click()
  await p.setViewportSize({ width: 1440, height: 944 })
  console.log('Homepage, keyboard navigation and file controls verified across 20 widths')
}
