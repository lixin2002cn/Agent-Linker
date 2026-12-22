import assert from 'node:assert/strict'
import { chromium, type Page } from 'playwright-core'
import { deliveryLink, fileLink } from '../apps/web/src/file-links.ts'
import { fixture, type Session } from './harness.ts'
import { file_path, namesakes } from './membership-lifecycle.ts'

const f = await fixture()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const errors: string[] = []
const origin = f.context.origin
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function tab(user: Session) {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1360, height: 890 } })
  page.setDefaultTimeout(9000)
  await page
    .context()
    .addCookies([{ name: 'linker', value: user.cookie.split('=')[1], url: origin, httpOnly: true }])
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    errors.push('Unexpected origin ' + url.origin)
    return route.abort()
  })
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('response', (r) => {
    if (r.status() >= 500) errors.push(r.status() + ' ' + r.url())
  })
  return page
}
try {
  const { a, b, peer, owner } = await namesakes(f)
  const first = await tab(owner),
    second = await tab(peer)
  const base = origin + '/#/p/' + a.id
  const keep = origin + '/#/p/' + b.id
  async function invite() {
    await first.goto(base + '/team')
    await button(first, '邀请同事').click()
    await first.getByLabel('目标 GitHub 账号').fill('lab-b')
    const sent = first.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith(a.path + '/invitations'),
    )
    await button(first, '生成邀请链接').click()
    const { url } = await (await sent).json()
    assert.equal(new URL(url).origin, origin)
    await first.getByText(/@lab-b · GitHub ID 87711/).waitFor()
    await first.keyboard.press('Escape')
    await second.goto(url)
    await second.locator('.invite').getByRole('heading', { name: '复核组 GONE · GONE' }).waitFor()
    await button(second, '接受邀请').click()
    await second.waitForURL(base)
    return url
  }
  const send = (body: string) => owner.post(a.path + '/room/messages', { body })
  await b.accept()
  await send('入组前隐藏')
  const oldInvitation = await invite()
  const agent = await peer.post('/me/agents', { name: '两个组的研究助手', kind: 'codex' })
  for (const p of [a.path, b.path])
    await peer.post(p + '/agents', {
      agent_id: agent.id,
      shared_dirs_json: [{ alias: 'work', key: 'folders' }],
    })
  const old = await a.spaces(peer)
  const other = await a.spaces(owner)
  const kept = await b.spaces(peer)
  const mine = await a.upload(peer, old.priv, '甲项目个人文件')
  const external = await b.upload(peer, kept.priv, '乙项目个人文件')
  const released = await a.upload(peer, old.own, '陈晨乙的发布稿')
  const published = await a.upload(owner, other.own, '陈晨甲的发布稿')
  const shared = await a.upload(owner, other.shared, '团队定稿')
  assert((await a.upload(peer, old.shared, '错误覆盖')).conflict)
  async function open(link: string, text: string) {
    await second.goto(origin + '/' + link)
    await second.locator('.document-scroll').getByText(text, { exact: true }).waitFor()
  }
  await open(fileLink(a.id, mine), '甲项目个人文件')
  for (const login of ['lab-a', 'lab-b'])
    assert.equal(
      await second
        .getByLabel('文件源', { exact: true })
        .locator('option')
        .filter({ hasText: '陈晨 · @' + login })
        .count(),
      1,
    )
  await open(fileLink(b.id, external), '乙项目个人文件')
  await open(fileLink(a.id, released), '陈晨乙的发布稿')
  await open(fileLink(a.id, published), '陈晨甲的发布稿')
  await open(fileLink(a.id, shared), '团队定稿')
  const done = await a.completed()
  const evidence = deliveryLink(
    a.id,
    'GONE-' + done.seq_no,
    1,
    done.deliveries[0].evidence_manifest_json[0],
    0,
  )
  await open(evidence, '首批数据 73')
  const active = await peer.post(a.path + '/tasks', {
    title: '移除时的核验',
    goal: '核对结果',
    dispatch: true,
  })
  await send('首次入组可见')
  await second.goto(base + '/sessions/room')
  const room = second.locator('.room-scroll')
  await room.getByText('首次入组可见').waitFor()
  assert.equal(await room.getByText('入组前隐藏').count(), 0)
  await second.getByLabel('群聊消息').fill('旧身份未发送草稿')
  console.log(
    'Both namesakes, independent same-name files, published copies, evidence and initial room boundary passed',
  )

  // One real outgoing browser request arrives only after a fresh invitation
  // has been accepted. The old tab must not post under the later membership.
  const stale = await tab(peer)
  await stale.goto(base + '/sessions/room')
  await stale.getByLabel('群聊消息').fill('旧身份延迟发出的消息')
  let resume!: () => void
  const blocked = new Promise<void>((done) => {
    resume = done
  })
  const route = '**' + a.path + '/room/messages'
  await stale.route(
    route,
    async (r) => {
      await blocked
      await r.fallback()
    },
    { times: 1 },
  )
  const pending = stale.waitForRequest(route)
  await button(stale, '发送').click()
  const request = await pending
  await first.goto(base + '/team')
  const members = first.locator('.roster-members .line')
  await members.getByText('陈晨 · @lab-a').waitFor()
  await members.filter({ hasText: '陈晨 · @lab-b' }).getByRole('button', { name: '移除成员' }).click()
  const dialog = first.getByRole('dialog')
  await dialog.getByText(/撤回 1 个 Agent 授权、1 个共享目录/).waitFor()
  await dialog.getByText(/移除时的核验/).waitFor()
  assert.equal(await dialog.getByLabel('任务接手人').inputValue(), owner.me.id)
  assert.equal(await dialog.getByText('核对分组记录').count(), 0)
  await button(first, '确认移除成员').click()
  await first.getByText(/@lab-b 已移出项目/).waitFor()
  const handed = await owner.get(a.path + '/tasks/' + active.id)
  assert.equal(handed.stage, 'todo')
  assert.equal(handed.assignee_user_id, owner.me.id)
  assert.equal(handed.pending_stops, 1)
  await second.bringToFront()
  await second.getByText('此项目尚未加载或无权访问。').waitFor()
  assert.equal(await second.getByText('首次入组可见').count(), 0)
  const retired = '/invitations/' + new URL(oldInvitation).hash.split('/').pop()
  const preview = second.waitForResponse((r) => r.url().endsWith(retired))
  await second.goto(oldInvitation)
  const rejected = await preview
  assert.equal(rejected.status(), 404)
  assert.doesNotMatch(await rejected.text(), /GONE|lab-a|project_id|invited_by/)
  await second.locator('.invite').getByRole('alert').filter({ hasText: '邀请已失效' }).waitFor()
  assert.doesNotMatch(await second.locator('.invite').innerText(), /GONE|lab-a/)
  assert.equal(await button(second, '接受邀请').count(), 0)
  assert.equal(await button(second, '拒绝邀请').count(), 0)
  await peer.post(retired + '/accept', {}, undefined, 409)
  await send('离组中隐藏')
  await invite()
  resume()
  assert.equal((await request.response())?.status(), 403)
  assert(
    !(await owner.get(a.path + '/room')).messages.some(
      (m: { body: string }) => m.body === '旧身份延迟发出的消息',
    ),
  )
  await send('重邀后可见')
  await second.goto(base + '/sessions/room')
  await room.getByText('重邀后可见').waitFor()
  assert.doesNotMatch(await room.innerText(), /入组前隐藏|首次入组可见|离组中隐藏|旧身份/)
  assert.equal(await second.getByLabel('群聊消息').inputValue(), '')
  await second.getByLabel('群聊消息').fill('新身份正常发送')
  await button(second, '发送').click()
  await room.getByText('新身份正常发送').waitFor()
  await second.goto(origin + '/' + fileLink(a.id, mine))
  await second.getByText('该文件源已撤回').waitFor()
  const fresh = await a.spaces(peer)
  assert.notEqual(old.priv.source_ref, fresh.priv.source_ref)
  const newFile = await a.upload(peer, fresh.priv, '重邀个人文件')
  assert.equal(newFile.file_path, file_path)
  await open(fileLink(a.id, newFile), '重邀个人文件')
  await second.goto(origin + '/' + fileLink(a.id, mine))
  await second.getByText('该文件源已撤回').waitFor()
  await open(fileLink(a.id, released), '陈晨乙的发布稿')
  assert.match(await second.locator('.file-sources option:checked').innerText(), /已离开/)
  await open(fileLink(a.id, shared), '团队定稿')
  await open(evidence, '首批数据 73')
  await second.goto(base + '/agents')
  await second.getByText('还没有 Agent 加入').waitFor()
  await second.goto(keep + '/agents')
  await button(second, '目录设置').waitFor()
  await open(fileLink(b.id, external), '乙项目个人文件')
  assert.deepEqual(errors, [])
  console.log(
    'Removal, handoff, expired invitation, delayed POST, rejoin boundary, read-only archive, independent grants and evidence passed',
  )
} finally {
  await browser.close()
  await f.close()
}
