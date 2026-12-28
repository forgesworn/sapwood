import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, within, waitFor } from '@testing-library/svelte'
import { tick } from 'svelte'
import { nip19 } from 'nostr-tools'
import Home from './Home.svelte'
import { device, connectRelay, getFirmwareVersion, reconnectRelay, refreshSlots, mgmtApproveSigning, mgmtClientUri, mgmtRevokeClient, mgmtUpdateClient } from '../lib/device.svelte.js'
import { rememberDevice, setDeviceLabel } from '../lib/known-devices.js'
import { importOperatorMnemonic, peekOperatorPubHex } from '../lib/op-mgmt.js'
import { DEFAULT_SIGNER_RELAYS, setDefaultSignerRelays } from '../lib/wizard.js'
import { copyText } from '../lib/clipboard.js'
import { markPairingBackupStale } from '../lib/pairing-backup.js'

const HEX = 'c'.repeat(64)
const NPUB = nip19.npubEncode(HEX)
const FINGERPRINT = 'f'.repeat(64)

// device.svelte is mocked (no transport); known-devices is REAL so rename persists.
// The factory is hoisted, so it must not reference top-level consts — masters
// are set in beforeEach instead.
vi.mock('../lib/device.svelte.js', async () => ({
  forgetSlotsUnless: vi.fn(),
  device: (await import('../lib/reactive-mock.svelte.js')).reactive({ connected: true, mode: 'relay', error: null, statusError: null, identitiesRead: false, masters: [], slots: [], approvals: [], softwareSigner: false, vaultUnlockRequest: null, vaultRelayTarget: null, vaultReconnect: null, connectionGeneration: 0 }),
  refreshSlots: vi.fn(),
  refreshMasters: vi.fn().mockResolvedValue(undefined),
  disconnect: vi.fn().mockResolvedValue(undefined),
  mgmtApproveSigning: vi.fn().mockResolvedValue(undefined),
  mgmtRevokeClient: vi.fn().mockResolvedValue(undefined),
  mgmtUpdateClient: vi.fn().mockResolvedValue(undefined),
  mgmtClientUri: vi.fn().mockResolvedValue('bunker://abc?relay=wss%3A%2F%2Fr&secret=secret'),
  mgmtCanApproveSigning: vi.fn(() => true),
  getFirmwareVersion: vi.fn().mockResolvedValue(null),
  // Pulled in transitively by FirstIdentity (rendered only in the no-master case).
  serialTransport: { sendAndReceive: vi.fn() },
  connectRelay: vi.fn().mockResolvedValue(undefined),
  reconnectRelay: vi.fn().mockResolvedValue(undefined),
  // Pulled in by VaultUnlock (rendered only while the signer is locked).
  ensureBridgeAuth: vi.fn().mockResolvedValue(undefined),
  forgetBridgeAuth: vi.fn(),
  sendVaultKeyOverRelay: vi.fn().mockResolvedValue(undefined),
  vaultRelayDevicePub: () => '',
}))

vi.mock('../lib/clipboard.js', () => ({
  copyText: vi.fn().mockResolvedValue(true),
}))

beforeEach(() => {
  localStorage.clear()
  ;(device as { masters: unknown[] }).masters = [
    { slot: 0, label: 'master', mode: -1, modeLabel: 'WIFI', npub: NPUB },
  ]
  ;(device as { slots: unknown[] }).slots = []
  device.error = null
  device.statusError = null
  vi.mocked(refreshSlots).mockClear()
  vi.mocked(mgmtApproveSigning).mockClear()
  vi.mocked(mgmtClientUri).mockClear()
  vi.mocked(mgmtRevokeClient).mockClear()
  vi.mocked(mgmtUpdateClient).mockClear()
  vi.mocked(copyText).mockClear()
})

