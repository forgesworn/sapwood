import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte'
import { tick } from 'svelte'
import AppsPanel from './AppsPanel.svelte'
import {
  device,
  httpTransport,
  refreshSlots,
  mgmtCreateClient,
  mgmtRevokeClient,
  mgmtClientUri,
  mgmtApplyPresetPermissions,
  mgmtSetAwayApproval, mgmtUpdateClient,
} from '../lib/device.svelte.js'
import { HOLD_MISSED } from '../lib/button-prompt.js'

// Mock the transport layer; the panel's rendering logic is real.
vi.mock('../lib/device.svelte.js', async () => ({
  forgetSlotsUnless: vi.fn(),
  device: (await import('../lib/reactive-mock.svelte.js')).reactive({
    mode: 'serial',
    connected: true,
    usbProbing: false,
    usbSilent: false,
    error: null,
    masters: [] as { slot: number; npub: string; label: string; mode: number }[],
    selectedSlot: 0,
    connectionGeneration: 0,
    slots: [],
    pendingClients: [],
    approvals: [],
    relays: [],
    softwareSigner: false,
  }),
  refreshSlots: vi.fn(),
  httpTransport: { createSlot: vi.fn(), getSlotUri: vi.fn(), approveClient: vi.fn() },
  mgmtCreateClient: vi.fn(),
  mgmtApproveSigning: vi.fn(),
  mgmtRevokeClient: vi.fn(),
  mgmtUpdateClient: vi.fn(),
  mgmtSetAwayApproval: vi.fn(),
  mgmtCanApproveSigning: vi.fn(() => false),
  mgmtClientUri: vi.fn(),
  mgmtApplyPresetPermissions: vi.fn(),
}))

vi.mock('../lib/profiles.svelte.js', () => ({
  ensureProfiles: vi.fn(),
  profileName: vi.fn(() => null),
}))

const MASTERS = [
  { slot: 0, npub: 'npub1master', label: 'default', mode: 1 },
  { slot: 1, npub: 'npub1child', label: 'pallasite', mode: 0 },
]

// A strict (exact-policy) signed app slot, eligible for the KithMoot upgrade.
function strictSignedSlot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slot_index: 1,
    label: 'Damus',
    current_pubkey: 'a'.repeat(64),
    authorized_pubkeys: [],
    signing_approved: true,
    strict_permissions: true,
    allowed_methods: ['get_public_key', 'sign_event', 'nip44_encrypt', 'nip44_decrypt'],
    allowed_kinds: [1, 7],
    auto_approve: true,
    secret_fingerprint: 'fp1',
    ...overrides,
  }
}

// A legacy (non-strict) signed app slot.
function legacySignedSlot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return strictSignedSlot({
    label: 'Old app',
    strict_permissions: false,
    allowed_methods: ['get_public_key', 'sign_event'],
    allowed_kinds: [1],
    ...overrides,
  })
}

async function openReview(slot: Record<string, unknown>, presetId = 'kithmoot-private') {
  // The review is only reachable when the panel knows which signer it is
  // acting for: seed a realistic connected master so the identity picker
  // doesn't gate the "Add preset" control.
  device.masters = [MASTERS[0]!]
  device.slots = [slot as never]
  render(AppsPanel)
  await choosePreset(presetId)
  await fireEvent.click(screen.getByText('Add preset'))
}

async function choosePreset(id: string) {
  await fireEvent.change(screen.getByLabelText('Preset to add'), { target: { value: id } })
}

beforeEach(() => {
  vi.clearAllMocks()
  device.mode = 'serial'
  device.connected = true
  device.error = null
  device.masters = []
  device.selectedSlot = 0
  device.connectionGeneration = 0
  device.slots = []
  device.pendingClients = []
})

describe('AppsPanel with no identity on screen', () => {
  const NONE = 'This signer has no identity yet'
  const READING = 'Reading this signer’s identities…'
  it.each([
    ['has none', {}, NONE],
    ['has yet to say', { usbProbing: true }, READING],
    ['does not answer', { usbSilent: true }, 'The identities on this signer could not be read.'],
  ])('says so when the signer %s', (_what, now, words) => {
    Object.assign(device, { usbProbing: false, usbSilent: false }, now)
    render(AppsPanel)
    expect(screen.getByText(words)).toBeTruthy()
    expect(screen.queryAllByText(NONE)).toHaveLength(words === NONE ? 1 : 0)
    expect(screen.queryByText(/New connection/)).toBeNull()
    Object.assign(device, { usbProbing: false, usbSilent: false })
  })
})

