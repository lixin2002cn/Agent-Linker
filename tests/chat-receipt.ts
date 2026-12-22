import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'

// Delay only the HTTP response. The original write and subsequent route loads are real.
export async function checkLateReceipt(page: Page, project: string, kind: 'room' | 'private') {
  const editor = page.getByLabel(kind === 'room' ? '群聊消息' : '私人消息', { exact: true })
  const endpoint =
    '/projects/' + project.split('/').at(-1) + (kind === 'room' ? '/room/messages' : '/private-threads')
  const path = project + '/sessions/' + kind
  const leave = async () => {
    await page.goto(project + '/sessions')
    await editor.waitFor({ state: 'detached' })
  }
  const reopen = async () => {
    await page.goto(path)
    await editor.waitFor()
  }
  await reopen()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let saved!: () => void
  const committed = new Promise<void>((resolve) => {
    saved = resolve
  })
  await page.route(
    '**' + endpoint,
    async (route) => {
      const response = await route.fetch()
      saved()
      await gate
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  try {
    await editor.fill('第一份消息')
    await page.locator('.room-input').getByRole('button', { name: '发送', exact: true }).click()
    await Promise.race([
      committed,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('No committed ' + kind + ' message')), 10000).unref()
      }),
    ])
    await leave()
    await reopen()
    await editor.fill('后写的新草稿')
    await page.locator('.room-input .df-choose').setInputFiles({
      name: '未发送.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('only the new draft'),
    })
    const response = page.waitForResponse(
      (r) => r.url().endsWith(endpoint) && r.request().method() === 'POST',
    )
    release()
    assert.equal((await response).status(), 200)
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    assert.equal(page.url(), path)
    await leave()
    await reopen()
    assert.equal(await editor.inputValue(), '后写的新草稿')
    await page.locator('.df-pending').getByText('未发送.txt', { exact: true }).waitFor()
  } finally {
    release()
  }
}
