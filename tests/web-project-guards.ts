import assert from 'node:assert/strict'
import { chromium, type Page } from 'playwright-core'
import { fixture, type Session } from './harness.ts'
import { switchProjectSection } from './project-navigation.ts'

const f = await fixture()
try {
  const owner = await f.login('organizer', 26511)
  const guest = await f.login('guest', 26512)
  const shared = await owner.post('/projects', { prefix: 'PAIR', name: '共同验收' })
  const personal = await owner.post('/projects', {
    prefix: 'OWN',
    name: '个人项目',
    project_type: 'personal',
  })
  const api = '/projects/' + shared.id
  const createInvite = () => owner.post(api + '/invitations', { target_github_login: 'guest' })
  const initial = await createInvite()
  const origin = f.context.origin
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const errors: string[] = []
    const open = async (user: Session) => {
      const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
      page.setDefaultTimeout(8000)
      page.on('pageerror', (e) => errors.push(e.message))
      await page
        .context()
        .addCookies([{ name: 'linker', value: user.cookie.split('=')[1], url: origin, httpOnly: true }])
      await page.route('**/*', (r) =>
        new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
      )
      return page
    }
    const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
    const visitor = await open(guest)
    await visitor.goto(initial.url)
    const offer = visitor.locator('.invite')
    await offer.getByRole('heading', { name: '共同验收 · PAIR' }).waitFor()
    await owner.post('/invitations/' + initial.id + '/revoke')
    // The session check has completed but the invitation itself is still unverified.
    const previewURL = origin + '/api/v1/invitations/' + initial.token
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // Reconnecting the event stream may trigger a second refresh in the same turn.
    await visitor.route(previewURL, async (r) => {
      await gate
      await r.continue()
    })
    const pending = visitor.waitForRequest(previewURL)
    const response = visitor.waitForResponse(previewURL)
    await visitor.context().setOffline(true)
    await visitor.waitForFunction(() => !navigator.onLine)
    await visitor.context().setOffline(false)
    await pending
    try {
      await offer.getByText('正在核验邀请…').waitFor()
      assert.doesNotMatch(await offer.innerText(), /PAIR|organizer|接受邀请|拒绝邀请/)
    } finally {
      release()
    }
    assert.equal((await response).status(), 404)
    await offer.getByRole('alert').filter({ hasText: '邀请已失效' }).waitFor()
    assert.doesNotMatch(await offer.innerText(), /PAIR|organizer|接受邀请|拒绝邀请/)
    assert.deepEqual(await guest.get('/projects'), [])
    const replacement = await createInvite()
    await visitor.goto(replacement.url)
    await button(visitor, '接受邀请').click()
    await visitor.getByRole('heading', { name: shared.name, exact: true }).waitFor()

    const page = await open(owner)
    const base = origin + '/#/p/'
    const emptyLinks = async (tab: Page, allowed: boolean) => {
      await tab.locator('main').getByText('加入我的 Agent', { exact: true }).waitFor()
      assert.equal(
        await tab.locator('main').getByRole('link', { name: '邀请同事' }).count(),
        Number(allowed),
      )
    }
    await emptyLinks(visitor, false)
    await page.goto(base + personal.id)
    await emptyLinks(page, false)
    await switchProjectSection(page, '协作画布')
    await page.getByText('从第一项任务开始协作').waitFor()
    await emptyLinks(page, false)
    await page.goto(base + shared.id)
    await page.getByRole('heading', { name: shared.name, exact: true }).waitFor()
    await emptyLinks(page, true)
    const tasks = api + '/tasks'
    const task = (title: string) =>
      owner.post(tasks, {
        title,
        goal: '核对任务依赖',
        dispatch: false,
        assignee_user_id: owner.me.id,
      })
    const receiver = await task('原接收任务')
    const source = await task('上游')
    const other = await task('新接收任务')
    await switchProjectSection(page, '协作画布')
    await page.getByLabel('画布任务').selectOption(receiver.id)
    await button(page, '建立依赖').click()
    const dialog = page.getByRole('dialog', { name: '建立依赖' })
    const consumer = dialog.locator('[name=target]')
    const upstream = dialog.locator('[name=source]')
    const relation = dialog.locator('[name=dep_type]')
    const submit = button(page, '确认建立')
    const writes: string[] = []
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/dependencies')) writes.push(r.url())
    })
    await upstream.selectOption(source.id)
    await submit.and(page.locator(':enabled')).waitFor()
    await owner.post(tasks + '/' + receiver.id + '/cancel', {}, receiver.version)
    await dialog.getByRole('alert').filter({ hasText: '原接收任务已不可用' }).waitFor()
    assert.equal(await consumer.inputValue(), receiver.id)
    assert.match(await consumer.locator('option:checked').innerText(), /请重新选择/)
    assert(await submit.isDisabled())
    await consumer.selectOption(other.id)
    assert.equal(await upstream.inputValue(), '')
    await upstream.selectOption(source.id)
    await submit.and(page.locator(':enabled')).waitFor()
    assert.equal(await relation.inputValue(), 'serial')
    await owner.post(tasks + '/' + other.id + '/dispatch', {}, other.version)
    await dialog.getByRole('alert').filter({ hasText: '请重新选择依赖类型' }).waitFor()
    assert(await submit.isDisabled())
    assert.deepEqual(writes, [])
    await relation.selectOption('parallel')
    await submit.click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(writes, [origin + '/api/v1' + tasks + '/' + other.id + '/dependencies'])
    const linked = await owner.get(tasks + '/' + other.id)
    assert.equal(linked.dependencies.length, 1)
    assert.equal(linked.dependencies[0].upstream_task_id, source.id)
    assert.equal(linked.dependencies[0].dep_type, 'parallel')

    // Removing a member while they write a quick note must not silently
    // redirect their next submit to a personal project.
    await visitor.goto(origin + '/#/')
    await button(visitor, '快速记录').click()
    const note = visitor.getByRole('dialog', { name: '快速记录' })
    const destination = note.locator('select[name=project]')
    await destination.selectOption(shared.id)
    await note.getByLabel('标题', { exact: true }).fill('扼要记录')
    const body = note.getByLabel('内容', { exact: true })
    await body.fill('尚未保存的内容')
    const member = api + '/members/' + guest.me.id
    await owner.post(member + '/change', {
      action: 'remove',
      impact: (await owner.get(member + '/impact')).impact,
    })
    await visitor.evaluate(() => window.dispatchEvent(new Event('online')))
    await destination.locator(`option[value="${shared.id}"]`).waitFor({ state: 'detached' })
    await note.getByRole('alert').filter({ hasText: '请重新选择保存位置' }).waitFor()
    assert(await button(visitor, '保存记录').isDisabled())
    assert.equal(await body.inputValue(), '尚未保存的内容')
    assert.deepEqual(await guest.get('/projects'), [])
    await destination.selectOption('')
    assert(await button(visitor, '保存记录').isEnabled())
    await button(visitor, '保存记录').click()
    await visitor.getByRole('heading', { name: '扼要记录', exact: true }).waitFor()
    assert.deepEqual(
      (await guest.get('/projects')).map((p: { project_type: string }) => p.project_type),
      ['personal'],
    )
    assert.deepEqual(errors, [])
    console.log(
      'Chrome verified invitation revalidation, empty project actions, quick notes, stale targets and dependency types',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
