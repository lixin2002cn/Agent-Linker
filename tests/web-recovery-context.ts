import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { unlinkSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { fixture } from './harness.ts'

const f = await fixture()
const inbox = new Inbox(join(f.root, 'device'))
let active: Connector | undefined
try {
  const a = await f.login('reviewer', 8132)
  const { id } = await a.post('/projects', { prefix: 'RUI', name: '临时上下文' })
  const p = '/projects/' + id
  const agent = await a.post('/me/agents', { name: '测试', kind: 'claude' })
  await a.post(p + '/agents', { agent_id: agent.id })
  const cred = await pair(
    f.base.replace('http:', 'ws:'),
    (await a.post('/me/agents/' + agent.id + '/pair-code')).code,
  )
  active = new Connector(inbox, cred, {
    kind: 'claude',
    slots: 1,
    dirs: {},
    executable: resolve('tests/fixtures/cli.mjs'),
  })
  active.connect()
  async function wait(route: string, stage: string) {
    const until = performance.now() + 12000
    while (performance.now() < until) {
      const detail = await a.get(route)
      if (detail.stage === stage) return detail
      await delay(60)
    }
    assert.fail('Task failed to reach ' + stage)
  }
  const outDir = join(f.root, 'web')
  await build({ root: 'apps/web', mode: 'test', logLevel: 'error', envFile: false, build: { outDir } })
  const origin = f.base.replace('127.0.0.1', 'localhost')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(7000)
    await page.context().addCookies([
      {
        name: 'linker',
        value: a.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    await page.route('**/*', async (route) => {
      const req = route.request(),
        url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname.startsWith('/api/')) return route.continue()
      if (url.pathname === '/') return route.fulfill({ path: join(outDir, 'index.html') })
      if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname))
        return route.fulfill({ path: join(outDir, url.pathname) })
      return route.abort()
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    for (const from of ['tasks', 'sessions']) {
      const task = await a.post(p + '/tasks', {
        title: 'clarify',
        goal: '复核样本',
        acceptance: '列出偏差',
        assignee_agent_id: agent.id,
        dispatch: true,
      })
      const path = p + '/tasks/' + task.id
      const question = await wait(path, 'waiting_answer')
      const previous = inbox.get(question.attempts[0].id)!
      unlinkSync(join(inbox.home, 'session-' + previous.external_session_id))
      await page.goto(origin + '/#/p/' + id + '/' + from + '/' + task.id)
      if (from === 'sessions') await button('回复问题并继续').click()
      await button('预览可恢复的上下文').click()
      const consent = page.locator('input[name=recovery_digest]')
      await consent.waitFor()
      assert.equal(await consent.isChecked(), false)
      await page.getByText(/本轮澄清问题 · Which file/).waitFor()
      await consent.check()
      const digest = await consent.inputValue()
      await page
        .getByLabel(from === 'tasks' ? '回复问题' : '会话输入框', { exact: true })
        .fill('选取附录 A')
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/answer') && r.request().method() === 'POST'),
        button('回复并继续').click(),
      ])
      assert.equal(response.status(), 200)
      assert.equal(response.request().postDataJSON().recovery_digest, digest)
      const done = await wait(path, 'in_review')
      const resumed = inbox.get(done.attempts[1].id)!
      assert.notEqual(previous.external_session_id, resumed.external_session_id)
      const log = readFileSync(join(resumed.tmp_dir, 'invocations'), 'utf8').trim().split('\n')
      assert.equal(log.length, 2)
      const msg = JSON.parse(log[1]).msg
      for (const required of ['复核样本', '列出偏差', 'Which file?', '选取附录 A'])
        assert(msg.includes(required))
    }
    assert.deepEqual(errors, [])
    console.log(
      'Owner preview, explicit approval and scoped missing-session recovery passed from task detail and conversation.',
    )
  } finally {
    await browser.close()
  }
} finally {
  active?.disconnect()
  for (const row of inbox.status()) await active?.adapter.interrupt(String(row.attempt_id))
  await delay(60)
  inbox.close()
  await f.close()
}
