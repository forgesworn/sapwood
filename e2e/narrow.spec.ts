import { test, expect, type Page } from '@playwright/test'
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

for (const board of ['tdisplay', 'esp32c6']) {
  test(`the update offered to a ${board} fits`, async ({ page }) => {
    const signer = new UsbSigner()
    Object.assign(signer, { locked: false, board, version: '0.18.0-beta.40' })
    await signer.plugInto(page)
    await page.goto('/#/')
    await page.getByRole('button', { name: 'Connect by USB cable' }).click()
    await expect(page.getByText('Your signer is live')).toBeVisible()
    // The connect screen offers no cable to a screen this narrow.
    await page.setViewportSize(NARROW)
    expect(await spilt(page)).toEqual([])
    await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
    await page.getByRole('button', { name: 'Device', exact: true }).click()
    await page.evaluate(() => { for (const part of document.querySelectorAll('details')) part.open = true })
    await expect(page.getByRole('button', { name: /^Update to v.* over USB →$/ })).toBeVisible()
    expect(await spilt(page)).toEqual([])
    expect(await sideways(page)).toBeLessThanOrEqual(0)
  })
}