describe('AppsPanel pairing QR', () => {
  const uri = (name: string) => `bunker://${name}?relay=wss%3A%2F%2Fr&secret=s`

  it('shows an existing app its QR and link again', async () => {
    device.masters = [MASTERS[0]!]
    device.slots = [strictSignedSlot() as never]
    vi.mocked(mgmtClientUri).mockResolvedValueOnce(uri('damus'))
    render(AppsPanel)
    await fireEvent.click(screen.getByText('Show QR and link'))
    await waitFor(() => expect(screen.getByRole('img', { name: 'Pairing QR code' }).querySelector('svg')).toBeTruthy())
    expect(screen.getByText(uri('damus'))).toBeTruthy()
    await fireEvent.click(screen.getByText('Hide QR and link'))
    expect(screen.queryByRole('img', { name: 'Pairing QR code' })).toBeNull()
  })

  it('never shows a late reply under a different app', async () => {
    device.masters = [MASTERS[0]!]
    device.slots = [strictSignedSlot() as never, strictSignedSlot({ slot_index: 2, label: 'Other', secret_fingerprint: 'fp2' }) as never]
    let late!: (value: string) => void
    vi.mocked(mgmtClientUri)
      .mockImplementationOnce(() => new Promise((done) => { late = done }))
      .mockResolvedValueOnce(uri('other'))
    render(AppsPanel)
    const [first, second] = screen.getAllByText('Show QR and link')
    await fireEvent.click(first!)
    await fireEvent.click(second!)
    await waitFor(() => expect(screen.getByText(uri('other'))).toBeTruthy())
    late(uri('damus'))
    await new Promise((done) => setTimeout(done))
    expect(screen.getByText(uri('other'))).toBeTruthy()
    expect(screen.queryByText(uri('damus'))).toBeNull()
  })
})

