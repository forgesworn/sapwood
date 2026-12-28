import { test, expect, type Page, type Route } from '@playwright/test'
import { nip19 } from 'nostr-tools'

const BRIDGE = 'http://bridge.local:3100'

const answer = (route: Route, status: number, body: unknown) => route.fulfill({
  status, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
  contentType: 'application/json', body: JSON.stringify(body),
})

/** Connect to a simulated heartwoodd. `reply` answers what is not the same for all. */
async function connect(page: Page, reply: (path: string, route: Route) => Promise<void> | undefined) {
  await page.route(`${BRIDGE}/**`, (route) => {
    const path = new URL(route.request().url()).pathname
    const given = reply(path, route)
    if (given) return given
    if (path === '/api/info') return answer(route, 200, { tier: 'hard', locked: false, relays: [], uptime_secs: 1 })
    if (path === '/api/approvals') return answer(route, 200, [])
    return answer(route, 404, { error: 'not found' })
  })
  await page.goto('/#/')
  await page.getByText('Other ways to connect').click()
  await page.getByRole('button', { name: 'Connect to local bridge' }).click()
  await page.getByLabel('Local bridge address').fill(BRIDGE)
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
}

const identity = (locked: boolean) => ({ slot: 0, label: 'daily', mode: 0, npub: nip19.npubEncode('c'.repeat(64)), locked })

