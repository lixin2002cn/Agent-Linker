import { switchProjectSection } from './project-navigation.ts'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { fileLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const owner = await f.login('writer', 9701)
  const p = await owner.post('/projects', { prefix: 'COPY', name: '版本保存' })
  const path = '/projects/' + p.id
  const { sources } = await owner.get(path + '/files')
  const own = sources.find((s: { scope: string }) => s.scope === 'private')
  const shared = sources.find((s: { scope: string }) => s.scope === 'project')
  const priv = await owner.post(path + '/space-files', {
    mode: 'upload',
    file_path: 'private.txt',
    space_id: own.source_ref,
    audience: 'me',
    content_base64: 'YQ==',
  })
  const original = await owner.post(path + '/comments', {
    ...priv,
    body: '需复核',
    anchor_json: { type: 'text', quote: 'a' },
    highlight_color: 'blue',
  })
  await owner.request(
    'PATCH',
    path + '/comments/' + original.id,
    { mark_hidden: true },
    original.version,
  )
  const origin = f.context.origin
  const context = await browser.newContext({ locale: 'zh-CN' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  context.setDefaultTimeout(6000)
  await context.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  )
  await page
    .context()
    .addCookies([{ url: origin, name: 'linker', value: owner.cookie.split('=')[1], httpOnly: true }])
  await page.goto(origin + '/' + fileLink(p.id, priv))
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  // The same subject may also appear in the conversation list. Verify the
  // original file discussion, even if the sidebar has already loaded.
  await page.locator('.discussion-note').getByText('需复核', { exact: true }).waitFor()
  await click('更多文件操作')
  assert.equal(await page.getByRole('button', { name: '引用原文件到群聊' }).count(), 0)
  await click('另存副本')
  await page.getByLabel('保存位置').selectOption({ label: '项目共享' })
  await page.getByLabel('文件名或相对路径').fill('reports/shared.txt')
  await page.getByText(/选择要复制的本人批注/).click()
  await page.getByLabel('需复核').check()
  await click('确认共享副本')
  await page.locator('.file-path').filter({ hasText: 'shared.txt' }).waitFor()
  await page.locator('.discussion-note').getByText('高亮已移除').waitFor()
  const sharedURL = page.url()
  const peer = await context.newPage()
  peer.on('pageerror', (e) => errors.push(e.message))
  await peer.goto(sharedURL)
  await peer.locator('[data-path="reports/shared.txt"]').waitFor()
  await peer.getByRole('button', { name: '全屏阅读' }).click()
  await peer.locator('dialog.full-reader .source-code').waitFor()
  await owner.post(path + '/space-files', {
    mode: 'upload',
    file_path: 'reports/extra.txt',
    space_id: shared.source_ref,
    audience: 'project',
    content_base64: 'Yg==',
  })
  await peer.locator('[data-path="reports/extra.txt"]').waitFor({ state: 'attached' })
  const rootFile = await owner.post(path + '/space-files', {
    mode: 'upload',
    file_path: 'ordinary.txt',
    space_id: shared.source_ref,
    audience: 'project',
    content_base64: 'Yw==',
  })
  await peer.locator('[data-path="ordinary.txt"]').waitFor({ state: 'attached' })
  assert.equal(await peer.locator('dialog.full-reader .source-code').innerText(), 'a')
  await click('更多文件操作')
  await click('引用原文件到群聊')
  await page.getByRole('dialog').getByRole('textbox').fill('核对版本')
  await click('确认发送引用')
  await page
    .getByRole('log', { name: '项目消息' })
    .getByText(/shared.txt/)
    .waitFor()
  await switchProjectSection(page, '文件工作区')
  await click('管理文件源')
  await click('附件与容量')
  await page.getByText('历轮交付', { exact: true }).waitFor()
  await page
    .locator('dialog .line')
    .filter({ hasText: 'shared.txt' })
    .getByRole('button', { name: '撤回附件' })
    .click()
  await click('确认撤回附件')
  await page.getByText('项目附件 · 3 个').waitFor()
  await peer.locator('.file-hint').filter({ hasText: '原链接已失效' }).waitFor({ timeout: 6000 })
  await peer.locator('[data-path="reports/shared.txt"]').waitFor({ state: 'detached' })
  assert.equal(await peer.locator('.file-reader,dialog.full-reader').count(), 0)
  await peer.goto(origin + '/' + fileLink(p.id, rootFile))
  await peer.locator('.file-reader .source-code').filter({ hasText: 'c' }).waitFor()
  await page
    .locator('dialog .line')
    .filter({ hasText: 'ordinary.txt' })
    .getByRole('button', { name: '撤回附件' })
    .click()
  await click('确认撤回附件')
  await page.getByText('项目附件 · 2 个').waitFor()
  await peer.locator('.file-hint').filter({ hasText: '原链接已失效' }).waitFor()
  assert.equal(await peer.locator('.file-reader').count(), 0)
  await peer.close()
  await page.getByRole('dialog').getByLabel('关闭', { exact: true }).click()
  await page.goto(origin + '/#/p/' + p.id + '/sessions/room')
  await page.getByText('1 个引用已不可用').waitFor()
  assert.deepEqual(errors, [])
  console.log('Chrome: selected comments, copy, group reference, capacity and withdrawal passed')
} finally {
  await browser.close()
  await f.close()
}