describe('AppsPanel identity picker', () => {
  const uri = 'bunker://fixture?relay=wss%3A%2F%2Fr&secret=s'
  const result = { slot_index: 1, bunker_uri: uri, secret: 's', signing_approved: false }

  async function create() {
    device.masters = MASTERS
    render(AppsPanel)
    await fireEvent.input(screen.getByPlaceholderText(/Name this connection/), { target: { value: 'Fixture' } })
    await fireEvent.click(screen.getByText('New connection'))
  }

  async function select(slot: number) {
    await fireEvent.change(screen.getByLabelText('Identity apps sign as'), { target: { value: String(slot) } })
    expect(device.selectedSlot).toBe(slot)
  }

  // Hold a transport reply until the picker or connection has changed.
  function delayed<T>(reply: T) {
    let finish!: () => void
    const value = new Promise<T>((resolve) => { finish = () => resolve(reply) })
    return {
      value,
      async release() {
        finish()
        await value
        await tick()
      },
    }
  }

  it.each(['serial', 'relay'] as const)('drops a late new connection after switching identity over %s', async (mode) => {
    device.mode = mode
    const reply = delayed(result)
    vi.mocked(mgmtCreateClient).mockReturnValueOnce(reply.value)
    await create()
    expect(mgmtCreateClient).toHaveBeenCalledOnce()
    await select(1)
    await reply.release()
    expect(screen.queryByText('Connection ready')).toBeNull()
    expect(screen.queryByText(uri)).toBeNull()
  })

  it('keeps errors from the previous identity out of the new form', async () => {
    const reply = delayed(undefined)
    vi.mocked(mgmtCreateClient).mockImplementationOnce(async () => {
      await reply.value
      throw new Error('Refusal for the original identity')
    })
    await create()
    await select(1)
    await reply.release()
    expect(screen.getByText('New connection')).toBeTruthy()
    expect(screen.queryByText('Refusal for the original identity')).toBeNull()
  })

  it('never looks up a new bridge slot under a different identity', async () => {
    device.mode = 'http'
    const reply = delayed({ slot_index: 1, secret: 's' })
    vi.mocked(httpTransport.createSlot).mockReturnValueOnce(reply.value)
    await create()
    expect(httpTransport.createSlot).toHaveBeenCalledWith(0, 'Fixture')
    await select(1)
    await reply.release()
    expect(httpTransport.getSlotUri).not.toHaveBeenCalled()
    expect(screen.queryByText('Connection ready')).toBeNull()
  })

  it('discards a late bridge link even if the picker has switched back', async () => {
    device.mode = 'http'
    const reply = delayed(uri)
    vi.mocked(httpTransport.createSlot).mockResolvedValueOnce({ slot_index: 1, secret: 's' })
    vi.mocked(httpTransport.getSlotUri).mockReturnValueOnce(reply.value)
    await create()
    expect(httpTransport.getSlotUri).toHaveBeenCalledWith(0, 1)
    await select(1)
    await select(0)
    await reply.release()
    expect(screen.queryByText(uri)).toBeNull()
  })

  it('still shows the new bridge link while the original identity is selected', async () => {
    device.mode = 'http'
    vi.mocked(httpTransport.createSlot).mockResolvedValueOnce({ slot_index: 1, secret: 's' })
    vi.mocked(httpTransport.getSlotUri).mockResolvedValueOnce(uri)
    await create()
    expect(httpTransport.getSlotUri).toHaveBeenCalledWith(0, 1)
    expect(await screen.findByText(uri)).toBeTruthy()
  })

  it('drops the previous connection’s result after reconnecting on the same slot', async () => {
    const reply = delayed(result)
    vi.mocked(mgmtCreateClient).mockReturnValueOnce(reply.value)
    await create()
    device.connectionGeneration++
    await reply.release()
    expect(screen.queryByText(uri)).toBeNull()
  })

  it('drops a replacement link if the identity changes while retiring the stale slot', async () => {
    device.masters = MASTERS
    device.slots = [strictSignedSlot({ current_pubkey: null, slot_index: 2 }) as never]
    const reply = delayed(true)
    vi.mocked(mgmtClientUri).mockRejectedValueOnce(new Error('unavailable'))
    vi.mocked(mgmtCreateClient).mockResolvedValueOnce(result)
    vi.mocked(mgmtRevokeClient).mockReturnValueOnce(reply.value)
    render(AppsPanel)
    await fireEvent.click(screen.getByText('Show QR and link'))
    await fireEvent.click(await screen.findByText('Replace with a fresh link'))
    expect(mgmtRevokeClient).toHaveBeenCalledWith(2, 'fp1')
    await select(1)
    await reply.release()
    expect(screen.queryByText(uri)).toBeNull()
  })

  it('shows the picker over USB when the signer holds more than one identity', () => {
    // The regression: the picker was gated to bridge mode, so a second
    // identity added over USB could never be chosen for new app connections.
    device.masters = MASTERS
    render(AppsPanel)

    const picker = screen.getByLabelText('Identity apps sign as') as HTMLSelectElement
    const labels = Array.from(picker.options).map((o) => o.textContent)
    expect(labels).toEqual(['default', 'pallasite'])
  })

  it('shows the picker over the bridge too', () => {
    device.mode = 'http'
    device.masters = MASTERS
    render(AppsPanel)
    expect(screen.getByLabelText('Identity apps sign as')).toBeTruthy()
  })

  it('hides the picker with a single identity', () => {
    device.masters = [MASTERS[0]!]
    render(AppsPanel)
    expect(screen.queryByLabelText('Identity apps sign as')).toBeNull()
  })

  it('excludes derived personas: they share their owner slot table', () => {
    // A persona row carries its OWNING master's slot, so offering it as a
    // separate target would duplicate slot 0. One real master + personas
    // means there is still nothing to pick between.
    device.masters = [
      MASTERS[0]!,
      { slot: 0, npub: 'npub1personakey', label: 'pallasite', persona: true } as never,
    ]
    render(AppsPanel)
    expect(screen.queryByLabelText('Identity apps sign as')).toBeNull()
  })
})