test('a locked signer behind heartwoodd is called locked, and shows its apps once it unlocks', async ({ page }) => {
  let locked = true
  await connect(page, (path, route) => {
    if (path === '/api/status') return answer(route, 200, { masters: [identity(locked)], daemon: {} })
    // As heartwoodd passes on the bare NACK of a locked signer.
    if (path === '/api/slots/0' && locked) return answer(route, 500, { error: 'ESP32 sent NACK' })
    if (path === '/api/slots/0') {
      return answer(route, 200, [{ slot_index: 1, label: 'Damus', secret: '', allowed_methods: ['sign_event'], allowed_kinds: [], auto_approve: true, signing_approved: true }])
    }
  })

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

test('a signer behind heartwoodd is updated through it, and is waited for while it restarts', async ({ page }) => {
  const image = Buffer.from([0xe9, 1, 2, 3])
  await page.route('**/firmware/version.json', (route) => route.fulfill({
    json: { version: '9.0.0', boards: { 'heltec-v4': { version: '9.0.0', app: 'app.bin', ota: true, signature: 'ab'.repeat(64) } } },
  }))
  await page.route('**/firmware/v4/app.bin', (route) => route.fulfill({ body: image }))

  let version = '8.0.0'
  let back = true
  const sent: { body: Buffer | null; signature: string | undefined }[] = []
  await connect(page, (path, route) => {
    if (path === '/api/device/ota' && route.request().method() === 'POST') {
      sent.push({ body: route.request().postDataBuffer(), signature: route.request().headers()['x-firmware-signature'] })
      back = false
      return answer(route, 200, { ok: true })
    }
    if (path === '/api/device/ota') return answer(route, 200, {})
    if (!back && /^\/api\/(status|slots)/.test(path)) {
      return answer(route, 503, { error: 'the signer stopped answering; heartwoodd is reconnecting to it', reconnecting: true })
    }
    if (path === '/api/status') return answer(route, 200, { masters: [identity(false)], daemon: {}, signer: { board: 'heltec-v4', version } })
    if (path === '/api/slots/0') return answer(route, 200, [])
  })

  await expect(page.getByText('Firmware v9.0.0 is available. Your signer runs v8.0.0.')).toBeVisible()
  await page.getByRole('button', { name: 'Update it' }).click()
  const card = page.locator('.attention-card')
  await expect(card).toContainText('v9.0.0 is ready to install.')
  await card.getByRole('button', { name: 'Update' }).click()
  const firmware = page.locator('details').filter({ has: page.locator('h3', { hasText: /^Firmware$/ }) })
  await firmware.getByRole('button', { name: 'Update to v9.0.0' }).click()

  await expect(firmware).toContainText('Waiting for your signer to come back')
  expect(sent).toEqual([{ body: image, signature: 'ab'.repeat(64) }])
  await expect(page.getByText(/The bridge is waiting for its signer to come back/)).toBeVisible()

  version = '9.0.0'
  back = true
  await expect(firmware).toContainText('Your signer has restarted and reports v9.0.0.')
  await expect(firmware).toContainText('Your signer is up to date.')
  await expect(card).toHaveCount(0)
  await expect(page.getByText(/The bridge is waiting for its signer/)).toHaveCount(0)
})

test('an app is connected through a bridge, in step with the cards on its signer', async ({ page }) => {
  const link = `bunker://${'c'.repeat(64)}?relay=wss://relay.example&secret=${'5'.repeat(64)}`
  let apps: unknown[] = []
  /** The card on the signer. While it is up, the bridge has no turn to give. */
  let card: 'backup' | 'update' | null = null
  let hold = () => {}
  /** Another app's request reaches the signer just before the limits do. */
  let overtaken = true
  const sent: unknown[] = []
  await connect(page, (path, route) => {
    const method = route.request().method()
    if (path === '/api/status') return answer(route, 200, { masters: [identity(false)], daemon: {}, signer: { board: 'heltec-v4', version: '9.0.0' } })
    if (method === 'OPTIONS') {
      return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } })
    }
    if (!path.startsWith('/api/slots/0')) return
    if (card || (method === 'PUT' && overtaken)) {
      if (!card) overtaken = false
      return answer(route, 423, { error: 'device busy -- signing in progress' })
    }
    if (method !== 'GET') sent.push([method, path, route.request().postDataJSON()])
    if (method === 'POST') { card = 'backup'; return answer(route, 201, { slot_index: 0, label: 'Notes', secret: '5'.repeat(64) }) }
    if (method === 'PUT') {
      card = 'update'
      return new Promise<void>((resolve) => { hold = resolve }).then(() => {
        apps = [{ slot_index: 0, label: 'Notes', secret: '', current_pubkey: null, allowed_methods: ['get_public_key'], allowed_kinds: [1], auto_approve: true, signing_approved: false }]
        card = 'backup'
        return answer(route, 200, { ok: true })
      })
    }
    return answer(route, 200, path.endsWith('/uri') ? { bunker_uri: link } : apps)
  })

  await page.getByRole('button', { name: /Connect an app/ }).click()
  await page.getByPlaceholder('e.g. Damus on my phone').fill('Notes')
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Create connection' }).click()
  const banner = page.locator('.pairing-banner')
  await expect(banner).toContainText('Your signer is busy. If it shows “Export backup?”')
  card = null
  // A short press would refuse this card, so it is named however long the wait.
  await expect.poll(() => card).toBe('update')
  await expect(banner).toContainText('When it shows “Update Notes?”, hold its button for 2 seconds to approve.')
  await expect(page.getByRole('button', { name: 'Waiting for your signer…' })).toBeVisible()
  hold()
  // The app would get no answer while the signer has a card up.
  await expect(banner).toContainText('Your signer is busy.')
  await expect(page.getByText('Connection ready')).toHaveCount(0)
  card = null
  await expect(page.getByText('Connection ready')).toBeVisible()
  await expect(page.locator('.copy-uri')).toHaveText(link)
  await expect(banner).toHaveCount(0)
  await expect(page.locator('.app-card')).toContainText('Notes')
  expect(sent).toEqual([
    ['POST', '/api/slots/0', { label: 'Notes' }],
    ['PUT', '/api/slots/0/0', { allowed_methods: ['get_public_key', 'sign_event'], allowed_kinds: [1, 5, 6, 7, 30023, 30078], auto_approve: true }],
  ])
})

