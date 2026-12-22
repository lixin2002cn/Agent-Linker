import { answerConfirmation } from './confirmation.ts'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import type { Connector } from '../apps/connector/src/client.ts'
import { fixture } from './harness.ts'
import { closeClients, team, watch } from './collaboration-fixture.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const clients: Connector[] = []
const errors: string[] = []
const page = await browser.newPage({ viewport: { width: 1366, height: 900 } })
page.setDefaultTimeout(13000)
try {
  const { id, p, owner, lead, first, second, stage, children } = await team(f, clients)
  const base = f.context.origin + '/#/p/' + id
  await page.context().addCookies([
    {
      name: 'linker',
      value: owner.cookie.split('=')[1],
      domain: 'localhost',
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
  await page.route('**/*', (route) =>
    route
      .request()
      .url()
      .startsWith(f.context.origin + '/')
      ? route.continue()
      : route.abort(),
  )
  page.on('pageerror', (e) => errors.push(e.message))
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const authorize = async (goal?: string) => {
    const form = page.getByRole('dialog', { name: '发起自主协作' })
    await form.waitFor()
    if (goal) {
      await form.getByLabel('协作标题').fill('复核报告')
      await form.getByLabel('协作目标与验收要求').fill(goal)
    }
    assert(await button('授权并开始协作').isDisabled())
    await form.getByRole('combobox', { name: '主 Agent' }).selectOption(lead.id)
    for (const name of [/分析员/, /复核员/]) await form.getByRole('checkbox', { name }).check()
    await form.getByLabel('子任务上限').fill('3')
    await form.getByLabel('同意按以上范围开始协作').check()
    const pending = page.waitForResponse(
      (r) => r.url().endsWith('/collaborations') && r.request().method() === 'POST',
    )
    await button('授权并开始协作').click()
    const res = await pending
    assert(res.ok(), await res.text())
    await form.waitFor({ state: 'hidden' })
    const root = await res.json()
    await page.getByRole('region', { name: '协作进度' }).waitFor()
    return root.id
  }
  const msg = await owner.post(p + '/room/messages', { body: '仅限群聊，不作为任务材料' })
  await page.goto(base + '/sessions/room')
  await button('自主协作').click()
  const root = await authorize('复核首轮')
  assert.equal(
    (await owner.get(p + '/room')).messages.find((m: { id: string }) => m.id === msg.id).linked_task_id,
    root,
  )
  const branches = await watch(
    () => children(root),
    (c) => c.length === 3,
  )
  for (const branch of branches) {
    await stage(branch.id, 'in_review')
    await page.locator('.relations a').filter({ hasText: branch.title }).click()
    await button('验收通过').click()
    await answerConfirmation(page)
    await stage(branch.id, 'done')
    await page.getByText('查看主任务与协作进度').click()
  }
  await page.getByText('自主协作 · 汇总待验收').waitFor()
  await button('验收通过').click()
  await answerConfirmation(page)
  await stage(root, 'done')
  await page.getByText('自主协作 · 汇总已验收').waitFor()
  await page.goto(base + '/tasks')
  await page.setViewportSize({ width: 390, height: 844 })
  await button('自主协作').click()
  const running = await authorize('hold-work')
  await watch(
    () => children(running),
    (c) => c.filter((t) => t.stage === 'in_progress').length === 2,
  )
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await button('停止协作').click()
  await button('确认取消').click()
  await stage(running, 'cancelled')
  await page.getByText('自主协作 · 协作已停止').waitFor()
  assert((await children(running)).every((t) => t.stage === 'cancelled'))
  assert.equal(lead.calls().length, 3)
  first.release('work')
  second.release('work')
  const draft = await owner.post(p + '/tasks', { title: '任务草稿', goal: '从任务发起' })
  await page.goto(base + '/tasks/' + draft.id)
  await page.getByRole('dialog').getByRole('button', { name: '自主协作' }).click()
  assert.equal(await authorize(), draft.id)
  await watch(
    () => children(draft.id),
    (c) => c.filter((row) => row.stage === 'in_review').length === 2,
  )
  await button('停止协作').click()
  await button('确认取消').click()
  await stage(draft.id, 'cancelled')
  assert.deepEqual(errors, [])
  console.log('PASS group, board and draft launch, 3 human approvals, final synthesis, mobile tree stop')
} catch (e) {
  console.error(errors, (await page.locator('body').innerText()).slice(-1400))
  throw e
} finally {
  await browser.close()
  try {
    await closeClients(clients)
  } finally {
    await f.close()
  }
}