describe('AppsPanel for a signer over USB that is locked', () => {
  const locked = 'The signer is locked. Unlock it on Home to see its apps.'

  it('says so instead of calling its app list empty, and does not ask for it', async () => {
    device.masters = [{ ...MASTERS[0]!, locked: true } as never]
    render(AppsPanel)
    await tick()
    expect(screen.getByText(locked)).toBeTruthy()
    expect(screen.queryByText(/No apps connected yet/)).toBeNull()
    expect(refreshSlots).not.toHaveBeenCalled()
  })

  it('says so in place of the apps that a restart has locked away', async () => {
    device.masters = [MASTERS[0]!]
    device.slots = [strictSignedSlot() as never]
    render(AppsPanel)
    expect(screen.queryByText(locked)).toBeNull()
    device.masters = [{ ...MASTERS[0]!, locked: true } as never]
    await tick()
    expect(screen.getByText(locked)).toBeTruthy()
    expect(screen.queryByText('Damus')).toBeNull()
  })

  it('is not offered a new app until it has unlocked', async () => {
    device.masters = [{ ...MASTERS[0]!, locked: true } as never]
    render(AppsPanel)
    expect(screen.queryByText('New connection')).toBeNull()
    device.masters = [MASTERS[0]!]
    await tick()
    expect(screen.getByText('New connection')).toBeTruthy()
  })

  it.each([
    ['is the same behind heartwoodd', {}, 1, 0],
    ['is not for a Pi, whose identities can each have a lock of their own', { instanceName: 'personal' }, 0, 1],
  ])('%s', async (_what, row, said, asked) => {
    device.mode = 'http'
    device.masters = [{ ...MASTERS[0]!, locked: true, ...row } as never]
    render(AppsPanel)
    await tick()
    expect(screen.queryAllByText(locked)).toHaveLength(said)
    expect(refreshSlots).toHaveBeenCalledTimes(asked)
  })

  it('asks for the list once it has unlocked', async () => {
    device.masters = [{ ...MASTERS[0]!, locked: true } as never]
    render(AppsPanel)
    await tick()
    vi.mocked(refreshSlots).mockClear()
    device.masters = [MASTERS[0]!]
    await tick()
    expect(refreshSlots).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(locked)).toBeNull()
    expect(screen.getByText(/No apps connected yet/)).toBeTruthy()
  })
})

it('WiFi: changing phone approval clears the error before it', async () => {
  device.mode = 'relay'
  device.masters = [MASTERS[0]!]
  device.slots = [strictSignedSlot({ escalate: true }) as never]
  device.error = 'refused'
  render(AppsPanel)
  await fireEvent.click(screen.getByText('Turn off'))
  expect(mgmtSetAwayApproval).toHaveBeenCalledWith(1, false, 'fp1')
  expect(device.error).toBeNull()
})

