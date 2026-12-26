import { test, expect, type Page } from '@playwright/test'
import { FrameType } from '../src/lib/frame.js'
import { UsbSigner } from './usb-signer.js'

async function connect(page: Page): Promise<UsbSigner> {
  const signer = new UsbSigner()
  await signer.plugInto(page)
  await page.goto('/#/')
  await page.getByRole('button', { name: 'Connect by USB cable' }).click()
  await expect(page.getByText('Your signer is locked')).toBeVisible()
  return signer
}

async function openSection(page: Page, name: 'Apps' | 'Identity' | 'Device') {
  const advanced = page.getByRole('button', { name: 'Advanced ⚙', exact: true })
  if (await advanced.isVisible()) await advanced.click()
  await page.getByRole('button', { name, exact: true }).click()
}

async function unlock(page: Page) {
  await page.getByLabel('Boot PIN', { exact: true }).fill(UsbSigner.PIN)
  await page.getByRole('button', { name: 'Unlock', exact: true }).click()
}

const main = (page: Page) => page.locator('main')
const OLD_FIRMWARE = /Update (it over USB first|the signer firmware)/

test('Home offers a locked signer nothing that it refuses, and the rest once it unlocks', async ({ page }) => {
  const signer = await connect(page)
  const later = [
    page.getByRole('button', { name: /Connect an app/ }),
    page.getByText(/Manage relays/),
    page.getByText(/Manage from your phone/),
  ]
  for (const offer of later) await expect(offer).toHaveCount(0)

  await unlock(page)
  await expect(page.getByText('Your signer is live')).toBeVisible()
  for (const offer of later) await expect(offer).toBeVisible()
  await expect(main(page)).not.toContainText(OLD_FIRMWARE)
  // Both of these are asked for before anything says that the signer is locked.
  const early: number[] = [FrameType.GET_NET_CONFIG, FrameType.CONNSLOT_LIST]
  expect(signer.refused.filter((type) => !early.includes(type))).toEqual([])
})

test('Identity and Device say that the signer is locked, not that its firmware is old', async ({ page }) => {
  await connect(page)
  await openSection(page, 'Identity')
  await expect(page.getByText('The signer is locked. Unlock it on Home to change its identities.')).toBeVisible()
  await expect(main(page)).toContainText('The signer is locked. Unlock it on Home to see which operator it trusts.')
  await expect(page.getByRole('button', { name: /Remove…|Re-sync profile/ })).toHaveCount(0)
  await expect(main(page)).not.toContainText(OLD_FIRMWARE)

  await openSection(page, 'Device')
  for (const what of ['see or change its network', 'back up or restore its app pairings', 'change this']) {
    await expect(main(page)).toContainText(`The signer is locked. Unlock it above to ${what}.`)
  }
  await expect(main(page)).not.toContainText(OLD_FIRMWARE)

  await unlock(page)
  await expect(main(page)).toContainText('wss://relay.example')
  await expect(main(page)).not.toContainText('The signer is locked')
  await openSection(page, 'Identity')
  await expect(page.getByRole('button', { name: 'Re-sync profile to signer' })).toBeVisible()
  await expect(main(page)).toContainText('d'.repeat(64))
})
