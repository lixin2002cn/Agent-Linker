import { switchProjectSection } from './project-navigation.ts'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'

const f = await fixture(false, true)
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const receiver = createServer((req, res) => {
  req.resume()
  res.end('{"code":0}')
}).listen(0, '127.0.0.1')
await once(receiver, 'listening')
try {
  Object.assign(f.context, { serviceAdminIds: ['9501'] })
  const owner = await f.login('ops', 9501)
  const p = await owner.post('/projects', { prefix: 'SVC', name: '测试项目' })
  const origin = f.context.origin
  const page = await browser.newPage({ locale: 'zh-CN' })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(6500)
  await page.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  )
  await page
    .context()
    .addCookies([{ url: origin, name: 'linker', value: owner.cookie.split('=')[1], httpOnly: true }])
  const addr = receiver.address()
  assert(addr && typeof addr !== 'string')
  const bot = 'http://127.0.0.1:' + addr.port
  f.ops.feishuEndpoints.push(bot + '/a', bot + '/b')
  await page.goto(origin + '/#/account')
  await page.getByRole('link', { name: '服务管理' }).click()
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const toggle = async () => {
    await page.getByLabel('暂停代码写入').click()
    await click('预览服务变更')
    await page.getByText(/影响 1 个项目/).waitFor()
    await click('确认服务变更')
    await page.getByText('服务设置已更新。').waitFor()
  }
  await toggle()
  assert.equal((await owner.get('/projects/' + p.id)).controls.code_write, false)
  await toggle()
  assert.equal((await owner.get('/projects/' + p.id)).controls.code_write, true)
  await page.goto(origin + '/#/p/' + p.id + '/team')
  await page.getByRole('heading', { name: /项目成员/ }).waitFor()
  assert.equal(await page.getByText('飞书群机器人').count(), 0)
  await switchProjectSection(page, '项目设置')
  await page.getByText('飞书群机器人').waitFor()
  const configure = async (name: string, suffix: string) => {
    await click(name)
    await page.getByLabel('Webhook 地址').fill(bot + suffix)
    await page.getByRole('dialog').getByText('通知示例').waitFor()
    await click('保存配置')
    await page.getByText(/机器人第 .*待测试/).waitFor()
  }
  await configure('配置 Webhook', '/a')
  await click('测试通知')
  await page.getByText(/飞书已接收/).waitFor()
  await configure('更新 Webhook', '/b')
  assert.equal(await page.getByText(/飞书已接收/).count(), 0)
  await click('选择提醒事件')
  await page.getByLabel('任务阻塞', { exact: true }).uncheck()
  await click('保存配置')
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  assert(!(await owner.get('/projects/' + p.id)).feishu_events.includes('blocked'))
  assert.deepEqual(errors, [])
  console.log('Chrome: service impact confirmation, test receipt rotation and event selection passed')
} finally {
  receiver.close()
  await browser.close()
  await f.close()
}