test('a bridge is given a passphrase for its backups, and then asked for one', async ({ page }) => {
  // As heartwoodd keeps it (`put_backup_passphrase` in its api.rs).
  let kept: string | null = null
  let damaged = false
  let madeAt: number | null = null
  let press: 'hold' | 'short' = 'short'
  let busy = 1
  await connect(page, (path, route) => {
    const method = route.request().method()
    if (method === 'OPTIONS') {
      return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } })
    }
    if (path === '/api/status') return answer(route, 200, { masters: [identity(false)], daemon: {}, signer: { board: 'heltec-v4', version: '9.0.0' } })
    if (path === '/api/slots/0') return answer(route, 200, [])
    if (path === '/api/backup/status') {
      const state = damaged ? 'unreadable' : kept ? 'set' : 'none'
      return answer(route, 200, { passphrase_state: state, version: madeAt && 1, last_modified: madeAt })
    }
    if (path === '/api/backup/passphrase') {
      const asked = route.request().postDataJSON()
      if (kept && asked.old_passphrase !== kept) return answer(route, 500, { error: 'old passphrase does not match' })
      kept = asked.new_passphrase
      return answer(route, 200, { ok: true })
    }
    if (path === '/api/backup/export') {
      if (busy-- > 0) return answer(route, 423, { error: 'device busy -- signing in progress' })
      if (press === 'short') return answer(route, 422, { error: 'declined' })
      madeAt = Date.UTC(2026, 11, 28, 12) / 1000
      return answer(route, 200, { version: 1 })
    }
  })
  await expect(page.locator('.signer-backup')).toHaveText('Last backup: never')
  await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
  await page.getByRole('button', { name: 'Device', exact: true }).click()

  const section = page.locator('details.section-row').filter({ has: page.locator('.section-row-title', { hasText: 'Backup' }) })
  await expect(section.locator('summary')).toContainText('Off: no passphrase set')
  await section.locator('summary').click()
  await section.getByLabel('New passphrase', { exact: true }).fill('the first one')
  // Longer than the poll, which must not clear what is being typed.
  await page.waitForTimeout(3500)
  await section.getByLabel('Confirm new passphrase').fill('the first one')
  await section.getByLabel('Confirm new passphrase').press('Enter')
  await expect(section).toContainText('Passphrase set. Press “Back up now”')
  await expect(section.locator('summary')).toContainText('None made yet')
  expect(kept).toBe('the first one')

  await section.getByRole('button', { name: 'Back up now' }).click()
  await expect(section.getByRole('alert')).toContainText('There is no new backup. ')
  press = 'hold'
  await section.getByRole('button', { name: 'Back up now' }).click()
  await expect(section).toContainText('Backup made.')
  await expect(section.locator('summary')).toContainText('Last backup')

  const change = async (current: string) => {
    await section.getByLabel('Current passphrase').fill(current)
    await section.getByLabel('New passphrase', { exact: true }).fill('the second one')
    await section.getByLabel('Confirm new passphrase').fill('the second one')
    await section.getByRole('button', { name: 'Change passphrase' }).click()
  }
  await change('not that one')
  await expect(section.getByRole('alert')).toHaveText('That is not the current passphrase, so nothing was changed.')
  expect(kept).toBe('the first one')
  await change('the first one')
  await expect(section).toContainText('Passphrase changed.')
  expect(kept).toBe('the second one')

  damaged = true
  await expect(section.locator('summary')).toContainText('Off: passphrase unreadable')
  await expect(section).toContainText('delete backup-passphrase.json')
  await expect(section.getByRole('textbox')).toHaveCount(0)
})

/** As a software signer lists an identity (`list_masters` in heartwoodd's soft.rs). */
const softIdentity = (index: number, label: string) => ({
  index, label, npub: nip19.npubEncode(String(index + 1).repeat(64)), pubkey: String(index + 1).repeat(64), mode: 'soft', slot_count: 1,
})
const softApp = (label: string) => ({
  slot_index: 0, label, secret: '', current_pubkey: 'd'.repeat(64), allowed_methods: ['nip44_decrypt'], allowed_kinds: [], auto_approve: true, signing_approved: false,
})

