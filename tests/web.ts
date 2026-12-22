import { answerConfirmation } from './confirmation.ts'
import { switchProjectSection } from './project-navigation.ts'
import { checkOperations } from './web-operations.ts'
import { checkFiles } from './web-files.ts'
import { chromium, type Page, type Locator } from 'playwright-core'
import { fixture } from './harness.ts'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
const dir = process.env.WEB_ARTIFACTS || join(process.cwd(), 'data', 'web-check')
mkdirSync(dir, { recursive: true })
const f = await fixture()
try {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const origin = f.base.replace('127.0.0.1', 'localhost')
    const a = await f.login('researcher', 10)
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, locale: 'zh-CN' })
    page.setDefaultTimeout(7000)
    const faults: string[] = []
    const watch = (page: Page) => {
      page.on('console', (m) => {
        if (m.type() === 'error') faults.push(m.text())
      })
      page.on('pageerror', (e) => faults.push(e.message))
      page.on('response', (r) => {
        if (r.status() >= 400) faults.push(String(r.status()))
      })
    }
    watch(page)
    const shot = async (name: string) => {
      await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
      assert(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            !Array.from(
              document.querySelectorAll('dialog[open],.panel,.board,.work-card,.diagram'),
            ).some((el) => el.scrollWidth > el.clientWidth + 1),
        ),
        name + ' overflow',
      )
    }
    const click = async (name: string) => page.getByRole('button', { name, exact: true }).last().click()
    await page.goto(origin)
    await page.getByText('登录工作区').waitFor()
    await shot('login')
    await page.context().addCookies([
      {
        name: 'linker',
        value: a.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        secure: false,
        sameSite: 'Lax',
      },
    ])
    await page.reload()
    await page.getByText('我的 Agent', { exact: false }).first().waitFor()
    await click('接入新 Agent')
    await page.locator('[name=name]').fill('工作站 · Codex')
    await click('登记 Agent')
    await page.getByText('工作站 · Codex').click()
    await click('生成一次性配对码')
    await page.locator('code').waitFor()
    await click('完成')
    await click('新建项目')
    await page.locator('[name=name]').fill('多模态评测与数据复核')
    await page.locator('[name=prefix]').fill('EVAL')
    await click('创建项目')
    await click('新建任务')
    await page.locator('[name=title]').fill('核对两次评测的配置差异')
    await page.locator('[name=goal]').fill('逐项核对参数，附配置与评测记录。')
    await click('创建任务')
    await page.getByText('提交交付', { exact: true }).waitFor()
    const references = page.locator('summary').filter({ hasText: '选择群聊引用的共享文件' }).first()
    await references.click()
    await page.getByText('群聊中暂无可用的共享文件引用。').waitFor()
    await references.click()
    await page.locator('textarea[name=summary]').fill('已完成核对。')
    await page
      .locator('input[type=file][name=files]')
      .setInputFiles({ name: 'result.md', mimeType: 'text/plain', buffer: Buffer.from('evidence text') })
    await click('提交验收')
    await page.locator('button.file').click()
    await page.getByText('evidence text').waitFor()
    await page.keyboard.press('Escape')
    await shot('review')
    await click('验收通过')
    await answerConfirmation(page)
    await page.getByText('已通过', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await click('新建任务')
    await page.locator('[name=title]').fill('需停止的人工任务')
    await page.locator('[name=goal]').fill('人工复核')
    await click('创建任务')
    await click('取消任务')
    await click('确认取消')
    await page.getByRole('button', { name: '确认已停工' }).waitFor()
    await page.locator('textarea[name=note]').fill('已停止，没有遗留作业。')
    await click('确认已停工')
    await page.getByText('已取消', { exact: true }).last().waitFor()
    await page.keyboard.press('Escape')
    await shot('tasks')
    await page.getByText('首页', { exact: true }).first().click()
    await page.locator('.project-tile').waitFor()
    await shot('workspace')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot('mobile')
    await page.locator('.project-tile a.row').click()
    await page.locator('.work-card strong').first().click()
    await page.locator('button.file').waitFor()
    await shot('drawer-mobile')
    await page.context().setOffline(true)
    await page.locator('dialog .warning').filter({ hasText: '连接断开' }).waitFor()
    await page.context().setOffline(false)
    await page.locator('dialog .warning').waitFor({ state: 'hidden', timeout: 15000 })
    // Two isolated, non-persistent Chrome profiles with different GitHub identities.
    const b = await f.login('collaborator', 11)
    const [project] = await a.get('/projects')
    const base = '/projects/' + project.id
    const invitation = await a.post(base + '/invitations', { target_github_login: b.me.github_login })
    await b.post('/invitations/' + invitation.token + '/accept')
    const other = await browser.newPage({ viewport: { width: 1360, height: 900 }, locale: 'zh-CN' })
    assert.notEqual(other.context(), page.context())
    other.setDefaultTimeout(6000)
    watch(other)
    await other.context().addCookies([
      {
        name: 'linker',
        value: b.cookie.split('=')[1],
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    await other.goto(origin + '/#/p/' + project.id)
    await other.locator('.board').waitFor()
    const streams = new Map<Page, { event_type: string; task_id: string }[]>([
      [page, []],
      [other, []],
    ])
    for (const view of [page, other]) {
      const session = await view.context().newCDPSession(view)
      session.on('Network.eventSourceMessageReceived', (e) =>
        streams.get(view)!.push(JSON.parse(e.data)),
      )
      await session.send('Network.enable')
    }
    const timeOrigin = await Promise.all(
      [page, other].map((view) => view.evaluate(() => performance.timeOrigin)),
    )
    const timings: Record<string, number> = {}
    async function sync(
      view: Page,
      event: string,
      action: () => Promise<unknown>,
      result: Locator,
      label = event,
    ) {
      const start = Date.now(),
        events = streams.get(view)!,
        cursor = events.length,
        task = view.url().match(/\/(?:tasks|canvas)\/([\da-f-]+)$/)?.[1]
      const received = () =>
        events.slice(cursor).some((e) => e.event_type === event && (!task || e.task_id === task))
      await action()
      await result.waitFor({ timeout: Math.max(1, 5000 - (Date.now() - start)) })
      // One transaction may emit stopped and cancelled together. A snapshot
      // fetched for the first can already show the final state before CDP
      // reports the second. Both observations share the original deadline.
      while (!received() && Date.now() - start < 5000) await delay(10)
      const elapsed = Date.now() - start
      assert(received(), label + ' missing EventSource packet ' + JSON.stringify(events.slice(cursor)))
      assert(elapsed <= 5000, label + ' delayed ' + elapsed)
      timings[label] = elapsed
    }
    const button = (view: Page, name: string) => view.getByRole('button', { name, exact: true }).last()
    const inside = (view: Page) => view.locator('dialog.drawer')
    const close = (view: Page) => view.keyboard.press('Escape')
    const startTask = async (view: Page, title: string, who?: string, dispatch = true) => {
      await view.locator('[name=title]').fill(title)
      await view.locator('[name=goal]').fill('对照两组配置，列出证据来源。')
      if (who) await view.locator('select[name=executor]').selectOption('user/' + who)
      if (!dispatch) await view.locator('input[name=dispatch]').uncheck()
    }
    const work = '复核评测集与模型版本'
    await page.setViewportSize({ width: 1400, height: 900 })
    await close(page)
    await click('新建任务')
    await startTask(page, work, b.me.id)
    await sync(other, 'created', () => click('创建任务'), other.locator('.work-card', { hasText: work }))
    await other.locator('.work-card', { hasText: work }).click()
    await inside(other).getByText('提交交付', { exact: true }).waitFor()
    await page.locator('[name=message]').fill('请同时检查版本号')
    await sync(other, 'message', () => click('发送留言'), inside(other).getByText('请同时检查版本号'))
    await inside(page).getByText('请同时检查版本号').waitFor()
    await other.getByText('请求澄清', { exact: true }).click()
    await other.locator('[name=question]').fill('使用哪个检查点？')
    await sync(
      page,
      'question',
      () => button(other, '发送问题并暂停').click(),
      page.locator('[name=answer]'),
    )
    await close(page)
    await page.getByRole('link', { name: '工作区', exact: true }).click()
    const secondProject = await a.post('/projects', { prefix: 'DATA', name: '数据治理与可复现性' })
    const ext = '/projects/' + secondProject.id + '/tasks'
    const external = await a.post(ext, { title: '交叉核对数据清单', goal: '确认来源', dispatch: true })
    await a.post(
      ext + '/' + external.id + '/deliveries',
      { generation: 1, summary: '待确认', files: [{ name: 'index.txt', content_base64: 'eA==' }] },
      external.version,
    )
    const retiring = await a.post(ext, { title: '关闭旧版巡检', goal: '核对旧数据', dispatch: true })
    await a.post(ext + '/' + retiring.id + '/cancel', {}, retiring.version)
    const pending = page.locator('.rail section').first()
    for (const name of ['待答复', '待验收', '停工待确认'])
      await pending.getByText(name, { exact: true }).waitFor()
    assert(
      !(await b.get('/workspace')).recent.some(
        (r: { project_id: string }) => r.project_id === secondProject.id,
      ),
    )
    await shot('workspace-actions')
    const activity = page.locator('.rail section').last()
    const participated = page.locator('.home-tasks')
    await participated.waitFor()
    assert.equal(await participated.getByText(work).count(), 0)
    await participated.getByRole('button', { name: '查看全部' }).click()
    await participated.getByText(work).waitFor()
    await participated.getByRole('button', { name: '收起' }).click()
    assert.equal(await activity.getByRole('link').count(), 5)
    await activity.getByRole('button', { name: '查看更多' }).click()
    const count = await activity.getByRole('link').count()
    assert(count > 5 && count <= 16)
    assert(await activity.evaluate((panel) => panel.scrollHeight <= panel.clientHeight + 1))
    await activity.getByRole('button', { name: '收起动态' }).click()
    assert.equal(await activity.getByRole('link').count(), 5)
    await page.setViewportSize({ width: 390, height: 844 })
    const pendingTop = await pending.evaluate((el) => el.getBoundingClientRect().top)
    assert(pendingTop < (await participated.evaluate((el) => el.getBoundingClientRect().top)))
    await page.setViewportSize({ width: 1400, height: 900 })
    await activity.getByRole('button', { name: '查看更多' }).click()
    await shot('workspace-expanded')
    await activity
      .getByText(/EVAL-3.*复核评测集与模型版本/)
      .last()
      .click()
    await inside(page).getByRole('heading', { name: work, exact: true }).waitFor()
    await close(page)
    await page.getByRole('link', { name: '工作区', exact: true }).click()
    await pending.getByText(work).click()
    await page.locator('[name=answer]').fill('采用第 26 轮')
    await sync(
      other,
      'answer',
      () => click('回复并继续'),
      inside(other).getByText('提交交付', { exact: true }),
    )
    const prepare = async (view: Page, value: string) => {
      await view.locator('[name=summary]').fill(value)
      await view.locator('input[type=file][name=files]').setInputFiles({
        name: 'result.md',
        mimeType: 'text/plain',
        buffer: Buffer.from('证明 · ' + value),
      })
    }
    await prepare(other, '第一次对照')
    await sync(
      page,
      'delivered',
      () => button(other, '提交验收').click(),
      inside(page).getByText('第一次对照'),
    )
    await inside(page).locator('summary').filter({ hasText: '打回重做' }).click()
    await page.locator('[name=rework_mode]').selectOption('clarify_only')
    await page.locator('[name=comment]').fill('补充版本来源')
    await sync(
      other,
      'rejected',
      () => click('打回并重新派发'),
      inside(other).getByText('提交交付', { exact: true }),
    )
    await prepare(other, '第二次核对，已附版本')
    await sync(
      page,
      'delivered',
      () => button(other, '提交验收').click(),
      inside(page).getByText('第二次核对，已附版本'),
      'second round',
    )
    await page.getByLabel('交付轮次').selectOption('1')
    await inside(page).getByText('第一次对照').waitFor()
    await inside(page).locator('button.file').click()
    await page.getByText('证明 · 第一次对照').waitFor()
    await close(page)
    await page.getByLabel('对照历史交付').check()
    assert.equal(await inside(page).locator('button.file').count(), 2)
    await shot('rounds')
    await sync(
      other,
      'approved',
      async () => {
        await click('验收通过')
        await answerConfirmation(page)
      },
      inside(other).getByText('已通过', { exact: true }),
    )
    await close(page)
    await close(other)
    await switchProjectSection(page, '协作画布')
    await page.getByLabel('画布任务').waitFor()
    await switchProjectSection(page, '看板')
    await click('新建任务')
    await startTask(page, '合并两组核查结论')
    await click('创建任务')
    await inside(page).getByText('提交交付', { exact: true }).waitFor()
    const parent = page.url().split('/').at(-1)!
    await close(page)
    await switchProjectSection(page, '协作画布')
    await page.getByLabel('画布任务').selectOption(parent)
    const branch = async (name: string, dispatch: boolean) => {
      await click('新建子任务')
      await startTask(page, name, undefined, dispatch)
      await click('创建任务')
      await inside(page).getByRole('heading', { name, exact: true }).waitFor()
      const id = page.url().split('/').at(-1)!
      await close(page)
      return id
    }
    const input = await branch('核对模板版本', true)
    const follow = await branch('复核数据指纹', false)
    await branch('检查分词策略', true)
    await click('建立依赖')
    await page.locator('[name=target]').selectOption(follow)
    assert.equal(
      await page.locator('[name=source] option').filter({ hasText: '需停止的人工任务' }).count(),
      0,
    )
    await page.locator('[name=source]').selectOption(input)
    await page.getByText(/尚无通过验收的成果/).waitFor()
    await click('确认建立')
    await page.locator('path[data-edge=serial]').waitFor({ state: 'attached' })
    assert.equal(await page.locator('path[data-edge=parent_child]').count(), 3)
    const frame = page.locator('.canvas-viewport')
    const checkConnection = async () => {
      assert(
        await frame.evaluate(
          (el, [first, last]) => {
            const edge = el.querySelector<SVGPathElement>('path[data-edge=serial]')!
            const from = el.querySelector('[data-node="' + first + '"]')!.getBoundingClientRect()
            const to = el.querySelector('[data-node="' + last + '"]')!.getBoundingClientRect()
            const matrix = edge.getScreenCTM()!
            const start = edge.getPointAtLength(0).matrixTransform(matrix)
            const end = edge.getPointAtLength(edge.getTotalLength()).matrixTransform(matrix)
            return (
              Math.abs(start.y - from.bottom) < 2 &&
              start.x >= from.left &&
              start.x <= from.right &&
              Math.abs(end.y + matrix.d * 6 - to.top) < 2 &&
              end.x >= to.left &&
              end.x <= to.right
            )
          },
          [input, follow],
        ),
      )
    }
    await click('放大画布')
    await page.locator('.canvas-zoom').getByText('120%').waitFor()
    await checkConnection()
    await frame.scrollIntoViewIfNeeded()
    const box = (await frame.boundingBox())!
    const original = await frame.evaluate((el) => {
      el.scrollTop = 0
      return el.scrollLeft
    })
    await page.mouse.move(box.x + 100, box.y + 2)
    await page.mouse.down()
    await page.mouse.move(box.x + 44, box.y + 2, { steps: 3 })
    await page.mouse.up()
    assert((await frame.evaluate((el) => el.scrollLeft)) > original)
    await checkConnection()
    assert(
      await frame.evaluate((el) =>
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: 10, cancelable: true })),
      ),
    )
    assert(
      !(await frame.evaluate((el) =>
        el.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: 10, cancelable: true })),
      )),
    )
    await click('还原到 100%')
    await page.locator('.canvas-zoom').getByText('100%').waitFor()
    await page.locator('.diagram [data-node="' + follow + '"]').click()
    await click('派发任务')
    await inside(page)
      .getByText(/等待 EVAL-/)
      .first()
      .waitFor()
    await close(page)
    await shot('canvas')
    await page.screenshot({ path: join(dir, 'canvas-full.png'), fullPage: true })
    await page.getByRole('button', { name: '切换主题' }).click()
    await shot('canvas-dark')
    await page.getByRole('button', { name: '切换主题' }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    await shot('canvas-mobile')
    await click('适应画布')
    await page.waitForFunction(() => {
      const frame = document.querySelector('.canvas-viewport')!
      return frame.scrollHeight <= frame.clientHeight + 1 && frame.scrollWidth <= frame.clientWidth + 1
    })
    await checkConnection()
    await page.screenshot({ path: join(dir, 'canvas-mobile-full.png'), fullPage: true })
    await page.locator('.diagram [data-node="' + input + '"]').click()
    await inside(page).getByText('提交交付', { exact: true }).waitFor()
    await shot('branch-mobile')
    await close(page)
    await page.setViewportSize({ width: 1400, height: 900 })
    await switchProjectSection(page, '看板')
    await page.locator('.board').waitFor()
    await shot('board')
    await page.getByLabel('搜索任务').fill('数据指纹')
    assert.equal(await page.locator('.work-card').count(), 1)
    await page.getByLabel('搜索任务').clear()
    await page.getByLabel('筛选执行者').selectOption(b.me.id)
    assert.equal(await page.locator('.work-card').count(), 1)
    await page.getByLabel('筛选执行者').selectOption('')
    await click('列表')
    await shot('list')
    await page.locator('.task-row', { hasText: '核对模板版本' }).click()
    await other.locator('.work-card', { hasText: '核对模板版本' }).click()
    await inside(other).getByText('任务时间线').waitFor()
    await click('改派')
    await page.locator('[name=executor]').selectOption('user/' + b.me.id)
    await page.locator('[name=reason]').fill('由同事接手复核')
    await shot('reassign')
    await sync(other, 'reassigned', () => click('确认改派'), inside(other).getByText('旧执行停工未确认'))
    await page.locator('textarea[name=note]').fill('未产生外部作业')
    await sync(
      other,
      'stopped',
      () => click('确认已停工'),
      inside(other).getByText('提交交付', { exact: true }),
    )
    await other.context().setOffline(true)
    await inside(other)
      .getByText(/连接断开/)
      .waitFor()
    await page.locator('[name=message]').fill('离线期间补发')
    await click('发送留言')
    await inside(page).getByText('离线期间补发').waitFor()
    await other.context().setOffline(false)
    await inside(other).getByText('离线期间补发').waitFor({ timeout: 5000 })
    assert.equal(await inside(other).getByText('离线期间补发').count(), 1)
    await click('取消任务')
    await sync(other, 'cancel_requested', () => click('确认取消'), button(other, '确认已停工'))
    await other.locator('textarea[name=note]').fill('已经停止')
    await sync(
      page,
      'cancelled',
      () => button(other, '确认已停工').click(),
      inside(page).getByText('已取消', { exact: true }),
    )
    await close(page)
    await close(other)
    await page.setViewportSize({ width: 390, height: 844 })
    await shot('list-mobile')
    await click('看板')
    await shot('board-mobile')
    assert.deepEqual(
      await Promise.all([page, other].map((view) => view.evaluate(() => performance.timeOrigin))),
      timeOrigin,
    )
    console.log(
      'Chrome A/B EventSource → DOM ms',
      JSON.stringify(timings),
      'unchanged document time origins',
      timeOrigin,
    )
    const archive = await a.post('/projects', { name: '取消记录', prefix: 'OLD' })
    const path = '/projects/' + archive.id + '/tasks'
    const cancelled = await a.post(path, { title: '取消的唯一任务', goal: '保留历史', dispatch: false })
    await a.post(path + '/' + cancelled.id + '/cancel', {}, cancelled.version)
    await page.goto(origin + '/#/p/' + archive.id)
    await click('查看已取消（1）')
    await page.locator('.board .lane .work-card').getByText('取消的唯一任务').waitFor()
    assert.equal(await page.locator('.board .lane').count(), 1)
    await page.getByLabel('筛选任务').selectOption('open')
    await page.getByText('全部任务已取消', { exact: true }).waitFor()
    assert.deepEqual(faults, [])
    await checkFiles(f, browser, dir)
    await checkOperations(f, browser, dir)
    console.log(
      'Chrome isolated contexts, workspace, board/list, DAG, review, reassign, stop, reconnect, desktop + 390x844: no horizontal overflow or console errors',
    )
  } catch (e) {
    for (const p of browser.contexts().flatMap((x) => x.pages()))
      await p.screenshot({
        path: join(dir, 'error-' + browser.contexts().indexOf(p.context()) + '.png'),
      })
    throw e
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
