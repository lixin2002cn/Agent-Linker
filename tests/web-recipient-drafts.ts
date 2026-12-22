import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { fixture } from './harness.ts'
import { fileLink } from '../apps/web/src/file-links.ts'

const f = await fixture()
try {
  const user = await f.login('anna', 17001)
  const { id } = await user.post('/projects', { name: '接收设备', prefix: 'REC' })
  const project = '/projects/' + id
  const base = f.context.origin + '/#/p/' + id
  const pair = async (agent: string) => {
    await f.pool.query(
      'UPDATE agents SET device_id=gen_random_uuid(), capabilities_json=$2 WHERE id=$1',
      [agent, { answers: true, reliable_receipts: true, discussion_files: true }],
    )
  }
  const room = async (agent: string, action: string) => {
    const { agents } = await user.get(project + '/room')
    const { revision } = agents.find((a: { id: string }) => a.id === agent)
    await user.post(project + '/room/agents/' + agent, { action, revision })
  }
  const create = async (name: string) => {
    const agent = await user.post('/me/agents', { name, kind: 'codex' })
    await user.post(project + '/agents', { agent_id: agent.id })
    await pair(agent.id)
    await room(agent.id, 'allow')
    await room(agent.id, 'add')
    return agent.id
  }
  const bot = await create('Calc')
  await create('Calc.v2')
  const { sources } = await user.get(project + '/files')
  const space = sources.find((s: { scope: string }) => s.scope === 'project')
  const file = { source_type: 'space', source_ref: space.source_ref, file_path: 'note.md' } as const
  await user.post(project + '/space-files', {
    space_id: space.source_ref,
    file_path: file.file_path,
    mode: 'upload',
    audience: 'project',
    content_base64: Buffer.from('sample').toString('base64'),
  })
  const task = await user.post(project + '/tasks', {
    title: '核对',
    goal: '检查样本',
    assignee_user_id: user.me.id,
  })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(8000)
    const origin = f.context.origin
    await page
      .context()
      .addCookies([{ name: 'linker', value: user.cookie.split('=')[1], url: origin, httpOnly: true }])
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const editors = [
      { label: '群聊消息', url: base + '/sessions/room', endpoint: '/room/messages' },
      { label: '文件评论', url: origin + '/' + fileLink(id, file), endpoint: '/comments' },
      {
        label: '会话输入框',
        url: base + '/sessions/' + task.id,
        endpoint: '/tasks/' + task.id + '/session/messages',
      },
    ]
    const writes: string[] = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && editors.some(({ endpoint }) => req.url().endsWith(endpoint)))
        writes.push(req.url())
    })
    const ask = page.getByRole('button', { name: '请 1 个 Agent 回答', exact: true })
    const changed = page.getByRole('alert').filter({ hasText: '无法确认原接收设备或授权' })
    const first = page.getByRole('option', { name: /Calc\s*·?\s*@anna/ }).first()

    // Hold three drafts in one tab, including the task composer's in-memory cache.
    for (const { label, url } of editors) {
      await page.goto(url)
      const input = page.getByLabel(label, { exact: true })
      await input.fill('@Cal')
      await first.waitFor()
      await input.dispatchEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 229,
        isComposing: true,
      })
      assert.equal(await input.inputValue(), '@Cal')
      await input.press('Escape')
      await first.waitFor({ state: 'hidden' })
      await input.clear()
      await input.fill('@Cal')
      await first.waitFor()
      await input.press('Enter')
      await ask.waitFor()
      await input.press('Shift+Enter')
      assert((await input.inputValue()).includes('\n'))
      assert.deepEqual(writes, [])
      await input.clear()
      await input.fill('@Cal')
      await first.click()
      await input.pressSequentially('原问题')
      assert(await ask.isEnabled())
    }
    await room(bot, 'revoke')
    await pair(bot)
    await room(bot, 'allow')
    await room(bot, 'add')
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await changed.waitFor()
    for (const { label, url } of editors) {
      await page.goto(url)
      await changed.waitFor()
      assert(await ask.isDisabled())
      const input = page.getByLabel(label, { exact: true })
      assert.equal(await input.inputValue(), '@Calc 原问题')
      await input.press('Enter')
    }
    assert.deepEqual(writes, [])

    // Re-select explicitly, then imitate an older client that stored ranges but no pairing.
    for (const { label, url } of editors) {
      await page.goto(url)
      const input = page.getByLabel(label, { exact: true })
      await input.clear()
      await input.fill('@Cal')
      await first.click()
      await input.pressSequentially('旧稿')
      assert(await ask.isEnabled())
    }
    const removed = await page.evaluate(() => {
      let count = 0
      for (const key of Object.keys(sessionStorage).filter((k) => k.startsWith('draft/'))) {
        const entry = JSON.parse(sessionStorage.getItem(key)!)
        const draft = entry.draft ?? entry
        for (const tag of draft.picks ?? draft.mentions ?? []) {
          if (tag.binding) count++
          delete tag.binding
        }
        sessionStorage.setItem(key, JSON.stringify(entry))
      }
      return count
    })
    assert.equal(removed, 3)
    await page.reload()
    for (const { label, url, endpoint } of editors) {
      await page.goto(url)
      const input = page.getByLabel(label, { exact: true })
      await changed.waitFor()
      assert.equal(await input.inputValue(), '@Calc 旧稿')
      assert(await ask.isDisabled())
      await input.clear()
      await input.fill('@Cal')
      await first.click()
      await input.press('Backspace')
      await input.pressSequentially('.v2 核对')
      assert.equal(await input.inputValue(), '@Calc.v2 核对')
      assert.equal(await ask.count(), 0)

      await input.clear()
      await input.fill('@Cal')
      await first.click()
      await input.pressSequentially('问题 @Cal')
      await first.click()
      assert(await ask.isEnabled())
      const start = (await input.inputValue()).lastIndexOf('@')
      await input.evaluate(
        (el: HTMLTextAreaElement, offset) => el.setSelectionRange(offset, el.value.length),
        start,
      )
      await input.press('Backspace')
      assert.equal(await input.inputValue(), '@Calc 问题 ')
      assert(await ask.isEnabled())
      await input.press('Enter')
      await input.pressSequentially('@Cal')
      await first.click()
      const sent = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith(endpoint),
      )
      await ask.click()
      const response = await sent
      assert(response.ok(), await response.text())
      const payload = response.request().postDataJSON()
      assert.deepEqual(payload.targets ?? payload.ask.map((item: { id: string }) => item.id), [bot])
      assert.equal(payload.model_bindings.length, 1)
      assert.equal(payload.model_bindings[0].id, bot)
      if (payload.targets) assert.equal(payload.mentions.length, 2)
    }
    assert.equal(writes.length, 3)
    const runs = await f.pool.query(
      'SELECT origin,agent_id FROM answer_runs WHERE project_id=$1 ORDER BY origin',
      [id],
    )
    assert.deepEqual(
      runs.rows,
      ['chat', 'file', 'task'].map((origin) => ({ origin, agent_id: bot })),
    )
    assert.deepEqual(errors, [])
    console.log(
      'Verified cached, re-paired and legacy drafts, repeated selections and prefix collisions',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
