import { test, expect, type Page } from '@playwright/test'
import { enableAdminTestSeam } from './helpers.js'

// Regression net for the mobile-first work: no surface may overflow
// horizontally on a phone-sized viewport, and the primary touch controls
// must stay finger-sized. Runs in the chromium lane at a forced 390px and
// in the iPhone 13 WebKit lane (see playwright.config.ts).
test.use({ viewport: { width: 390, height: 844 } })

const MASTER = { slot: 0, label: 'daily', mode: -1, modeLabel: 'WIFI', npub: 'a'.repeat(64), apps: 2 }
const SLOTS = [
  {
    slot_index: 0, label: 'Damus on my phone', secret: '', current_pubkey: 'c'.repeat(64),
    allowed_methods: ['sign_event'], allowed_kinds: [1, 7], auto_approve: true, signing_approved: true,
  },
  {
    slot_index: 1, label: 'Coracle desktop with a much longer label than usual', secret: '',
    current_pubkey: null, allowed_methods: ['sign_event'], allowed_kinds: [1],
    auto_approve: false, signing_approved: false,
  },
]

async function overflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
}

async function fakeConnect(page: Page) {
  await page.waitForFunction(() => typeof (window as { __sapwoodConnect?: unknown }).__sapwoodConnect === 'function')
  await page.evaluate(
    ({ m, s }) => (window as unknown as { __sapwoodConnect: (o: unknown) => void }).__sapwoodConnect({
      masters: [m],
      slots: s,
      mode: 'relay',
      relays: ['wss://relay.trotters.cc'],
      relayStatus: { master_count: 1, slots: s.length, mode: 'wifi-standalone', relay: 'wss://relay.trotters.cc', capabilities: [] },
    }),
    { m: MASTER, s: SLOTS },
  )
}

for (const path of ['/#/', '/#/flash']) {
  test(`no horizontal overflow at 390px on ${path}`, async ({ page }) => {
    await page.goto(path)
    expect(await overflow(page)).toBeLessThanOrEqual(1) // allow sub-pixel rounding
  })
}

test('no horizontal overflow on the connected Home; app actions stay inside their card', async ({ page }, testInfo) => {
  await enableAdminTestSeam(page)
  await page.goto('/#/')
  await fakeConnect(page)

  await expect(page.getByText('Connected apps')).toBeVisible()
  expect(await overflow(page)).toBeLessThanOrEqual(1)

  // The action row wraps rather than poking out of the card's left edge.
  const card = page.locator('.app-card').first()
  const cardBox = (await card.boundingBox())!
  const copy = card.getByRole('button', { name: 'Copy link' })
  const copyBox = (await copy.boundingBox())!
  expect(copyBox.x).toBeGreaterThanOrEqual(cardBox.x)
  expect(copyBox.x + copyBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1)

  // The disconnect question is a full sentence; it must wrap, not overflow.
  await card.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(card.getByText(/No button press is needed/)).toBeVisible()
  expect(await overflow(page)).toBeLessThanOrEqual(1)
  await card.screenshot({ path: testInfo.outputPath('disconnect-mobile.png') })
  await card.getByRole('button', { name: 'Cancel' }).click()

  await card.getByRole('button', { name: 'Reconnect app' }).click()
  const recovery = card.getByRole('region')
  await expect(recovery).toBeVisible()
  await expect(recovery).toContainText('hold its button to approve the new device')
  expect(await overflow(page)).toBeLessThanOrEqual(1)
  await recovery.screenshot({ path: testInfo.outputPath('reconnect-mobile.png') })
  await recovery.getByRole('button', { name: 'Close reconnect instructions' }).click()
  await expect(recovery).toHaveCount(0)
})

test('no horizontal overflow on any cockpit tab; bottom nav is docked and finger-sized', async ({ page }) => {
  await enableAdminTestSeam(page)
  await page.goto('/#/')
  await fakeConnect(page)

  await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
  for (const tab of ['Apps', 'Identity', 'Device', 'Logs']) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    // Panel mounts probe the absent transport; the error banner is part of the
    // layout under test, so leave it up and just measure.
    expect(await overflow(page), `overflow on ${tab}`).toBeLessThanOrEqual(1)
  }

  // The tab bar docks to the bottom of the viewport with 44px-class targets.
  const apps = page.getByRole('button', { name: 'Apps', exact: true })
  const box = (await apps.boundingBox())!
  expect(box.height).toBeGreaterThanOrEqual(40)
  const viewport = page.viewportSize()!
  expect(box.y + box.height).toBeGreaterThan(viewport.height - 80)
})

// It used to show only at the top of the page, out of sight of the button.
test('an error shows where the button was pressed, on Home and in Advanced', async ({ page }) => {
  await enableAdminTestSeam(page)
  await page.goto('/#/')
  await fakeConnect(page)

  for (const where of ['Home', 'Advanced']) {
    if (where === 'Advanced') await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
    const card = page.locator('.app-card').last()
    await card.getByRole('button', { name: 'Disconnect', exact: true }).click()
    // The test seam has no relay behind it, so the signer never gets this.
    await card.getByRole('button', { name: 'Yes, disconnect' }).click()
    const error = page.getByText('not connected over relay')
    await expect(error, where).toBeInViewport({ ratio: 1 })
    expect(await error.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    }), `nothing covers it on ${where}`).toBe(true)
    expect(await overflow(page)).toBeLessThanOrEqual(1)
    await page.getByRole('button', { name: 'Dismiss' }).click()
    await expect(error).toHaveCount(0)
  }
})