describe('Home', () => {
  it('shows the signer with a friendly default name and abbreviated address', () => {
    render(Home)
    expect(screen.getByText('Your signer is live')).toBeTruthy()
    expect(screen.getByText('Your signer')).toBeTruthy()
    expect(screen.getByText(/^npub1/)).toBeTruthy()
  })

  it.each([
    ['worked', null, 'Your signer is live'],
    ['failed', 'timeout waiting for device (get_status)', 'Last check failed'],
  ])('says so when the last status check %s', (_how, statusError, lead) => {
    device.statusError = statusError
    render(Home)
    expect(document.querySelector('.signer-lead')?.textContent).toBe(lead)
  })

  it('prefers a saved device label over the default', () => {
    setDeviceLabel(HEX, "bark's signer")
    render(Home)
    expect(screen.getByText("bark's signer")).toBeTruthy()
  })

  it('shows the empty state when no apps are connected', () => {
    render(Home)
    expect(screen.getByText(/No apps connected yet/)).toBeTruthy()
  })

  it('lists connected apps and can allow signing on an unapproved one', async () => {
    ;(device as { slots: unknown[] }).slots = [
      { slot_index: 1, label: 'Damus', current_pubkey: 'd'.repeat(64), signing_approved: false, allowed_kinds: [], auto_approve: false, secret_fingerprint: FINGERPRINT },
    ]
    render(Home)
    expect(screen.getByText('Damus')).toBeTruthy()
    await fireEvent.click(screen.getByText('Allow signing'))
    expect(vi.mocked(mgmtApproveSigning)).toHaveBeenCalledWith(1, FINGERPRINT)
  })

  it('never offers legacy unrestricted approval for a strict crypto-only app', () => {
    ;(device as { slots: unknown[] }).slots = [{
      slot_index: 2,
      label: 'Messages reader',
      current_pubkey: 'e'.repeat(64),
      signing_approved: false,
      strict_permissions: true,
      allowed_methods: ['get_public_key', 'nip44_decrypt'],
      allowed_kinds: [],
      auto_approve: true,
      secret_fingerprint: FINGERPRINT,
    }]

    render(Home)

    expect(screen.getByText('no signing')).toBeTruthy()
    expect(screen.getByText(/exact policy does not include signing/)).toBeTruthy()
    expect(screen.queryByText('Allow signing')).toBeNull()
    expect(vi.mocked(mgmtApproveSigning)).not.toHaveBeenCalled()
  })

  it('says once, not on every app, that a permission is no proof of a connection', () => {
    const app = { current_pubkey: 'p'.repeat(64), signing_approved: true, allowed_kinds: [], auto_approve: true }
    const waiting = { ...app, slot_index: 3, label: 'Coracle', current_pubkey: null, signing_approved: false }
    ;(device as { slots: unknown[] }).slots = [{ ...app, slot_index: 1, label: 'Primal' }, { ...app, slot_index: 2, label: 'Damus' }, waiting]
    const view = render(Home)
    expect(screen.getAllByText(/do not show whether an app is connected now/)).toHaveLength(1)
    view.unmount()
    ;(device as { slots: unknown[] }).slots = [waiting] // which is plainly not connected
    render(Home)
    expect(screen.queryByText(/do not show whether an app is connected now/)).toBeNull()
  })

  it.each<[string, object, string, RegExp | null, RegExp | null]>([
    ['an app still to connect', { current_pubkey: null, signing_approved: false }, 'waiting', /Waiting for the app to connect/, /Waiting for the app to connect/],
    ['an app that may not sign yet', { signing_approved: false }, 'paired', /asks for its button when the app tries/, /asks for its button when the app tries/],
    ['an app that asks', { auto_approve: false }, 'asks each time', /read messages until set to automatic/, /read messages until set to automatic/],
    // Its permissions, below, say that. Over a bridge there are none.
    ['an automatic app', {}, 'automatic', null, /without asking/],
  ])('says what %s may do, over the cable and over a bridge', (_, more, badge, inline, bridge) => {
    ;(device as { slots: unknown[] }).slots = [
      { slot_index: 1, label: 'Primal', current_pubkey: 'p'.repeat(64), signing_approved: true, allowed_methods: ['sign_event'], allowed_kinds: [], auto_approve: true, ...more },
    ]
    for (const [mode, line] of [['serial', inline], ['http', bridge]] as const) {
      ;(device as { mode: string }).mode = mode
      const { container, unmount } = render(Home)
      expect(container.querySelector('.app-badge')?.textContent).toBe(badge)
      const lines = [...container.querySelectorAll('.app-state')].map((el) => el.textContent ?? '')
      expect(lines).toHaveLength(line ? 1 : 0)
      if (line) expect(lines[0]).toMatch(line)
      unmount()
    }
  })

  it.each([
    ['one still to connect', { current_pubkey: null, signing_approved: false }, 'waiting', 'Waiting for the app to connect with the link.'],
    ['one whose signatures wait', { signing_approved: false }, 'paired', 'Each signature waits for your approval in Sapwood.'],
    ['one that must ask for all', { signing_approved: false, auto_approve: false }, 'asks each time', 'Each request, reading messages included, waits for your approval in Sapwood.'],
    ['one that may sign, but asks', { auto_approve: false }, 'asks each time', 'Each request, reading messages included, waits for your approval in Sapwood.'],
    ['an automatic one', {}, 'automatic', 'Signs what it is allowed to without asking.'],
  ])('says what an app on a software signer may do: %s', (_, more, badge, line) => {
    Object.assign(device, { mode: 'http', softwareSigner: true, slots: [
      { slot_index: 1, label: 'Primal', current_pubkey: 'p'.repeat(64), signing_approved: true, allowed_methods: [], allowed_kinds: [], auto_approve: true, ...more },
    ] })
    const { container } = render(Home)
    expect(container.querySelector('.app-badge')?.textContent).toBe(badge)
    expect([...container.querySelectorAll('.app-state')].map((el) => el.textContent)).toEqual([line])
    Object.assign(device, { mode: 'relay', softwareSigner: false })
  })

  it('does not send the owner of a software signer for a cable or a backup it cannot have', async () => {
    markPairingBackupStale(NPUB)
    Object.assign(device, { mode: 'http', identitiesRead: true })
    const { container } = render(Home)
    expect(screen.getByText('Last backup: never')).toBeTruthy()
    expect(screen.getByText('Back up your app pairings')).toBeTruthy()
    device.softwareSigner = true
    await tick()
    expect(container.textContent).not.toMatch(/backup|Back up/)

    device.masters = []
    await tick()
    expect(screen.getByText('This signer needs an identity')).toBeTruthy()
    expect(container.textContent).toMatch(/Sapwood cannot add an identity to a software signer\./)
    expect(container.textContent).not.toMatch(/cable|USB/)
    device.softwareSigner = false
    await tick()
    expect(container.textContent).toMatch(/USB\s+cable/)
    Object.assign(device, { mode: 'relay', identitiesRead: false })
  })

  it('goes by the backups a bridge makes itself', async () => {
    markPairingBackupStale(NPUB)
    const onadvanced = vi.fn()
    Object.assign(device, { mode: 'http', identitiesRead: true, bridgeBackup: { passphrase: 'none', madeAt: null } })
    const { container } = render(Home, { onadvanced })
    const text = () => container.textContent!.replace(/\s+/g, ' ')
    expect(text()).toContain('Last backup: never')
    expect(text()).toContain('App pairings changed, and the bridge makes no backups until it has a passphrase.')
    expect(text()).not.toMatch(/this browser has never recorded|fresh export|USB|cable/)
    await fireEvent.click(screen.getByRole('button', { name: /^Set a passphrase/ }))
    expect(onadvanced).toHaveBeenCalledWith('device')

    Object.assign(device, { bridgeBackup: { passphrase: 'unreadable', madeAt: null } })
    await tick()
    expect(text()).toContain('cannot read its backup passphrase, so it makes no backups.')
    expect(screen.getByRole('button', { name: /^How to fix it/ })).toBeTruthy()

    // The browser's own mark is cleared only by an export over USB.
    Object.assign(device, { bridgeBackup: { passphrase: 'set', madeAt: Date.UTC(2026, 11, 28, 12) } })
    await tick()
    expect(text()).toMatch(/Last backup: .*2026/)
    expect(screen.queryByText('Back up your app pairings')).toBeNull()
    Object.assign(device, { mode: 'relay', identitiesRead: false, bridgeBackup: null })
  })

  it('does not talk of disconnecting while it allows signing', async () => {
    ;(device as { slots: unknown[] }).slots = [
      { slot_index: 1, label: 'Primal', current_pubkey: 'p'.repeat(64), signing_approved: false, allowed_methods: ['sign_event'], allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT },
    ]
    let done!: () => void
    vi.mocked(mgmtApproveSigning).mockImplementationOnce(() => new Promise((resolve) => { done = () => resolve(undefined as never) }))
    const { container } = render(Home)
    const card = within(container.querySelector<HTMLElement>('.app-card')!)
    await fireEvent.click(card.getByText('Allow signing'))
    expect(card.getByText('Allowing…')).toBeTruthy()
    expect(card.queryByText(/Disconnect this app|Disconnecting/)).toBeNull()
    expect((card.getByText('Disconnect') as HTMLButtonElement).disabled).toBe(true)
    done()
    await waitFor(() => expect(card.getByText('Allow signing')).toBeTruthy())
  })

  it('shows nothing, and reports nothing, when the identity is switched before the link arrives', async () => {
    const d = device as { slots: unknown[]; selectedSlot?: number; error: string | null }
    const slot = { slot_index: 4, label: 'Primal', current_pubkey: 'p'.repeat(64), signing_approved: true, allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT }
    for (const settle of ['resolve', 'reject'] as const) {
      d.selectedSlot = 0
      d.slots = [slot]
      let finish!: () => void
      vi.mocked(mgmtClientUri).mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => (settle === 'resolve' ? resolve('bunker://abc?relay=wss%3A%2F%2Fr&secret=old') : reject(new Error('discarded')))
      }))
      const view = render(Home)
      await fireEvent.click(screen.getByText('Reconnect app'))
      d.selectedSlot = 1
      finish()
      await new Promise((done) => setTimeout(done))
      expect(screen.queryByRole('img', { name: 'Pairing QR code' })).toBeNull()
      expect(screen.queryByText(/^bunker:/)).toBeNull()
      expect(copyText).not.toHaveBeenCalled()
      expect(d.error).toBeFalsy()
      view.unmount()
    }
    delete d.selectedSlot
  })

  it('recovers an existing automatic connection without granting or revoking permissions', async () => {
    ;(device as { slots: unknown[] }).slots = [{
      slot_index: 4, label: 'Cambium', current_pubkey: 'c'.repeat(64), signing_approved: true,
      allowed_methods: ['sign_event', 'nip44_decrypt'], allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT,
    }]
    render(Home)
    const card = screen.getByText('Cambium').closest('.app-card') as HTMLElement
    expect(mgmtClientUri).not.toHaveBeenCalled()
    await fireEvent.click(within(card).getByText('Reconnect app'))
    const recovery = screen.getByRole('region', { name: 'Reconnect Cambium' })
    // The signer's card says ADD DEVICE since 0.18.0-beta.13, and said rebind before.
    expect(within(recovery).getByText(/hold its button to approve the new device/).textContent)
      .toContain('If Heartwood shows ADD DEVICE (rebind on older firmware), hold its button')
    await waitFor(() => expect(within(recovery).getByRole('img', { name: 'Pairing QR code' })).toBeTruthy())
    // To select by hand where a page may not write to the clipboard.
    expect(within(recovery).getByText('bunker://abc?relay=wss%3A%2F%2Fr&secret=secret')).toBeTruthy()
    await fireEvent.click(within(recovery).getByText('Copy pairing link'))
    expect(mgmtClientUri).toHaveBeenCalledWith(4, FINGERPRINT)
    expect(copyText).toHaveBeenCalledWith('bunker://abc?relay=wss%3A%2F%2Fr&secret=secret')
    expect(mgmtUpdateClient).not.toHaveBeenCalled()
    expect(mgmtApproveSigning).not.toHaveBeenCalled()
    expect(mgmtRevokeClient).not.toHaveBeenCalled()
    await fireEvent.click(within(recovery).getByText('Close'))
    expect(screen.queryByRole('img', { name: 'Pairing QR code' })).toBeNull()
  })

  it('over a bridge, shows a device that waits for the owner, and the help says where to look', async () => {
    const d = device as unknown as { mode: string; slots: unknown[]; approvals: unknown[] }
    d.mode = 'http'
    d.slots = [{
      slot_index: 4, label: 'Notes', current_pubkey: 'c'.repeat(64), signing_approved: true,
      allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT,
    }]
    render(Home)
    expect(screen.queryByRole('heading', { name: 'Pending approval' })).toBeNull()
    await fireEvent.click(screen.getByText('Reconnect app'))
    const help = screen.getByRole('region', { name: 'Reconnect Notes' })
    expect(help.textContent).toContain('ADD DEVICE')
    expect(help.textContent).not.toContain('Pending approval')
    device.softwareSigner = true
    await tick()
    expect(help.textContent).toMatch(/Approve the new device here within a minute, under Pending approval\./)
    expect(help.textContent).not.toMatch(/ADD DEVICE|button/)
    device.softwareSigner = false
    d.approvals = [{
      id: 'a1', method: 'connect', event_kind: null, content_preview: '', slot_label: 'Notes', master_slot: 0,
      client_pubkey: 'a'.repeat(64), replaces_oldest: false, age_secs: 0,
    }]
    await tick()
    expect(screen.getByRole('heading', { name: 'Pending approval' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy()
    d.mode = 'relay'
    d.approvals = []
  })

  it('shows an app still to connect its link again, without the steps for one that has, and hides it', async () => {
    ;(device as { slots: unknown[] }).slots = [{
      slot_index: 4, label: 'Cambium', current_pubkey: null, signing_approved: true,
      allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT,
    }]
    render(Home)
    await fireEvent.click(screen.getByText('Show link'))
    const panel = screen.getByRole('region', { name: 'Pairing link for Cambium' })
    await waitFor(() => expect(within(panel).getByRole('img', { name: 'Pairing QR code' }).querySelector('svg')).toBeTruthy())
    expect(within(panel).getByText('bunker://abc?relay=wss%3A%2F%2Fr&secret=secret')).toBeTruthy()
    expect(within(panel).queryByText(/hold its button/)).toBeNull()
    expect(mgmtClientUri).toHaveBeenCalledWith(4, FINGERPRINT)
    await fireEvent.click(screen.getByText('Hide link'))
    expect(screen.queryByRole('img', { name: 'Pairing QR code' })).toBeNull()
  })

  it('shows an app its persona, and asks for it rather than showing a link that may be wrong', async () => {
    const PERSONA = 'b'.repeat(64)
    ;(device as { masters: unknown[] }).masters = [
      { slot: 0, label: 'master', mode: -1, modeLabel: 'WIFI', npub: NPUB },
      { slot: 0, label: 'work', mode: -1, modeLabel: 'WIFI', npub: nip19.npubEncode(PERSONA), persona: true },
    ]
    ;(device as { selectedSlot?: number }).selectedSlot = 0
    const slot = { current_pubkey: null, signing_approved: false, allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT }
    ;(device as { slots: unknown[] }).slots = [
      { ...slot, slot_index: 1, label: 'Known', bound_identity: PERSONA },
      { ...slot, slot_index: 2, label: 'Unknown' },
    ]
    vi.mocked(mgmtClientUri).mockResolvedValue(`bunker://${HEX}?relay=wss%3A%2F%2Fr&secret=s`)
    render(Home)
    expect(screen.getByText('Uses work (persona).')).toBeTruthy()
    const card = screen.getByText('Unknown').closest('.app-card') as HTMLElement
    expect(within(card).getByText(/^Uses master, unless it was paired with a persona/)).toBeTruthy()

    await fireEvent.click(within(card).getByText('Show link'))
    const pick = await within(card).findByLabelText('This link connects as')
    expect((pick as HTMLSelectElement).value).toBe('')
    expect(within(card).queryByRole('img', { name: 'Pairing QR code' })).toBeNull()
    expect(within(card).queryByText('Copy pairing link')).toBeNull()
    await fireEvent.change(pick, { target: { value: PERSONA } })
    await fireEvent.click(within(card).getByText('Copy pairing link'))
    expect(copyText).toHaveBeenCalledWith(`bunker://${PERSONA}?relay=wss%3A%2F%2Fr&secret=s`)
    vi.mocked(mgmtClientUri).mockResolvedValue('bunker://abc?relay=wss%3A%2F%2Fr&secret=secret')
    delete (device as { selectedSlot?: number }).selectedSlot
  })

  it('does not offer a recovery QR when the existing link has no relay', async () => {
    ;(device as { slots: unknown[] }).slots = [{
      slot_index: 4, label: 'Cambium', current_pubkey: 'c'.repeat(64), signing_approved: true,
      allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT,
    }]
    vi.mocked(mgmtClientUri).mockResolvedValueOnce('bunker://abc?secret=secret')
    render(Home)
    await fireEvent.click(screen.getByText('Reconnect app'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('no relay'))
    expect(screen.queryByRole('img', { name: 'Pairing QR code' })).toBeNull()
    expect(screen.queryByText('Copy pairing link')).toBeNull()
  })

  it('does not reveal a pairing link returned after recovery is closed', async () => {
    ;(device as { slots: unknown[] }).slots = [{
      slot_index: 4, label: 'Cambium', current_pubkey: 'c'.repeat(64), signing_approved: true,
      allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT,
    }]
    let resolve!: (uri: string) => void
    vi.mocked(mgmtClientUri).mockImplementationOnce(() => new Promise(done => { resolve = done }))
    render(Home)
    await fireEvent.click(screen.getByText('Reconnect app'))
    await fireEvent.click(screen.getByText('Close'))
    resolve('bunker://abc?relay=wss%3A%2F%2Fr&secret=secret')
    await Promise.resolve()
    expect(screen.queryByRole('region', { name: 'Reconnect Cambium' })).toBeNull()
    expect(copyText).not.toHaveBeenCalled()
  })

  it('renames the signer and persists it', async () => {
    render(Home)
    await fireEvent.click(screen.getByLabelText('Rename signer'))
    const input = screen.getByPlaceholderText('Name this signer') as HTMLInputElement
    await fireEvent.input(input, { target: { value: 'home rig' } })
    await fireEvent.click(screen.getByText('Save'))
    expect(screen.getByText('home rig')).toBeTruthy()
  })

  it('shows the connection + Disconnect in the signer card (no separate panel)', () => {
    render(Home)
    expect(screen.getByText(/Connected over/)).toBeTruthy()
    expect(screen.getByText('Disconnect')).toBeTruthy()
  })

  it('confirms in-app before disconnecting an app (no native dialog)', async () => {
    ;(device as { slots: unknown[] }).slots = [
      { slot_index: 2, label: 'Amethyst', current_pubkey: 'e'.repeat(64), signing_approved: true, allowed_kinds: [], auto_approve: true, secret_fingerprint: FINGERPRINT },
    ]
    render(Home)
    const card = screen.getByText('Amethyst').closest('.app-card') as HTMLElement
    await fireEvent.click(within(card).getByText('Disconnect'))
    // Inline confirmation appears; nothing is revoked until confirmed.
    expect(screen.getByText(/Disconnect this app\?.*No button press is needed.*pair it again/)).toBeTruthy()
    expect(vi.mocked(mgmtRevokeClient)).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByText('Yes, disconnect'))
    expect(vi.mocked(mgmtRevokeClient)).toHaveBeenCalledWith(2, FINGERPRINT)
  })

  describe('with two operator keys in this browser', () => {
    const WORDS = ['abandon '.repeat(11) + 'about', 'legal winner thank year wave sausage worth useful legal winner thank yellow']
    const signer = device as unknown as Record<string, unknown>
    const shown = () => [...document.querySelectorAll('.backup-words li')].map((li) => li.lastChild?.textContent).join(' ')
    let trusted = ''
    beforeEach(() => {
      trusted = importOperatorMnemonic(WORDS[0]!).pubHex
      importOperatorMnemonic(WORDS[1]!) // the main one
    })
    afterEach(() => { Object.assign(signer, { mode: 'relay', operatorPub: '', relayStatus: null, usbNetworkSupport: 'unknown', usbNetworkState: null }) })

    it.each([
      ['WiFi', () => ({ mode: 'relay', relayStatus: {}, operatorPub: trusted })],
      ['USB', () => ({ mode: 'serial', usbNetworkSupport: 'supported', usbNetworkState: { configured: true, op_mgmt: trusted } })],
    ])('shows the words of the one that a signer on %s trusts', async (_, connection) => {
      Object.assign(signer, connection())
      render(Home)
      await fireEvent.click(screen.getByText('Show my recovery phrase'))
      expect(shown()).toBe(WORDS[0]!.trim())
      await fireEvent.click(screen.getByText("I've written it down"))
      expect(screen.queryByText('Back up your operator key')).toBeNull()

      // The other one is still to be written down, for a signer that trusts it.
      Object.assign(signer, { mode: 'relay', relayStatus: {}, operatorPub: peekOperatorPubHex() })
      await tick()
      await fireEvent.click(screen.getByText('Show my recovery phrase'))
      expect(shown()).toBe(WORDS[1])
    })

    it('asks for no backup of a key that this signer does not trust', () => {
      Object.assign(signer, { mode: 'serial', usbNetworkSupport: 'supported', usbNetworkState: { configured: true, op_mgmt: 'f'.repeat(64) } })
      render(Home)
      expect(screen.queryByText('Back up your operator key')).toBeNull()
    })
  })

  it('nudges an operator-key backup until confirmed, then stays quiet', async () => {
    const first = render(Home)
    expect(screen.getByText('Back up your operator key')).toBeTruthy()
    // Reveal, confirm, and the card goes away…
    await fireEvent.click(screen.getByText(/Show my (recovery phrase|operator secret)/))
    await fireEvent.click(screen.getByText("I've written it down"))
    expect(screen.queryByText('Back up your operator key')).toBeNull()
    // …and stays away on the next visit (persisted per key).
    first.unmount()
    render(Home)
    expect(screen.queryByText('Back up your operator key')).toBeNull()
  })

  it.each([
    ['Disconnect', 'Yes, disconnect', mgmtRevokeClient],
    ['Ask each time', null, mgmtUpdateClient],
  ])('a retry of "%s" clears the error before it', async (label, confirm, change) => {
    ;(device as { mode: string }).mode = 'relay'
    ;(device as { slots: unknown[] }).slots = [
      { slot_index: 2, label: 'Coracle', current_pubkey: 'b'.repeat(64), allowed_methods: [], allowed_kinds: [], auto_approve: true, signing_approved: true, secret_fingerprint: FINGERPRINT },
    ]
    device.error = null
    vi.mocked(change).mockRejectedValueOnce(new Error('refused'))
    const { container } = render(Home)
    // The signer card has a Disconnect of its own.
    const row = within(container.querySelector<HTMLElement>('.app-card')!)
    const attempt = async () => {
      await fireEvent.click(await row.findByText(label))
      if (confirm) await fireEvent.click(row.getByText(confirm))
    }
    await attempt()
    await waitFor(() => expect(device.error).toBe('refused'))
    await attempt()
    expect(change).toHaveBeenCalledTimes(2)
    expect(device.error).toBeNull()
  })

  it.each([
    [null, ['⚠ no answer']],
    ['refused', ['⚠ no answer']],
    ['no answer', []],
  ])('says why WiFi went quiet, unless the error above says the same: %s', (error, shown) => {
    device.error = error
    device.statusError = 'no answer'
    const { container } = render(Home)
    expect([...container.querySelectorAll('.home-error-msg')].map((el) => el.textContent)).toEqual(shown)
  })

  it('leads with guided setup when the device has no identity yet (over USB)', () => {
    ;(device as { masters: unknown[] }).masters = []
    ;(device as { mode: string }).mode = 'serial'
    render(Home)
    expect(screen.getByText("Let's give your signer its identity")).toBeTruthy()
    // The connect-an-app hero is hidden until there is an identity to connect to.
    expect(screen.queryByText('Your signer is live')).toBeNull()
  })

  it('asks for a USB cable when there is no identity and no USB link', () => {
    ;(device as { masters: unknown[] }).masters = []
    ;(device as { mode: string }).mode = 'http'
    device.identitiesRead = true
    device.statusError = 'no app list' // which says nothing of the identities
    render(Home)
    expect(screen.getByText('This signer needs an identity')).toBeTruthy()
  })

  it.each([
    ['are still being read', null, 1],
    ['could not be read', 'the signer is silent', 0],
  ])('does not call a signer empty when its identities %s', (_what, statusError, reading) => {
    ;(device as { masters: unknown[] }).masters = []
    ;(device as { mode: string }).mode = 'http'
    device.identitiesRead = false
    device.statusError = statusError
    render(Home)
    expect(screen.queryByText('This signer needs an identity')).toBeNull()
    expect(screen.queryAllByText('Reading this signer’s identities…')).toHaveLength(reading)
    expect(screen.getByText('Connected over a bridge')).toBeTruthy()
  })

  it('shows a reaching-over-internet state (not "needs an identity") while relay status is pending', () => {
    ;(device as { masters: unknown[] }).masters = []
    ;(device as { mode: string }).mode = 'relay'
    ;(device as { relayStatus: unknown }).relayStatus = null
    render(Home)
    expect(screen.getByText('Reaching your signer over the internet…')).toBeTruthy()
    expect(screen.queryByText('This signer needs an identity')).toBeNull()
  })

  it('diagnoses relay/operator mismatch (not "needs an identity") when the device never answers', async () => {
    const onadvanced = vi.fn()
    ;(device as { masters: unknown[] }).masters = []
    ;(device as { mode: string }).mode = 'relay'
    ;(device as { relayStatus: unknown }).relayStatus = null
    device.statusError = 'timeout waiting for device (get_status)'
    ;(device as { portInfo: string }).portInfo = 'npub1cc…cc · wss://relay.trotters.cc'
    ;(device as { operatorPub: string }).operatorPub = '1'.repeat(64)
    render(Home, { props: { onadvanced } })
    expect(screen.getByText("Connected to the relay, but your signer isn't answering")).toBeTruthy()
    expect(screen.getByText(/Most important check: operator key/)).toBeTruthy()
    expect(screen.getByText(/11111111…11111111/)).toBeTruthy()
    expect(screen.getByText(/Operator-key mismatch/)).toBeTruthy()
    expect(screen.queryByText('This signer needs an identity')).toBeNull()
    await fireEvent.click(screen.getByText('Restore operator key'))
    expect(onadvanced).toHaveBeenCalledWith('identity')
  })

  it.each([
    ['is not connected', 'none', 'could not connect to any relay'],
    ['has connected by cable meanwhile', 'serial', null],
  ] as const)('a WiFi retry that fails says why if the owner %s', async (_what, mode, shown) => {
    ;(device as { masters: unknown[] }).masters = []
    ;(device as { mode: string }).mode = 'relay'
    ;(device as { relayStatus: unknown }).relayStatus = null
    device.statusError = 'timeout waiting for device (get_status)'
    vi.mocked(reconnectRelay).mockImplementationOnce(async () => {
      device.mode = mode
      device.connected = mode === 'serial'
      throw new Error('could not connect to any relay')
    })
    try {
      render(Home)
      await fireEvent.click(screen.getByText('Retry connection'))
      await expect(vi.mocked(reconnectRelay).mock.results.at(-1)?.value).rejects.toThrow()
      await tick()
      expect(device.error).toBe(shown)
    } finally {
      device.mode = 'relay'
      device.connected = true
    }
  })
})

describe('Home: newer firmware for a signer behind a bridge', () => {
  it.each([
    ['that names its board', { board: 'heltec-v4', version: '0.17.0' }, true],
    ['that does not', null, false],
  ])('%s: offered %s', async (_what, bridgeSigner, offered) => {
    const get = vi.fn(async () => new Response(JSON.stringify({ version: '0.18.0', boards: { 'heltec-v4': { ota: true } } })))
    vi.stubGlobal('fetch', get)
    Object.assign(device, { mode: 'http', masters: [{ slot: 0, label: 'master', npub: NPUB }], bridgeSigner })
    try {
      render(Home)
      const settled = () => new Promise((done) => setTimeout(done, 50))
      await settled()
      expect(!!screen.queryByText('Firmware v0.18.0 is available. Your signer runs v0.17.0.')).toBe(offered)
      // The bridge says it again every three seconds.
      device.bridgeSigner = bridgeSigner && { ...bridgeSigner }
      await settled()
      expect(get).toHaveBeenCalledTimes(offered ? 1 : 0)
    } finally {
      vi.unstubAllGlobals()
      Object.assign(device, { mode: 'relay', bridgeSigner: null })
    }
  })
})

describe('Home: newer firmware for a signer over USB', () => {
  it.each([
    ['heltec-v4', false, true],
    ['heltec-v4', true, false],
    // Rewritten from outside its firmware, so the lock does not matter.
    ['tdisplay', true, true],
  ])('%s, locked %s: offered %s', async (board, locked, offered) => {
    Object.assign(device, { mode: 'serial', masters: [{ slot: 0, label: 'master', npub: NPUB, locked }] })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: '0.18.0', boards: { 'heltec-v4': { ota: true }, tdisplay: { ota: false } } }))))
    vi.mocked(getFirmwareVersion).mockResolvedValue({ version: '0.17.0', board })
    render(Home)
    await new Promise((done) => setTimeout(done, 50))
    expect(!!screen.queryByText('Firmware v0.18.0 is available. Your signer runs v0.17.0.')).toBe(offered)
    vi.mocked(getFirmwareVersion).mockResolvedValue(null)
    vi.unstubAllGlobals()
    device.mode = 'relay'
  })
})