describe('AppsPanel app changes over a bridge', () => {
  beforeEach(() => {
    device.mode = 'http'
    device.masters = [MASTERS[0]!]
    device.slots = [strictSignedSlot() as never]
  })

  it('"Allow all" sends an empty kind list: the signer ignores a null one', async () => {
    render(AppsPanel)
    await fireEvent.click(screen.getByText('Allow all'))
    expect(mgmtUpdateClient).toHaveBeenCalledWith(1, { allowed_kinds: [] }, 'fp1')
  })

  it('shows why a change failed in full, and clears it once a retry works', async () => {
    const why = 'The bridge could not confirm the change: device serial session is out of sync after a timeout; restart heartwoodd to reconnect.'
    vi.mocked(mgmtUpdateClient).mockRejectedValueOnce(new Error(why))
    render(AppsPanel)
    await fireEvent.click(screen.getByText('AUTO'))
    await waitFor(() => expect(device.error).toBe(why))
    await waitFor(() => expect((screen.getByText('AUTO') as HTMLButtonElement).disabled).toBe(false))
    await fireEvent.click(screen.getByText('AUTO'))
    expect(mgmtUpdateClient).toHaveBeenCalledTimes(2)
    expect(device.error).toBeNull()
  })

  it.each([
    [true, [/signature waits for your approval/, /request wait for your approval/, /request waits for your approval/], /button|device|USB|WiFi/],
    [false, [/Awaiting first approval on device/, /button per signature/, /needs the button/], /waits? for your approval/],
  ])('says who is asked before an app may do more: software signer %s', async (software, asked, never) => {
    device.softwareSigner = software
    // An app may sign, may not, and must ask each time.
    device.slots = [
      legacySignedSlot(),
      legacySignedSlot({ slot_index: 2, signing_approved: false, allowed_methods: ['nip44_decrypt'] }),
      legacySignedSlot({ slot_index: 3, auto_approve: false }),
    ] as never
    const { container } = render(AppsPanel)
    const said = [...container.querySelectorAll('.app-card')].flatMap((card) =>
      [card.textContent, ...[...card.querySelectorAll('[title]')].map((el) => el.getAttribute('title'))]).join(' ').replace(/\s+/g, ' ')
    for (const words of asked) expect(said).toMatch(words)
    expect(said).not.toMatch(never)
    device.softwareSigner = false
  })

  it('a rename goes the same way, and a refused name does not stay in the box', async () => {
    vi.mocked(mgmtUpdateClient).mockRejectedValueOnce(new Error(HOLD_MISSED))
    render(AppsPanel)
    const box = screen.getByDisplayValue('Damus') as HTMLInputElement
    await fireEvent.input(box, { target: { value: ' Renamed ' } })
    await fireEvent.blur(box)
    expect(mgmtUpdateClient).toHaveBeenCalledWith(1, { label: 'Renamed' }, 'fp1')
    await waitFor(() => expect(box.value).toBe('Damus'))
    expect(device.error).toBe(HOLD_MISSED)
  })

  it('a disconnect that works clears the refusal before it', async () => {
    vi.mocked(mgmtRevokeClient).mockRejectedValueOnce(new Error('The signer did not disconnect the app.')).mockResolvedValueOnce(true)
    render(AppsPanel)
    const disconnect = async () => {
      await fireEvent.click(screen.getByText('Disconnect'))
      await fireEvent.click(screen.getByText('Yes, disconnect'))
    }
    await disconnect()
    await waitFor(() => expect(device.error).toBe('The signer did not disconnect the app.'))
    await waitFor(() => expect(screen.getByText('Disconnect')).toBeTruthy())
    await disconnect()
    expect(mgmtRevokeClient).toHaveBeenCalledTimes(2)
    expect(device.error).toBeNull()
  })

  it('says why a link did not come, and keeps the app when a fresh one does not either', async () => {
    device.slots = [strictSignedSlot({ current_pubkey: null }) as never]
    vi.mocked(mgmtClientUri).mockRejectedValueOnce(new Error('The signer is busy.'))
    vi.mocked(mgmtCreateClient).mockRejectedValueOnce(new Error('The signer is still busy.'))
    render(AppsPanel)
    await fireEvent.click(screen.getByText('Show QR and link'))
    expect(await screen.findByText('The signer is busy.')).toBeTruthy()
    await fireEvent.click(screen.getByText('Replace with a fresh link'))
    expect(await screen.findByText('The signer is still busy.')).toBeTruthy()
    expect(mgmtRevokeClient).not.toHaveBeenCalled()
  })

  it('says where to find the link of a new connection when it did not come', async () => {
    vi.mocked(httpTransport.createSlot).mockResolvedValueOnce({ slot_index: 2 })
    vi.mocked(httpTransport.getSlotUri).mockRejectedValueOnce(new Error('The signer is busy.'))
    render(AppsPanel)
    const name = screen.getByPlaceholderText(/Name this connection/) as HTMLInputElement
    await fireEvent.input(name, { target: { value: 'Notes' } })
    await fireEvent.click(screen.getByText('New connection'))
    expect(await screen.findByText(/^“Notes” was created, but its link did not arrive\. The signer is busy\. Once it is in the list below/)).toBeTruthy()
    expect(name.value).toBe('')
    expect(screen.queryByText(/names no relay/)).toBeNull()
  })

  it.each([[true, /needs\s+your approval in Sapwood/], [false, /needs\s+a 2-second hold of the button on the signer/]])(
    'says how a replaced app is first allowed to sign: software signer %s', async (software, says) => {
      device.softwareSigner = software
      device.slots = [strictSignedSlot({ current_pubkey: null }) as never]
      vi.mocked(mgmtClientUri).mockRejectedValueOnce(new Error('No link.'))
      vi.mocked(mgmtCreateClient).mockResolvedValueOnce({ slot_index: 2, bunker_uri: 'bunker://x?relay=wss://r&secret=s', secret: 's', signing_approved: false })
      const { container } = render(AppsPanel)
      await fireEvent.click(screen.getByText('Show QR and link'))
      await fireEvent.click(await screen.findByText('Replace with a fresh link'))
      await screen.findByText('Connection ready')
      expect(container.textContent).toMatch(says)
      device.softwareSigner = false
    })

  it('says so when the bridge does not approve a waiting app', async () => {
    device.slots = []
    device.pendingClients = [{ pubkey: 'b'.repeat(64), firstSeen: '', lastSeen: '', attempts: 1 }]
    vi.mocked(httpTransport.approveClient).mockResolvedValueOnce(false)
    render(AppsPanel)
    await fireEvent.click(screen.getByText('Approve'))
    await waitFor(() => expect(device.error).toBe('The bridge did not approve the app.'))
  })
})

