import assert from 'node:assert/strict'
import { chromium, type Page } from 'playwright-core'
import { fixture, type Session } from './harness.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { checkLateReceipt } from './chat-receipt.ts'
const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const failures: string[] = []
const clients: Connector[] = []
try {
  const a = await f.login('alice', 2021),
    b = await f.login('bob', 2022)
  const { id } = await a.post('/projects', { prefix: 'CHAT', name: '语言模型讨论' })
  const p = '/projects/' + id,
    root = f.context.origin + '/#/p/' + id
  const sent = await a.post(p + '/room/messages', { body: 'past-access-marker' })
  const { token } = await a.post(p + '/invitations', { target_github_login: 'bob' })
  await b.post('/invitations/' + token + '/accept')
  const beforeAgent = await a.post(p + '/room/messages', { body: '仅早于 Agent 入群' })
  const agent = await a.post('/me/agents', { name: 'LLM Helper', kind: 'claude' })
  await a.post(p + '/agents', { agent_id: agent.id })
  const credentials = await pair(
    f.base.replace('http:', 'ws:'),
    (await a.post('/me/agents/' + agent.id + '/pair-code')).code,
  )
  const client = new Connector(new Inbox(join(f.root, 'client')), credentials, {
    kind: 'claude',
    slots: 1,
    executable: resolve('tests/fixtures/cli.mjs'),
    dirs: {},
  })
  clients.push(client)
  client.connect()
  for (let i = 0; i < 100 && !client.online; i++) await wait(50)
  assert(client.online)
  const open = async (account: Session, w: number) => {
    const page = await browser.newPage({ viewport: { width: w, height: 860 }, locale: 'zh-CN' })
    await page.context().addCookies([
      {
        name: 'linker',
        value: account.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    await page.route('**/*', (route) =>
      route
        .request()
        .url()
        .startsWith(f.context.origin + '/')
        ? route.continue()
        : route.abort(),
    )
    page.on('pageerror', (e) => failures.push(e.message))
    page.setDefaultTimeout(9500)
    await page.goto(root + '/sessions/room')
    await page.getByLabel('群聊消息').waitFor()
    return page
  }
  const one = await open(a, 1400),
    two = await open(b, 390)
  const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()
  const target = (page: Page) => page.getByRole('log', { name: '项目消息' })
  assert(!(await two.locator('body').innerText()).includes('past-access-marker'))
  await one.getByText('past-access-marker', { exact: true }).first().waitFor()
  const historical = target(one).locator('article').filter({ hasText: 'past-access-marker' })
  assert.equal(await historical.getByRole('button', { name: '回复', exact: true }).count(), 0)
  await historical.getByText(/成员范围已变化/).waitFor()
  await click(one, '添加 Agent')
  await click(one, '允许入群')
  await click(one, '添加到群')
  await one.getByText('已在群内').waitFor()
  await one.keyboard.press('Escape')
  await two.reload()
  const editor = two.getByLabel('群聊消息')
  // Both people can quote this message. The later Agent cannot see it.
  assert.equal((await b.get(p + '/room')).agents[0].reply_after, beforeAgent.seq)
  await target(two)
    .locator('[data-seq="' + beforeAgent.seq + '"]')
    .getByRole('button', { name: '回复', exact: true })
    .click()
  await editor.fill('@LLM')
  await two.getByRole('option', { name: /LLM Helper/ }).click()
  await editor.pressSequentially('history')
  await two.getByRole('alert').filter({ hasText: '所选 Agent 无权查看原消息' }).waitFor()
  assert(await two.getByRole('button', { name: '请 1 个 Agent 回答' }).isDisabled())
  await b.post(
    p + '/room/messages',
    {
      body: '@LLM Helper history',
      reply_to: beforeAgent.id,
      mentions: [{ type: 'agent', id: agent.id, start: 0, end: '@LLM Helper'.length }],
      targets: [agent.id],
    },
    undefined,
    403,
  )
  await click(two, '仅留言')
  assert.equal(await editor.inputValue(), '@LLM Helper history')
  await click(two, '发送')
  await target(two).getByText('@LLM Helper history', { exact: true }).waitFor()
  assert.equal((await b.get(p + '/room')).messages.at(-1).reply_to, beforeAgent.id)
  await editor.fill('@LLM Helper 一条普通留言')
  await click(two, '发送')
  await target(one).getByText('@LLM Helper 一条普通留言', { exact: true }).waitFor()
  assert.equal((await f.pool.query('SELECT FROM answer_runs')).rowCount, 0)
  await editor.fill('@LLM')
  await two
    .getByRole('option', { name: /LLM Helper/ })
    .first()
    .click()
  await editor.pressSequentially('evaluate')
  await click(two, '请 1 个 Agent 回答')
  await target(two).getByText('LLM Helper · @alice', { exact: true }).first().waitFor()
  assert.equal((await f.pool.query("SELECT FROM answer_runs WHERE status='completed'")).rowCount, 1)
  assert.equal((await f.pool.query('SELECT FROM tasks')).rowCount, 0)
  for (const page of [one, two]) {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (process.env.WEB_ARTIFACTS)
      await page.screenshot({
        path: join(process.env.WEB_ARTIFACTS, 'room-' + page.viewportSize()?.width + '.png'),
      })
  }
  await editor.fill('继续核对')
  await click(two, '追问')
  assert.equal(await editor.inputValue(), '继续核对 @LLM Helper ')
  await click(two, '仅留言')
  await two.reload()
  await two.getByRole('button', { name: '请 Agent 回答', exact: true }).waitFor()
  assert.equal(await editor.inputValue(), '继续核对 @LLM Helper ')
  assert.equal((await f.pool.query('SELECT FROM answer_runs')).rowCount, 1)
  await click(two, '请 Agent 回答')
  await click(two, '请 1 个 Agent 回答')
  await target(two).getByText('LLM Helper · @alice', { exact: true }).nth(1).waitFor()
  const responses = await f.pool.query(
    'SELECT id,reply_to,author_agent_id FROM chat_messages ORDER BY seq',
  )
  const [first, question, answer] = responses.rows.slice(-3)
  assert.equal(question.reply_to, first.id)
  assert.equal(answer.reply_to, question.id)
  assert.equal(answer.author_agent_id, agent.id)
  await two.goto(root + '/sessions/room/' + sent.seq)
  await two
    .getByText(/内容不存在或已撤回访问权限/)
    .first()
    .waitFor()
  assert(!(await two.locator('body').innerText()).includes('past-access-marker'))
  await one.getByRole('button', { name: '转为任务', exact: true }).last().click()
  await one.getByLabel('任务标题').fill('核对公开结果')
  await one.getByLabel('目标与验收要求').fill('只计算公开数据')
  await click(one, '创建任务')
  await one.getByLabel('任务标题').waitFor({ state: 'hidden' })
  const {
    rows: [task],
    rowCount,
  } = await f.pool.query('SELECT id,title,goal FROM tasks')
  assert.equal(rowCount, 1)
  assert.equal(task.title, '核对公开结果')
  assert.equal(task.goal, '只计算公开数据')
  const ask = async (label: string) => {
    const input = one.getByLabel(label, { exact: true })
    await input.fill('@LLM')
    await one
      .getByRole('option', { name: /LLM Helper/ })
      .first()
      .click()
    await input.pressSequentially('evaluate')
    await click(one, '请 1 个 Agent 回答')
    await one.getByText('verified response', { exact: true }).first().waitFor()
  }
  await one.goto(root + '/sessions/' + task.id)
  await ask('会话输入框')
  const space = (await a.get(p + '/files')).sources.find((s: { scope: string }) => s.scope === 'project')
  const file_path = 'run.md'
  await a.post(p + '/space-files', {
    mode: 'upload',
    space_id: space.source_ref,
    audience: 'project',
    file_path,
    content_base64: Buffer.from('LLM').toString('base64'),
  })
  await one.goto(
    root +
      '/files/' +
      new URLSearchParams({ source_type: 'space', source_ref: space.source_ref, file_path }),
  )
  await ask('文件评论')
  assert.equal((await f.pool.query('SELECT FROM tasks')).rowCount, 1)
  assert.deepEqual(
    (
      await f.pool.query("SELECT origin FROM answer_runs WHERE status='completed' ORDER BY origin")
    ).rows.map((x) => x.origin),
    ['chat', 'chat', 'file', 'task'],
  )
  const memberSpace = (await b.get(p + '/files')).sources.find(
    (s: { scope: string; writable: boolean }) => s.scope === 'member' && s.writable,
  )
  const copy = await b.post(p + '/space-files', {
    mode: 'upload',
    space_id: memberSpace.source_ref,
    audience: 'project',
    file_path,
    content_base64: Buffer.from('different').toString('base64'),
  })
  const suffix = copy.content_sha256.slice(0, 8)
  await one.goto(root + '/sessions/room')
  await click(one, '引用共享文件')
  const files = one.getByRole('dialog').locator('.room-file-label').filter({ hasText: file_path })
  await files.nth(1).waitFor()
  await files.filter({ hasText: '@bob' }).filter({ hasText: suffix }).click()
  const pending = one.locator('.room-input .room-file-label')
  assert.match(await pending.innerText(), /@bob/)
  assert((await pending.innerText()).includes(suffix))
  const compose = one.getByLabel('群聊消息', { exact: true })
  await compose.fill('引用归属验证')
  await click(one, '发送')
  await target(one)
    .getByRole('link', { name: /@bob.*run\.md/ })
    .filter({ hasText: suffix })
    .waitFor()
  const current = (await a.get(p + '/room')).messages.at(-1)
  assert.equal(current.attachments[0].file_id, copy.id)
  // Open an original outside the 60-message page, return with the same scroll position.
  await one.goto(root + '/sessions')
  for (let n = 0; n < 61; n++) await a.post(p + '/room/messages', { body: '第 ' + n + ' 个填充消息' })
  const last = await a.post(p + '/room/messages', { body: '引用一条较早的消息', reply_to: current.id })
  await one.goto(root + '/sessions/room/' + last.seq)
  const quote = target(one).getByRole('button', { name: '查看第 ' + current.seq + ' 条原消息' })
  await quote.waitFor()
  await quote.scrollIntoViewIfNeeded()
  const previousTop = await target(one).evaluate((el) => el.scrollTop)
  await quote.click()
  await target(one).locator('.room-focus').getByText('引用归属验证', { exact: true }).waitFor()
  await click(one, '返回引用处')
  await quote.waitFor()
  await one.waitForFunction(
    (y) => Math.abs(document.querySelector('.room-scroll')!.scrollTop - y) < 2,
    previousTop,
  )
  await target(one)
    .locator('[data-seq="' + last.seq + '"]')
    .getByRole('button', { name: '回复', exact: true })
    .click()
  await compose.fill('成员变更前起草的回复')
  await one.locator('.room-input .df-choose').setInputFiles({
    name: '旧材料.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('private'),
  })
  for (let n = 0; n < 5; n++) {
    const member = await f.login('reader-' + n, 2044 + n)
    const invite = await a.post(p + '/invitations', { target_github_login: member.me.github_login })
    await member.post('/invitations/' + invite.token + '/accept')
  }
  await one.getByRole('button', { name: '改为新消息' }).waitFor()
  assert(
    await one.locator('.room-input').getByRole('button', { name: '发送', exact: true }).isDisabled(),
  )
  await click(one, '改为新消息')
  assert.equal(await compose.inputValue(), '成员变更前起草的回复')
  assert.equal(await one.locator('.df-pending').count(), 0)
  await one.setViewportSize({ width: 390, height: 630 })
  await compose.fill('@')
  const choices = one.getByRole('listbox', { name: '群聊提及' })
  await choices.getByRole('option').nth(7).waitFor()
  await compose.press('ArrowUp')
  await one.waitForFunction(() => {
    const list = document.querySelector('.room-options')!
    const active = list.querySelector('[aria-selected=true]')!.getBoundingClientRect()
    const frame = list.getBoundingClientRect()
    return list.scrollTop > 0 && active.top >= frame.top - 1 && active.bottom <= frame.bottom + 1
  })
  await compose.press('Escape')
  await choices.waitFor({ state: 'hidden' })
  await one.setViewportSize({ width: 1400, height: 860 })
  await checkLateReceipt(one, root, 'room')
  // Filter by actual, visible speaker IDs, including when names collide.
  const late = await f.login('late-reader', 2023)
  const lateInvite = await a.post(p + '/invitations', { target_github_login: late.me.github_login })
  await late.post('/invitations/' + lateInvite.token + '/accept')
  await a.post(p + '/room/messages', { body: '可见的新消息' })
  const speakers = async (viewer: Session) => {
    const [room] = await viewer.get('/me/rooms')
    return room.authors.flatMap((author: { agent_ids: string[] }) => author.agent_ids)
  }
  assert.deepEqual(await speakers(b), [agent.id])
  assert.deepEqual(await speakers(late), [])
  const namesake = await a.post('/me/agents', { name: 'LLM Helper', kind: 'codex' })
  // The second agent was registered through a different client and has no
  // project membership, so it cannot produce a project refresh event.
  await one.goto(f.context.origin + '/#/')
  await one.reload()
  await one.locator('.home-device a[href="#/sessions/' + namesake.id + '"]').waitFor()
  await one.locator('.home-device a[href="#/sessions/' + agent.id + '"]').click()
  const group = one.locator('.thread-index a[href="#/p/' + id + '/sessions/room"]')
  await group.waitFor()
  await one.getByLabel('筛选 Agent').selectOption(namesake.id)
  await group.waitFor({ state: 'hidden' })
  await one.getByLabel('筛选 Agent').selectOption(agent.id)
  await group.waitFor()
  // A cancellation arriving while a new task is open must not erase a
  // selected dependency, even when the picker has been collapsed.
  const upstream = await a.post(p + '/tasks', {
    title: '准备取消',
    goal: '检查失效依赖',
    dispatch: false,
  })
  await one.goto(root + '/tasks/new')
  const dialog = one.getByRole('dialog', { name: '新建任务' })
  await dialog.getByLabel('任务标题').fill('保留有效依赖')
  await dialog.getByLabel('任务说明与授权输入').fill('必须等待上游')
  const picker = dialog.getByText('串行依赖（可选）', { exact: true })
  await picker.click()
  await dialog.locator('input[name=upstream][value="' + task.id + '"]').check()
  await dialog.locator('input[name=upstream][value="' + upstream.id + '"]').check()
  await picker.click()
  await a.post(p + '/tasks/' + upstream.id + '/cancel', {}, upstream.version)
  await dialog.getByRole('alert').filter({ hasText: '准备取消' }).waitFor()
  const submit = dialog.getByRole('button', { name: '创建任务' })
  assert(await submit.isDisabled())
  await dialog.getByRole('button', { name: '移除依赖' }).click()
  assert.equal(await dialog.getByLabel('任务标题').inputValue(), '保留有效依赖')
  await dialog.getByLabel('创建后立即派发').uncheck()
  await submit.click()
  await dialog.waitFor({ state: 'hidden' })
  const retained = await f.pool.query(
    'SELECT upstream_task_id FROM task_dependencies d JOIN tasks t ON d.downstream_task_id=t.id WHERE t.title=$1',
    ['保留有效依赖'],
  )
  assert.deepEqual(retained.rows, [{ upstream_task_id: task.id }])
  assert.deepEqual(failures, [])
  console.log(
    'Group membership cutoff, plain mention, explicit dispatch, signed reply, phone and desktop passed',
  )
} finally {
  for (const c of clients) {
    c.disconnect()
    for (const r of c.inbox.status()) await c.adapter.interrupt(String(r.attempt_id))
    c.inbox.close()
  }
  await browser.close()
  await f.close()
}
