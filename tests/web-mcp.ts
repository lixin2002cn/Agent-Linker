import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { pair } from '../apps/connector/src/client.ts'
import { fixture } from './harness.ts'
import { mcpClient } from './mcp-client.ts'

const dir = process.env.WEB_ARTIFACTS || join(process.cwd(), 'data', 'web-check')
await mkdir(dir, { recursive: true })
const f = await fixture()
try {
  const owner = await f.login('researcher', 812)
  const origin = f.context.origin
  const board = await owner.post('/projects', { name: '长上下文评测', prefix: 'EVAL' })
  const team = '/projects/' + board.id
  await owner.post('/projects', { name: '另一个项目', prefix: 'PRIVATE' })
  const agent = await owner.post('/me/agents', { kind: 'codex', name: 'Mac mini · Codex' })
  const old = await owner.post('/me/agents', { kind: 'claude', mode: 'mcp', name: '文献检索' })
  await owner.post('/me/agents/' + old.id + '/mcp-token')
  await owner.post(team + '/agents', { agent_id: agent.id })
  const path = '/me/agents/' + agent.id
  const { code } = await owner.post(path + '/pair-code')
  await pair(f.base.replace('http:', 'ws:'), code)
  const before = await owner.get(path)
  assert(before.paired)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const desktop = { width: 1440, height: 900 },
      mobile = { width: 390, height: 844 }
    const page = await browser.newPage({ viewport: desktop, locale: 'zh-CN' })
    page.setDefaultTimeout(6500)
    await page
      .context()
      .addCookies([{ name: 'linker', value: owner.cookie.split('=')[1], url: origin, httpOnly: true }])
    // Capture copy actions in the fixture tab, leaving the system clipboard untouched.
    await page.addInitScript(`{
      let text = ''
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (v) => {
            text = v
          },
          readText: async () => text,
        },
      })
    }`)
    let errors = 0
    page.on('console', (m) => {
      if (m.type() === 'error') errors++
    })
    page.on('pageerror', () => errors++)
    page.on('response', (r) => {
      if (r.status() >= 400) errors++
    })
    await page.route('**/*', (route) => {
      if (new URL(route.request().url()).origin !== origin) {
        errors++
        return route.abort()
      }
      return route.continue()
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const dialog = page.getByRole('dialog')
    const row = (name: string) => page.locator('.device-item').filter({ hasText: name })
    const setup = async (name: string) => {
      await row(name).getByRole('button', { name: '配置 MCP' }).click()
      await dialog.getByText('MCP 服务地址').waitFor()
    }
    const shot = async (name: string) => {
      // No images while a one-time credential is present, even if masked.
      assert.equal(await button('复制 MCP 令牌').count(), 0)
      await page.screenshot({ path: join(dir, 'mcp-' + name + '.png'), animations: 'disabled' })
      assert(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            Array.from(
              document.querySelectorAll(
                'dialog[open],.device-item,.mcp-setup,.mcp-block,.mcp-clients,.mcp-copy',
              ),
            ).every((el) => el.scrollWidth <= el.clientWidth + 1),
        ),
        name + ' overflow',
      )
    }
    const copy = async (name: string) => {
      assert(await page.evaluate(() => Object.hasOwn(navigator, 'clipboard')))
      await button(name).click()
      await button(name).locator('svg.green').waitFor()
      return page.evaluate(() => navigator.clipboard.readText())
    }
    const absent = async (token: string) => {
      assert(
        !(await page.evaluate(
          (value) =>
            [
              document.documentElement.outerHTML,
              location.href,
              JSON.stringify(localStorage),
              JSON.stringify(sessionStorage),
            ].some((s) => s.includes(value)),
          token,
        )),
        'credential disclosed',
      )
    }
    const checkToken = async (token: string, canWrite: boolean) => {
      const client = await mcpClient(f.base, token)
      try {
        const names = (await client.listTools()).tools.map((t) => t.name)
        assert.equal(names.includes('delegate_task'), canWrite)
        assert.equal(names.includes('post_comment'), canWrite)
        const result = await client.callTool({ name: 'list_projects', arguments: {} })
        const { projects } = result.structuredContent as { projects: { id: string }[] }
        assert.deepEqual(
          projects.map((p) => p.id),
          [board.id],
        )
      } finally {
        await client.close()
      }
    }
    await page.goto(origin + '/#/agents')
    await row(agent.name).waitFor()
    await shot('devices')
    await setup(old.name)
    await dialog.getByText(/仅原任务工具，更新令牌/).waitFor()
    await button('更新令牌').click()
    assert(await page.getByRole('radio', { name: /仅查阅/ }).isChecked())
    await button('返回').click()
    await button('关闭').click()
    await setup(agent.name)
    await dialog.getByRole('link', { name: /长上下文评测/ }).waitFor()
    assert.equal(await dialog.getByText(/另一个项目/).count(), 0)
    assert(await page.getByRole('radio', { name: /仅查阅/ }).isChecked())
    await shot('setup')
    assert.equal(await copy('复制 MCP 地址'), origin + '/api/v1/mcp')
    await dialog.getByText('客户端配置指南').click()
    assert((await copy('复制接入请求')).includes(origin + '/api/v1/mcp'))
    await button('Codex').click()
    assert((await copy('复制配置示例')).includes('bearer_token_env_var = "AGENT_LINKER_TOKEN"'))
    await dialog.evaluate((el) => (el.scrollTop = el.scrollHeight))
    await shot('guide')
    await page.setViewportSize(mobile)
    await button('Gemini CLI').click()
    const gemini = JSON.parse(await copy('复制配置示例')).mcpServers.agent_linker
    assert.equal(gemini.httpUrl, origin + '/api/v1/mcp')
    assert.equal(gemini.headers.Authorization, 'Bearer ${AGENT_LINKER_TOKEN}')
    for (const [client, key, url, auth] of [
      ['Antigravity', 'mcpServers', 'serverUrl', 'Bearer YOUR_API_TOKEN'],
      ['Pi', 'mcpServers', 'url', 'Bearer ${AGENT_LINKER_TOKEN}'],
      ['OpenCode', 'mcp', 'url', 'Bearer {env:AGENT_LINKER_TOKEN}'],
    ]) {
      await button(client).click()
      const server = JSON.parse(await copy('复制配置示例'))[key].agent_linker
      assert.equal(server[url], origin + '/api/v1/mcp')
      assert.equal(server.headers.Authorization, auth)
      if (client === 'OpenCode') assert.equal(server.oauth, false)
    }
    await button('Claude Code').click()
    const config = JSON.parse(await copy('复制配置示例')).mcpServers.agent_linker
    assert.equal(config.url, origin + '/api/v1/mcp')
    assert.equal(config.headers.Authorization, 'Bearer ${AGENT_LINKER_TOKEN}')
    await dialog.evaluate((el) => (el.scrollTop = el.scrollHeight))
    await shot('guide-mobile')
    await dialog.getByText('客户端配置指南').click()
    await shot('setup-mobile')
    await button('生成 MCP 令牌').click()
    const first = await copy('复制 MCP 令牌')
    assert(first.length >= 32)
    await absent(first)
    await button('显示令牌').click()
    assert((await dialog.innerText()).includes(first))
    await button('隐藏令牌').click()
    await absent(first)
    await button('已保存，隐藏令牌').click()
    await dialog.getByText('已签发 · 仅查阅').waitFor()
    await page.reload()
    await row(agent.name)
      .getByText(/Connector \+ MCP/)
      .waitFor()
    await absent(first)
    await shot('devices-mobile')
    await page.setViewportSize(desktop)
    await page.getByRole('button', { name: '切换主题' }).click()
    await row(agent.name).getByRole('button', { name: '重连说明' }).click()
    await dialog.getByRole('button', { name: '配置 MCP' }).click()
    await absent(first)
    await dialog.getByText('已签发 · 仅查阅').waitFor()
    await button('更新令牌').click()
    await page.getByRole('radio', { name: /项目协作/ }).check()
    await shot('rotate-dark')
    await checkToken(first, false)
    await button('确认更新令牌').click()
    const second = await copy('复制 MCP 令牌')
    assert(second.length >= 32 && second !== first)
    await absent(second)
    await button('关闭').click()
    await checkToken(second, true)
    await assert.rejects(() => mcpClient(f.base, first))
    await setup(agent.name)
    await dialog.getByText('已签发 · 项目协作').waitFor()
    await button('撤销 MCP 令牌').click()
    await button('确认撤销').click()
    await dialog.getByText(/令牌已撤销/).waitFor()
    await assert.rejects(() => mcpClient(f.base, second))
    await absent(second)
    const after = await owner.get(path)
    assert(!after.mcp_enabled)
    assert.equal(after.accepting_tasks, before.accepting_tasks)
    assert.equal(after.paired, before.paired)
    assert.equal((await owner.get(team + '/agents'))[0].id, agent.id)
    await button('关闭').click()
    await button('接入新 Agent').click()
    await page.locator('input[name=name]').fill('新客户端')
    await page.locator('select[name=mode]').selectOption('mcp')
    await button('登记 Agent').click()
    await dialog.getByText(/加入项目后才能读取/).waitFor()
    await dialog.getByRole('button', { name: '选择项目' }).click()
    await page
      .getByRole('dialog', { name: '将 新客户端 加入项目' })
      .getByRole('link', { name: /长上下文评测/ })
      .click()
    await button('加入项目').click()
    await page.locator('main .panel').getByText('新客户端 · @researcher', { exact: true }).waitFor()
    assert.equal(errors, 0)
    console.log(
      'Chrome MCP setup verified: connector coexistence, legacy, read and collaboration tokens, client templates, authorized scope, rotation, revocation and project selection on desktop/mobile.',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
