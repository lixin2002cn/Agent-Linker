import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { githubFixture } from './github-service.ts'

const f = await fixture()
try {
  const a = await f.login('maintainer', 8111)
  const b = await f.login('reviewer', 8112)
  const { id } = await a.post('/projects', { prefix: 'REPO', name: '仓库核对' })
  const p = '/projects/' + id
  const inv = await a.post(p + '/invitations', { target_github_login: b.me.github_login })
  await b.post('/invitations/' + inv.token + '/accept')
  const gh = githubFixture(f, id)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const origin = f.context.origin
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    await page
      .context()
      .addCookies([{ name: 'linker', value: a.cookie.split('=')[1], url: origin, httpOnly: true }])
    await page.route('**/*', (r) =>
      new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
    )
    page.setDefaultTimeout(7500)
    await page.goto(origin + '/#/p/' + id + '/settings/github')
    const by = (name: string) => page.getByRole('button', { name, exact: true })
    const panel = page.locator('.repository-settings')
    await page.getByLabel('仓库名或 GitHub 地址').fill('https://github.com/maintainer/alpha.git')
    await by('核对变更').click()
    await panel.getByText(/读取 · 未绑定 → maintainer\/alpha/).waitFor()
    await by('确认绑定').click()
    await panel.getByText(/仓库 ID 31/).waitFor()
    await by('邀请协作者').click()
    await by('确认邀请为写入协作者').click()
    await panel.getByText(/等待 GitHub 接受/).waitFor()
    await by('撤回 GitHub 访问').click()
    await by('确认撤回项目授予的访问').click()
    await panel.getByText(/已撤回/).waitFor()
    assert.equal(gh.revocations(), 1)
    await by('邀请协作者').click()
    await by('确认邀请为写入协作者').click()
    await panel.getByText(/等待 GitHub 接受/).waitFor()
    gh.permission.set('31/8112', { access: 'write' })
    await by('撤回 GitHub 访问').click()
    await by('确认撤回项目授予的访问').click()
    await by('保留独立权限').click()
    await page.getByText(/原邀请 ID 551/).waitFor()
    await by('确认保留独立权限').click()
    await panel.getByText(/已有独立权限或邀请/).waitFor()
    assert.equal(gh.revocations(), 1)
    assert.equal(gh.permission.get('31/8112')?.access, 'write')
    await by('更改可见性').click()
    assert(await by('确认改为公开').isDisabled())
    await page.getByLabel(/输入完整仓库名/).fill('maintainer/alpha')
    await by('确认改为公开').click()
    await panel.getByText(/公开 · 仓库 ID 31/).waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await by('修复授权或换仓').click()
    await page.getByLabel('仓库操作').selectOption('create')
    await page.getByLabel('私有仓库名称').fill('reports')
    await by('核对变更').click()
    await by('确认新建私库并绑定').click()
    await panel.getByText(/私有 · 仓库 ID 42/).waitFor()
    assert.equal(gh.creates(), 1)
    assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    // Invalidate opened dialogs on recovery, rebinding, ownership transfer,
    // and loss of admin rights. The previous snapshot can arrive much later.
    const dialog = page.getByRole('dialog')
    const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await by('更改可见性').click()
    await page.getByLabel(/输入完整仓库名/).fill('maintainer/reports')
    f.context.recovery = true
    await refresh()
    await dialog.waitFor({ state: 'hidden' })
    await panel.getByText(/私有 · 仓库 ID 42/).waitFor()
    assert.equal(await by('更改可见性').count(), 0)
    f.context.recovery = false
    await refresh()
    await by('更改可见性').click()
    assert.equal(await page.getByLabel(/输入完整仓库名/).inputValue(), '')
    const { settings_version } = await a.get(p + '/github')
    const body = { action: 'connect', repository: gh.second.full_name }
    const { impact_hash } = await a.post(p + '/github/preview', body, settings_version)
    await a.post(p + '/github/bind', { ...body, impact_hash }, settings_version)
    await dialog.waitFor({ state: 'hidden' })
    await panel.getByText(/私有 · 仓库 ID 32/).waitFor()
    await by('更改可见性').click()
    const reviewer = p + '/members/' + b.me.id
    await a.post(reviewer + '/change', {
      action: 'owner',
      impact: (await a.get(reviewer + '/impact')).impact,
    })
    await dialog.waitFor({ state: 'hidden' })
    await by('核对权限').waitFor()
    assert.equal(await by('更改可见性').count(), 0)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let captured!: () => void
    const started = new Promise<void>((resolve) => {
      captured = resolve
    })
    let delivered!: () => void
    const arrived = new Promise<void>((resolve) => {
      delivered = resolve
    })
    await page.route(
      origin + '/api/v1' + p + '/github',
      async (route) => {
        const stale = await route.fetch()
        captured()
        await held
        await route.fulfill({ response: stale })
        delivered()
      },
      { times: 1 },
    )
    await by('刷新授权状态').click()
    await started
    await by('核对权限').click()
    await dialog.waitFor()
    try {
      const original = p + '/members/' + a.me.id
      await b.post(original + '/change', {
        action: 'member',
        impact: (await b.get(original + '/impact')).impact,
      })
      await dialog.waitFor({ state: 'hidden' })
      await panel.getByText(/私有 · 仓库 ID 32/).waitFor()
    } finally {
      release()
    }
    await arrived
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    assert.equal(await dialog.count(), 0)
    assert.equal(await panel.getByText('站内与 GitHub 协作者').count(), 0)
    assert.equal(await by('核对权限').count(), 0)
    assert.equal(await by('修复授权或换仓').count(), 0)
    assert.equal(gh.revocations(), 1)
    console.log(
      'Chrome: scoped GitHub preview, invite, revoke, public confirmation and private creation verified.',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