describe('AppsPanel KithMoot permission review', () => {
  it('opening the review is explicit: no backend call until Confirm', async () => {
    await openReview(strictSignedSlot())
    expect(screen.getByText(/Add KithMoot private rooms to/)).toBeTruthy()
    expect(mgmtApplyPresetPermissions).not.toHaveBeenCalled()
  })

  it('a legacy signed slot can also be reviewed', async () => {
    await openReview(legacySignedSlot())
    expect(screen.getByText(/Add KithMoot private rooms to/)).toBeTruthy()
    expect(mgmtApplyPresetPermissions).not.toHaveBeenCalled()
  })

  it('confirm sends the full methods/kinds snapshot once and never creates or revokes', async () => {
    await openReview(strictSignedSlot())
    // Snapshot copy is rendered from the pinned review slot.
    expect(screen.getByText('Final signing methods:')).toBeTruthy()
    expect(screen.getByText('Sign events')).toBeTruthy()
    expect(screen.getByText('Encrypt messages (NIP-44)')).toBeTruthy()
    expect(screen.getByText('Final event kinds:')).toBeTruthy()
    expect(screen.getByText('Note')).toBeTruthy()
    expect(screen.getByText('Reaction')).toBeTruthy()

    const initialRefreshCalls = vi.mocked(refreshSlots).mock.calls.length
    await fireEvent.click(screen.getByText('Confirm'))

    await waitFor(() => expect(mgmtApplyPresetPermissions).toHaveBeenCalledTimes(1))
    expect(mgmtApplyPresetPermissions).toHaveBeenCalledWith(
      expect.objectContaining({
        slot: expect.objectContaining({
          slot_index: 1,
          allowed_methods: ['get_public_key', 'sign_event', 'nip44_encrypt', 'nip44_decrypt'],
          allowed_kinds: [1, 7],
        }),
        masterSlot: 0,
        connectionGeneration: 0,
        mode: 'serial',
        preset: expect.objectContaining({ id: 'kithmoot-private' }),
      }),
    )
    expect(mgmtCreateClient).not.toHaveBeenCalled()
    expect(mgmtRevokeClient).not.toHaveBeenCalled()
    expect(refreshSlots).toHaveBeenCalledTimes(initialRefreshCalls)
    await waitFor(() =>
      expect(screen.getByText('KithMoot rooms added. Existing permissions were kept.')).toBeTruthy(),
    )
  })

  it('cancel performs no writes and closes the review', async () => {
    await openReview(strictSignedSlot())
    await fireEvent.click(screen.getByText('Cancel'))
    expect(mgmtApplyPresetPermissions).not.toHaveBeenCalled()
    expect(mgmtCreateClient).not.toHaveBeenCalled()
    expect(mgmtRevokeClient).not.toHaveBeenCalled()
    expect(screen.queryByText(/Add KithMoot private rooms to/)).toBeNull()
  })

  it('a slot already covered by the upgrade is disabled with a reason', async () => {
    await openReview(strictSignedSlot({ allowed_kinds: [1, 7, 20460, 21236, 30078] }))
    await choosePreset('kithmoot-private')
    const btn = screen.getByText('Add preset') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(screen.queryByText('Confirm')).toBeNull()
    expect(mgmtApplyPresetPermissions).not.toHaveBeenCalled()
  })

  it('a slot that cannot sign is disabled', async () => {
    await openReview(strictSignedSlot({ allowed_methods: ['get_public_key'] }))
    await choosePreset('kithmoot-private')
    const btn = screen.getByText('Add preset') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(mgmtApplyPresetPermissions).not.toHaveBeenCalled()
  })

  it('review copy states the manual-signing setting is preserved', async () => {
    await openReview(strictSignedSlot({ auto_approve: false }))
    expect(
      screen.getByText(
        'Manual signing is kept: each signature still needs a press of the button on the device.',
      ),
    ).toBeTruthy()
  })

  it('a retained-only upgrade shows that all kinds are already allowed', async () => {
    // An empty kind ceiling remains unrestricted; a retained key is sufficient.
    await openReview(
      strictSignedSlot({
        allowed_kinds: [],
        allowed_methods: ['get_public_key', 'sign_event'],
        current_pubkey: null,
        authorized_pubkeys: ['b'.repeat(64)],
      }),
    )
    expect(screen.getByText('All event kinds already allowed.')).toBeTruthy()
  })

  it('a backend failure shows the error and no success message', async () => {
    vi.mocked(mgmtApplyPresetPermissions).mockRejectedValueOnce(new Error('device refused'))
    await openReview(strictSignedSlot())
    await fireEvent.click(screen.getByText('Confirm'))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('device refused')
    expect(screen.queryByText('KithMoot rooms added. Existing permissions were kept.')).toBeNull()
  })

  it('aborts a review whose connection generation changed', async () => {
    await openReview(strictSignedSlot())
    device.connectionGeneration = 9
    await fireEvent.click(screen.getByText('Confirm'))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('changed since the review opened')
    expect(mgmtApplyPresetPermissions).not.toHaveBeenCalled()
  })

  it('aborts a review whose slot policy changed on the device', async () => {
    await openReview(strictSignedSlot())
    ;(device.slots[0] as { allowed_kinds: number[] }).allowed_kinds = [1, 7, 20460]
    await fireEvent.click(screen.getByText('Confirm'))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("permissions changed since the review opened")
    expect(mgmtApplyPresetPermissions).not.toHaveBeenCalled()
  })
})

