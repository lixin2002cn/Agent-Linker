import type { Page } from 'playwright-core'

export async function switchProjectSection(page: Page, label: string) {
  await page.getByRole('button', { name: /^切换项目板块/ }).click()
  await page.getByRole('menuitem', { name: label, exact: true }).click()
}
