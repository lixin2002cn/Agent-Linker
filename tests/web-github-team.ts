import { answerConfirmation } from './confirmation.ts'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { githubFixture } from './github-service.ts'
import { fileLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
try {
  const a = await f.login('maintainer', 8111)
  const b = await f.login('reviewer', 8112)
  const guest = await f.login('guest', 8113)
  const { id } = await a.post('/projects', { name: '成员与仓库联动', prefix: 'GHS' })
  const p = '/projects/' + id
  const gh = githubFixture(f, id)
  const bind = async (repository: string) => {
    const { settings_version } = await a.get(p + '/github')
    const body = { action: 'connect', repository }
    const { impact_hash } = await a.post(p + '/github/preview', body, settings_version)
    await a.post(p + '/github/bind', { ...body, impact_hash }, settings_version)
  }
  await bind(gh.first.full_name)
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
    page.setDefaultTimeout(7000)
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const prompts: string[] = []
    const by = (name: string) => page.getByRole('button', { name, exact: true })
    const team = origin + '/#/p/' + id + '/team'
    await page.goto(team)
    // Hold only the managed-repository status. The invitation response and
    // pending site list arrive first, as they can over a slow connection.
    let hold: Promise<void> | undefined
    let release!: () => void
    let failures = false
    let delayed = 0
    await page.route(origin + '/api/v1' + p + '/github', async (route) => {
      if (hold) {
        delayed++
        await hold
      }
      if (failures) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
      await route.continue()
    })
    const invite = async (login = 'reviewer', delay = false) => {
      await by('邀请同事').click()
      await page.getByLabel('目标 GitHub 账号').fill('@' + login)
      await page.getByLabel('同时邀请为 GitHub 写入协作者').check()
      if (delay)
        hold = new Promise<void>((resolve) => {
          release = resolve
        })
      await by('生成邀请链接').click()
      if (delay && login === 'reviewer') {
        await answerConfirmation(page, false)
        assert.equal(await page.getByLabel('目标 GitHub 账号').inputValue(), '@reviewer')
        assert.equal(await page.getByLabel('同时邀请为 GitHub 写入协作者').isChecked(), true)
        assert.deepEqual(await b.get('/me/invitations'), [])
        await by('生成邀请链接').click()
      }
      prompts.push(await answerConfirmation(page))
    }
    const modal = page.getByRole('dialog')
    await by('邀请同事').click()
    await modal.getByLabel('目标 GitHub 账号').fill('@not-enrolled')
    await modal.getByLabel('同时邀请为 GitHub 写入协作者').check()
    await by('生成邀请链接').click()
    await modal.getByRole('alert').filter({ hasText: '无法核验 GitHub 账号' }).waitFor()
    assert.equal(await modal.getByLabel('目标 GitHub 账号').inputValue(), '@not-enrolled')
    assert(await modal.getByLabel('同时邀请为 GitHub 写入协作者').isChecked())
    assert.deepEqual(await a.get(p + '/invitations'), [])
    assert.equal(gh.permission.size, 0)
    await modal.getByRole('button', { name: '关闭' }).click()
    await invite('reviewer', true)
    await modal.getByText(/站内待接受 · GitHub · 等待 GitHub 接受/).waitFor()
    assert.match(prompts[0], /8112.*maintainer\/alpha/)
    await modal.getByRole('button', { name: '关闭' }).click()
    await by('撤销').click()
    await modal.getByText(/正在核对 GitHub 邀请/).waitFor()
    assert.ok(delayed > 0)
    assert.equal(prompts.length, 1)
    assert.equal((await b.get('/me/invitations')).length, 1)
    assert.ok(await by('确认撤销邀请').isDisabled())
    assert.equal(gh.revocations(), 0)
    hold = undefined
    release()
    await modal.getByLabel('同时撤回本项目授予的 GitHub 访问').waitFor()
    assert.ok(await by('确认撤销邀请').isDisabled())
    await modal.getByRole('button', { name: '关闭' }).click()
    // Even a previously eligible invitation needs a fresh check on reopen.
    failures = true
    await by('撤销').click()
    await modal.getByText(/未能核对仓库授权/).waitFor()
    assert.ok(await by('确认撤销邀请').isDisabled())
    failures = false
    await by('重新核对 GitHub 邀请').click()
    await page.getByLabel('同时撤回本项目授予的 GitHub 访问').check()
    await by('确认撤销邀请').click()
    await modal.waitFor({ state: 'hidden' })
    await page.getByText(/站内邀请已撤销。GitHub · 已撤回/).waitFor()
    assert.equal(gh.revocations(), 1)
    gh.fail(true)
    await invite()
    await modal.getByText(/GitHub · 同步失败/).waitFor()
    await modal.getByRole('button', { name: '关闭' }).click()
    gh.fail(false)
    await by('读取并核对结果').click()
    await by('重试同步').click()
    await answerConfirmation(page)
    await page
      .getByText(/GitHub · 等待 GitHub 接受/)
      .first()
      .waitFor()
    const [inv] = await b.get('/me/invitations')
    await b.post('/me/invitations/' + inv.id + '/accept')
    await page.reload()
    await by('移除成员').click()
    await page.getByLabel('同时撤回本项目授予的 GitHub 访问').check()
    gh.permission.set('31/8112', { access: 'write' })
    await by('确认移除成员').click()
    await page
      .getByText(/原邀请 ID 551/)
      .first()
      .waitFor()
    assert.equal(gh.revocations(), 1)
    await by('保留独立权限').click()
    await answerConfirmation(page)
    await page
      .getByText(/已有独立权限或邀请 · 可读写/)
      .first()
      .waitFor()
    assert.equal(gh.revocations(), 1)
    const old = await a.get(
      p + '/files/content?source_type=github&source_ref=maintainer%2Falpha&file_path=README.md',
    )
    const comment = await a.post(p + '/comments', {
      source_type: 'github',
      source_ref: gh.first.full_name,
      file_path: 'README.md',
      body: '核对旧项目批注',
    })
    await bind(gh.second.full_name)
    await bind(gh.first.full_name)
    await page.goto(origin + '/#/p/' + id + '/settings/github')
    await page.setViewportSize({ width: 390, height: 844 })
    await by('历史绑定与批注').click()
    await page.getByLabel('历史仓库绑定').selectOption({ label: 'maintainer/alpha · 第 1 次绑定' })
    await modal.getByText('核对旧项目批注', { exact: true }).waitFor()
    await by('查看原文').click()
    await modal
      .getByText(/实验复核记录/)
      .first()
      .waitFor()
    assert.equal(await modal.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false)
    assert.ok(comment.id)
    await modal.getByRole('button', { name: '关闭' }).click()
    await page.goto(origin + '/' + fileLink(id, old, comment.id))
    await page.getByText('该来源已更换，原文件待核对').waitFor()
    await by('管理文件源').click()
    await by('历史绑定与批注').click()
    await modal.getByText('核对旧项目批注', { exact: true }).waitFor()
    await modal
      .getByText(/实验复核记录/)
      .first()
      .waitFor()
    await modal.getByRole('button', { name: '关闭' }).click()
    await page.goto(team)
    await invite('guest', true)
    await modal.getByText(/站内待接受 · GitHub · 等待 GitHub 接受/).waitFor()
    await modal.getByRole('button', { name: '关闭' }).click()
    await by('撤销').click()
    await modal.getByText(/正在核对 GitHub 邀请/).waitFor()
    assert.equal(await modal.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false)
    await modal.getByLabel('仅撤销站内邀请').check()
    await by('确认撤销邀请').click()
    await page.getByText(/站内邀请已撤销。GitHub 权限未变/).waitFor()
    assert.deepEqual(await guest.get('/me/invitations'), [])
    assert.equal(gh.permission.get('31/8113')?.access, 'pending')
    assert.equal(gh.revocations(), 1)
    hold = undefined
    release()
    await by('撤回 GitHub 访问').waitFor()
    assert.deepEqual(errors, [])
    console.log(
      'Chrome local GitHub fixture verified delayed status, retry after 503, explicit site-only cancellation, linked revocation, review, retention and archived original at 390 px.',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
