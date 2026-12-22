import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { grantChange } from './grants.ts'

const f = await fixture()
try {
  const user = await f.login('settings', 491)
  const { id } = await user.post('/projects', { name: '研究目录', prefix: 'TEST' })
  const p = '/projects/' + id
  const a = await user.post('/me/agents', { name: '文档', kind: 'codex' })
  const b = await user.post('/me/agents', { name: '文档', kind: 'claude' })
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
  try {
    const origin = f.base.replace('127.0.0.1', 'localhost')
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await page.context().addCookies([{ name: 'linker', value: user.cookie.split('=')[1], url: origin }])
    await page.route('**/*', (route) =>
      route
        .request()
        .url()
        .startsWith(origin + '/')
        ? route.continue()
        : route.abort(),
    )
    page.setDefaultTimeout(6000)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto(origin + '/#/p/' + id + '/agents')
    await button('加入我的 Agent').click()
    const choose = page.locator('dialog select')
    const work = page.getByLabel('工作目录别名（私有）')
    const key = page.getByLabel('本机目录键')
    const shared = page.getByLabel('共享别名')
    await choose.selectOption(a.id)
    await work.fill('privateA')
    await button('添加目录').click()
    await key.fill('one')
    await shared.fill('papers')
    await page.getByLabel('允许下载', { exact: true }).check()
    await choose.selectOption(b.id)
    await work.waitFor()
    assert.equal(await work.inputValue(), '')
    assert.equal(await key.count(), 0)
    assert.match(await page.locator('.grant-summary').innerText(), /无共享目录/)
    await choose.selectOption(a.id)
    assert.equal(await work.inputValue(), 'privateA')
    assert.equal(await key.inputValue(), 'one')
    assert(await page.getByLabel('允许下载', { exact: true }).isChecked())
    const info = await page.locator('.grant-summary').innerText()
    assert(info.includes('papers') && info.includes(a.id.slice(0, 6)))
    await button('检测目录').click()
    await page.getByText(/支持目录检测/).waitFor()
    assert(await page.locator('dialog').evaluate((d) => d.scrollWidth <= d.clientWidth + 1))
    await button('加入项目').click()
    await button('服务器范围').click()
    await button('声明服务器目录').click()
    await button('只读检测').click()
    await page.getByText('本次只读检测 · 未验证').waitFor()
    assert(await page.locator('dialog').evaluate((d)=>d.scrollWidth<=d.clientWidth+1))
    await button('完成').click()
    await page.getByText(/服务器目录 · papers · 仅预览 · 未验证/).waitFor()
    await button('目录设置').click()
    await key.fill('changed')
    await grantChange(user, p, { agent_id: a.id }, true)
    await button('更新授权').click()
    await page.getByText('授权或任务已变化，草稿已保留').waitFor()
    assert.equal(await key.inputValue(), 'changed')
    assert.deepEqual(await user.get(p + '/agents'), [])
    await button('核对后保留草稿').click()
    await button('重新授权').click()
    await button('撤回授权').click()
    await button('查看撤回影响').click()
    await button('确认撤回').click()
    await page.getByText('还没有 Agent 加入').waitFor()
    assert.deepEqual(await user.get(p + '/agents'), [])
    console.log('Passed: isolated drafts, stale edit, explicit reauthorization and withdrawal at 390 px')
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
