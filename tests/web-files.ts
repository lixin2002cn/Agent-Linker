import { answerConfirmation } from './confirmation.ts'
import { chromium, type Page, type Browser, type Locator } from 'playwright-core'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { materials, html, hostile } from './files.ts'
import { fixture, type Fixture, type Session } from './harness.ts'
import type { FileComment } from '@linker/contracts'
import { fileLink } from '../apps/web/src/file-links.ts'

const desktop = { width: 1440, height: 944 },
  mobile = { width: 390, height: 844 }
export async function checkFiles(f: Fixture, browser: Browser, dir: string) {
  const A = await f.login('review-lead', 301),
    B = await f.login('editor-b', 302)
  const { id } = await A.post('/projects', { prefix: 'DOC', name: '模型评测与结果复核' })
  const path = '/projects/' + id
  const inv = await A.post(path + '/invitations', { target_github_login: B.me.github_login })
  await B.post('/invitations/' + inv.token + '/accept')
  const agent = await B.post('/me/agents', { name: '实验室 · Codex', kind: 'codex' })
  await B.post(path + '/agents', { agent_id: agent.id })
  const repo = materials(f, id)
  const edit = async (b: object) => A.request('PATCH', path, b, (await A.get(path)).settings_version)
  await edit({ git_source: 'lab', server_dirs_json: ['资料'], allow_file_download: true })
  const write = (file: string, data: string | Buffer) => writeFileSync(join(repo.server, file), data)
  write('report.html', html)
  write('attack.html', hostile)
  write(
    'metrics.csv',
    'group,accuracy,example\n' +
      Array.from({ length: 216 }, (_, i) => i + ',0.92,"two, labels"').join('\n'),
  )
  write(
    'unsafe.md',
    String.raw`<img src="x" onerror="document.title='unsafe'"><script>document.title='unsafe'</script>

$\doesnotexist{p}$
`,
  )
  write('selection.txt', '一段前文。复核摘录。后文。')
  const chart = await browser.newPage({ viewport: { width: 800, height: 460 } })
  await chart.setContent(`<meta charset="utf-8"><style>body{font:22px system-ui;margin:36px;color:#142245}h1{font-size:28px}svg{width:100%}p{color:#4d6082;margin:8px 0}</style>
    <h1>各分组的验证准确率</h1><p>同一评测集 · 5 次重复实验</p>
    <svg viewBox="0 0 720 285">
    ${['文本理解', '格式遵循', '工具调用', '长文问答']
      .map(
        (
          label,
          i,
        ) => `<g transform="translate(0 ${i * 64 + 20})"><text y="28" fill="#384b64">${label}</text>
      <rect x="126" width="510" height="42" rx="4" fill="#f0f3f8"/><rect x="126" width="${[456, 472, 418, 389][i]}" height="42" rx="4" fill="${i === 1 ? '#10856e' : '#4074de'}"/>
      <text x="645" y="28" fill="#384b64">${[89.4, 92.5, 82, 76.3][i]}%</text></g>`,
      )
      .join('')}
    </svg>`)
  write('accuracy.png', await chart.screenshot())
  await chart.setContent(
    '<style>body{font:22px system-ui;padding:50px}h1{color:#245fda}</style><h1>验证报告</h1>第一页 · 实验设置<h1 style="break-before:page">复核记录</h1>第二页 · 样本校验',
  )
  write('evidence.pdf', await chart.pdf({ format: 'A4' }))
  await chart.close()
  const origin = f.base.replace('127.0.0.1', 'localhost')
  const base = origin + '/#/p/' + id + '/files'
  const ref = (name: string) => ({
    source_type: 'server_dir' as const,
    source_ref: '资料',
    file_path: name,
  })
  const url = (name: string) => origin + '/' + fileLink(id, ref(name))
  const faults: string[] = [],
    violations: string[] = []
  const streams = new Map<Page, string[]>()
  const calls: string[] = []
  async function open(user: Session, adversarial = false) {
    const page = await browser.newPage({ viewport: desktop, locale: 'zh-CN' })
    page.setDefaultTimeout(8000)
    page.on('pageerror', (e) => faults.push('exception ' + e.message))
    page.on('console', (m) => {
      if (m.type() !== 'error') return
      if (
        adversarial &&
        /Content Security Policy|violates the following|refused to connect/i.test(m.text())
      )
        violations.push(m.text())
      else faults.push(m.text())
    })
    page.on('response', (r) => {
      if (r.status() >= 400) faults.push(r.status() + ' ' + r.url())
    })
    page.on('request', (r) => {
      if (adversarial && (r.url().endsWith('/api/v1/me') || !r.url().startsWith(origin)))
        calls.push(r.url())
    })
    await page.context().addCookies([
      {
        name: 'linker',
        value: user.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
      {
        name: 'visible_for_check',
        value: 'private-canary',
        domain: 'localhost',
        path: '/',
        httpOnly: false,
        sameSite: 'Lax',
      },
    ])
    const packets: string[] = []
    streams.set(page, packets)
    const session = await page.context().newCDPSession(page)
    session.on('Network.eventSourceMessageReceived', (e) => packets.push(JSON.parse(e.data).event_type))
    await session.send('Network.enable')
    return page
  }
  const a = await open(A),
    b = await open(B)
  const button = (view: Page, name: string) => view.getByRole('button', { name, exact: true })
  const editor = (view: Page) => view.getByRole('textbox', { name: '文件评论' })
  const file = (name: string) => a.locator('[data-path="' + name + '"]')
  async function shot(name: string, page = a) {
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
    const overflow = await page.evaluate(() => {
      const boxes = Array.from(
        document.querySelectorAll(
          'html,main,.file-space,.file-controls,.file-layout,.file-bar,.file-tree,.discussion,.history-panel,.markdown,dialog[open]',
        ),
      )
      return boxes
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map((e) => [e.className, e.scrollWidth, e.clientWidth])
    })
    assert.deepEqual(overflow, [], name + ' overflow ' + JSON.stringify(overflow))
  }
  const timings: Record<string, number> = {}
  async function sync(
    view: Page,
    event: string,
    act: () => Promise<unknown>,
    result: Locator,
    label = event,
  ) {
    const time = Date.now(),
      seen = streams.get(view)!,
      start = seen.length
    await act()
    await result.waitFor({ timeout: Math.max(1, 5000 - (Date.now() - time)) })
    while (!seen.slice(start).includes(event) && Date.now() - time < 5000) await wait(10)
    const elapsed = Date.now() - time
    assert(
      seen.slice(start).includes(event) && elapsed <= 5000,
      label + ' ' + JSON.stringify(seen.slice(start)),
    )
    timings[label] = elapsed
  }
  async function highlight(locator: Locator, word: string) {
    await locator.evaluate((node, quote) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const text = walker.currentNode,
          nodeValue = text.nodeValue || '',
          offset = nodeValue.indexOf(quote)
        if (offset < 0) continue
        const range = document.createRange()
        range.setStart(text, offset)
        range.setEnd(text, offset + quote.length)
        const sel = getSelection()!
        sel.removeAllRanges()
        sel.addRange(range)
        node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
        return
      }
      throw Error('missing selection ' + quote)
    }, word)
  }
  async function drag(page: Page) {
    const region = page.locator('.region')
    await region.locator('img').evaluate((img: HTMLImageElement) => img.decode())
    await region.scrollIntoViewIfNeeded()
    const bounds = (await region.boundingBox())!
    await page.mouse.move(bounds.x + bounds.width * 0.12, bounds.y + bounds.height * 0.47)
    await page.mouse.down()
    await page.mouse.move(bounds.x + bounds.width * 0.93, bounds.y + bounds.height * 0.59, { steps: 10 })
    await page.mouse.up()
  }
  try {
    console.log('Stage 3 Chrome', browser.version(), new Date().toISOString())
    await Promise.all([a.goto(base), b.goto(base)])
    await a.locator('math[display=block] mfrac').waitFor({ state: 'attached' })
    assert((await a.locator('math').count()) >= 3)
    await b.locator('.markdown').waitFor()
    await shot('files-markdown')
    await a.locator('.file-tree button', { hasText: 'notes' }).click()
    await file('notes/计划.md').waitFor()
    await button(a, 'Git 提交图').click()
    await a.locator('circle[data-sha="' + repo.initial + '"]').waitFor()
    const { added, removed, merged, token } = repo.branch()
    await button(a, '刷新文件与历史').click()
    const node = (sha: string) => a.locator('circle[data-sha="' + sha + '"]')
    await node(merged).waitFor()
    assert.equal(await a.locator('.git-svg path').count(), 5)
    assert.equal(
      await a
        .locator('.git-svg circle')
        .evaluateAll((ns) => new Set(ns.map((n) => n.getAttribute('cx'))).size),
      2,
    )
    await node(added).click()
    await file('blind.txt').click()
    await a.getByText(token, { exact: true }).waitFor()
    await shot('git-added')
    await node(removed).click()
    await a.getByText('该提交下无此文件', { exact: true }).waitFor()
    assert.equal(await a.getByText(token, { exact: true }).count(), 0)
    await shot('git-deleted')
    await a.setViewportSize(mobile)
    await shot('git-mobile')
    await a.setViewportSize(desktop)
    await node(added).click()
    await a.getByText(token, { exact: true }).waitFor()
    await a.getByLabel('仅此文件').check()
    await a.waitForFunction(() => document.querySelectorAll('circle[data-sha]').length === 2)
    await button(a, 'Git 提交图').click()
    await a.locator('.head-ref').click()
    await file('README.md').click()
    await a.locator('.markdown').waitFor()
    await a.setViewportSize(mobile)
    await shot('markdown-mobile')
    await button(a, '目录').click()
    await shot('files-mobile')
    await a.setViewportSize(desktop)
    await button(b, '刷新文件与历史').click()
    await b.locator('.head-ref[data-tip="' + merged + '"]').waitFor()
    await b.locator('.markdown').waitFor()
    const origins = () => Promise.all([a, b].map((v) => v.evaluate(() => performance.timeOrigin)))
    const start = await origins()
    const originalCount = (await A.get(path + '/tasks')).length
    await editor(a).fill('@')
    assert.equal(await a.getByRole('option', { name: /实验室 · Codex/ }).count(), 1)
    await shot('mentions')
    await button(a, '切换主题').click()
    await shot('files-dark')
    await button(a, '切换主题').click()
    await editor(a).fill('')
    await editor(a).fill('@')
    await editor(a).press('ArrowDown')
    await editor(a).press('ArrowUp')
    await editor(a).press('Escape')
    await a.getByRole('listbox').waitFor({ state: 'hidden' })
    await editor(a).fill('@not_a_user_123')
    await sync(
      b,
      'comment.created',
      () => editor(a).press('Enter'),
      b.getByText('@not_a_user_123', { exact: true }),
      'plain',
    )
    assert.equal((await A.get(path + '/tasks')).length, originalCount)
    await editor(a).fill('@实验')
    await a.getByRole('option', { name: /实验室 · Codex/ }).click()
    assert.equal(await editor(a).inputValue(), '@实验室 · Codex ')
    await editor(a).fill('')
    assert.equal(await button(b, '指针').getAttribute('aria-pressed'), 'true')
    await button(b, '讨论').click()
    await highlight(b.locator('.markdown'), '固定评测集与解码参数')
    assert.equal(await b.locator('.draft-quote').count(), 0)
    assert.equal(await button(b, '讨论').getAttribute('aria-pressed'), 'false')
    await button(b, '评论').click()
    await highlight(b.locator('.markdown'), '固定评测集与解码参数')
    await b.locator('.draft-quote').waitFor()
    await b.locator('textarea[aria-label="文件评论"]:focus').waitFor()
    await editor(b).fill('@review')
    await editor(b).press('Enter')
    assert.equal(await editor(b).inputValue(), '@review-lead ')
    await editor(b).pressSequentially('请核对模板')
    const first = a.locator('.discussion-note').filter({ hasText: '请核对模板' })
    await sync(a, 'comment.created', () => editor(b).press('Enter'), first, 'selection')
    assert.equal((await A.get(path + '/tasks')).length, originalCount)
    await a.waitForFunction(() => CSS.highlights.get('notes')?.size === 1)
    // Two readers can render the same color without unregistering each other's ranges.
    await button(a, '全屏阅读').click()
    await a.locator('dialog.full-reader .markdown').waitFor()
    await a.waitForFunction(() => CSS.highlights.get('notes')?.size === 2)
    await button(a, '关闭阅读器').click()
    await a.waitForFunction(() => CSS.highlights.get('notes')?.size === 1)
    await editor(b).fill('保留文件评论')
    await button(b, '编辑').click()
    await editor(b).fill('请核对模板版本与解码参数')
    const replyToSelection = b
      .locator('.discussion-note')
      .filter({ hasText: '请核对模板' })
      .getByRole('button', { name: '回复', exact: true })
    await replyToSelection.click()
    await editor(b).fill('保留回复草稿')
    await button(b, '编辑').click()
    assert.equal(await editor(b).inputValue(), '请核对模板版本与解码参数')
    await button(b, '清除选区或取消编辑').click()
    assert.match(await answerConfirmation(b, false), /放弃这条评论/)
    assert.equal(await editor(b).inputValue(), '请核对模板版本与解码参数')
    await sync(
      a,
      'comment.updated',
      () => button(b, '保存').click(),
      a.getByText('请核对模板版本与解码参数', { exact: true }),
    )
    await b.locator('.draft-quote').waitFor({ state: 'detached' })
    assert.equal(await editor(b).inputValue(), '保留文件评论')
    await editor(b).fill('')
    await replyToSelection.click()
    assert.equal(await editor(b).inputValue(), '保留回复草稿')
    await editor(b).fill('')
    await button(b, '清除选区或取消编辑').click()
    await first.getByText('回复', { exact: true }).click()
    await editor(a).fill('已收到，按分组复核。')
    await sync(
      b,
      'comment.created',
      () => editor(a).press('Enter'),
      b.getByText('已收到，按分组复核。', { exact: true }),
      'reply',
    )
    await shot('selection')
    const thread = a.locator('.discussion-note').filter({ hasText: '请核对模板版本与解码参数' })
    await thread.locator(':scope > .note-tools').getByText('转为任务').click()
    await a.locator('[name=title]').fill('复核模板版本与解码参数')
    await a.locator('[name=executor]').selectOption('user/' + B.me.id)
    await a.locator('[name=dispatch]').check()
    await shot('to-task')
    await a.setViewportSize(mobile)
    await button(a, '确认转为任务').waitFor()
    await shot('to-task-mobile')
    await a.setViewportSize(desktop)
    await sync(b, 'comment.linked', () => button(a, '确认转为任务').click(), b.locator('.linked-task'))
    const [task] = await A.get(path + '/tasks')
    assert.equal(task.assignee_user_id, B.me.id)
    const taskPath = path + '/tasks/' + task.id
    const delivered = await B.post(
      taskPath + '/deliveries',
      {
        summary: '复核完成，分组参数一致。',
        generation: 1,
        files: [{ name: 'report.html', content_base64: Buffer.from(html).toString('base64') }],
      },
      task.version,
    )
    await sync(
      b,
      'approved',
      () => A.post(taskPath + '/deliveries/1/review', { decision: 'approved' }, delivered.version),
      b.locator('.linked-task').getByText(/已通过/),
    )
    await button(b, '编辑').click()
    await editor(b).fill('删除后不应恢复的编辑')
    await sync(
      a,
      'comment.updated',
      () => button(b, '移除高亮').click(),
      a.getByText('高亮已移除'),
      'unmark',
    )
    await a.getByText('请核对模板版本与解码参数', { exact: true }).waitFor()
    await b.getByText(/原评论已更新或暂不可用/).waitFor()
    assert.equal(await button(b, '保存').isDisabled(), true)
    assert.equal(await editor(b).inputValue(), '删除后不应恢复的编辑')
    await sync(
      a,
      'comment.deleted',
      async () => {
        await button(b, '删除').click()
        await answerConfirmation(b)
      },
      a.getByText('原评论已删除'),
    )
    await b.locator('.draft-quote').waitFor({ state: 'detached' })
    assert.equal(await editor(b).inputValue(), '')
    await sync(
      a,
      'comment.restored',
      () => button(b, '撤销删除').click(),
      a.getByText('请核对模板版本与解码参数', { exact: true }),
    )
    await sync(
      a,
      'comment.deleted',
      async () => {
        await button(b, '删除').click()
        await answerConfirmation(b)
      },
      a.getByText('原评论已删除'),
      'delete_again',
    )
    assert.deepEqual(await origins(), start)
    console.log('Stage 3 EventSource → DOM ms', JSON.stringify(timings), 'document time origins', start)
    await a.reload()
    await a.getByText('原评论已删除').waitFor()
    await a.getByText('已收到，按分组复核。', { exact: true }).waitFor()
    await a.getByText(/复核完成，分组参数一致/).waitFor()
    await shot('linked-delivery')
    await a.setViewportSize(mobile)
    await button(a, '讨论').click()
    await editor(a).fill('@')
    await shot('mentions-mobile')
    await editor(a).fill('')
    await shot('linked-mobile')
    await a.setViewportSize(desktop)
    await a.locator('.linked-task').click()
    await a.getByText(/返回文件讨论/).click()
    await a.getByText('原评论已删除').waitFor()
    console.log('Git topology, retained replies, explicit conversion and delivery back-link checked')
    await a.goto(url('report.html'))
    const report = a.frameLocator('iframe')
    await report.getByText('配置差异报告').waitFor()
    assert.equal(await a.locator('iframe').getAttribute('sandbox'), '')
    assert.equal(await report.locator('body').getAttribute('data-executed'), null)
    await shot('html-static')
    const security = await open(B, true)
    await security.goto(url('attack.html'))
    const hostileFrame = security.frameLocator('iframe')
    await hostileFrame.getByText('隔离检查').waitFor()
    assert.equal(await hostileFrame.locator('body').getAttribute('data-started'), null)
    await security.evaluate(() => {
      localStorage.setItem('secret', 'host-value')
    })
    assert((await security.evaluate(() => document.cookie)).includes('private-canary'))
    await button(a, '管理文件源').click()
    await button(a, '文件源与权限').click()
    await a.locator('[name=scripts]').check()
    await button(a, '保存设置').click()
    await hostileFrame
      .locator('body[data-started="yes"][data-api="blocked"][data-remote="blocked"]')
      .waitFor()
    const isolation: Record<string, string | undefined> = await hostileFrame
      .locator('body')
      .evaluate((el) => ({ ...el.dataset, origin: el.ownerDocument.defaultView!.origin }))
    assert.equal(isolation.origin, 'null')
    assert.equal(isolation.host, 'SecurityError')
    assert.equal(isolation.storage, 'SecurityError')
    assert.equal(isolation.cookie, 'SecurityError')
    assert.equal(await security.locator('iframe').getAttribute('sandbox'), 'allow-scripts')
    assert.deepEqual(calls, [])
    assert(violations.length >= 2)
    console.log(
      'Chrome malicious iframe',
      JSON.stringify(isolation),
      'network requests',
      calls.length,
      'expected CSP diagnostics',
      JSON.stringify(violations),
    )
    await security.close()
    await report.locator('body[data-executed=yes]').waitFor()
    await report.getByText('只看差异项').click()
    await report.getByText('已筛选差异项').waitFor()
    await highlight(report.locator('p'), '评测模板与分词器核查')
    assert.equal(await a.locator('.draft-quote').count(), 0)
    await button(a, '评论').click()
    await a.locator('.document-scroll pre').waitFor()
    await highlight(a.locator('.document-scroll pre'), '评测模板与分词器核查')
    await a.locator('.draft-quote').waitFor()
    await editor(a).fill('请保留筛选条件。')
    await editor(a).press('Enter')
    await a.locator('.discussion-note').getByText('请保留筛选条件。', { exact: true }).waitFor()
    await shot('html-sandbox')
    write('report.html', html.replace('<h2>', '<p>新引言</p><h2>'))
    await button(a, '刷新文件与历史').click()
    await report.getByText('新引言').waitFor()
    await a.locator('.discussion-note').getByText('请保留筛选条件。', { exact: true }).waitFor()
    assert.equal(await a.getByText('原文已更新').count(), 0)
    const activeFrame = a.frames().find((frame) => frame.url().includes('/api/v1/preview/'))!
    await activeFrame.waitForFunction(() => CSS.highlights.get('discussion')?.size === 1)
    assert.equal(
      await activeFrame.evaluate(() => [...CSS.highlights.get('discussion')!][0].toString()),
      '评测模板与分词器核查',
    )
    await report.getByText('只看差异项').click()
    await a.setViewportSize(mobile)
    await shot('html-mobile')
    await a.setViewportSize(desktop)
    await button(a, '源码').click()
    await a
      .locator('.source-code')
      .getByText(/<script>/)
      .waitFor()
    await file('unsafe.md').click()
    await a.locator('.formula-error').waitFor()
    assert.equal(await a.locator('.markdown img, .markdown script').count(), 0)
    assert((await a.locator('.formula-error').textContent())?.includes('doesnotexist'))
    await file('metrics.csv').click()
    await a.getByText(/共 217 行/).waitFor()
    assert.equal(await a.locator('.document-scroll thead tr').count(), 1)
    assert.equal(await a.locator('.document-scroll tbody tr').count(), 200)
    await shot('csv')
    await file('accuracy.png').click()
    await drag(a)
    assert.equal(await a.locator('.pending-box').count(), 0)
    await button(a, '评论').click()
    await drag(a)
    await a.locator('.pending-box').waitFor()
    await editor(a).fill('核对格式遵循分组。')
    await editor(a).press('Enter')
    await a.locator('.discussion-note').getByText('核对格式遵循分组。', { exact: true }).waitFor()
    await shot('image-region')
    await a.setViewportSize(mobile)
    await shot('image-mobile')
    await a.setViewportSize(desktop)
    await file('evidence.pdf').click()
    await a.getByText(/第 1 \/ 2 页/).waitFor()
    await button(a, '下一页').click()
    await a.getByText(/第 2 \/ 2 页/).waitFor()
    await button(a, '评论').click()
    await drag(a)
    await editor(a).fill('核对样本量。')
    await editor(a).press('Enter')
    await a.locator('.discussion-note').getByText('核对样本量。', { exact: true }).waitFor()
    await a.locator('.media-reader').evaluate((node) => (node.scrollTop = 0))
    await shot('pdf-page')
    await a.setViewportSize(mobile)
    await shot('pdf-mobile')
    await a.setViewportSize(desktop)
    for (const name of ['accuracy.png', 'evidence.pdf']) {
      const [comment] = (await A.get(
        path + '/comments?' + new URLSearchParams(ref(name)),
      )) as FileComment[]
      const box = comment.anchor_json!
      assert((box.type === 'pdf' || box.type === 'image') && box.rect)
      if (box.type === 'pdf') assert.equal(box.page, 2)
      assert(Math.abs(box.rect.x - 0.12) < 0.01 && Math.abs(box.rect.w - 0.81) < 0.01)
    }
    await file('selection.txt').click()
    await a.locator('.file-path').filter({ hasText: 'selection.txt' }).waitFor()
    await button(a, '评论').click()
    await highlight(a.locator('.source-code'), '复核摘录')
    await editor(a).fill('核对摘录')
    await editor(a).press('Enter')
    await a.locator('.discussion-note').getByText('核对摘录', { exact: true }).waitFor()
    const refresh = async (content: string) => {
      write('selection.txt', content)
      await button(a, '刷新文件与历史').click()
      await a.locator('.source-code', { hasText: content }).waitFor()
    }
    await refresh('追加引言。一段前文。复核摘录。后文。')
    await a.waitForFunction(() => CSS.highlights.get('notes')?.size === 1)
    await refresh('一段前文。复核摘录。后文。一段前文。复核摘录。后文。新定位')
    await a.getByText('原文已更新').waitFor()
    await button(a, '重新定位').click()
    await highlight(a.locator('.source-code'), '新定位')
    await button(a, '确认定位').click()
    await a.locator('.quote', { hasText: '新定位' }).waitFor()
    await a.getByText('原文已更新').waitFor({ state: 'hidden' })
    await edit({ server_dirs_json: [] })
    await a.getByText('该文件源已撤回').waitFor({ timeout: 5000 })
    assert.equal(await a.locator('.source-code').count(), 0)
    assert.deepEqual(faults, [])
    console.log(
      'Chrome files desktop + 390x844, HTML enabled/disabled, Markdown + MathML, CSV, PDF, region, relocation, revocation: 0 application console errors, 0 overflow',
    )
  } catch (e) {
    console.error('Application faults', faults)
    console.error('CSP diagnostics', violations)
    for (const [i, page] of [...streams.keys()].entries())
      if (!page.isClosed()) {
        await page.screenshot({ path: join(dir, 'failure-' + i + '.png') })
        console.error('Page', i, page.url(), (await page.locator('body').innerText()).slice(-650))
      }
    throw e
  } finally {
    for (const page of streams.keys()) if (!page.isClosed()) await page.close()
  }
}
if (import.meta.main) {
  const f = await fixture()
  const dir = process.env.WEB_ARTIFACTS || join(process.cwd(), 'data', 'web-stage3')
  mkdirSync(dir, { recursive: true })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    await checkFiles(f, browser, dir)
  } finally {
    await browser.close()
    await f.close()
  }
}