describe('Home: a signer over USB that is locked', () => {
  const becomes = (locked: boolean) => {
    Object.assign(device, { mode: 'serial', masters: [{ slot: 0, label: 'master', npub: NPUB, locked }] })
  }
  /** What the signer's card says, and whether it glows. */
  const card = () => [
    document.querySelector('.signer-lead')?.textContent,
    document.querySelector('.signer')?.classList.contains('card--live'),
  ]
  beforeEach(() => becomes(true))
  afterEach(() => { device.mode = 'relay' })

  it('is called locked, and its app list is not called empty', () => {
    render(Home)
    expect(card()).toEqual(['Your signer is locked', false])
    expect(screen.getByText('Unlock the signer to see its apps.')).toBeTruthy()
    expect(screen.queryByText(/No apps connected yet/)).toBeNull()
  })

  it('is called locked behind heartwoodd too, offered no app, and not asked for its apps', async () => {
    device.mode = 'http'
    render(Home)
    await tick()
    expect(card()).toEqual(['Your signer is locked', false])
    expect(screen.getByText('Unlock the signer to see its apps.')).toBeTruthy()
    expect(screen.queryByText('Connect an app')).toBeNull()
    expect(refreshSlots).not.toHaveBeenCalled()
  })

  it('is not offered an app, a relay change or a phone until it has unlocked', async () => {
    const offered = () => [
      screen.queryByText('Connect an app') && 'app',
      document.querySelector('.relays-line') && 'relays',
      screen.queryByText(/Manage from your phone/) && 'phone',
    ].filter(Boolean)
    render(Home)
    expect(offered()).toEqual([])
    becomes(false)
    await tick()
    expect(offered()).toEqual(['app', 'relays', 'phone'])
  })

  it('hides the apps that a restart has locked away', async () => {
    becomes(false)
    ;(device as { slots: unknown[] }).slots = [{ slot_index: 1, label: 'Damus' }]
    render(Home)
    expect(document.querySelector('.apps-count')?.textContent).toBe('1')
    becomes(true)
    await tick()
    expect(screen.queryByText('Damus')).toBeNull()
    expect(document.querySelector('.apps-count')).toBeNull()
    expect(screen.getByText('Unlock the signer to see its apps.')).toBeTruthy()
  })

  it('is left to each identity of a Pi, which can have a lock of its own', () => {
    device.mode = 'http'
    ;(device.masters[0] as { instanceName?: string }).instanceName = 'personal'
    device.statusError = 'the bridge could not read the apps'
    render(Home)
    expect(card()).toEqual(['Last check failed', false])
    expect(refreshSlots).toHaveBeenCalled()
  })

  it('is not asked for its apps', async () => {
    render(Home)
    await tick()
    expect(refreshSlots).not.toHaveBeenCalled()
  })

  it('is asked for its apps once it has unlocked, and called live', async () => {
    render(Home)
    await tick()
    vi.mocked(refreshSlots).mockClear()
    becomes(false)
    await tick()
    expect(refreshSlots).toHaveBeenCalledTimes(1)
    expect(card()).toEqual(['Your signer is live', true])
    expect(screen.queryByText('Unlock the signer to see its apps.')).toBeNull()
  })
})

