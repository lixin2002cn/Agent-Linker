import { switchProjectSection } from './project-navigation.ts'
import { type Browser, type Page, type Locator } from 'playwright-core'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import type { Fixture, Session } from './harness.ts'
import { lab, waitFor } from './ops-fixture.ts'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { mkdirSync } from 'node:fs'

export async function checkOperations(f: Fixture, browser: Browser, dir: string) {
  const A = await f.login('maintainer', 501),
    B = await f.login('experimenter', 502)
  const pid = (await A.post('/projects', { prefix: 'GPU', name: '模型评分复核' })).id
  const P = '/projects/' + pid
  const invitation = await A.post(P + '/invitations', { target_github_login: B.me.github_login })
  await B.post('/invitations/' + invitation.token + '/accept')
  const labEnv = await lab(f, pid)
  f.ops.feishu = f.ops.gpu = f.ops.code = true
  const origin = f.base.replace('127.0.0.1', 'localhost')
  const desktop = { width: 1400, height: 900 },
    mobile = { width: 390, height: 844 }
  const errors: string[] = [],
    packets = new Map<Page, string[]>(),
    times: Record<string, number> = {}
  const button = (view: Page, name: string) => view.getByRole('button', { name, exact: true }).last()
  const click = (view: Page, name: string) => button(view, name).click()
  const text = (view: Page, value: string) => view.getByText(value, { exact: true }).last()
  const input = (view: Page, name: string) => view.locator('[name="' + name + '"]').last()
  async function shot(page: Page, name: string) {
    const overflow = await page.evaluate(() =>
      [
        document.documentElement,
        ...document.querySelectorAll(
          'dialog[open],.panel,.scope,.operations,.op-grid,.result,.dialog-body,.switches',
        ),
      ]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.tagName + '.' + el.className),
    )
    assert.deepEqual(overflow, [], name + ' overflow ' + overflow.join(','))
    await page.screenshot({ path: join(dir, 'ops-' + name + '.png'), animations: 'disabled' })
  }
  async function open(s: Session) {
    const view = await browser.newPage({ viewport: desktop, locale: 'zh-CN' })
    view.setDefaultTimeout(6500)
    await view.route('**/*', (r) =>
      new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
    )
    view.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    view.on('pageerror', (e) => errors.push(e.message))
    view.on('response', (r) => {
      if (r.status() >= 400) errors.push(r.url() + ' ' + r.status())
    })
    await view.context().addCookies([
      {
        name: 'linker',
        value: s.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    const session = await view.context().newCDPSession(view)
    packets.set(view, [])
    session.on('Network.eventSourceMessageReceived', (e) =>
      packets.get(view)!.push(JSON.parse(e.data).event_type),
    )
    await session.send('Network.enable')
    await view.goto(origin + '/#/p/' + pid + '/settings')
    await text(view, '飞书群机器人').waitFor()
    return view
  }
  async function sync(
    target: Page,
    event: string,
    action: () => Promise<void>,
    visible: Locator,
    label = event,
  ) {
    const records = packets.get(target)!,
      n = records.length,
      start = Date.now()
    await action()
    await visible.waitFor({ timeout: Math.max(5, 5000 - Date.now() + start) })
    await waitFor(
      async () => records.slice(n),
      (items) => items.includes(event),
      Math.max(5, 5000 - Date.now() + start),
    )
    times[label] = Date.now() - start
    assert(times[label] <= 5000)
  }
  const a = await open(A),
    b = await open(B)
  const epoch = () => Promise.all([a, b].map((page) => page.evaluate(() => performance.timeOrigin)))
  const before = await epoch()
  try {
    assert.equal(await button(b, '配置 Webhook').count(), 0)
    await click(a, '配置 Webhook')
    await input(a, 'url').fill(labEnv.url)
    await input(a, 'secret').fill(crypto.randomUUID())
    await sync(b, 'files.changed', () => click(a, '保存配置'), text(b, '已启用签名'))
    await click(a, '测试通知')
    await waitFor(
      async () => labEnv.messages.length,
      (n) => n > 0,
    )
    await shot(a, 'team')
    await a.setViewportSize(mobile)
    await shot(a, 'team-mobile')
    await a.setViewportSize(desktop)
    for (const view of [a, b]) await switchProjectSection(view, '看板')
    await click(a, '新建任务')
    await input(a, 'title').fill('校准评分脚本')
    await input(a, 'goal').fill('在独立任务分支调整评分规则。')
    await input(a, 'requires_code_write').check()
    assert.equal(await input(a, 'requires_gpu').count(), 0)
    await shot(a, 'new')
    await click(a, '创建任务')
    await button(a, '申请代码写入').waitFor()
    await a.keyboard.press('Escape')
    await a.getByRole('link', { name: '首页', exact: true }).click()
    await a.getByRole('heading', { name: /待我处理/ }).waitFor()
    // Older projects can still contain dual approvals. Keep the full approval
    // and stopping checks for these tasks without reintroducing GPU creation.
    const legacy = await A.post(P + '/tasks', {
      title: '校准评分脚本与单卡复测',
      goal: '在独立任务分支调整评分规则，核对一次单卡复测。',
      requires_code_write: true,
      requires_gpu: true,
      dispatch: true,
    })
    assert.equal(legacy.requires_gpu, true)
    await b.locator('.work-card', { hasText: legacy.title }).click()
    await click(b, '申请代码写入')
    await input(b, 'base_sha').fill(labEnv.sha)
    await input(b, 'allowed_paths').fill('metrics/')
    await input(b, 'summary').fill('记录评分参数')
    await input(b, 'publish').selectOption('push')
    await input(b, 'path0').fill('metrics/score.txt')
    await input(b, 'content0').fill('temperature=0.25')
    await sync(
      a,
      'approval_requested',
      () => click(b, '提交审批'),
      text(a, '待审批 · 代码写入'),
      'workspace',
    )
    await shot(a, 'pending')
    await text(a, '待审批 · 代码写入').click()
    await button(a, '批准代码写入').waitFor()
    assert.equal(await button(b, '批准代码写入').count(), 0)
    await click(a, '拒绝')
    await input(a, 'reason').fill('请限定为评分配置文件')
    await sync(b, 'approval_denied', () => click(a, '确认拒绝'), button(b, '重新申请代码写入'))
    await b.getByText(/拒绝原因.*请限定/).waitFor()
    await shot(b, 'denied')
    await click(b, '重新申请代码写入')
    await input(b, 'base_sha').fill(labEnv.sha)
    await input(b, 'allowed_paths').fill('metrics/score.txt')
    await input(b, 'summary').fill('限定评测参数')
    await input(b, 'publish').selectOption('push')
    await input(b, 'path0').fill('metrics/score.txt')
    await input(b, 'content0').fill('temperature=0.25')
    await sync(
      a,
      'approval_requested',
      () => click(b, '提交审批'),
      button(a, '批准代码写入'),
      'resubmit',
    )
    await a
      .locator('.proposal-diff')
      .getByText(/temperature=0.25/)
      .waitFor()
    await a.getByLabel('已核对基线、文件差异和发布范围').check()
    await sync(b, 'approval_approved', () => click(a, '批准代码写入'), text(b, '已批准'), 'approve-code')
    assert.equal(await button(a, '执行已批准操作').count(), 0)
    assert.equal(await button(b, '撤销本次批准').count(), 0)
    await sync(b, 'approval_revoked', () => click(a, '撤销本次批准'), button(b, '重新申请代码写入'))
    await click(b, '重新申请代码写入')
    await input(b, 'base_sha').fill(labEnv.sha)
    await input(b, 'allowed_paths').fill('metrics/score.txt')
    await input(b, 'summary').fill('重新核对评测参数')
    await input(b, 'publish').selectOption('push')
    await input(b, 'path0').fill('metrics/score.txt')
    await input(b, 'content0').fill('temperature=0.25')
    await sync(
      a,
      'approval_requested',
      () => click(b, '提交审批'),
      button(a, '批准代码写入'),
      'resubmit-revoked',
    )
    await a.getByLabel('已核对基线、文件差异和发布范围').check()
    await sync(
      b,
      'approval_approved',
      () => click(a, '批准代码写入'),
      text(b, '已批准'),
      'approve-resubmitted',
    )
    assert.equal(await button(a, '执行已批准操作').count(), 0)
    await b.setViewportSize(mobile)
    await click(b, '申请GPU')
    await input(b, 'script_key').selectOption('train')
    await input(b, 'code_ref').fill(labEnv.sha)
    await input(b, 'config_hash').fill(createHash('sha256').update('score').digest('hex'))
    await shot(b, 'request-mobile')
    await sync(a, 'approval_requested', () => click(b, '提交审批'), button(a, '批准GPU'), 'gpu')
    await button(a, '批准GPU').scrollIntoViewIfNeeded()
    await shot(a, 'review')
    await sync(
      b,
      'approval_approved',
      () => click(a, '批准GPU'),
      b.locator('[data-kind=gpu] .approved'),
      'approve-gpu',
    )
    await click(a, '执行已批准操作')
    assert.equal(await input(a, 'path0').count(), 0)
    assert.equal(await input(a, 'content0').count(), 0)
    await shot(a, 'execute')
    await sync(
      b,
      'operation_reserved',
      () => click(a, '确认并执行'),
      b.getByText(/Job ID/).first(),
      'execute',
    )
    await a.getByText(/PGID/).first().waitFor()
    await a.locator('.operations').scrollIntoViewIfNeeded()
    await shot(a, 'branch')
    await button(a, '读取作业日志').scrollIntoViewIfNeeded()
    await click(a, '读取作业日志')
    // PGID can arrive before the first log write. The view shows a snapshot,
    // so waiting on an empty one cannot display later output without refresh.
    await waitFor(
      async () => {
        if (await text(a, '暂未写入日志').isVisible()) {
          const refresh = button(a, '刷新日志')
          if (await refresh.isEnabled()) await refresh.click()
        }
        return a
          .getByText(/training /)
          .first()
          .isVisible()
      },
      Boolean,
      6500,
    )
    await a
      .getByText(/training /)
      .first()
      .waitFor()
    await shot(a, 'running')
    await b.getByText(/PGID/).first().scrollIntoViewIfNeeded()
    await shot(b, 'running-mobile')
    await click(a, '取消任务')
    await sync(
      b,
      'cancel_requested',
      () => click(a, '确认取消'),
      b.locator('.warning strong').filter({ hasText: '取消中' }),
    )
    await b.locator('.warning strong').filter({ hasText: '取消中' }).scrollIntoViewIfNeeded()
    await shot(b, 'stopping-mobile')
    await sync(b, 'cancelled', async () => {}, b.locator('dialog .stage.cancelled'))
    await b.locator('dialog .stage.cancelled').scrollIntoViewIfNeeded()
    await shot(b, 'cancelled-mobile')
    await a.locator('[data-kind=gpu] summary').filter({ hasText: '终态证明' }).click()
    await a
      .getByText(/SIGKILL/)
      .first()
      .scrollIntoViewIfNeeded()
    await shot(a, 'proof')
    assert.deepEqual(await epoch(), before)
    assert.deepEqual(errors, [])
    console.log(
      'Stage 4 Chrome',
      browser.version(),
      'EventSource -> DOM ms',
      JSON.stringify(times),
      'unchanged windows',
      before,
      'desktop + 390x844: 0 overflow, 0 console errors',
    )
  } finally {
    labEnv.close()
    const tasks = await A.get(P + '/tasks')
    for (const t of tasks)
      if (t.stage === 'in_progress')
        await A.post(P + '/tasks/' + t.id + '/cancel', {}, t.version).catch(() => {})
    if (tasks.length)
      await waitFor(
        () => A.get(P + '/tasks'),
        (items) => items.every((x: any) => !x.pending_stops),
        5000,
      ).catch(() => {})
  }
}
if (import.meta.main) {
  const f = await fixture(false, true)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const dir = process.env.WEB_ARTIFACTS || 'data/web-ops'
  mkdirSync(dir, { recursive: true })
  try {
    await checkOperations(f, browser, dir)
  } catch (e) {
    for (const [i, c] of browser.contexts().entries())
      await c.pages()[0]?.screenshot({ path: join(dir, 'error-' + i + '.png') })
    throw e
  } finally {
    await browser.close()
    await f.close()
  }
}
