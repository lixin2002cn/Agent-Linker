import type { Page } from 'playwright-core'

export async function answerConfirmation(page: Page, accept = true) {
  const dialog = page.getByRole('alertdialog', { name: '确认操作' })
  const text = await dialog.locator('#confirmation-details').innerText()
  await dialog.getByRole('button', { name: accept ? '确认' : '取消', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  return text
}
