import assert from 'node:assert/strict'
import { join } from 'node:path'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { deliveryLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
try {
  const a = await f.login('reader', 8009)
  const { id } = await a.post('/projects', { prefix: 'UIR', name: '报告阅读' })
  const p = '/projects/' + id
  const task = await a.post(p + '/tasks', { title: '合成报告', goal: '可批注', dispatch: true })
  const path = p + '/tasks/' + task.id
  const html =
    '<html><body><p>校验原文</p><button id="go">更新</button><script>document.body.dataset.ran="yes";document.getElementById("go").onclick=()=>document.querySelector("p").textContent="已失效"</script></body></html>'
  const deliver = (generation: number, version: number, body: string) =>
    a.post(
      path + '/deliveries',
      {
        summary: '报告',
        generation,
        files: [{ name: 'report.html', content_base64: Buffer.from(body).toString('base64') }],
      },
      version,
    )
  const r1 = await deliver(task.generation, task.version, html)
  const r2 = await a.post(
    path + '/deliveries/1/review',
    { decision: 'rejected', comment: '复核', rework_mode: 'rerun' },
    r1.version,
  )
  await deliver(r2.generation, r2.version, html.replace('校验原文', '新版原文'))
  const detail = await a.get(path)
  const link = (n: number) =>
    deliveryLink(id, 'UIR-1', n, detail.deliveries[n - 1].evidence_manifest_json[0], 0)
  const outDir = join(f.root, 'web')
  await build({ root: 'apps/web', mode: 'test', logLevel: 'error', envFile: false, build: { outDir } })
  const origin = f.base.replace('127.0.0.1', 'localhost')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(7000)
    await page.context().addCookies([
      {
        name: 'linker',
        value: a.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    let release: () => void = () => {},
      arrived: () => void = () => {}
    const wait = new Promise<void>((ok) => (release = ok)),
      submitted = new Promise<void>((ok) => (arrived = ok))
    await page.route('**/*', async (route) => {
      const req = route.request(),
        url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname.startsWith('/api/')) {
        if (
          url.pathname.endsWith('/comments') &&
          req.method() === 'POST' &&
          req.postData()?.includes('第一条')
        ) {
          arrived()
          await wait
        }
        return route.continue()
      }
      if (url.pathname === '/') return route.fulfill({ path: join(outDir, 'index.html') })
      if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname))
        return route.fulfill({ path: join(outDir, url.pathname) })
      return route.abort()
    })
    await page.goto(origin + '/#/p/' + id + '/sessions/' + task.id)
    await page.locator('.chat-proof a').filter({ hasText: 'report.html' }).first().waitFor()
    const proofs = await page
      .locator('.chat-proof a')
      .filter({ hasText: 'report.html' })
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('href')))
    assert.deepEqual(proofs, [link(1), link(2)])
    await page.locator('.chat-proof a').filter({ hasText: 'report.html' }).first().click()
    const frame = page.frameLocator('iframe')
    await frame.getByText('校验原文').waitFor()
    assert.equal(await page.locator('iframe').getAttribute('sandbox'), '')
    assert.equal(await frame.locator('body').getAttribute('data-ran'), null)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.locator('.delivery-origin').filter({ hasText: 'UIR-1 · 第 1 轮' }).waitFor()
    await button('正文批注').click()
    await button('高亮').click()
    const preview = page.locator('.document-scroll pre')
    assert(!(await preview.textContent())?.includes('dataset'))
    await preview.evaluate((el) => {
      const r = new Range()
      r.setStart(el.firstChild!, 0)
      r.setEnd(el.firstChild!, 4)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(r)
      el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    })
    await page.waitForFunction(() => CSS.highlights.get('notes')?.size === 1)
    assert.equal(await page.locator('.draft-quote').count(), 0)
    await button('指针').click()
    const notes = page.locator('.discussion')
    await notes.getByText('编辑', { exact: true }).click()
    await button('绿色').click()
    await notes.getByText('保存', { exact: true }).click()
    await page.waitForFunction(() => CSS.highlights.get('notes-green')?.size === 1)
    const input = page.getByLabel('文件评论')
    await input.fill('第一条')
    await input.press('Enter')
    await Promise.race([
      submitted,
      new Promise((_, reject) =>
        setTimeout(() => reject(Error('Submission not received')), 7000).unref(),
      ),
    ])
    await input.fill('第二条')
    release()
    await notes.getByText('第一条', { exact: true }).waitFor()
    assert.equal(await input.inputValue(), '第二条')
    const reply = notes.getByText('回复', { exact: true }).first()
    await reply.click()
    await input.fill('独立回复')
    await button('清除选区或取消编辑').click()
    assert.equal(await input.inputValue(), '第二条')
    await reply.click()
    assert.equal(await input.inputValue(), '独立回复')
    await page.goto(origin + '/' + link(2))
    await frame.getByText('新版原文').waitFor()
    await page.locator('.delivery-origin').filter({ hasText: 'UIR-1 · 第 2 轮' }).waitFor()
    await button('全屏阅读').click()
    await page.getByRole('dialog', { name: '阅读 UIR-1 · 第 2 轮 · report.html' }).waitFor()
    await button('关闭阅读器').click()
    assert.equal(await input.inputValue(), '')
    await page.goto(origin + '/' + link(1))
    await frame.getByText('校验原文').waitFor()
    assert.equal(await input.inputValue(), '第二条')
    await a.request('PATCH', p, { allow_html_scripts: true }, (await a.get(p)).settings_version)
    await page.reload()
    await frame.locator('body[data-ran=yes]').waitFor()
    const active = page.frames().find((x) => x.url().includes('/api/v1/preview/'))!
    await active.waitForFunction(() => CSS.highlights.get('discussion-green')?.size === 1)
    await frame.getByText('更新').click()
    await notes.getByText('重新定位', { exact: true }).waitFor()
    assert.equal(await active.evaluate(() => CSS.highlights.get('discussion-green')?.size || 0), 0)
    await page.getByRole('link', { name: /UIR-1 · 第 1 轮交付 · 查看来源任务/ }).click()
    assert.equal(await page.getByLabel('交付轮次').inputValue(), '1')
    assert.deepEqual(errors, [])
    console.log(
      'round links, static isolation and anchors, color-only edit, in-flight draft, reply and version scopes, live DOM invalidation passed',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
