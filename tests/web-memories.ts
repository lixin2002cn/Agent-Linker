import { switchProjectSection } from './project-navigation.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const a = await f.login('owner', 9330)
  const p = await a.post('/projects', { name: '评估规范', prefix: 'NOTE' })
  const path = '/projects/' + p.id
  const task = await a.post(path + '/tasks', { title: '校对样本', goal: '统计组别', dispatch: true })
  await a.post(path + '/tasks/' + task.id + '/session/messages', { message: '抽取第 2 组' })
  const room = await a.post(path + '/room/messages', { body: '不保留的前文。使用同一验证集。' })
  const { id } = await a.post('/me/agents', { name: '个人助理', kind: 'claude' })
  await a.post(path + '/agents', { agent_id: id })
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true}' WHERE id=$1`,
    [id],
  )
  const personal = await a.post(path + '/private-threads', {
    membership_id: (await a.get(path)).membership_id,
    agent_id: id,
    body: '私下查阅细节',
  })
  const origin = f.context.origin,
    base = origin + '/#/p/' + p.id
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 810 } })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + r.url())
  })
  page.setDefaultTimeout(8000)
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  await page
    .context()
    .addCookies([{ name: 'linker', value: a.cookie.split('=')[1], url: origin, httpOnly: true }])
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const field = page.getByLabel('记忆内容', { exact: true })
  const dialog = page.getByRole('dialog')
  const entry = (text: string) => page.locator('.memories article').filter({ hasText: text })
  const memories = () => switchProjectSection(page, '记忆')
  const capture = async (name: string) => {
    await page.evaluate(() => document.fonts.ready)
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (process.env.MEMORY_SCREENSHOTS)
      await page.screenshot({
        animations: 'disabled',
        path: join(process.env.MEMORY_SCREENSHOTS, name + '.png'),
      })
  }
  await page.goto(base)
  await memories()
  await click('新增记忆')
  const scope = dialog.getByRole('combobox', { name: '作用范围' })
  assert.equal(await scope.inputValue(), 'private')
  await scope.selectOption('project')
  await field.fill('统计结果保留三位小数。')
  await click('保存记忆')
  await entry('保留三位').waitFor()
  await page.reload()
  await entry('保留三位').getByRole('button', { name: '编辑' }).click()
  await field.fill('统计结果保留两位小数。')
  await dialog.getByRole('checkbox', { name: /允许 Agent/ }).uncheck()
  await click('保存修改')
  await entry('保留两位').waitFor()
  await entry('保留两位').getByText('已暂停引用').waitFor()
  await page.goto(base + '/sessions/room')
  await click('保存为记忆')
  assert.match(await dialog.innerText(), /项目群/)
  await field.focus()
  await field.press('End')
  for (const _ of '使用同一验证集。') await field.press('Shift+ArrowLeft')
  await click('仅保留选中的文字')
  assert.equal(await field.inputValue(), '使用同一验证集。')
  await click('保存记忆')
  await page.getByText('已保存 · 查看记忆').click()
  await entry('使用同一验证集').locator('summary').click()
  await entry('使用同一验证集')
    .getByText(/不保留的前文/)
    .waitFor()
  await entry('使用同一验证集').getByRole('link').click()
  await page
    .locator('.room-focus')
    .getByText(/使用同一验证集/)
    .waitFor()
  await page.goto(base + '/sessions/private/' + personal.thread_id)
  await click('保存为记忆')
  assert.match(await dialog.innerText(), /只在原私聊中使用/)
  assert.equal(await dialog.getByRole('combobox').count(), 0)
  await click('保存记忆')
  await page.getByText('已保存 · 查看记忆').click()
  await entry('私下查阅').getByRole('link').click()
  await page.locator('.room-focus').getByText('私下查阅细节').waitFor()
  await page.goto(base + '/sessions/' + task.id)
  await click('保存为记忆')
  assert.match(await dialog.innerText(), /校对样本/)
  await click('保存记忆')
  await page.getByText('已保存 · 查看记忆').click()
  await entry('抽取第 2 组').waitFor()
  await capture('desktop')
  const filter = page.getByLabel('筛选作用范围')
  await filter.selectOption('private')
  assert.equal(await page.locator('.memories article').count(), 1)
  await filter.selectOption('all')
  await page.setViewportSize({ width: 390, height: 844 })
  await capture('mobile')
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await capture('mobile-list')
  await click('新增记忆')
  await scope.selectOption('task')
  await dialog.getByRole('combobox', { name: '关联任务' }).selectOption(task.id)
  await field.fill('核对行数')
  await capture('mobile-dialog')
  await click('保存记忆')
  await entry('核对行数').getByRole('button', { name: '删除' }).click()
  await click('确认删除')
  await entry('核对行数').waitFor({ state: 'detached' })
  await a.request('DELETE', path + '/room/messages/' + room.id, undefined, room.version)
  await entry('使用同一验证集').waitFor({ state: 'detached' })
  await page.getByLabel('搜索记忆').fill('私下')
  assert.equal(await page.locator('.memories article').count(), 1)
  assert.deepEqual(errors, [])
  console.log(
    'Chrome: four memory scopes, persisted edit, source navigation, private scope lock, task binding, delete, live withdrawal and mobile layout passed',
  )
} finally {
  await browser.close()
  await f.close()
}
