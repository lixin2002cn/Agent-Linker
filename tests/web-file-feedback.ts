import { answerConfirmation } from './confirmation.ts'
import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { fixture } from './harness.ts'
import { materials } from './files.ts'
import { fileLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
try {
  const author = await f.login('author', 712)
  const reviewer = await f.login('reviewer', 713)
  const { id } = await author.post('/projects', { prefix: 'WEB', name: '文件评测' })
  const p = '/projects/' + id
  const invitation = await author.post(p + '/invitations', { target_github_login: 'reviewer' })
  await reviewer.post('/invitations/' + invitation.token + '/accept')
  const agent = await reviewer.post('/me/agents', {
    name: '本地测试设备',
    kind: 'codex',
    mode: 'connector',
  })
  await reviewer.post(p + '/agents', { agent_id: agent.id })
  const material = materials(f, id)
  writeFileSync(join(material.server, '报告.md'), '# 文件评测\n\n请复核抽样方法')
  await author.request(
    'PATCH',
    p,
    { git_source: 'lab', server_dirs_json: ['资料'] },
    (await author.get(p)).settings_version,
  )
  const ref = { source_type: 'server_dir', source_ref: '资料', file_path: '报告.md' } as const
  const pageOrigin = f.base.replace('127.0.0.1', 'localhost')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 944 }, locale: 'zh-CN' })
    await page.context().addCookies([
      {
        name: 'linker',
        value: reviewer.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    const violations: string[] = []
    const privateText = '仅本地' + crypto.randomUUID()
    await page.route('**/*', async (route) => {
      const req = route.request()
      if (
        !req.url().startsWith(pageOrigin + '/') ||
        req.postData()?.includes(privateText) ||
        req.url().includes(encodeURIComponent(privateText))
      ) {
        violations.push(req.url())
        await route.abort()
      } else await route.continue()
    })
    page.on('pageerror', (e) => violations.push(e.message))
    page.on('response', (r) => {
      if (r.status() >= 400) violations.push(r.status() + ' ' + r.url())
    })
    page.setDefaultTimeout(6500)
    await page.goto(pageOrigin + '/' + fileLink(id, ref))
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('更多文件操作').click()
    await button('关注文件动态').click()
    await button('更多文件操作').click()
    await button('取消关注').waitFor()
    const original = await author.post(p + '/comments', {
      ...ref,
      body: '第一处批注',
      highlight_color: 'green',
      anchor_json: { type: 'text', quote: '抽样方法' },
    })
    const panel = page.locator('.discussion')
    await panel.getByText('第一处批注', { exact: true }).waitFor()
    await page.waitForFunction(() => CSS.highlights.get('notes-green')?.size === 1)
    await page.locator('.file-tree .pending-count').getByText('1').waitFor()
    await panel.getByText('解决', { exact: true }).click()
    await panel.getByText('重新打开', { exact: true }).waitFor()
    await page.getByLabel('筛选讨论').selectOption('open')
    await panel.getByText('没有符合条件的讨论').waitFor()
    await page.getByLabel('筛选讨论').selectOption('resolved')
    await panel.getByText('回复', { exact: true }).click()
    await page.getByLabel('文件评论').fill('已检查')
    await panel.getByText('发送', { exact: true }).click()
    await panel.getByText('解决', { exact: true }).waitFor()
    await panel.getByText('已检查', { exact: true }).waitFor()
    const checkWidth = async () => {
      const issues = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            'html, main, .file-space, .file-layout, .file-bar, .discussion, .file-controls',
          ),
        )
          .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
          .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
      )
      assert.deepEqual(issues, [])
    }
    await checkWidth()
    if (process.env.FILE_FEEDBACK_SHOTS)
      await page.screenshot({ path: join(process.env.FILE_FEEDBACK_SHOTS, 'files-desktop.png') })
    await page.goto(pageOrigin + '/#/')
    await page.locator('.file-activity a').first().click()
    await page.waitForURL('**/*' + original.id)
    await panel.getByText('已检查', { exact: true }).waitFor()
    const before = page.url()
    await button('管理文件源').click()
    await page.getByRole('link', { name: '管理 Agent 授权目录' }).click()
    await button('目录设置').click()
    await page.getByLabel('工作目录别名（私有）').fill('eval')
    await button('更新授权').click()
    await page.waitForURL(before)
    await panel.getByText('已检查', { exact: true }).waitFor()
    assert.equal(page.url(), before)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('button[aria-label="讨论"][aria-pressed=false]').waitFor()
    await checkWidth()
    await button('讨论').click()
    await panel.getByText('已检查', { exact: true }).waitFor()
    await checkWidth()
    if (process.env.FILE_FEEDBACK_SHOTS)
      await page.screenshot({ path: join(process.env.FILE_FEEDBACK_SHOTS, 'files-mobile.png') })
    await page.locator('.file-sources input[type=file]').setInputFiles({
      name: '临时核对.html',
      mimeType: 'text/html',
      buffer: Buffer.from(
        '<h2>' +
          privateText +
          '</h2><img src="https://example.invalid/unwanted"><script>document.body.innerText="external"</script>',
      ),
    })
    await page.locator('.local-layout').getByText(privateText, { exact: true }).waitFor()
    await page.getByLabel('本地批注').fill(privateText)
    await button('添加批注').click()
    await page.locator('.local-discussion p').getByText(privateText, { exact: true }).waitFor()
    await checkWidth()
    await button('关闭本地预览').click()
    assert.match(await answerConfirmation(page), /1 条临时批注/)
    await page.locator('.notes-pane .discussion-note').first().waitFor()
    await button('讨论').click()
    await button('更多文件操作').click()
    await button('取消关注').click()
    await button('更多文件操作').click()
    await button('关注文件动态').waitFor()
    assert.equal((await reviewer.get('/me/file-activity')).watching, 0)
    await page.goto(pageOrigin + '/#/sessions')
    await page.getByLabel('筛选会话').selectOption('unread')
    await page.locator('.thread-index .empty').waitFor()
    const tagged = await author.post(p + '/comments', {
      ...ref,
      body: '@reviewer 复核采样',
      mentions_json: [{ type: 'member', id: reviewer.me.id }],
    })
    const unread = page.locator('.thread-entry').filter({ hasText: '复核采样' })
    await unread.locator('.unread-dot').waitFor()
    const seen = page.waitForResponse(
      (r) => r.url().endsWith('/file-threads/read') && r.status() === 200,
    )
    await unread.click()
    await page.waitForURL('**/*' + tagged.id)
    await panel.getByText('@reviewer 复核采样', { exact: true }).waitFor()
    await seen
    await page.goto(pageOrigin + '/#/sessions')
    await page.locator('.thread-index .empty').waitFor()
    await page.getByLabel('筛选会话').selectOption('all')
    await unread.waitFor()
    assert.equal(await unread.locator('.unread-dot').count(), 0)
    assert.deepEqual(violations, [])
    console.log(
      'Follow, cross-user feedback, colors, resolve/reopen, unread deep link, desktop/mobile layout and local file isolation OK',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
