import { answerConfirmation } from './confirmation.ts'
// npm run build -w @linker/web && node --import tsx tests/web-identity.ts
import assert from 'node:assert/strict'
import { chromium, type Browser } from 'playwright-core'
import { fixture, type Session } from './harness.ts'

const f = await fixture()
let browser: Browser | undefined
try {
  const a = await f.login('alpha', 1001)
  const owner = await f.login('alpha', 1001)
  const b = await f.login('beta', 1002)
  const other = await f.login('beta', 1002)
  const origin = f.context.origin
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ locale: 'zh-CN' })
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  context.setDefaultTimeout(8000)
  const errors: string[] = []
  context.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)))
  const use = async (user: Session) =>
    context.addCookies([
      {
        name: 'linker',
        value: user.cookie.split('=')[1],
        url: origin,
        httpOnly: true,
      },
    ])
  await use(a)
  const first = await context.newPage()
  await first.goto(origin)
  const click = (name: string) => first.getByRole('button', { name, exact: true }).click()
  await click('快速记录')
  assert.deepEqual(await a.get('/projects'), [])
  await first.getByLabel('标题', { exact: true }).fill('草稿 1')
  await first.getByLabel('内容', { exact: true }).fill('项目内记录')
  await click('保存记录')
  await first.getByRole('heading', { name: '草稿 1', exact: true }).waitFor()
  const [quick] = await a.get('/projects')
  assert.equal(quick.project_type, 'personal')
  assert.equal(quick.name, '随手记')
  await first.goto(origin + '/#/p/' + quick.id + '/team/invite')
  await first.getByText('个人项目仅自己可见，无法邀请同事。').waitFor()
  assert.equal(await first.getByRole('button', { name: '邀请同事' }).count(), 0)
  await first.goto(origin)
  await first.locator('main').getByRole('button', { name: '新建项目' }).click()
  await first.locator('select[name=project_type]').selectOption('collaborative')
  await first.locator('input[name=name]').fill('多人项目')
  await first.locator('input[name=prefix]').fill('PAIR')
  await click('创建项目')
  await first.getByRole('heading', { name: '多人项目', exact: true }).waitFor()
  const p = (await a.get('/projects')).find((item: { prefix: string }) => item.prefix === 'PAIR')
  await first.goto(origin)
  await click('快速记录')
  await first.locator('select[name=project]').selectOption(p.id)
  await first.getByLabel('标题', { exact: true }).fill('草稿 2')
  await first.getByLabel('内容', { exact: true }).fill('公开记录')
  await click('保存记录')
  await first.getByRole('heading', { name: '草稿 2', exact: true }).waitFor()
  const [task] = await a.get('/projects/' + p.id + '/tasks')
  assert.equal(task.title, '草稿 2')
  assert.equal((await a.get('/projects/' + quick.id + '/tasks')).length, 1)
  const invite = await a.post('/projects/' + p.id + '/invitations', { target_github_login: 'beta' })
  await b.post('/invitations/' + invite.token + '/accept')
  const spare = await b.post('/projects', { name: '临时协作', prefix: 'SPARE' })
  const invitation = await b.post('/projects/' + spare.id + '/invitations', {
    target_github_login: 'alpha',
  })
  await a.post('/invitations/' + invitation.token + '/accept')
  await f.pool.query("UPDATE users SET display_name='同名成员'")
  await first.goto(origin + '/#/p/' + p.id + '/sessions/' + task.id)
  const input = first.getByLabel('会话输入框')
  await input.fill('@同名')
  for (const login of ['alpha', 'beta'])
    await first.getByRole('option', { name: '同名成员 · @' + login }).waitFor()
  await first.getByRole('option', { name: '同名成员 · @beta' }).click()
  await input.pressSequentially('请复核')
  await input.press('Enter')
  await first.locator('.chat-event').getByText('@beta 请复核').waitFor()
  const last = (await a.get('/projects/' + p.id + '/tasks/' + task.id)).events.at(-1)
  assert.equal(last.payload_json.mentions[0].id, b.me.id)
  await input.fill('未发送的私密草稿')
  const added = { name: 'pending.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') }
  await first.locator('.df-choose').setInputFiles(added)
  const attachment = first.locator('.df-tray').getByText(added.name, { exact: true })
  await attachment.waitFor()
  const spareLink = first.locator('.projectnav').getByText(spare.name)
  await spareLink.waitFor()
  await first.evaluate(() => sessionStorage.setItem('draft/private', '私密草稿'))
  const auth = origin + '/api/v1/auth/session'
  const sessionPath = first.url()
  for (const outage of ['unavailable', 'timeout']) {
    await first.route(
      auth,
      async (route) => {
        if (outage === 'timeout') await new Promise((resolve) => setTimeout(resolve, 6300))
        else return route.fulfill({ status: 503, json: { error: 'unavailable' } })
        return route.abort().catch(() => {})
      },
      { times: 1 },
    )
    await first.evaluate(() => window.dispatchEvent(new Event('focus')))
    const lock = first.getByRole('dialog', { name: '连接中断' })
    await lock.waitFor({ timeout: 9000 })
    assert.equal(await first.evaluate(() => sessionStorage.getItem('draft/private')), '私密草稿')
    await lock.getByRole('button', { name: '重新连接' }).click()
    await lock.waitFor({ state: 'detached' })
    assert.equal(first.url(), sessionPath)
    assert.equal(await input.inputValue(), '未发送的私密草稿')
    await attachment.waitFor()
  }
  // A valid account alone must not uncover an old project while /projects
  // is unavailable. Revoking a different membership must not reload this tab.
  const projects = origin + '/api/v1/projects'
  await first.route(projects, (route) => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
  await first.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  const outage = first.getByRole('dialog', { name: '连接中断' })
  await outage.waitFor()
  assert.equal(await input.isVisible(), false)
  const guest = '/projects/' + spare.id + '/members/' + a.me.id
  await b.post(guest + '/change', { action: 'remove', impact: (await b.get(guest + '/impact')).impact })
  await first.unroute(projects)
  await outage.getByRole('button', { name: '重新连接' }).click()
  await outage.waitFor({ state: 'detached' })
  await spareLink.waitFor({ state: 'detached' })
  await attachment.waitFor()
  assert.equal(await input.inputValue(), '未发送的私密草稿')
  // A normal (no dialog) return still wakes the reading observers, only
  // after the project list is confirmed. Hold its response across a tab switch.
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await first.route(projects, async (route) => {
    await held
    await route.continue()
  })
  const requested = first.waitForRequest(projects)
  await first.evaluate(() => {
    window.addEventListener(
      'linker-reader-closed',
      () => {
        if (!document.body.hidden) document.body.dataset.resumed = 'yes'
      },
      { once: true },
    )
    document.dispatchEvent(new Event('visibilitychange'))
  })
  try {
    await requested
    assert.equal(await first.evaluate(() => document.body.hidden), true)
    assert.equal(await input.isVisible(), false)
  } finally {
    release()
  }
  await first.locator('body[data-resumed=yes]').waitFor()
  await first.unroute(projects)
  await attachment.waitFor()
  assert.equal(await input.inputValue(), '未发送的私密草稿')
  // Receiving a new account in another tab immediately invalidates this view.
  const second = await context.newPage()
  await use(b)
  await second.goto(origin)
  await first.locator('.account-name').getByText('@beta').waitFor()
  assert.equal(await first.evaluate(() => sessionStorage.getItem('draft/private')), null)
  assert.equal(await first.locator('.chat-feed').count(), 0)
  await first.goto(origin + '/#/p/' + p.id + '/sessions/' + task.id)
  assert.equal(await input.inputValue(), '')
  assert.equal(await attachment.count(), 0)
  // A silent cookie change is also detected on activation without a storage message.
  await use(a)
  // Chrome can already have navigated by the time a second synthetic focus
  // event is injected. Use the single, real activation.
  await second.bringToFront()
  await first.bringToFront()
  await first.locator('.account-name').getByText('@alpha').waitFor()
  await second.locator('.account-name').getByText('@alpha').waitFor()
  await first.goto(origin + '/#/account')
  await click('退出当前浏览器')
  await first.getByRole('heading', { name: '登录工作区' }).waitFor()
  await second.getByRole('heading', { name: '登录工作区' }).waitFor()
  await a.get('/me', 401)
  await b.get('/me')
  await use(b)
  await first.reload()
  await first.locator('.account-name').getByText('@beta').waitFor()
  await first.goto(origin + '/#/p/' + p.id + '/sessions/' + task.id)
  await first.locator('.chat-event').getByText('@beta 请复核').waitFor()
  await input.fill('离组前未发送')
  await first.locator('.df-choose').setInputFiles(added)
  await attachment.waitFor()
  await context.setOffline(true)
  await first.waitForFunction(() => !navigator.onLine)
  const member = '/projects/' + p.id + '/members/' + b.me.id
  await owner.post(member + '/change', {
    action: 'remove',
    impact: (await owner.get(member + '/impact')).impact,
  })
  await context.setOffline(false)
  await first.getByText('此项目尚未加载或无权访问。').waitFor()
  assert.equal(await first.locator('.chat-feed').count(), 0)
  const again = await owner.post('/projects/' + p.id + '/invitations', { target_github_login: 'beta' })
  await b.post('/invitations/' + again.token + '/accept')
  await first.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await input.waitFor()
  assert.equal(await input.inputValue(), '')
  assert.equal(await attachment.count(), 0)
  await first.goto(origin + '/#/account')
  await click('退出所有设备')
  await answerConfirmation(first)
  await first.getByRole('heading', { name: '登录工作区' }).waitFor()
  await other.get('/me', 401)
  assert.deepEqual(errors, [])
  console.log(
    'Chrome: first-save project, project choice, homonyms, two-tab switch, focus, offline removal, and logout passed',
  )
} finally {
  await browser?.close()
  await f.close()
}
