import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { materialDevice } from './task-material-device.ts'
import { workbook } from './office-fixture.ts'
import { fileLink } from '../apps/web/src/file-links.ts'
import { hash } from '../apps/server/src/db.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
let cli: Awaited<ReturnType<typeof materialDevice>> | undefined
try {
  const owner = await f.login('coordinator', 87442)
  const { id } = await owner.post('/projects', { prefix: 'GRANT', name: '任务材料' })
  const p = '/projects/' + id
  cli = await materialDevice(f, owner, p)
  const root = f.context.origin + '/#/p/' + id
  const upload = async (name: string, data: string) =>
    (await owner.post(p + '/attachment-uploads', { name, base64: Buffer.from(data).toString('base64') }))
      .id
  const msg = await owner.post(p + '/room/messages', {
    body: 'HIDDEN-BODY',
    upload_ids: [await upload('一.txt', 'FIRST-ITEM'), await upload('二.txt', 'SECOND-ITEM')],
  })
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' })
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.setDefaultTimeout(12000)
  await page
    .context()
    .addCookies([
      {
        name: 'linker',
        value: owner.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
  await page.route('**/*', (r) =>
    r
      .request()
      .url()
      .startsWith(f.context.origin + '/')
      ? r.continue()
      : r.abort(),
  )
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const choices = page.getByRole('region', { name: '任务模型材料' })
  const checks = choices.getByRole('checkbox')
  const choose = async (v: string) => page.locator('select[name=executor]').selectOption(v)
  const agent = 'agent/' + cli.id
  await page.goto(root + '/sessions/room')
  await button('转为任务').click()
  await page.getByLabel('任务标题').fill('只读材料测试')
  await page.getByLabel('目标与验收要求').fill('复核文字')
  await checks.first().waitFor()
  assert.equal(await checks.count(), 2)
  assert(await checks.first().isDisabled())
  await choose(agent)
  assert.equal(await checks.first().isChecked(), false)
  await checks.first().check()
  await choose('user/' + owner.me.id)
  await choose(agent)
  assert.equal(await checks.first().isChecked(), false)
  await checks.last().check()
  await choices.getByText('模型材料 · 已选 1 件').waitFor()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await button('创建任务').click()
  await page.getByLabel('任务标题').waitFor({ state: 'hidden' })
  const [row] = await owner.get(p + '/tasks')
  await page.goto(root + '/tasks/' + row.id)
  const back = page.getByRole('link', { name: /返回群聊原消息/ })
  await back.waitFor()
  assert((await back.getAttribute('href'))?.endsWith('/sessions/room/' + msg.seq))
  await button('撤销材料授权').click()
  await page.getByText('为下次派发选择材料').click()
  assert(!(await checks.last().isChecked()))
  await checks.last().check()
  await button('确认材料授权').click()
  await button('撤销材料授权').waitFor()
  await button('派发任务').click()
  await page.getByText('核对完成', { exact: true }).first().waitFor()
  assert.match(cli.inspect().input, /SECOND-ITEM/)
  assert.doesNotMatch(cli.inspect().input, /FIRST-ITEM|HIDDEN-BODY/)
  await back.click()
  await page.getByLabel('群聊消息').waitFor()
  const space = (await owner.get(p + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const bytes = workbook(true),
    file_path = '隐藏内容.xlsx'
  await owner.post(p + '/space-files', {
    space_id: space.source_ref,
    file_path,
    audience: 'project',
    mode: 'upload',
    content_base64: bytes.toString('base64'),
  })
  const ref = {
    source_type: 'space' as const,
    source_ref: space.source_ref,
    binding_id: space.binding_id,
    file_path,
    content_sha256: hash(bytes),
  }
  const note = await owner.post(p + '/comments', {
    ...ref,
    body: 'UNSENT-COMMENT',
    anchor_json: { type: 'xlsx', sheet: '复核', page: 2, cell: 'AA51' },
  })
  await page.setViewportSize({ width: 1350, height: 960 })
  await page.goto(f.context.origin + '/' + fileLink(id, ref, note.id))
  await button('转为任务').click()
  await choose(agent)
  const cell = choices.getByRole('checkbox', { name: /仅 复核 · AA51/ })
  await cell.check()
  await checks.last().check()
  assert(!(await cell.isChecked()))
  await cell.check()
  assert(!(await checks.last().isChecked()))
  await page.getByLabel('创建后立即派发').check()
  await button('确认转为任务').click()
  await button('确认转为任务').waitFor({ state: 'hidden' })
  await page.getByText('核对完成', { exact: false }).first().waitFor()
  assert.match(cli.inspect().input, /AA51/)
  assert.doesNotMatch(cli.inspect().input, /内部|9999|46\+46|隐藏内容|UNSENT-COMMENT/)
  const result = await owner.get(p + '/tasks')
  const second = result.find((t: { id: string }) => t.id !== row.id)
  await page.goto(root + '/tasks/' + second.id)
  const link = page.getByRole('link', { name: /返回文件讨论/ })
  await link.waitFor()
  assert.equal(await link.getAttribute('href'), fileLink(id, ref, note.id))
  assert.deepEqual(errors, [])
  console.log('Task materials · mobile room, fresh consent, CLI, desktop cell and source return OK')
} finally {
  await cli?.stop()
  await browser.close()
  await f.close()
}