test('a software signer: what waits for its owner, and which identity it is for', async ({ page }) => {
  let identities = [softIdentity(0, 'personal'), softIdentity(1, 'work')]
  let waiting = [{
    id: 'a1', method: 'connect', event_kind: null, content_preview: '', slot_label: 'Notes', master_slot: 1,
    client_pubkey: `1a2b3c4d${'0'.repeat(48)}5e6f7a8b`, replaces_oldest: true, age_secs: 1,
  }]
  const sent: unknown[] = []
  let finishChange = () => {}
  await connect(page, (path, route) => {
    const method = route.request().method()
    if (path === '/api/info') return answer(route, 200, { tier: 'soft', locked: false, relays: [], uptime_secs: 1 })
    if (path === '/api/status') return answer(route, 200, { masters: identities, daemon: {} })
    if (path === '/api/approvals') return answer(route, 200, waiting)
    if (method !== 'GET' && method !== 'OPTIONS') sent.push([method, path, route.request().postDataJSON()])
    if (path === '/api/approvals/a1' && method === 'POST') { waiting = []; return answer(route, 200, { ok: true }) }
    if (path === '/api/masters/1' && method === 'DELETE') { identities = identities.slice(0, 1); return answer(route, 200, { ok: true }) }
    if (path === '/api/slots/1/0' && method === 'PUT') {
      return new Promise<void>((resolve) => { finishChange = resolve }).then(() => answer(route, 200, softApp('Diary')))
    }
    if (method === 'OPTIONS') {
      return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } })
    }
    if (path === '/api/slots/0') return answer(route, 200, [softApp('Notes')])
    if (path === '/api/slots/1') return answer(route, 200, [softApp('Diary')])
  })

  const list = page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Pending approval' }) })
  await expect(list).toContainText('New device for Notes')
  await expect(list).toContainText('as work')
  await expect(list).toContainText('This pairing is full, so approving it removes the oldest device.')
  await list.getByRole('button', { name: 'Approve' }).click()
  await expect(list).toHaveCount(0)
  expect(sent.splice(0)).toEqual([['POST', '/api/approvals/a1', { action: 'approve' }]])

  // The second identity has apps of its own.
  const app = page.locator('.app-card')
  await expect(app).toContainText('Each signature waits for your approval in Sapwood.')
  await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
  await page.getByLabel('Identity apps sign as').selectOption({ label: 'work' })
  await expect(app.getByRole('textbox').first()).toHaveValue('Diary')
  await expect(page.getByLabel('Identity apps sign as')).toHaveValue('1')

  // Nothing says to hold a button while a change is on its way.
  const automatic = app.getByRole('button', { name: 'AUTO' })
  await automatic.click()
  await expect(automatic).toBeDisabled()
  expect(await page.getByText(/hold its button/).count()).toBe(0)
  finishChange()
  await expect(automatic).toBeEnabled()
  expect(sent.splice(0)).toEqual([['PUT', '/api/slots/1/0', { auto_approve: false }]])

  // Removing one asks about that one, and says that nothing else will.
  await page.getByRole('button', { name: 'Identity', exact: true }).click()
  const work = page.locator('.id-card').filter({ hasText: 'work' })
  await expect(work).toContainText('SLOT 1')
  await work.getByRole('button', { name: 'Remove…' }).click()
  await expect(page.locator('.remove-confirm')).toHaveCount(1)
  await expect(work).toContainText('This deletes the key of work straight away, and nothing else will ask.')
  await work.getByRole('button', { name: 'Remove it' }).click()
  await expect(page.locator('.id-card')).toHaveCount(1)
  await expect(page.locator('.id-card')).toContainText('personal')
  expect(sent).toEqual([['DELETE', '/api/masters/1', null]])
})