describe('Home: reaching a silent signer over the network', () => {
  it('tries the signer\'s relays, the built-in set and the owner\'s set together', async () => {
    const own = ['wss://mine-one.example', 'wss://mine-two.example']
    setDefaultSignerRelays(own)
    // Remembered before the owner changed the defaults, on a relay of its own.
    rememberDevice(HEX, ['wss://board.example'], 'Kitchen signer')
    ;(device as { masters: unknown[] }).masters = []
    ;(device as { mode: string }).mode = 'serial'
    ;(device as { usbSilent: boolean }).usbSilent = true
    ;(device as { usbProbing: boolean }).usbProbing = false
    ;(device as { error: unknown }).error = null
    vi.mocked(connectRelay).mockClear()

    render(Home)
    await fireEvent.click(await screen.findByRole('button', { name: /Kitchen signer/ }))

    await waitFor(() => expect(connectRelay).toHaveBeenCalled())
    const [pub, relays, label] = vi.mocked(connectRelay).mock.calls[0]!
    expect(pub).toBe(HEX)
    expect(label).toBe('Kitchen signer')
    expect(relays).toEqual(expect.arrayContaining(['wss://board.example', ...DEFAULT_SIGNER_RELAYS, ...own]))
    expect(new Set(relays).size).toBe(relays.length)
    ;(device as { usbSilent: boolean }).usbSilent = false
  })
})
