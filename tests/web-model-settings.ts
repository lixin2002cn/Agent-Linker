import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { WebSocket } from 'ws'
import type { ModelCatalog } from '@linker/contracts'
import { pair, reportProbeFailure } from '../apps/connector/src/client.ts'
import { fixture } from './harness.ts'

const dir = process.env.WEB_ARTIFACTS || join(process.cwd(), 'data', 'web-check')
await mkdir(dir, { recursive: true })
const f = await fixture()
const sockets: WebSocket[] = []
try {
  const origin = f.context.origin
  const me = await f.login('researcher', 12)
  const other = await f.login('other', 13)
  const project = await me.post('/projects', { name: '长上下文评测', prefix: 'EVAL' })
  const projectPath = '/projects/' + project.id
  const connect = async (name: string, kind: string, catalog: ModelCatalog | null) => {
    const a = await me.post('/me/agents', { name, kind })
    await me.post(projectPath + '/agents', { agent_id: a.id })
    const { code } = await me.post('/me/agents/' + a.id + '/pair-code')
    const device = await pair(f.base.replace('http:', 'ws:'), code)
    const ws = new WebSocket(device.url + '/api/v1/connector')
    sockets.push(ws)
    await once(ws, 'open')
    const ready = once(ws, 'message')
    ws.send(
      JSON.stringify({
        type: 'hello',
        device_token: device.device_token,
        capabilities: {
          kind,
          slots: 2,
          ...(catalog
            ? {
                slot_limit: 5,
                reliable_receipts: true,
                answers: true,
                discussion_files: true,
                task_materials: true,
                discussion_documents: true,
                image_inputs: { local: false, models: ['astra'] },
              }
            : {}),
          resume: true,
          version: '0.179.0',
          ...(catalog ? { catalog } : {}),
        },
      }),
    )
    assert.equal(JSON.parse(String((await ready)[0])).type, 'reconcile')
    ws.send(JSON.stringify({ type: 'reconcile', active: [] }))
    return a.id as string
  }
  const agent = await connect('长文本评测 · Codex', 'codex', {
    models: [
      {
        id: 'astra',
        label: 'Astra',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
        default_effort: 'medium',
      },
      { id: 'luna', label: 'Luna', efforts: ['medium', 'high'], default_effort: 'high' },
      { id: 'fast', label: 'Fast', efforts: [], default_effort: null },
    ],
    custom: true,
    local: { model: 'luna', effort: 'medium' },
  })
  const old = await connect('早期版本', 'claude', null)
  const missing = await me.post('/me/agents', { name: '待安装', kind: 'gemini' })
  const pairCode = await me.post('/me/agents/' + missing.id + '/pair-code')
  await reportProbeFailure(await pair(f.base.replace('http:', 'ws:'), pairCode.code))
  await me.post('/me/agents', { name: '文献检索', kind: 'custom', mode: 'mcp' })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 860 }, locale: 'zh-CN' })
    const faults: string[] = []
    page.on('pageerror', (e) => faults.push(e.message))
    page.setDefaultTimeout(6500)
    const login = async (cookie: string) =>
      page
        .context()
        .addCookies([{ name: 'linker', value: cookie.split('=')[1], url: origin, httpOnly: true }])
    const shot = async (name: string) => {
      await page.screenshot({ path: join(dir, 'models-' + name + '.png'), animations: 'disabled' })
      assert(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            !Array.from(
              document.querySelectorAll('dialog[open],.panel,.device-item,.model-editor'),
            ).some((el) => el.scrollWidth > el.clientWidth + 1),
        ),
        name + ' overflow',
      )
    }
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '运行设置' })
    const capabilities = dialog.getByRole('region', { name: '运行能力' })
    const choose = page.getByLabel('模型', { exact: true })
    const effort = (name: string) => page.getByRole('radio', { name, exact: true })
    await login(me.cookie)
    const url = origin + '/#/agents/' + agent + '/model'
    await page.goto(url)
    await dialog.getByText(/当前生效 2 · 设备上限 5/).waitFor()
    const limit = dialog.getByLabel('并发数')
    await limit.selectOption('4')
    assert.equal(await choose.inputValue(), '')
    await capabilities.getByText(/讨论 · 文本\s+任务 · 文本/).waitFor()
    await capabilities.getByText(/Word、Excel、PPT、PDF、PNG/).waitFor()
    await capabilities.getByText('可续接原任务会话').waitFor()
    await choose.selectOption('astra')
    await effort('Ultra').check()
    await capabilities.getByText(/讨论 · 文本和图片\s+任务 · 文本和图片/).waitFor()
    await shot('desktop')
    await choose.selectOption('luna')
    await capabilities.getByText(/讨论 · 文本\s+任务 · 文本/).waitFor()
    assert.equal(await effort('Ultra').count(), 0)
    assert(await effort('默认').isChecked())
    await choose.selectOption('fast')
    assert.equal(await dialog.getByRole('radio').count(), 0)
    await choose.selectOption('astra')
    await effort('Max').check()
    await click('保存设置')
    await dialog.waitFor({ state: 'hidden' })
    await page.getByText('Astra · Max', { exact: true }).waitFor()
    assert.deepEqual((await me.get('/me/agents/' + agent)).inference, { model: 'astra', effort: 'max' })
    assert.equal((await me.get('/me/agents/' + agent)).capabilities_json.discussion_images, true)
    await shot('list')
    await page.reload()
    await page.getByRole('link', { name: '运行设置 · 长文本评测 · Codex' }).click()
    assert.equal(await limit.inputValue(), '4')
    assert.equal((await me.get('/me/agents/' + agent)).effective_slots, 4)
    assert(await effort('Max').isChecked())
    await page.setViewportSize({ width: 390, height: 844 })
    await shot('mobile')
    await choose.selectOption('$manual')
    await page.getByLabel('模型 ID', { exact: true }).fill('--bad')
    assert(await page.getByRole('button', { name: '保存设置' }).isDisabled())
    await click('恢复本机设置')
    await click('保存设置')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await me.get('/me/agents/' + agent)).inference, null)
    assert.equal((await me.get('/me/agents/' + agent)).capabilities_json.discussion_images, false)
    assert.equal((await me.get('/me/agents/' + agent)).effective_slots, 2)
    await page.goto(origin + '/#/agents/' + missing.id + '/model')
    await dialog.getByText(/Gemini CLI 启动失败，当前无法接单/).waitFor()
    assert.equal(await capabilities.count(), 0)
    assert.equal(await choose.count(), 0)
    await page.goto(origin + '/#/agents/' + old + '/model')
    await dialog.getByText(/尚未上报模型/).waitFor()
    await click('取消')
    await page
      .locator('.device-item')
      .filter({ hasText: '长文本评测' })
      .getByRole('button', { name: '管理', exact: true })
      .click()
    await click('模型与并发')
    await dialog.waitFor()
    await login(other.cookie)
    await page.reload()
    await dialog.getByText(/当前账号找不到/).waitFor()
    assert.equal(await choose.count(), 0)
    assert.deepEqual(faults, [])
    console.log(
      'Owner-only model settings, deep links, per-model modes, reset, persistence, legacy and desktop/mobile layout passed',
    )
  } finally {
    await browser.close()
  }
} finally {
  for (const ws of sockets) ws.terminate()
  await f.close()
}
