// npm run build && node --import tsx tests/web-onboard.ts
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Page } from 'playwright-core'
import { fixture, type Session } from './harness.ts'

const dir = process.env.WEB_ARTIFACTS || join(process.cwd(), 'data', 'web-check')
await mkdir(dir, { recursive: true })
const f = await fixture()
try {
  const peer = await f.login('peer', 21)
  const owner = await f.login('researcher', 22)
  const origin = f.context.origin
  const project = await owner.post('/projects', { prefix: 'DUAL', name: '长上下文评测' })
  const path = '/projects/' + project.id
  const invite = await owner.post(path + '/invitations', { target_github_login: peer.me.github_login })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const desktop = { width: 1440, height: 900 }
    const mobile = { width: 390, height: 844 }
    const page = await browser.newPage({ viewport: desktop, locale: 'zh-CN' })
    page.setDefaultTimeout(9000)
    const faults: string[] = []
    page.on('pageerror', (e) => faults.push(e.message))
    page.on('response', (r) => {
      if (r.status() >= 400) faults.push(r.status() + ' ' + new URL(r.url()).pathname)
    })
    const shot = async (name: string) => {
      await page.screenshot({
        path: join(dir, 'onboard-' + name + '.png'),
        animations: 'disabled',
        fullPage: true,
      })
      assert(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            !Array.from(
              document.querySelectorAll('dialog[open],.panel,.device-summary,.device-item'),
            ).some((el) => el.scrollWidth > el.clientWidth + 1),
        ),
        name + ' overflow',
      )
    }
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
    const session = async (view: Page, user: Session) =>
      view
        .context()
        .addCookies([{ name: 'linker', value: user.cookie.split('=')[1], url: origin, httpOnly: true }])
    // Stub only the OAuth redirect. The real fixture session is installed on return.
    const login = async (url: string) => {
      await page.goto('about:blank')
      await page.context().clearCookies()
      await page.route(
        origin + '/api/v1/auth/github',
        async (route) => {
          await session(page, peer)
          await route.fulfill({ status: 302, headers: { location: origin + '/' } })
        },
        { times: 1 },
      )
      await page.goto(url)
      await page.getByRole('link', { name: '使用 GitHub 登录' }).click()
      await page.locator('.layout').waitFor()
      assert.equal(page.url(), url)
      assert.equal(await page.evaluate(() => sessionStorage.getItem('return')), null)
    }

    await login(origin + '/#/invite/' + invite.token)
    await page.getByRole('heading', { name: '加入协作项目' }).waitFor()
    await page.locator('.invite').getByRole('heading', { name: '长上下文评测 · DUAL' }).waitFor()
    await page
      .locator('.invite')
      .getByText(/@researcher 邀请你加入 .* 到期/)
      .waitFor()
    assert.equal((await peer.get('/projects')).length, 0)
    await page.getByRole('link', { name: '首页', exact: true }).click()
    await page.getByText(/@researcher 邀请你加入/).waitFor()
    await shot('invite')
    await page.setViewportSize(mobile)
    await shot('invite-mobile')
    await click('拒绝邀请')
    await page.getByText(/@researcher 邀请你加入/).waitFor({ state: 'hidden' })
    assert.equal((await peer.get('/projects')).length, 0)
    await owner.post(path + '/invitations', { target_github_login: 'peer' })
    await page.reload()
    await click('接受邀请')
    await page.getByRole('heading', { name: project.name, exact: true }).waitFor()
    assert.equal(page.url(), origin + '/#/p/' + project.id)
    const other = await peer.post('/projects', { prefix: 'OTHER', name: project.name })
    await page.setViewportSize(desktop)
    await page.getByRole('link', { name: 'Agent 接入' }).click()
    await click('接入新 Agent')
    assert.deepEqual(await page.locator('select[name=kind] option').allTextContents(), [
      'Codex',
      'Claude Code',
      'Gemini CLI',
      'Antigravity CLI',
      'Pi',
      'OpenCode',
    ])
    await page.locator('input[name=name]').fill('MacBook Air · Codex')
    await click('登记 Agent')
    const code = page.locator('dialog code')
    await code.waitFor()
    const [agent] = await peer.get('/me/agents')
    const command = await code.innerText()
    assert.equal(command, 'node connector.mjs link --url ' + origin + ' --agent ' + agent.id)
    assert.equal(
      await page.getByRole('link', { name: 'Windows 托盘版' }).getAttribute('href'),
      '/api/v1/connector/windows',
    )
    const mac = page.getByRole('link', { name: 'Mac 菜单栏版' })
    if ((await peer.get('/connector/downloads')).mac) {
      await mac.waitFor()
      assert.equal(await mac.getAttribute('href'), '/api/v1/connector/mac')
    } else assert.equal(await mac.count(), 0)
    const download = page.waitForEvent('download')
    await page.getByRole('link', { name: '下载 Connector' }).click()
    await (await download).saveAs(join(f.root, 'connector.mjs'))
    await shot('pair')
    await page.setViewportSize(mobile)
    await shot('pair-mobile')
    await page.keyboard.press('Escape')
    const child = spawn(process.execPath, command.split(' ').slice(1), {
      cwd: f.root,
      env: {
        ...process.env,
        HOME: f.root,
        AGENT_LINKER_HOME: '',
        CODEX_BIN: resolve('tests/fixtures/cli.mjs'),
      },
    })
    const closed = once(child, 'close')
    const row = page.locator('.device-item').filter({ hasText: agent.name })
    try {
      let output = ''
      child.stdout.on('data', (data) => {
        output += data
      })
      const prefix = origin + '/#/connect/' + agent.id + '/'
      for (let i = 0; i < 150 && !output.includes(prefix); i++) await delay(50)
      assert(output.includes(prefix), 'Connector did not print a verification link')
      const challenge = output.split(prefix)[1].slice(0, 64)
      const url = prefix + challenge
      const wrong = await browser.newPage({ viewport: desktop })
      await session(wrong, owner)
      await wrong.goto(url)
      await wrong.getByText('无法确认此设备').waitFor({ timeout: 5000 })
      assert.equal(await wrong.locator('.fingerprint').count(), 0)
      await wrong.close()
      await login(url)
      const fingerprint = await page.locator('.fingerprint').innerText()
      assert.equal(fingerprint, challenge.slice(0, 8).toUpperCase())
      assert(output.includes(fingerprint))
      assert.equal((await peer.get('/me/agents/' + agent.id)).paired, false)
      await shot('confirm-mobile')
      await page.setViewportSize(desktop)
      await shot('confirm')
      await click('指纹一致，确认配对')
      await page.getByText('设备已配对').waitFor()
      await page.getByText('在线', { exact: true }).waitFor()
      await click('选择项目')
      await page.locator('dialog a').filter({ hasText: 'DUAL' }).click()
      const grant = page.getByRole('dialog', { name: '加入我的 Agent' })
      assert.equal(await grant.locator('select').inputValue(), agent.id)
      assert.equal((await peer.get(path + '/agents')).length, 0)
      await click('加入项目')
      await page.getByRole('button', { name: '目录设置' }).waitFor()
      await page.getByText('在线接单', { exact: true }).waitFor()
      assert.equal((await peer.get(path + '/agents'))[0].id, agent.id)
      assert.deepEqual(await peer.get('/projects/' + other.id + '/agents'), [])
      const task = await owner.post(path + '/tasks', {
        title: '核对样本数量',
        goal: '统计所有批次的样本数',
        assignee_agent_id: agent.id,
        dispatch: false,
      })
      const messages = path + '/tasks/' + task.id + '/session/messages'
      await owner.post(messages, { message: '请逐批核对。' })
      await peer.post(messages, { message: '已核对第一批。' })
      await peer.post('/me/agents', { name: '文献助理', kind: 'claude', mode: 'mcp' })
      await peer.post('/me/agents', { name: '组内服务器', kind: 'codex' })
      await page.goto(url)
      await page.getByText(/已有配对设备/).waitFor()
      assert.equal(await page.locator('.fingerprint').count(), 0)
      await page.getByRole('link', { name: '管理我的 Agent' }).click()
      await row.locator('time').waitFor()
      assert.equal(
        await row.locator('.device-projects a').getAttribute('href'),
        '#/p/' + project.id + '/agents',
      )
      await shot('list')
      await row.getByRole('switch').click()
      await row.getByText('已暂停').waitFor()
      await row.getByText('在线', { exact: true }).waitFor()
      assert.equal((await peer.get('/me/agents/' + agent.id)).accepting_tasks, false)
      await page.getByRole('button', { name: '切换主题' }).click()
      await shot('list-dark')
      await page.setViewportSize(mobile)
      await shot('list-mobile')
      await page.getByRole('button', { name: '切换主题' }).click()
    } finally {
      child.kill('SIGINT')
      await closed
    }
    // Leave this tab open through disconnect and the normal 10-second refresh.
    await row.getByText('已配对 · 离线').waitFor({ timeout: 15000 })
    assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'false')
    await click('重连说明')
    await page.getByRole('dialog').getByText('离线 · 已暂停接单').waitFor()
    await shot('offline-mobile')
    await page.getByText('名称与设备管理').click()
    await click('删除 Agent')
    await page.getByText(/从本机移除.*保留此 Agent 和所有历史消息/).waitFor()
    await page.keyboard.press('Escape')
    await row.getByRole('link', { name: '查看会话' }).click()
    assert.equal(await page.getByLabel('筛选 Agent').inputValue(), agent.id)
    await page.locator('.thread-entry').filter({ hasText: '核对样本数量' }).click()
    const feed = page.getByRole('log', { name: '任务会话' })
    await feed.getByText('请逐批核对。', { exact: true }).waitFor()
    await feed.getByText('已核对第一批。', { exact: true }).waitFor()
    // A project-scoped refresh must not append newer work behind the five
    // tasks that another project already occupies on the dashboard.
    await page.goto(origin + '/#/')
    await page.locator('.my-active-work').waitFor()
    const latest = page.locator('.my-active-work a strong')
    const sixth = await peer.post('/projects/' + other.id + '/tasks', {
      title: '项目 B 的任务',
      goal: '核验跨项目排序',
      dispatch: false,
    })
    for (let i = 1; i <= 5; i++)
      await peer.post(path + '/tasks', {
        title: '项目 A 的任务 ' + i,
        goal: '核验首页顺序',
        dispatch: false,
      })
    await latest.first().filter({ hasText: '项目 A 的任务 5' }).waitFor()
    assert.equal(await latest.count(), 5)
    assert.equal(await latest.filter({ hasText: '项目 B 的任务' }).count(), 0)
    await peer.post('/projects/' + other.id + '/tasks/' + sixth.id + '/session/messages', {
      message: '更新本项目任务',
    })
    await latest.first().filter({ hasText: '项目 B 的任务' }).waitFor()
    const sorted = await latest.allTextContents()
    await page.reload()
    await latest.first().filter({ hasText: '项目 B 的任务' }).waitFor()
    assert.deepEqual(await latest.allTextContents(), sorted)
    assert.deepEqual(faults, [])
    console.log(
      'Verified invitation and device sign-in returns, pending invitation reject/accept, real downloaded Connector with fixture CLI, fingerprint confirmation, owner-only UI, project scope, intake switch and offline recovery. Desktop + mobile passed.',
    )
  } finally {
    await browser.close()
  }
} finally {
  // Drain the browser's parallel connections before stopping embedded PostgreSQL.
  while (f.pool.idleCount) {
    const client = await f.pool.connect()
    const ended = once(client, 'end')
    client.release(true)
    await ended
  }
  await f.close()
}
