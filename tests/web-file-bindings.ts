import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { fixture } from './harness.ts'
import { materials } from './files.ts'
import { fileLink, fileQuery } from '../apps/web/src/file-links.ts'

const f = await fixture()
try {
  const a = await f.login('source-reviewer', 745)
  const { id } = await a.post('/projects', { name: '双窗口切换分支', prefix: 'FBR' })
  const p = '/projects/' + id
  const repo = materials(f, id)
  const git = { source_type: 'github', source_ref: 'lab', file_path: 'report.txt' } as const
  const dir = { ...git, source_type: 'server_dir', source_ref: '资料' } as const
  repo.write(git.file_path, 'main content')
  repo.write('long.txt', '阅读位置\n'.repeat(200))
  const main = repo.commit('main report')
  repo.git('checkout', '--quiet', '-b', 'review')
  repo.write(git.file_path, 'review content')
  repo.write('branch-only.txt', 'new file')
  const review = repo.commit('review report')
  repo.git('checkout', '--quiet', 'main')
  writeFileSync(join(repo.server, dir.file_path), 'old text')
  await a.request(
    'PATCH',
    p,
    { server_dirs_json: ['资料'], git_source: 'lab' },
    (await a.get(p)).settings_version,
  )
  const { binding_id } = await a.get(p + '/files/content?' + fileQuery(git))
  await a.post(p + '/comments', { ...git, binding_id, body: 'main discussion', commit_sha: main })
  await a.post(p + '/comments', { ...git, binding_id, body: 'review discussion', commit_sha: review })
  const n = await a.post(p + '/comments', { ...dir, body: 'old discussion' })
  const topic = await a.post(p + '/tasks', { title: '复核长文', goal: '查看阅读记录' })
  const origin = f.context.origin
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    await context.addCookies([
      { name: 'linker', value: a.cookie.split('=')[1], url: origin, httpOnly: true },
    ])
    context.setDefaultTimeout(8500)
    await context.route('**/*', (r) =>
      new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
    )
    const live = await context.newPage(),
      fixed = await context.newPage()
    await live.goto(origin + '/' + fileLink(id, { ...git, binding_id }))
    await fixed.goto(origin + '/' + fileLink(id, { ...git, binding_id, commit_sha: main }))
    for (const page of [live, fixed]) {
      await page.locator('.source-code').filter({ hasText: 'main content' }).waitFor()
      await page.locator('.discussion').getByText('main discussion').waitFor()
    }
    const long = fileLink(id, { ...git, binding_id, commit_sha: main, file_path: 'long.txt' })
    await fixed.getByRole('button', { name: '收起侧栏' }).click()
    await fixed.goto(origin + '/' + long)
    const scroll = fixed.locator('.document-scroll')
    await scroll.getByText(/阅读位置/).waitFor()
    await scroll.evaluate((node) => {
      node.scrollTop = 480
    })
    assert.equal(await scroll.evaluate((node) => node.scrollTop), 480)
    await fixed.goto(origin + '/#/p/' + id + '/sessions/' + topic.id)
    await fixed.getByLabel('会话输入框').waitFor()
    const back = fixed.getByRole('link', { name: '返回上一级' })
    assert.equal(await back.getAttribute('href'), long)
    await back.click()
    await scroll.getByText(/阅读位置/).waitFor()
    assert.equal(await back.getAttribute('href'), '#/p/' + id + '/files')
    assert.equal(await scroll.evaluate((node) => node.scrollTop), 480)
    await back.click()
    const switcher = fixed.getByRole('button', { name: /^切换项目板块，当前为文件工作区/ })
    await switcher.click()
    const menu = fixed.getByRole('menu', { name: '项目板块' })
    await menu.waitFor()
    assert.equal(await menu.getByRole('menuitem').count(), 8)
    await menu.locator('[aria-current="page"]:focus').waitFor()
    await fixed.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    assert.ok(await switcher.evaluate((el) => el === document.activeElement))
    await fixed.keyboard.press('ArrowDown')
    await menu.locator('[aria-current="page"]:focus').waitFor()
    await fixed.keyboard.press('ArrowUp')
    await fixed.keyboard.press('Enter')
    await fixed.waitForURL('**/#/p/' + id + '/canvas')
    await fixed.locator('[data-node="' + topic.id + '"]').click()
    await fixed.getByRole('heading', { name: '复核长文', exact: true }).waitFor()
    await fixed.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
    await fixed.waitForURL('**/#/p/' + id + '/canvas')
    await back.click()
    await fixed.waitForURL('**/#/p/' + id)
    await fixed.goto(origin + '/' + fileLink(id, { ...git, binding_id, commit_sha: main }))
    await fixed.locator('.source-code').filter({ hasText: 'main content' }).waitFor()
    const [project] = await a.get('/projects')
    await a.request(
      'PATCH',
      p + '/settings',
      {
        name: project.name,
        color: project.color,
        description: '',
        repository: 'lab',
        default_branch: 'review',
        code_policy: 'standard',
        code_repository: null,
      },
      project.settings_version,
    )
    await live.locator('.source-code').filter({ hasText: 'review content' }).waitFor()
    await live.locator('.discussion').getByText('review discussion').waitFor()
    await live.locator('.file-tree [data-path="branch-only.txt"]').waitFor()
    assert.equal(await live.locator('.head-ref').getAttribute('data-tip'), review)
    assert.equal(await live.locator('.discussion').getByText('main discussion').count(), 0)
    assert.equal(await fixed.locator('.head-ref').getAttribute('data-tip'), main)
    assert.equal(await fixed.locator('.source-code').textContent(), 'main content')
    assert.equal(await fixed.locator('.file-tree [data-path="branch-only.txt"]').count(), 0)
    await fixed.locator('.discussion').getByText('main discussion').waitFor()
    writeFileSync(join(repo.server, dir.file_path), 'replacement text')
    await fixed.goto(origin + '/' + fileLink(id, dir, n.id))
    await fixed.getByText('原文件版本无法定位').waitFor()
    await fixed.locator('.discussion-note').getByText('old discussion').waitFor()
    assert.equal(await fixed.locator('.source-code').count(), 0)
    await fixed.getByText('查看当前文件').click()
    await fixed.locator('.source-code').filter({ hasText: 'replacement text' }).waitFor()
    await fixed.getByText('历史版本的讨论').waitFor()
    await a.request('PATCH', p, { server_dirs_json: [] })
    await a.request('PATCH', p, { server_dirs_json: ['资料'] })
    await fixed.goto(origin + '/' + fileLink(id, dir, n.id))
    await fixed.getByText('原批注的来源或版本待核对').waitFor()
    assert.equal(await fixed.locator('.source-code').count(), 0)
    console.log(
      'Collapsed navigation, file scroll, canvas return, fixed and following tabs, changed files and retired bindings passed.',
    )
  } finally {
    await browser.close()
  }
} finally {
  await f.close()
}