describe('AppsPanel V4V preset review', () => {
  it('reviews V4V listener with its heading, note and final kinds', async () => {
    await openReview(strictSignedSlot(), 'v4v-listener')
    expect(screen.getByText(/Add V4V listener to/)).toBeTruthy()
    expect(screen.getByText(/zap requests, live chat, playlist notes/)).toBeTruthy()
    expect(screen.getByText(/account-wide and not restricted to V4V/)).toBeTruthy()
    expect(screen.getByText('Final event kinds:')).toBeTruthy()
    expect(screen.queryByText(/device credentials including person scope/)).toBeNull()
  })

  it('confirm applies the chosen V4V preset', async () => {
    await openReview(strictSignedSlot(), 'v4v-listener')
    await fireEvent.click(screen.getByText('Confirm'))
    await waitFor(() => expect(mgmtApplyPresetPermissions).toHaveBeenCalledTimes(1))
    expect(mgmtApplyPresetPermissions).toHaveBeenCalledWith(
      expect.objectContaining({ preset: expect.objectContaining({ id: 'v4v-listener' }) }),
    )
    await waitFor(() =>
      expect(screen.getByText('V4V listener added. Existing permissions were kept.')).toBeTruthy(),
    )
  })

  it('V4V artist warns about money terms', async () => {
    await openReview(strictSignedSlot(), 'v4v-artist')
    expect(screen.getByText(/Add V4V artist to/)).toBeTruthy()
    expect(screen.getByText(/set or move money terms/)).toBeTruthy()
  })

  it('Sign in only says it adds the sign-in proof and nothing else', async () => {
    await openReview(strictSignedSlot(), 'sign-in')
    expect(screen.getByText(/Add Sign in only to/)).toBeTruthy()
    expect(screen.getByText(/adds the account sign-in proof \(kind 21236\) and nothing else/)).toBeTruthy()
  })

  it('keeps the manual-signing line for a V4V preset', async () => {
    await openReview(strictSignedSlot({ auto_approve: false }), 'v4v-artist')
    expect(
      screen.getByText('Manual signing is kept: each signature still needs a press of the button on the device.'),
    ).toBeTruthy()
  })

  it('disables a preset already covered, with its reason, while others stay available', async () => {
    device.masters = [MASTERS[0]!]
    device.slots = [strictSignedSlot({ allowed_kinds: [21236] }) as never]
    render(AppsPanel)
    await choosePreset('sign-in')
    expect((screen.getByText('Add preset') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Sign in only already enabled')).toBeTruthy()
    const opts = Array.from((screen.getByLabelText('Preset to add') as HTMLSelectElement).options)
    expect(opts.find((o) => o.value === 'sign-in')!.disabled).toBe(true)
    expect(opts.find((o) => o.value === 'v4v-listener')!.disabled).toBe(false)
  })

  it('disables every preset with the signing reason when signing is not approved', async () => {
    device.masters = [MASTERS[0]!]
    device.slots = [strictSignedSlot({ signing_approved: false }) as never]
    render(AppsPanel)
    expect((screen.getByText('Add preset') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Signing approval needed first')).toBeTruthy()
  })
})