// At desktop width the action row sits beside the app's details and does not
// wrap, so an open disconnect question used to widen it past the card and
// squeeze the details into a thin column. It must take a line of its own.
test.describe('desktop width', () => {
  test.use({ viewport: { width: 1100, height: 900 } })

  test('an open disconnect question stays inside the app card on Home and in Advanced', async ({ page }) => {
    await enableAdminTestSeam(page)
    await page.goto('/#/')
    await fakeConnect(page)
    await expect(page.getByText('Connected apps')).toBeVisible()

    for (const where of ['Home', 'Advanced']) {
      if (where === 'Advanced') {
        await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
        await page.getByRole('button', { name: 'Apps', exact: true }).click()
      }
      const card = page.locator('.app-card').filter({ hasText: 'Damus on my phone' }).first()
      await expect(card).toBeVisible()
      const before = (await card.boundingBox())!
      const details = card.locator('.app-info, .app-identity').first()
      const detailsBefore = (await details.boundingBox())!.width
      await card.getByRole('button', { name: 'Disconnect', exact: true }).click()
      const question = card.getByText(/No button press is needed/)
      await expect(question).toBeVisible()
      expect(await overflow(page), `page overflow on ${where}`).toBeLessThanOrEqual(1)
      const cardBox = (await card.boundingBox())!
      expect(cardBox.width, `card width on ${where}`).toBeLessThanOrEqual(before.width + 1)
      for (const el of [question, card.getByRole('button', { name: 'Yes, disconnect' })]) {
        const box = (await el.boundingBox())!
        expect(box.x, `left edge on ${where}`).toBeGreaterThanOrEqual(cardBox.x - 1)
        expect(box.x + box.width, `right edge on ${where}`).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1)
      }
      // The details keep their width instead of being squeezed into a thin column.
      expect((await details.boundingBox())!.width, `details width on ${where}`).toBeGreaterThanOrEqual(detailsBefore - 1)
      await card.getByRole('button', { name: 'Cancel' }).click()
    }
  })
})

// Between the two, the action row had no room beside an app's details: the text
// shrank to nothing and the buttons covered it. The page itself did not
// overflow, so these check the text and the buttons, not the page.
test.describe('between phone and desktop width', () => {
  test('an app keeps room for its details on Home and in Advanced', async ({ page }) => {
    await enableAdminTestSeam(page)
    await page.goto('/#/')
    await fakeConnect(page)
    await expect(page.getByText('Connected apps')).toBeVisible()

    for (const where of ['Home', 'Advanced']) {
      if (where === 'Advanced') {
        await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
        await page.getByRole('button', { name: 'Apps', exact: true }).click()
      }
      await expect(page.locator('.app-row')).toHaveCount(SLOTS.length)
      for (const width of [641, 700, 820, 960]) {
        await page.setViewportSize({ width, height: 900 })
        const rows = await page.locator('.app-row').evaluateAll((all) => all.map((row) => {
          const [details, actions] = [...row.children].map((c) => c.getBoundingClientRect())
          return { width: details.width, apart: actions.top >= details.bottom - 1 || actions.left >= details.right - 1 }
        }))
        for (const row of rows) {
          expect(row.apart, `buttons clear of the details on ${where} at ${width}`).toBe(true)
          expect(row.width, `details width on ${where} at ${width}`).toBeGreaterThanOrEqual(120)
        }
      }
    }
  })

  test.describe('with a mouse', () => {
    // A touch screen gets the phone's connect screen up to 1024 px.
    test.use({ isMobile: false, hasTouch: false, viewport: { width: 820, height: 900 } })

    test('the connect buttons stay inside their row', async ({ page }) => {
      // A remembered signer adds the third button, "Set up a new device".
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'serial', {
          value: Object.assign(new EventTarget(), { getPorts: async () => [] }), configurable: true,
        })
        localStorage.setItem('heartwood.knownDevices', JSON.stringify([
          { pubHex: 'd'.repeat(64), relays: ['wss://relay.example.com'], label: 'daily', lastSeen: '2026-01-01T00:00:00Z' },
        ]))
      })
      await page.goto('/#/')
      await expect(page.locator('.connect-buttons .btn')).toHaveCount(3)
      for (const width of [641, 700, 820]) {
        await page.setViewportSize({ width, height: 900 })
        const past = await page.locator('.connect-buttons').evaluate((row) => Math.max(
          ...[...row.children].map((b) => b.getBoundingClientRect().right - row.getBoundingClientRect().right),
        ))
        expect(past, `furthest button past the row at ${width}`).toBeLessThanOrEqual(1)
      }
    })
  })
})
