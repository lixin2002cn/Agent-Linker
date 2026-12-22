import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { fileLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
try {
  const alice = await f.login('alice', 14011)
  const bob = await f.login('bob', 14012)
  const { id } = await alice.post('/projects', { name: '编辑与提醒', prefix: 'ED' })
  const p = '/projects/' + id
  const invitation = await alice.post(p + '/invitations', { target_github_login: 'bob' })
  await bob.post('/invitations/' + invitation.token + '/accept')
  const bot = await alice.post('/me/agents', { name: 'AnswerBot', kind: 'codex' })
  const unpaired = await alice.post('/me/agents', { name: 'Unpaired', kind: 'codex' })
  for (const agent of [bot, unpaired]) await alice.post(p + '/agents', { agent_id: agent.id })
  await f.pool.query('UPDATE agents SET device_id=gen_random_uuid(),capabilities_json=$2 WHERE id=$1', [
    bot.id,
    { answers: true, reliable_receipts: true },
  ])
  const space = (await alice.get(p + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const file = { source_type: 'space', source_ref: space.source_ref, file_path: 'review.md' } as const
  await alice.post(p + '/space-files', {
    space_id: space.source_ref,
    file_path: file.file_path,
    mode: 'upload',
    audience: 'project',
    content_base64: Buffer.from('# 复核清单\n第五轮评测').toString('base64'),
  })
  const task = await alice.post(p + '/tasks', {
    title: '核对结果',
    goal: '计算准确率',
    assignee_user_id: alice.me.id,
  })
  const origin = f.context.origin
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(8000)
    await page
      .context()
      .addCookies([{ name: 'linker', value: alice.cookie.split('=')[1], url: origin, httpOnly: true }])
    await page.route('**/*', (r) =>
      new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
    )
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const reads: string[] = []
    page.on('request', (req) => {
      if (req.url().endsWith('/file-threads/read')) reads.push(req.postData() ?? '')
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const ask = button('请 1 个 Agent 回答')
    await page.goto(origin + '/#/p/' + id + '/sessions/' + task.id)
    const text = page.getByLabel('会话输入框')
    await text.fill('@Ans')
    await page.getByRole('option', { name: /AnswerBot/ }).click()
    assert(await ask.isEnabled())
    await button('引用项目任务').click()
    await page
      .locator('.chat-menu')
      .getByText(/核对结果/)
      .click()
    await button('移除引用或取消编辑').click()
    assert(await ask.isEnabled())
    await text.pressSequentially('@Unp')
    await page.getByRole('option', { name: /Unpaired/ }).click()
    assert(await button('请 2 个 Agent 回答').isDisabled())
    await page.getByText(/Unpaired.*仅可提及/).waitFor()
    await page.goto(origin + '/' + fileLink(id, file))
    const comment = page.getByLabel('文件评论')
    await comment.fill('@Ans')
    await page.getByRole('option', { name: /AnswerBot/ }).click()
    await comment.pressSequentially('复核')
    await page.reload()
    await ask.waitFor()
    assert(await ask.isEnabled())
    assert.equal(await comment.inputValue(), '@AnswerBot 复核')
    await comment.fill('@bo')
    await page.getByRole('listbox', { name: '提及候选' }).getByRole('option', { name: /@bob/ }).click()
    await comment.fill('@bob2，核对数据')
    assert.equal(await button('发送 · 仅提醒').count(), 0)
    await page.locator('.compose .primary').click()
    const saved = page.locator('.discussion-note').filter({ hasText: '@bob2，核对数据' })
    await saved.waitFor()
    const {
      rows: [row],
    } = await f.pool.query('SELECT mentions_json FROM file_comments WHERE project_id=$1', [id])
    assert.deepEqual(row.mentions_json, [])
    assert.equal((await f.pool.query('SELECT FROM answer_runs WHERE project_id=$1', [id])).rowCount, 0)
    const expand = button('全屏阅读')
    await expand.hover()
    await page.getByRole('tooltip', { name: '全屏阅读' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('tooltip').count(), 0)
    await expand.click()
    const reader = page.locator('dialog.full-reader')
    await reader.waitFor()
    const note = await bob.post(p + '/comments', {
      ...file,
      body: '@alice 遮挡期间的评论',
      mentions_json: [{ type: 'member', id: alice.me.id }],
    })
    const unread = page.locator('#comment-' + note.id + ' [data-unread]').first()
    await unread.waitFor({ state: 'attached' })
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    assert.equal(reads.length, 0)
    const received = page.waitForRequest((r) => r.url().endsWith('/file-threads/read'))
    await reader.getByRole('button', { name: '关闭阅读器' }).click()
    await received
    assert.deepEqual(errors, [])
    console.log(
      'Browser verified target binding, unpaired/mixed recipients, literal edits, draft restoration, tooltip and covered unread notes',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
