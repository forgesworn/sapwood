import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'
import { nip19 } from 'nostr-tools'
import VaultUnlock from './VaultUnlock.svelte'
import { device, ensureBridgeAuth, forgetBridgeAuth, getFirmwareVersion, refreshMasters, sendVaultKeyOverRelay } from '../lib/device.svelte.js'
import { serialPinUnlock, serialVaultUnlock, serialVaultLockedSlots, storeVaultKey, loadVaultKey } from '../lib/vault.js'
import { unlocking } from '../lib/unlock.svelte.js'

const HEX = 'c'.repeat(64)
const NPUB = nip19.npubEncode(HEX)
const VAULT_KEY = 'a'.repeat(64)
const UNLOCK_PUB = 'd'.repeat(64)

// device.svelte is mocked (no transport); vault.js is real except the serial
// round trip, which would otherwise need a device. Reactive, as in
// DevicePanel.test.ts, so a signer can lock or go while the banner is up.
vi.mock('../lib/device.svelte.js', async () => {
  const { createSubscriber } = await import('svelte/reactivity')
  let notify = () => {}
  const subscribe = createSubscriber((update) => {
    notify = update
    return () => { notify = () => {} }
  })
  const state: Record<string, unknown> & { relayDevicePub: string; vaultRelayTarget: { pubHex: string } | null } = {
    connected: true,
    connectionGeneration: 0,
    mode: 'serial',
    masters: [],
    vaultUnlockRequest: null,
    relayDevicePub: '',
    vaultRelayTarget: null,
    vaultReconnect: null,
    awaitingButton: null,
    error: null,
  }
  const device = new Proxy(state, {
    get(target, property, receiver) {
      subscribe()
      return Reflect.get(target, property, receiver)
    },
    set(target, property, value, receiver) {
      const ok = Reflect.set(target, property, value, receiver)
      notify()
      return ok
    },
  })
  return {
    device,
    serialTransport: { sendAndReceive: vi.fn() },
    getFirmwareVersion: vi.fn(),
    ensureBridgeAuth: vi.fn().mockResolvedValue(undefined),
    forgetBridgeAuth: vi.fn(),
    refreshMasters: vi.fn().mockResolvedValue(undefined),
    sendVaultKeyOverRelay: vi.fn().mockResolvedValue(undefined),
    vaultRelayDevicePub: () => device.relayDevicePub || device.vaultRelayTarget?.pubHex || '',
  }
})

vi.mock('../lib/vault.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/vault.js')>()
  return {
    ...actual,
    serialVaultUnlock: vi.fn().mockResolvedValue(undefined),
    serialPinUnlock: vi.fn().mockResolvedValue(undefined),
    serialVaultLockedSlots: vi.fn().mockResolvedValue(1),
  }
})

const state = device as {
  connected: boolean
  connectionGeneration: number
  mode: string
  masters: unknown[]
  vaultUnlockRequest: { unlockPub: string; lastSeen: number } | null
  relayDevicePub: string
  vaultRelayTarget: { pubHex: string; relays: string[] } | null
  vaultReconnect: { attempt: number; startedAt: number } | null
}

beforeEach(() => {
  localStorage.clear()
  state.connected = true
  state.connectionGeneration = 0
  state.mode = 'serial'
  state.masters = []
  state.vaultUnlockRequest = null
  state.relayDevicePub = ''
  state.vaultRelayTarget = null
  state.vaultReconnect = null
  vi.mocked(ensureBridgeAuth).mockClear()
  vi.mocked(forgetBridgeAuth).mockReset()
  vi.mocked(refreshMasters).mockReset()
  vi.mocked(serialVaultUnlock).mockClear()
  vi.mocked(serialVaultLockedSlots).mockClear().mockResolvedValue(1)
  vi.mocked(sendVaultKeyOverRelay).mockClear()
  vi.mocked(serialPinUnlock).mockReset().mockResolvedValue(undefined)
  reports('vault')
  Object.assign(unlocking, { busy: false, status: null, generation: 0 })
})

