import { test, expect } from '@playwright/test'
import { nip19 } from 'nostr-tools'

const BRIDGE = 'http://bridge.local:3100'

test('a locked signer behind heartwoodd is called locked, and shows its apps once it unlocks', async ({ page }) => {
  let locked = true
  await page.route(`${BRIDGE}/**`, (route) => {
    const path = new URL(route.request().url()).pathname
    const answer = (status: number, body: unknown) => route.fulfill({
      status, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      contentType: 'application/json', body: JSON.stringify(body),
    })
    if (path === '/api/info') return answer(200, { tier: 'hard', locked: false, relays: [], uptime_secs: 1 })
    if (path === '/api/status') {
      return answer(200, { masters: [{ slot: 0, label: 'daily', mode: 0, npub: nip19.npubEncode('c'.repeat(64)), locked }], daemon: {} })
    }
    if (path === '/api/approvals') return answer(200, [])
    // As heartwoodd passes on the bare NACK of a locked signer.
    if (path === '/api/slots/0' && locked) return answer(500, { error: 'ESP32 sent NACK' })
    if (path === '/api/slots/0') {
      return answer(200, [{ slot_index: 1, label: 'Damus', secret: '', allowed_methods: ['sign_event'], allowed_kinds: [], auto_approve: true, signing_approved: true }])
    }
    return answer(404, { error: 'not found' })
  })
  await page.goto('/#/')
  await page.getByText('Other ways to connect').click()
  await page.getByRole('button', { name: 'Connect to local bridge' }).click()
  await page.getByLabel('Local bridge address').fill(BRIDGE)
  await page.getByRole('button', { name: 'Connect', exact: true }).click()

  const card = page.locator('.signer-lead')
  await expect(card).toHaveText('Your signer is locked')
  const banner = page.getByRole('alert').filter({ hasText: 'Signer is locked' })
  await expect(banner).toContainText('Sapwood cannot do that through a bridge')
  await expect(page.getByText('Unlock the signer to see its apps.')).toBeVisible()
  expect(await page.getByText(/could not read/).count()).toBe(0)

  locked = false
  await expect(card).toHaveText('Your signer is live')
  await expect(page.locator('.app-card')).toContainText('Damus')
  await expect(banner).toHaveCount(0)
})
