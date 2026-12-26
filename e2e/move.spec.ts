import { readFile } from 'node:fs/promises'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'

// From the address on GitHub Pages to the one that stays, with the built site
// served at both, so that each has the storage a browser would give it.
const OLD = 'https://forgesworn.github.io/sapwood/'
const NEW = 'https://sapwood.forgesworn.dev/'
const PASS = 'a long passphrase'

const [A, B, C] = ['a', 'b', 'c'].map((c) => c.repeat(64)) as [string, string, string]
const OPERATOR = '2'.repeat(64)
const MADE_HERE = '1'.repeat(64)
const PAIRING = 'heartwood.bridgeSecret'
const VAULT_KEYS = 'heartwood.vaultKeys.v1'
const SAVED = {
  'heartwood.opMgmt.skHex': OPERATOR,
  'heartwood.knownDevices': JSON.stringify([
    { pubHex: A, relays: ['wss://relay.invalid'], label: 'Kitchen', lastSeen: '2026-01-01T00:00:00.000Z' },
  ]),
  [VAULT_KEYS]: JSON.stringify({ [A]: B }),
  [PAIRING]: B,
  'another-page': 'not Sapwood’s',
}

test.beforeEach(async ({ context, baseURL }) => {
  for (const address of [OLD, NEW]) {
    await context.route(`${address}**`, async (route) => {
      const path = route.request().url().slice(address.length)
      await route.fulfill({ response: await context.request.get(`${baseURL}/${path}`) })
    })
  }
})

// A test may end while the page is still loading something.
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }))

const stored = (page: Page) => page.evaluate(() => ({ ...localStorage }) as Record<string, string>)

async function open(page: Page, address: string, saved: Record<string, string>): Promise<void> {
  await page.goto(address)
  await page.evaluate((entries) => {
    for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value)
  }, saved)
  await page.reload()
}

const notice = (page: Page) => page.getByRole('region', { name: 'Sapwood has moved' })

/** Save the file at the old address, and say where the browser put it. */
async function save(page: Page): Promise<string> {
  await notice(page).getByLabel('Passphrase', { exact: true }).fill(PASS)
  await notice(page).getByLabel('Confirm passphrase').fill(PASS)
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    notice(page).getByRole('button', { name: 'Save the file' }).click(),
  ])
  expect(download.suggestedFilename()).toBe('sapwood-keys-and-settings.json')
  return download.path()
}

async function openFile(page: Page, file: string): Promise<void> {
  await page.getByLabel('The file you saved').setInputFiles(file)
  await page.getByLabel('Passphrase').fill(PASS)
  await page.getByRole('button', { name: 'Open the file' }).click()
}

async function remove(page: Page, file: string): Promise<void> {
  await notice(page).getByLabel('The file you saved').setInputFiles(file)
  await notice(page).getByLabel('Passphrase of the file').fill(PASS)
  await notice(page).getByRole('button', { name: 'Remove them' }).click()
  await notice(page).getByRole('button', { name: 'Yes, remove them' }).click()
}

async function openNew(context: BrowserContext, page: Page): Promise<Page> {
  const [other] = await Promise.all([
    context.waitForEvent('page'),
    notice(page).getByRole('link', { name: 'Open sapwood.forgesworn.dev' }).click(),
  ])
  await expect(other.getByRole('heading', { name: 'Bring your keys and settings' })).toBeVisible()
  return other
}

test('keys and settings go to the new address, and then leave the old one', async ({ page, context }) => {
  await open(page, OLD, SAVED)
  await expect(notice(page)).toContainText('1 operator key, 1 vault key, 1 signer and your settings.')
  await notice(page).getByRole('button', { name: 'Take them with me' }).click()
  const file = await save(page)
  expect(await readFile(file, 'utf8')).not.toContain(OPERATOR)

  const other = await openNew(context, page)
  await openFile(other, file)
  await expect(other.getByText('The file holds 1 operator key, 1 vault key, 1 signer and your settings.')).toBeVisible()
  await expect(other.getByRole('checkbox')).toHaveCount(0)
  await other.getByRole('button', { name: 'Add to this browser' }).click()
  await expect(other.getByText('Added to this browser.')).toBeVisible()
  await other.getByRole('button', { name: 'Open Sapwood' }).click()

  // It opens as it would for someone who had always used it here.
  await expect(other.getByText('Kitchen').first()).toBeVisible()
  expect(other.url()).toBe(NEW)
  const brought = await stored(other)
  const { 'another-page': _, ...ours } = SAVED
  expect(brought).toMatchObject(ours)
  expect(brought).not.toHaveProperty('another-page')

  await remove(page, file)
  await expect(notice(page)).toContainText('You have nothing saved here.')
  expect(await stored(page)).toEqual({ 'another-page': 'not Sapwood’s' })
})

test('what the new address already has stays, unless its signer refused it', async ({ page, context }) => {
  await open(page, OLD, SAVED)
  await notice(page).getByRole('button', { name: 'Take them with me' }).click()
  const file = await save(page)

  const other = await context.newPage()
  await open(other, `${NEW}#/move`, {
    'heartwood.opMgmt.skHex': MADE_HERE, [PAIRING]: C, [VAULT_KEYS]: JSON.stringify({ [A]: C }),
  })
  await openFile(other, file)
  const usb = other.getByRole('checkbox', { name: /My signer refuses this browser over USB/ })
  await expect(usb).not.toBeChecked()
  await expect(other.getByRole('checkbox', { name: /“Kitchen” refuses this browser’s vault key/ })).not.toBeChecked()
  await usb.check()
  await other.getByRole('button', { name: 'Add to this browser' }).click()
  await expect(other.getByText('it still has what you left out')).toBeVisible()

  const now = await stored(other)
  expect(now[PAIRING]).toBe(B)
  expect(JSON.parse(now[VAULT_KEYS]!)).toEqual({ [A]: C })
  // The key made here was never given to a signer, so new ones get the file's.
  expect(now['heartwood.opMgmt.skHex']).toBe(OPERATOR)
  expect(now['heartwood.opMgmt.keyring.v1']).toContain(MADE_HERE)
})

test('nothing is removed from the old address by a file that does not have it all', async ({ page }) => {
  await open(page, OLD, SAVED)
  await notice(page).getByRole('button', { name: 'Take them with me' }).click()
  const file = await save(page)
  await page.evaluate(([key, value]) => localStorage.setItem(key!, value!), [VAULT_KEYS, JSON.stringify({ [A]: C })])
  await remove(page, file)
  await expect(notice(page).getByRole('alert')).toContainText('nothing was removed')
  expect((await stored(page))['heartwood.opMgmt.skHex']).toBe(OPERATOR)
})

test('the old address sends new devices to the new one', async ({ page }) => {
  await page.goto(`${OLD}#/flash`)
  await expect(notice(page)).toContainText('You have nothing saved here.')
  await expect(notice(page).getByRole('link', { name: 'Set up a device there' })).toHaveAttribute('href', `${NEW}#/flash`)
  await expect(page.getByText('Set up your Heartwood')).toHaveCount(0)
})

test('the new address says nothing of a move', async ({ page }) => {
  await page.goto(NEW)
  await expect(page.getByRole('heading', { name: 'SAPWOOD' })).toBeVisible()
  await expect(notice(page)).toHaveCount(0)
})