/** What the locked signer says it is locked with. */
function reports(at_rest: string | undefined) {
  vi.mocked(getFirmwareVersion).mockReset().mockResolvedValue({ version: '0.18.0', board: 't-display', ...(at_rest ? { at_rest } : {}) })
}

describe('VaultUnlock banner', () => {
  it('renders nothing when no identity is locked', () => {
    state.masters = [{ slot: 0, label: 'master', npub: NPUB }]
    const { container } = render(VaultUnlock)
    expect(container.querySelector('.vault-banner')).toBeNull()
  })

  it('ignores locked rows when connected over WiFi (the relay path announces instead)', () => {
    state.mode = 'relay'
    state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }]
    const { container } = render(VaultUnlock)
    expect(container.querySelector('.vault-banner')).toBeNull()
  })

  it('offers one-tap USB unlock when this browser holds the key', async () => {
    state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }]
    storeVaultKey(HEX, VAULT_KEY)
    render(VaultUnlock)
    expect(screen.getByText('Signer is locked')).toBeTruthy()
    await fireEvent.click(await screen.findByText('Unlock'))
    expect(screen.queryByPlaceholderText('64 hex characters')).toBeNull()
    expect(vi.mocked(ensureBridgeAuth)).toHaveBeenCalled()
    await vi.waitFor(() => expect(vi.mocked(serialVaultLockedSlots)).toHaveBeenCalled())
    await vi.waitFor(() => expect(vi.mocked(serialVaultUnlock)).toHaveBeenCalledWith(expect.anything(), VAULT_KEY, 1))
  })

  it('sizes the USB wait to the sealed count and skips the unlock when nothing is sealed', async () => {
    state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }]
    storeVaultKey(HEX, VAULT_KEY)
    vi.mocked(serialVaultLockedSlots).mockResolvedValue(3)
    render(VaultUnlock)
    await fireEvent.click(await screen.findByText('Unlock'))
    await vi.waitFor(() => expect(vi.mocked(serialVaultUnlock)).toHaveBeenCalledWith(expect.anything(), VAULT_KEY, 3))

    // A first attempt whose ACK we missed left the signer unsealed: say so
    // instead of paying the whole KDF to hear "already unlocked".
    vi.mocked(serialVaultUnlock).mockClear()
    vi.mocked(serialVaultLockedSlots).mockResolvedValue(0)
    await vi.waitFor(() => expect(screen.getByText('Unlock')).toBeTruthy()) // first attempt settled
    await fireEvent.click(screen.getByText('Unlock'))
    await vi.waitFor(() => expect(screen.getByText(/already unlocked/)).toBeTruthy())
    expect(vi.mocked(serialVaultUnlock)).not.toHaveBeenCalled()
  })

  it('drops the USB session as soon as the signer unlocks, before it reads the identities', async () => {
    const order: string[] = []
    vi.mocked(serialVaultUnlock).mockImplementationOnce(async () => { order.push('unlocked') })
    vi.mocked(forgetBridgeAuth).mockImplementation(() => { order.push('session dropped') })
    vi.mocked(refreshMasters).mockImplementation(async () => { order.push('identities read') })
    state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }]
    storeVaultKey(HEX, VAULT_KEY)
    render(VaultUnlock)
    await fireEvent.click(await screen.findByText('Unlock'))
    await vi.waitFor(() => expect(order).toContain('identities read'))
    expect(order).toEqual(['unlocked', 'session dropped', 'identities read'])
  })

  it('keeps the USB session after a wrong key, which leaves the signer locked', async () => {
    vi.mocked(serialVaultUnlock).mockRejectedValueOnce(new Error('That vault key did not unlock the signer.'))
    state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }]
    storeVaultKey(HEX, VAULT_KEY)
    render(VaultUnlock)
    await fireEvent.click(await screen.findByText('Unlock'))
    await vi.waitFor(() => expect(screen.getByText(/did not unlock the signer/)).toBeTruthy())
    expect(vi.mocked(forgetBridgeAuth)).not.toHaveBeenCalled()
  })

  it('still unlocks (with the default wait) when the signer will not say what is sealed', async () => {
    state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }]
    storeVaultKey(HEX, VAULT_KEY)
    vi.mocked(serialVaultLockedSlots).mockRejectedValue(new Error('no reply'))
    render(VaultUnlock)
    await fireEvent.click(await screen.findByText('Unlock'))
    await vi.waitFor(() => expect(vi.mocked(serialVaultUnlock)).toHaveBeenCalledWith(expect.anything(), VAULT_KEY, null))
  })

  it('prompts for the escrowed key over USB when none is stored, then remembers it', async () => {
    state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }]
    render(VaultUnlock)
    const input = await screen.findByPlaceholderText('64 hex characters')
    const button = screen.getByText('Unlock') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    await fireEvent.input(input, { target: { value: 'junk' } })
    expect(button.disabled).toBe(true)
    await fireEvent.input(input, { target: { value: VAULT_KEY.toUpperCase() } })
    expect(button.disabled).toBe(false)
    await fireEvent.click(button)
    await vi.waitFor(() => expect(vi.mocked(serialVaultUnlock)).toHaveBeenCalledWith(expect.anything(), VAULT_KEY, 1))
    await vi.waitFor(() => expect(loadVaultKey(HEX)).toBe(VAULT_KEY))
  })

  it('shows the relay ask with the reboot caveat and delivers on tap', async () => {
    state.mode = 'relay'
    state.relayDevicePub = HEX
    state.vaultUnlockRequest = { unlockPub: UNLOCK_PUB, lastSeen: Date.now() }
    storeVaultKey(HEX, VAULT_KEY)
    render(VaultUnlock)
    expect(screen.getByText(/Unlock it only if you know it just restarted/)).toBeTruthy()
    await fireEvent.click(screen.getByText('Unlock'))
    expect(vi.mocked(sendVaultKeyOverRelay)).toHaveBeenCalledWith(undefined)
  })

  it('shows the ask for a signer we dialled and could not reach because it was locked', async () => {
    // No session ever formed, so mode is still 'none'; the failed dial left
    // only vaultRelayTarget behind. The banner and the stored key must both
    // key off that, or a locked boot is invisible until it is unlocked.
    state.connected = false
    state.mode = 'none'
    state.relayDevicePub = ''
    state.vaultRelayTarget = { pubHex: HEX, relays: ['wss://relay.example'] }
    state.vaultUnlockRequest = { unlockPub: UNLOCK_PUB, lastSeen: Date.now() }
    storeVaultKey(HEX, VAULT_KEY)
    render(VaultUnlock)
    expect(screen.getByText('Signer is locked')).toBeTruthy()
    expect(screen.queryByPlaceholderText('64 hex characters')).toBeNull()
    await fireEvent.click(screen.getByText('Unlock'))
    expect(vi.mocked(sendVaultKeyOverRelay)).toHaveBeenCalledWith(undefined)
  })

  it('reports the post-delivery reconnect while it dials', () => {
    state.connected = false
    state.mode = 'none'
    state.vaultRelayTarget = { pubHex: HEX, relays: ['wss://relay.example'] }
    state.vaultReconnect = { attempt: 2, startedAt: Date.now() - 30_000 }
    render(VaultUnlock)
    expect(screen.getByText(/attempt 2/)).toBeTruthy()
  })

  it('hides a stale relay announcement (the signer unlocked or went quiet)', () => {
    state.mode = 'relay'
    state.relayDevicePub = HEX
    state.vaultUnlockRequest = { unlockPub: UNLOCK_PUB, lastSeen: Date.now() - 200_000 }
    const { container } = render(VaultUnlock)
    expect(container.querySelector('.vault-banner')).toBeNull()
  })

  it('prompts for the escrowed key over WiFi when none is stored', async () => {
    state.mode = 'relay'
    state.relayDevicePub = HEX
    state.vaultUnlockRequest = { unlockPub: UNLOCK_PUB, lastSeen: Date.now() }
    render(VaultUnlock)
    await fireEvent.input(screen.getByPlaceholderText('64 hex characters'), { target: { value: VAULT_KEY } })
    await fireEvent.click(screen.getByText('Unlock'))
    expect(vi.mocked(sendVaultKeyOverRelay)).toHaveBeenCalledWith(VAULT_KEY)
    expect(loadVaultKey(HEX)).toBe(VAULT_KEY)
  })
})

