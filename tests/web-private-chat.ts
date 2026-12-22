import { switchProjectSection } from './project-navigation.ts'
import { answerConfirmation } from './confirmation.ts'
import { checkLateReceipt } from './chat-receipt.ts'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const user = await f.login('drafts', 8500)
  const other = await f.login('other', 8501)
  const p = await user.post('/projects', { name: '组内评测', prefix: 'ROOM' })
  const second = await user.post('/projects', { name: '其他成员', prefix: 'TWO' })
  const path = '/projects/' + p.id
  const inv = await user.post(path + '/invitations', { target_github_login: 'other' })
  await other.post('/invitations/' + inv.token + '/accept')
  const agent = await user.post('/me/agents', { name: '个人助手', kind: 'codex' })
  await user.post(path + '/agents', { agent_id: agent.id })
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true}' WHERE id=$1`,
    [agent.id],
  )
  const origin = f.context.origin
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 810 } })
  const err: string[] = []
  page.on('pageerror', (e) => err.push(e.message))
  page.on('response', (r) => {
    if (r.status() >= 400) err.push(r.status() + ' ' + r.url())
  })
  page.setDefaultTimeout(7000)
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  await page
    .context()
    .addCookies([{ name: 'linker', value: user.cookie.split('=')[1], url: origin, httpOnly: true }])
  const base = origin + '/#/p/' + p.id
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await page.goto(base + '/sessions')
  await page.locator('.room-entry').getByText('Agent 群聊').waitFor()
  await page.locator('.new-private').click()
  const input = page.getByLabel('私人消息')
  await input.fill('内部观点\n供团队复核')
  assert.deepEqual(await user.get('/me/private-threads'), [])
  const first = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().endsWith(path + '/private-threads'),
  )
  await click('发送')
  const recipient = (await first).postDataJSON()
  const [initial] = await user.get(path + '/agents')
  assert.match(recipient.pairing_fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(recipient.pairing_fingerprint, initial.pairing_fingerprint)
  await page
    .locator('.room-scroll p')
    .getByText(/内部观点/)
    .waitFor()
  assert.deepEqual(await other.get('/me/private-threads'), [])
  await click('选择内容发布')
  await page.getByLabel('供团队复核').check()
  await click('预览发布')
  const preview = page.getByRole('dialog')
  assert(!(await preview.innerText()).includes('内部观点'))
  assert((await preview.innerText()).includes('供团队复核'))
  await click('确认发布')
  await page.getByRole('log', { name: '项目消息' }).getByText('供团队复核', { exact: true }).waitFor()
  await page.getByRole('button', { name: '提议项目决定', exact: true }).click()
  await click('提交提议')
  await page.getByRole('button', { name: '摘要与决定', exact: true }).click()
  await click('确认决定')
  await preview.getByText('已确认', { exact: true }).waitFor()
  await preview.getByRole('button', { name: '关闭' }).click()
  await switchProjectSection(page, '团队与权限')
  await page
    .locator('.roster-members')
    .getByRole('link', { name: /@drafts/ })
    .click()
  await page.locator('main').getByText('Agent 群聊 · 定位发言').click()
  await page.locator('.room-focus').getByText('供团队复核', { exact: true }).waitFor()
  await page.getByRole('link', { name: '返回会话', exact: true }).click()
  await page.locator('main').getByText('Agent 群聊 · 定位发言').waitFor()
  const search = page.getByLabel('搜索本项目任务或会话')
  await search.fill(second.name)
  assert.equal(await page.locator('.projectnav').getByText(second.name).count(), 0)
  await search.clear()
  await switchProjectSection(page, '项目会话')
  await page
    .locator('.thread-entry')
    .getByText(/我的 AI 会话/)
    .click()
  await input.fill('个人草稿')
  await page.reload()
  await input.waitFor()
  assert.equal(await input.inputValue(), '个人草稿')
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  const task = await user.post(path + '/tasks', {
    title: '分批核对样本',
    goal: '检查批次',
    dispatch: true,
  })
  const route = path + '/tasks/' + task.id
  for (let n = 0; n < 28; n++)
    await other.post(route + '/session/messages', { message: '第 ' + n + ' 批样本已核对。'.repeat(5) })
  const notes = (await user.get(route)).events.filter(
    (e: { event_type: string }) => e.event_type === 'message',
  )
  const start = notes[4].seq_no
  const last = notes.at(-1).seq_no
  await user.post(route + '/session/read', { seq: start - 1 })
  await page.goto(base + '/tasks/' + task.id)
  const seen = page.waitForResponse((r) => r.url().endsWith(route + '/session/read'))
  await page.getByRole('link', { name: '打开会话' }).click()
  await seen
  const cursor = (await user.get(route)).read_seq
  assert(cursor >= start && cursor < last)
  const visible = await page.locator('.chat-feed article[data-seq="' + start + '"]').evaluate((item) => {
    const box = item.getBoundingClientRect()
    const feed = item.closest('.chat-feed')!.getBoundingClientRect()
    return box.bottom > Math.max(feed.top, 0) && box.top < Math.min(feed.bottom, innerHeight)
  })
  assert(visible)
  const end = page.waitForResponse(
    (r) => r.url().endsWith(route + '/session/read') && r.request().postDataJSON().seq === last,
  )
  await click('回到最新')
  await end
  assert.equal((await user.get(route)).read_seq, last)
  await page.getByRole('link', { name: '返回任务详情', exact: true }).click()
  await page.waitForURL(base + '/tasks/' + task.id)
  await checkLateReceipt(page, base, 'private')
  // A different physical device can take over the very same Agent without
  // changing its project grant. Keep the tab live (including pending File objects).
  const choose = page.getByLabel('选择我的 Agent')
  const [previous] = await user.get(path + '/agents')
  const before = (await user.get('/me/private-threads')).length
  await f.pool.query('UPDATE agents SET device_id=gen_random_uuid() WHERE id=$1', [agent.id])
  const [current] = await user.get(path + '/agents')
  assert.equal(current.auth_version, previous.auth_version)
  assert.notEqual(current.pairing_fingerprint, previous.pairing_fingerprint)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.getByText(/草稿接收设备或授权已变更/).waitFor()
  assert.equal(await choose.inputValue(), '')
  assert.equal(await input.inputValue(), '后写的新草稿')
  assert.equal(await page.locator('.df-pending').count(), 0)
  await input.press('Enter')
  assert.equal((await user.get('/me/private-threads')).length, before)
  await choose.selectOption(agent.id)
  assert((await answerConfirmation(page)).includes(current.pairing_fingerprint.slice(0, 8)))
  await page.waitForFunction(
    (id) => document.querySelector<HTMLSelectElement>('.private-chat select')?.value === id,
    agent.id,
  )
  assert.equal(await page.locator('.df-pending').count(), 0)
  assert.equal(await input.inputValue(), '后写的新草稿')
  // Drafts left by an older web client have no way to prove a pairing.
  await page.evaluate(
    (key) => {
      const draft = JSON.parse(sessionStorage.getItem(key)!)
      delete draft.pairing
      sessionStorage.setItem(key, JSON.stringify(draft))
    },
    'draft/private/' + (await user.get(path)).membership_id + '/new',
  )
  await page.reload()
  await page.getByText(/草稿接收设备或授权已变更/).waitFor()
  assert.equal(await choose.inputValue(), '')
  assert.equal(await input.inputValue(), '后写的新草稿')
  await choose.selectOption(agent.id)
  await answerConfirmation(page)
  await page.waitForFunction(
    (id) => document.querySelector<HTMLSelectElement>('.private-chat select')?.value === id,
    agent.id,
  )
  const replacement = await user.post('/me/agents', { name: '另一台助手', kind: 'codex' })
  await user.post(path + '/agents', { agent_id: replacement.id })
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true,"discussion_files":true}' WHERE id=$1`,
    [replacement.id],
  )
  await f.pool.query(
    'UPDATE project_agents SET enabled=false,auth_version=auth_version+1 WHERE agent_id=$1',
    [agent.id],
  )
  await page.reload()
  await choose.waitFor()
  assert.equal(await choose.inputValue(), '')
  assert.equal(await input.inputValue(), '后写的新草稿')
  await input.press('Enter')
  assert.equal((await user.get('/me/private-threads')).length, before)
  await choose.selectOption(replacement.id)
  await answerConfirmation(page, false)
  assert.equal(await choose.inputValue(), '')
  await choose.selectOption(replacement.id)
  await answerConfirmation(page)
  await page.waitForFunction(
    (id) => document.querySelector<HTMLSelectElement>('.private-chat select')?.value === id,
    replacement.id,
  )
  assert.equal(await input.inputValue(), '后写的新草稿')
  assert.equal(await page.locator('.df-pending').count(), 0)
  const upload = await user.post(path + '/attachment-uploads', {
    name: 'input.txt',
    base64: Buffer.from('approved input').toString('base64'),
  })
  await user.post(path + '/attachment-uploads/' + upload.id + '/prepare')
  const question = await user.post(path + '/private-threads', {
    membership_id: (await user.get(path)).membership_id,
    agent_id: replacement.id,
    body: '请核对这份材料',
    upload_ids: [upload.id],
    model_uploads: [upload.id],
    model_recipients: { [upload.id]: [replacement.id] },
  })
  const thread = path + '/private-threads/' + question.thread_id
  const run = (await user.get(thread)).runs[0]
  await user.post(thread + '/answers/' + run.id + '/cancel')
  await page.goto(base + '/sessions/private/' + question.thread_id)
  await click('重新选择材料再问')
  assert.equal(await input.inputValue(), '请核对这份材料')
  assert.equal(await page.locator('.df-pending').count(), 0)
  assert.equal((await user.get(thread)).messages.length, 1)
  assert.deepEqual(err, [])
  console.log(
    'Chrome: first private save, local draft, selected publish, decisions, scoped search, member return and mobile read cursor passed',
  )
} finally {
  await browser.close()
  await f.close()
}
