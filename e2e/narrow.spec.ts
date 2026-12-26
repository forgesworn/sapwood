import { test, expect, type Page } from '@playwright/test'
import { enableAdminTestSeam } from './helpers.js'
import { UsbSigner } from './usb-signer.js'

// The narrowest phones, and the longest text a button has to hold.
const NARROW = { width: 320, height: 780 }

/** Buttons whose text is cut off by, or runs past, their own edge or the page's. */
async function spilt(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('button')].filter((button) => {
    if (!button.checkVisibility()) return false
    const text = document.createRange()
    text.selectNodeContents(button)
    const inside = text.getBoundingClientRect(), edge = button.getBoundingClientRect()
    return inside.left < edge.left - 1 || inside.right > edge.right + 1 || edge.right > innerWidth + 1
  }).map((button) => button.innerText))
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

test('the button for a remembered signer holds its name', async ({ page }) => {
  await page.addInitScript((pubHex) => {
    localStorage.setItem('heartwood.knownDevices', JSON.stringify([
      { pubHex, relays: ['wss://relay.example'], label: 'npub1thequickbrownfoxjumpsoverthelazydogagain', lastSeen: '2026-12-26T00:00:00.000Z' },
    ]))
  }, 'c'.repeat(64))
  await page.setViewportSize(NARROW)
  await page.goto('/#/')
  await expect(page.getByRole('button', { name: /Connect to “npub1the/ })).toBeVisible()
  expect(await spilt(page)).toEqual([])
  expect(await sideways(page)).toBeLessThanOrEqual(0)
})

/** A signer on the cable, with every part of one section open. */
async function openNarrow(page: Page, signer: UsbSigner, section: string): Promise<void> {
  signer.locked = false
  await signer.plugInto(page)
  await page.goto('/#/')
  await page.getByRole('button', { name: 'Connect by USB cable' }).click()
  await expect(page.getByText('Your signer is live')).toBeVisible()
  // The connect screen offers no cable to a screen this narrow.
  await page.setViewportSize(NARROW)
  expect(await spilt(page)).toEqual([])
  await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
  await page.getByRole('button', { name: section, exact: true }).click()
  await page.evaluate(() => { for (const part of document.querySelectorAll('details')) part.open = true })
}

for (const board of ['tdisplay', 'esp32c6']) {
  test(`the update offered to a ${board} fits`, async ({ page }) => {
    await openNarrow(page, Object.assign(new UsbSigner(), { board, version: '0.18.0-beta.40' }), 'Device')
    await expect(page.getByRole('button', { name: /^Update to v.* over USB →$/ })).toBeVisible()
    expect(await spilt(page)).toEqual([])
    expect(await sideways(page)).toBeLessThanOrEqual(0)
  })
}

test('the forms on Identity fit', async ({ page }) => {
  await openNarrow(page, new UsbSigner(), 'Identity')
  await expect(page.getByPlaceholder(/^Persona name/)).toBeVisible()
  expect(await spilt(page)).toEqual([])
  expect(await sideways(page)).toBeLessThanOrEqual(0)
})

test('an error has room for its words', async ({ page }) => {
  await enableAdminTestSeam(page)
  await page.setViewportSize(NARROW)
  await page.goto('/#/')
  // Connected in name only, so what the page asks the signer first fails.
  await page.evaluate((npub) => (window as unknown as { __sapwoodConnect: (o: unknown) => void }).__sapwoodConnect({
    masters: [{ slot: 0, label: 'daily', mode: 0, npub }], slots: [], mode: 'serial',
  }), 'c'.repeat(64))
  await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
  await page.getByRole('button', { name: 'Identity', exact: true }).click()
  const error = page.locator('.error-notice')
  await expect(error.getByRole('button', { name: 'Reconnect' })).toBeVisible()
  const [bar, words] = await Promise.all([error.boundingBox(), error.locator('.message').boundingBox()])
  expect(words!.width / bar!.width).toBeGreaterThan(0.8)
})