describe('VaultUnlock banner: behind a bridge', () => {
  const behind = (row: object) => {
    state.mode = 'http'
    state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true, ...row }]
    return render(VaultUnlock).container
  }

  it('says how to unlock a signer that Sapwood cannot, and asks for no secret', () => {
    storeVaultKey(HEX, VAULT_KEY)
    const container = behind({})
    expect(screen.getByRole('alert').textContent).toMatch(/Signer is locked.*through a bridge.*enrolled phone.*HEARTWOOD_PIN.*vault\.key.*Five wrong ones erase/s)
    expect(container.querySelectorAll('input, button')).toHaveLength(0)
  })

  it('leaves out a Pi, whose identities can each have a lock', () => {
    expect(behind({ instanceName: 'personal' }).querySelector('.vault-banner')).toBeNull()
  })
})

describe('VaultUnlock banner: boot PIN', () => {
  const locked = () => { state.masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }] }
  const pinField = () => screen.queryByLabelText('Boot PIN') as HTMLInputElement | null
  const keyField = () => screen.queryByPlaceholderText('64 hex characters')
  async function typePin(pin: string) {
    const field = await screen.findByLabelText('Boot PIN')
    await fireEvent.input(field, { target: { value: pin } })
    return field as HTMLInputElement
  }

  it('asks a signer with a boot PIN for that, even when an old vault key is still held here', async () => {
    reports('pin')
    storeVaultKey(HEX, VAULT_KEY)
    locked()
    render(VaultUnlock)
    expect(await screen.findByLabelText('Boot PIN')).toBeTruthy()
    expect(keyField()).toBeNull()
    expect(screen.queryByText(/vault key/i)).toBeNull()
    expect(screen.getByText(/Five wrong PINs erase the signer/)).toBeTruthy()
  })

  it('never offers the PIN field to a signer with a vault key, where a guess still counts', async () => {
    locked()
    render(VaultUnlock)
    await screen.findByPlaceholderText('64 hex characters')
    expect(pinField()).toBeNull()
    expect(screen.queryByText(/PIN/)).toBeNull()
  })

  it.each([
    ['does not know', 'encrypted'],
    ['is too old to say', undefined],
    ['contradicts itself', 'none'],
    ['says something newer', 'passkey'],
  ])('lets the owner choose the PIN when the signer %s', async (_how, at_rest) => {
    reports(at_rest)
    locked()
    render(VaultUnlock)
    await screen.findByPlaceholderText('64 hex characters')
    expect(pinField()).toBeNull()
    await fireEvent.click(screen.getByText('It has a boot PIN'))
    expect(pinField()).toBeTruthy()
    expect(keyField()).toBeNull()
    expect(screen.getByText(/If you never set a PIN, do not guess/)).toBeTruthy()
    await fireEvent.click(screen.getByText('Use a vault key instead'))
    expect(pinField()).toBeNull()
    expect(keyField()).toBeTruthy()
  })

  it('lets the owner choose the PIN when the signer does not answer', async () => {
    vi.mocked(getFirmwareVersion).mockReset().mockResolvedValue(null)
    locked()
    render(VaultUnlock)
    expect(await screen.findByText('It has a boot PIN')).toBeTruthy()
  })

  it('shows no field until the signer has said which it needs', async () => {
    let answer!: (info: { version: string; board: string; at_rest: string }) => void
    vi.mocked(getFirmwareVersion).mockReset().mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    storeVaultKey(HEX, VAULT_KEY)
    locked()
    render(VaultUnlock)
    expect(document.querySelector('input')).toBeNull()
    expect(screen.queryByText('Unlock')).toBeNull()
    answer({ version: '0.18.0', board: 't-display', at_rest: 'pin' })
    expect(await screen.findByLabelText('Boot PIN')).toBeTruthy()
  })

  it('asks again each time the signer locks, and takes no answer from the one before', async () => {
    const answers: ((info: { version: string; board: string; at_rest: string }) => void)[] = []
    vi.mocked(getFirmwareVersion).mockReset().mockImplementation(() => new Promise((resolve) => { answers.push(resolve) }))
    locked()
    render(VaultUnlock)
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    state.connectionGeneration = 1 // another signer, also locked
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    answers[1]!({ version: '0.18.0', board: 't-display', at_rest: 'vault' })
    await screen.findByPlaceholderText('64 hex characters')
    answers[0]!({ version: '0.18.0', board: 't-display', at_rest: 'pin' })
    await new Promise((resolve) => setTimeout(resolve))
    expect(pinField()).toBeNull()
    expect(keyField()).toBeTruthy()
  })

  it.each(['', '471', '47a9'])('will not send %j', async (pin) => {
    reports('pin')
    locked()
    render(VaultUnlock)
    const field = await typePin(pin)
    expect((screen.getByText('Unlock') as HTMLButtonElement).disabled).toBe(true)
    await fireEvent.submit(field.closest('form')!)
    expect(unlocking).toMatchObject({ busy: false, status: null })
    expect(serialVaultLockedSlots).not.toHaveBeenCalled()
  })

  it('sends the PIN once, without pairing this computer first, and empties the field', async () => {
    reports('pin')
    locked()
    render(VaultUnlock)
    const field = await typePin('4719')
    const form = field.closest('form')!, button = screen.getByText('Unlock')
    void fireEvent.submit(form)
    void fireEvent.click(button)
    void fireEvent.submit(form)
    await vi.waitFor(() => expect(serialPinUnlock).toHaveBeenCalledWith(expect.anything(), '4719', 1))
    await vi.waitFor(() => expect(unlocking.busy).toBe(false))
    expect(serialPinUnlock).toHaveBeenCalledTimes(1)
    expect(ensureBridgeAuth).not.toHaveBeenCalled()
    expect(field.value).toBe('')
  })

  it('still knows a PIN is being checked after a change of view, and how it ended', async () => {
    let refuse!: (error: Error) => void
    vi.mocked(serialPinUnlock).mockImplementation(() => new Promise((_, reject) => { refuse = reject }))
    reports('pin')
    locked()
    const home = render(VaultUnlock)
    await fireEvent.submit((await typePin('4719')).closest('form')!)
    await vi.waitFor(() => expect(serialPinUnlock).toHaveBeenCalledTimes(1))
    home.unmount()

    render(VaultUnlock)
    const field = await screen.findByLabelText('Boot PIN') as HTMLInputElement
    expect(field.disabled).toBe(true)
    expect(screen.getByText('Unlocking…')).toBeTruthy()
    refuse(new Error('That PIN is wrong.'))
    expect(await screen.findByText('That PIN is wrong.')).toBeTruthy()
    expect(field.disabled).toBe(false)
    expect(serialPinUnlock).toHaveBeenCalledTimes(1)
  })

  it('does not tell one signer how the PIN went on another', async () => {
    Object.assign(unlocking, { status: 'That PIN is wrong.', generation: 0 })
    state.connectionGeneration = 1
    reports('pin')
    locked()
    render(VaultUnlock)
    await screen.findByLabelText('Boot PIN')
    expect(screen.queryByText('That PIN is wrong.')).toBeNull()
  })

  it('keeps nothing typed for one signer when the next one is locked', async () => {
    reports('pin')
    locked()
    render(VaultUnlock)
    await typePin('4719')
    state.masters = []
    await vi.waitFor(() => expect(pinField()).toBeNull())
    locked()
    expect((await screen.findByLabelText('Boot PIN') as HTMLInputElement).value).toBe('')
  })

  it('says over WiFi that a boot PIN needs the cable', () => {
    state.mode = 'relay'
    state.relayDevicePub = HEX
    state.vaultUnlockRequest = { unlockPub: UNLOCK_PUB, lastSeen: Date.now() }
    render(VaultUnlock)
    expect(screen.getByText(/boot PIN.*USB/)).toBeTruthy()
  })
})
