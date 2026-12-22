import { answerConfirmation } from './confirmation.ts'
import { switchProjectSection } from './project-navigation.ts'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { fixture, type Session } from './harness.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const dir = process.env.WEB_ARTIFACTS || 'data/web-sessions'
mkdirSync(dir, { recursive: true })
const errors: string[] = []
const origin = f.base.replace('127.0.0.1', 'localhost')
const desktop = { width: 1440, height: 900 }
const mobile = { width: 390, height: 844 }
async function client(s: Session) {
  const page = await browser.newPage({ viewport: desktop, locale: 'zh-CN' })
  await page.context().addCookies([
    {
      name: 'linker',
      value: s.cookie.split('=')[1],
      domain: 'localhost',
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
  page.setDefaultTimeout(5800)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + r.url())
  })
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  return page
}
async function shot(page: Page, name: string) {
  await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
  const over = await page.evaluate(() =>
    [
      document.documentElement,
      ...document.querySelectorAll(
        '.chat-panel,.chat-main,.chat-head,.chat-box,.thread-index,.projectnav',
      ),
    ]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className),
  )
  assert.deepEqual(over, [], name)
  const send = await page
    .locator('.chat-controls .primary')
    .boundingBox({ timeout: 300 })
    .catch(() => null)
  if (send)
    assert(send.y + send.height <= page.viewportSize()!.height, name + ' send button below the fold')
}
try {
  const a = await f.login('researcher', 1201),
    b = await f.login('wang', 1202)
  const p = await a.post('/projects', { name: '大模型基准评测', prefix: 'LLM2' })
  const root = '/projects/' + p.id
  const invite = await a.post(root + '/invitations', { target_github_login: 'wang' })
  await b.post('/invitations/' + invite.token + '/accept')
  const lead = await client(a),
    partner = await client(b)
  await partner.goto(origin + '/#/sessions')
  await partner.locator('.thread-index .empty').waitFor()
  const task = await a.post(root + '/tasks', {
    title: '核对问答评测结果',
    goal: '请按题数计算准确率，说明模板变化对指标的影响。',
    dispatch: true,
    assignee_user_id: b.me.id,
  })
  const topic = origin + '/#/p/' + p.id + '/sessions/' + task.id
  await partner.locator('.thread-entry .unread-dot').waitFor()
  await partner.locator('.thread-entry').click()
  await partner.locator('.chat-feed').waitFor()
  assert.equal(partner.url(), topic)
  await lead.goto(origin + '/#/p/' + p.id + '/tasks/' + task.id)
  await lead.getByRole('link', { name: '打开会话' }).click()
  const input = lead.getByLabel('会话输入框')
  await input.fill('@wan')
  await lead.getByRole('option', { name: /wang/ }).waitFor()
  await input.press('Enter')
  await input.pressSequentially('再核对类别等权的口径。')
  await input.press('Shift+Enter')
  await input.pressSequentially('请同时记录两种结果。')
  assert.equal(await input.inputValue(), '@wang 再核对类别等权的口径。\n请同时记录两种结果。')
  await input.press('Enter')
  const note = partner.locator('.chat-event').filter({ hasText: '请同时记录两种结果' })
  await note.waitFor()
  await note.getByRole('button', { name: '回复' }).click()
  const response = partner.getByLabel('会话输入框')
  await response.fill('两类样本数不同，我会分开统计。')
  await response.press('Enter')
  await lead.locator('.chat-event p').getByText('两类样本数不同，我会分开统计。').waitFor()
  await lead.locator('.chat-event.self').getByRole('button', { name: '编辑' }).click()
  await input.fill('请保留对照表')
  await input.press('Enter')
  await partner.locator('.chat-event p').getByText('请保留对照表').waitFor()
  await partner.getByRole('button', { name: '会话详情', exact: true }).click()
  await shot(partner, 'thread')
  await partner.getByLabel('关闭详情').click()
  await partner.setViewportSize(mobile)
  await shot(partner, 'thread-mobile')
  await lead.locator('.chat-event.self').getByRole('button', { name: '删除' }).click()
  await answerConfirmation(lead)
  await partner.getByText('原留言已删除', { exact: true }).waitFor()
  assert.equal(
    await partner.locator('.chat-event p').getByText('两类样本数不同，我会分开统计。').count(),
    1,
  )
  await input.fill('保留草稿')
  await switchProjectSection(lead, '看板')
  await lead.goBack()
  await input.waitFor()
  assert.equal(await input.inputValue(), '保留草稿')
  await lead.getByRole('button', { name: '收起侧栏' }).click()
  assert.equal(await lead.locator('aside').isVisible(), false)
  await lead.getByRole('button', { name: '展开侧栏' }).click()
  const refreshed = await b.get(root + '/tasks/' + task.id)
  await b.post(
    root + '/tasks/' + task.id + '/questions',
    { generation: refreshed.generation, question: '用哪个检查点？' },
    refreshed.version,
  )
  await lead.getByText('回复问题并继续', { exact: true }).click()
  await input.fill('使用第 3 轮。')
  await lead.getByRole('button', { name: '回复并继续', exact: true }).click()
  await partner.locator('.chat-feed').getByText('使用第 3 轮。', { exact: true }).waitFor()
  const updated = await b.get(root + '/tasks/' + task.id)
  assert.equal(updated.stage, 'in_progress')
  await b.post(
    root + '/tasks/' + task.id + '/deliveries',
    {
      generation: updated.generation,
      summary: '总分 68.33%，类别等权 60.00%。',
      files: [{ name: '评测.txt', content_base64: 'YQ==' }],
    },
    updated.version,
  )
  await lead.locator('.chat-proof').waitFor()
  await shot(lead, 'thread-review')
  await lead.locator('.chat-proof').getByText('评测.txt', { exact: true }).click()
  await lead.locator('.file-reader, .file-space').first().waitFor()
  await lead.getByText('a', { exact: true }).first().waitFor()
  await lead.goBack()
  await lead.locator('.chat-proof').waitFor()
  await lead.getByRole('link', { name: /验收或打回/ }).click()
  await lead.getByRole('button', { name: '验收通过' }).click()
  await answerConfirmation(lead)
  await partner
    .locator('.chat-proof')
    .getByText(/已通过/)
    .waitFor()
  await partner.reload()
  await partner
    .locator('.chat-proof')
    .getByText(/已通过/)
    .waitFor()
  await partner.locator('.chat-feed').evaluate((el) => (el.scrollTop = 0))
  await shot(partner, 'mobile-scrolled')
  await partner.getByRole('link', { name: '返回我的会话', exact: true }).click()
  await partner.waitForURL(origin + '/#/sessions')
  await partner.locator('.thread-index h2 a').click()
  await partner.waitForURL(origin + '/#/p/' + p.id + '/sessions')
  await partner.locator('.thread-entry').waitFor()
  const tools = partner.locator('.inbox-tools')
  await tools.getByRole('link', { name: '我的 AI 会话' }).waitFor()
  assert.equal(await partner.locator('.thread-index').getByText('GitHub 仓库设置').count(), 0)
  const menu = partner.getByRole('menu', { name: '项目板块' })
  await partner.getByRole('button', { name: /^切换项目板块/ }).click()
  await menu.waitFor()
  assert.equal(await menu.getByRole('menuitem').count(), 8)
  assert(
    await menu.evaluate((e) => {
      const rect = e.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
    }),
  )
  await partner.locator('main').click({ position: { x: 3, y: 3 } })
  await menu.waitFor({ state: 'hidden' })
  await shot(partner, 'index-mobile')
  await partner.locator('.thread-entry').click()
  await partner.locator('.chat-feed').waitFor()
  await lead.locator('.drawer').getByRole('button', { name: '关闭', exact: true }).click()
  await switchProjectSection(lead, '项目设置')
  await lead.getByRole('button', { name: '编辑项目' }).click()
  await lead.getByLabel('项目名称').fill('指令模型评测')
  await lead.getByLabel('项目说明').fill('比较模板与样本权重。')
  await lead.getByRole('button', { name: '保存设置' }).click()
  await lead.getByText('项目设置已保存。').waitFor()
  await lead.reload()
  await lead.getByText('比较模板与样本权重。', { exact: true }).waitFor()
  await shot(lead, 'settings')
  await lead.getByRole('link', { name: '管理团队与权限' }).click()
  await lead.getByRole('button', { name: '移除成员', exact: true }).click()
  await lead.getByText('0 项未完成任务').waitFor()
  await shot(lead, 'member-impact')
  await lead.getByRole('button', { name: '确认移除成员' }).click()
  await lead.getByText(/wang 已移出项目/).waitFor()
  await partner.getByText(/此项目尚未加载或无权访问/).waitFor()
  assert.equal(partner.url(), topic)
  await partner.reload()
  await partner.getByText(/此项目尚未加载或无权访问/).waitFor()
  assert.equal(await partner.locator('.chat-feed,.thread-entry,.chat-box').count(), 0)
  const draft = await a.post(root + '/tasks', {
    title: '候选检查项',
    goal: '确认抽样口径',
    dispatch: false,
  })
  await lead.goto(origin + '/#/p/' + p.id + '/tasks/' + draft.id)
  await lead.getByRole('button', { name: '编辑任务' }).click()
  await lead.getByLabel('任务标题').fill('抽样确认')
  await lead.getByLabel('验收要求').fill('报告抽样数量和随机种子')
  await lead.getByRole('button', { name: '保存修改' }).click()
  await lead.locator('.drawer').getByText('抽样确认', { exact: true }).first().waitFor()
  assert.equal((await a.get(root + '/tasks/' + draft.id)).acceptance, '报告抽样数量和随机种子')
  await lead.getByRole('button', { name: '删除草稿' }).click()
  // Let the board see the committed deletion before the drawer receives its receipt.
  const card = lead.locator(`.work-card[data-node="${draft.id}"]`)
  await card.waitFor()
  const draftUrl = origin + '/api/v1' + root + '/tasks/' + draft.id
  const staleReads: string[] = []
  let committed = false
  await lead.route(draftUrl, async (route) => {
    if (route.request().method() !== 'DELETE') {
      if (committed) staleReads.push(route.request().method())
      return route.continue()
    }
    const response = await route.fetch()
    committed = response.ok()
    if (committed) {
      await lead.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await card.waitFor({ state: 'detached' })
    }
    await route.fulfill({ response })
  })
  await lead.getByRole('button', { name: '确认删除' }).click()
  await lead.locator('.drawer').waitFor({ state: 'detached' })
  assert.equal(lead.url(), origin + '/#/p/' + p.id + '/tasks')
  assert.equal(committed, true)
  assert.deepEqual(staleReads, [])
  await a.get(root + '/tasks/' + draft.id, 404)
  assert.deepEqual(errors, [])
  console.log(
    'Chrome, separate accounts: dispatch, @, replies, edit/delete, draft return, clarification, evidence, review, settings, active access revocation, reload, draft deletion, mobile and desktop passed',
  )
} catch (e) {
  console.error(errors)
  for (const [n, c] of browser.contexts().entries())
    await c.pages()[0]?.screenshot({ path: join(dir, 'error-' + n + '.png') })
  throw e
} finally {
  await browser.close()
  await f.close()
}
