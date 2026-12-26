import { test, expect } from '@playwright/test'
import { UsbSigner } from './usb-signer.js'

test('after an identity is removed, the rest are shown as the restarted signer numbers them', async ({ page }) => {
  const signer = new UsbSigner()
  signer.locked = false
  signer.identities = ['daily', 'work']
  await signer.plugInto(page)
  await page.goto('/#/')
  await page.getByRole('button', { name: 'Connect by USB cable' }).click()
  await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
  await page.getByRole('button', { name: 'Identity', exact: true }).click()

  const cards = page.locator('.id-card')
  await expect(cards).toHaveCount(2)
  await expect(cards.filter({ hasText: 'work' })).toContainText('SLOT 1')
  await cards.filter({ hasText: 'daily' }).getByRole('button', { name: 'Remove…' }).click()
  await page.getByRole('button', { name: 'Remove it' }).click()

  await expect(page.getByText('Reading this signer’s identities…')).toBeVisible()
  await expect(page.getByText('No identities yet')).toHaveCount(0)
  await expect(cards).toHaveCount(1, { timeout: 10_000 })
  await expect(cards).toContainText('work')
  await expect(cards).toContainText('SLOT 0')
})
