import { chromium } from 'playwright-core'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fixture } from './harness.ts'
import { fileLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 920 } })
const failure: string[] = []
try {
  const owner = await f.login('storage-lead', 73301)
  const project = await owner.post('/projects', { name: '科研数据管理', prefix: 'REFS' })
  const root = '/projects/' + project.id
  const origin = f.context.origin
  const base = origin + '/#/p/' + project.id
  const { membership_id } = await owner.get(root)
  const agent = await owner.post('/me/agents', { name: '资料复核', kind: 'codex' })
  await owner.post(root + '/agents', { agent_id: agent.id })
  await f.pool.query(
    `UPDATE agents SET device_id=gen_random_uuid(),capabilities_json='{"answers":true,"reliable_receipts":true}' WHERE id=$1`,
    [agent.id],
  )
  const task = await owner.post(root + '/tasks', { title: '版本检查', goal: '检查数据', dispatch: true })
  const directory = join(f.root, 'data')
  mkdirSync(join(directory, '实验集'), { recursive: true })
  const other = join(f.root, 'archive')
  mkdirSync(join(other, '实验集'), { recursive: true })
  f.fileSources[project.id] = { git: {}, github: [], server: { 复核: other, 资料: directory } }
  await owner.request('PATCH', root, { server_dirs_json: ['复核', '资料'] })
  const name = 'weights.bin',
    buffer = Buffer.alloc(5 * 1024 * 1024 + 123, 0x51)
  const file = { name, buffer, mimeType: 'application/octet-stream' }
  const sha = createHash('sha256').update(buffer).digest('hex')
  const path = join(directory, '实验集', name)
  writeFileSync(path, buffer)
  writeFileSync(join(other, '实验集', name), 'same path, different file')
  writeFileSync(join(directory, 'report.md'), '# 实验记录')
  const requests: string[] = []
  page.setDefaultTimeout(6500)
  page.on('pageerror', (e) => failure.push(e.message))
  page.on('request', (r) => requests.push(new URL(r.url()).pathname))
  page.on('response', (r) => {
    if (r.status() === 409 && r.url().includes('/attachments/references/')) return
    if (r.status() === 413 && r.url().endsWith('/attachment-uploads')) return
    if (r.status() >= 400) failure.push(r.url() + ' ' + r.status())
  })
  await page
    .context()
    .addCookies([{ url: origin, name: 'linker', value: owner.cookie.split('=')[1], httpOnly: true }])
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const picker = page.getByRole('dialog', { name: '引用授权目录文件' })
  const open = button('核验并打开原文件')
  const reference = button('引用授权目录文件')
  const source = picker.getByLabel('项目授权目录')
  async function choose() {
    assert.equal(await source.inputValue(), '')
    await source.selectOption('server_dir:资料')
    await picker.getByRole('button', { name: '实验集' }).click()
    await picker.getByRole('button', { name }).click()
    await picker.getByText('SHA-256 ' + sha).waitFor()
    assert(await picker.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await button('添加版本引用').click()
    await picker.waitFor({ state: 'hidden' })
    await page
      .locator('.df-pending')
      .getByText('实验集/' + name)
      .waitFor()
    await page
      .locator('.df-pending small')
      .filter({ hasText: '服务器 · 资料' })
      .filter({ hasText: sha.slice(0, 10) })
      .waitFor()
  }
  await page.goto(base + '/sessions/room')
  const room = page.getByLabel('群聊消息')
  await room.fill('保留已有文字')
  await page.locator('input.df-choose').setInputFiles(file)
  await page.getByText(/超过 4 MiB，未上传/).waitFor()
  await button('从授权目录引用').click()
  await choose()
  assert.equal(await room.inputValue(), '保留已有文字')
  await button('发送').click()
  await open.waitFor()
  await page.reload()
  await open.waitFor()
  assert.equal(requests.filter((p) => p.endsWith('/files/reference')).length, 1)
  assert.equal(await page.locator('.reference-details small').count(), 0)
  await button('核验来源').click()
  await page
    .locator('.reference-details small')
    .filter({ hasText: '服务器 · 资料' })
    .filter({ hasText: sha.slice(0, 10) })
    .waitFor()
  assert(!(await page.locator('.reference-details').innerText()).includes(directory))
  await open.click()
  await page.waitForURL('**/*content_sha256=' + sha)
  await page
    .locator('.leaf[data-tip="实验集/' + name + '"]')
    .first()
    .waitFor()
  await page.goto(base + '/sessions')
  await page.locator('.new-private').click()
  await page.getByLabel('私人消息').fill('核对这次记录')
  await reference.click()
  await choose()
  await button('发送').click()
  await open.waitFor()
  await page.goto(
    origin +
      '/' +
      fileLink(project.id, { source_type: 'server_dir', source_ref: '资料', file_path: 'report.md' }),
  )
  await page.getByLabel('文件评论').fill('核对版本')
  await reference.click()
  await choose()
  await button('发送').click()
  await open.waitFor()
  await page.goto(base + '/sessions/' + task.id)
  await page.getByLabel('会话输入框').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await reference.click()
  await choose()
  await button('发送').click()
  await open.waitFor()
  await page.setViewportSize({ width: 1440, height: 920 })
  await page.goto(base + '/tasks/' + task.id)
  await page.locator('input[name=files]').setInputFiles(file)
  await button('在任务留言引用').click()
  await choose()
  await button('发送留言').click()
  await open.nth(1).waitFor()
  assert.equal(
    requests.filter((p) => p.endsWith('/attachment-uploads') || p.endsWith('/download')).length,
    0,
  )
  writeFileSync(path, 'changed')
  await open.nth(1).click()
  await page.getByText(/原文已更新/).waitFor()
  assert(!page.url().includes('/files/'))
  assert.equal((await owner.get(root + '/my-workspace')).capacity.used, 0)
  await page.goto(base + '/files')
  await button('上传文件').click()
  await page.getByLabel('选择文件').setInputFiles(file)
  await button('从授权目录打开原件').click()
  await source.selectOption('server_dir:资料')
  await picker.getByRole('button', { name: '实验集' }).click()
  await picker.getByRole('button', { name }).click()
  await button('在文件工作区打开此版本').click()
  await page.waitForURL('**/*content_sha256=' + createHash('sha256').update('changed').digest('hex'))
  await page
    .locator('.leaf[data-tip="实验集/' + name + '"]')
    .first()
    .waitFor()
  await f.pool.query(
    `INSERT INTO discussion_files(project_id,created_by,name,size,content_sha256,bytes,expires_at)
     VALUES($1,$2,'hidden-draft.txt',3,encode(sha256('abc'::bytea),'hex'),'abc',clock_timestamp()-interval '2 hours')`,
    [project.id, membership_id],
  )
  await page.goto(base + '/settings')
  await button('查看用量与限制').click()
  await page.getByText('已过期暂存 · 1 件').waitFor()
  await page.getByText('群聊附件', { exact: true }).waitFor()
  assert.equal(await page.getByText('hidden-draft.txt').count(), 0)
  await button('清理过期暂存').click()
  await button('确认清理过期暂存').click()
  await page.getByText('已过期暂存 · 0 件').waitFor()
  await page.getByText(/已清理 1 件过期暂存，共 3 字节/).waitFor()
  await button('关闭').click()
  // Exhaust the item limit with independent, active server-side reservations.
  await f.pool.query(
    `INSERT INTO discussion_files(project_id,created_by,name,size,content_sha256,bytes)
     SELECT $1,$2,'pending.txt',3,encode(sha256('abc'::bytea),'hex'),'abc' FROM generate_series(1,4096)`,
    [project.id, membership_id],
  )
  writeFileSync(path, buffer)
  await page.goto(base + '/sessions/room')
  await room.fill('已达到项目附件数量上限')
  await page
    .locator('input.df-choose')
    .setInputFiles({ name: 'small.txt', mimeType: 'text/plain', buffer: Buffer.from('test') })
  await button('发送').click()
  await button('移除并改用目录引用').click()
  await choose()
  await button('发送').click()
  await open.nth(1).waitFor()
  assert.equal((await owner.get(root + '/my-workspace')).capacity.items, 4096)
  assert.deepEqual(failure, [])
  console.log(
    'Chrome passed: oversized fallback, exact group/private/comment/task references, mobile picker, changed version, zero uploads, storage and confirmed cleanup',
  )
} catch (e) {
  console.error(page.url(), (await page.locator('body').innerText()).slice(-1200), failure)
  throw e
} finally {
  await browser.close()
  await f.close()
}
