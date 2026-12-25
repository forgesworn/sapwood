import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte'
import { nip19 } from 'nostr-tools'
import DevicePanel from './DevicePanel.svelte'
import { device, httpTransport, mgmtRevokeClient, serialTransport } from '../lib/device.svelte.js'
import { FrameType } from '../lib/frame.js'

// device.svelte is mocked (no transport). UnlockPhones only needs
// listUnlockPhones/PhoneUnlockAuthRequired/supportsPhoneEnrolRelay wired up;
// a locked signer never calls any of them (it short-circuits to 'locked').
// Reactive, like Connectivity.test.ts and UnlockPhones.test.ts, so a test can
// mutate `device` mid-flow and see the component react.
vi.mock('../lib/device.svelte.js', async () => {
  const { createSubscriber } = await import('svelte/reactivity')
  class PhoneUnlockAuthRequired extends Error {}
  let notify = () => {}
  const subscribe = createSubscriber((update) => {
    notify = update
    return () => { notify = () => {} }
  })
  const state: Record<string, unknown> = {
    connected: true, mode: 'relay', error: null, masters: [], slots: [],
    relayStatus: null, bridgeAuthed: false, connectionGeneration: 0,
    vaultRelayTarget: null, vaultUnlockRequest: null, vaultReconnect: null,
  }
  const device = new Proxy(state, {
    get(target, property, receiver) {
      subscribe()
      return Reflect.get(target, property, receiver)
    },
    set(target, property, value, receiver) {
      const changed = Reflect.get(target, property, receiver) !== value
      const ok = Reflect.set(target, property, value, receiver)
      if (changed) notify()
      return ok
    },
  })
  return {
    device,
    serialTransport: { sendAndReceive: vi.fn() },
    httpTransport: { clearClients: vi.fn(), factoryReset: vi.fn() },
    whileAwaitingHold: (_prompt: string, run: () => Promise<unknown>) => run(),
    bridgeRestart: vi.fn(),
    mgmtRevokeClient: vi.fn(),
    relaySetLogQuiet: vi.fn(),
    ensureBridgeAuth: vi.fn().mockResolvedValue(undefined),
    usbDisplayFlip: vi.fn().mockResolvedValue(null),
    setDisplayFlip: vi.fn(),
    getFirmwareVersion: vi.fn().mockResolvedValue(null),
    refreshMasters: vi.fn().mockResolvedValue(undefined),
    sendVaultKeyOverRelay: vi.fn().mockResolvedValue(undefined),
    vaultRelayDevicePub: vi.fn(() => ''),
    listUnlockPhones: vi.fn(),
    revokeUnlockPhone: vi.fn(),
    setAnnounceOperator: vi.fn(),
    enrolUnlockPhone: vi.fn(),
    supportsPhoneEnrolRelay: vi.fn(() => false),
    PhoneUnlockAuthRequired,
  }
})

const NPUB = nip19.npubEncode('a'.repeat(64))

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline in tests')))
  ;(device as { masters: unknown[] }).masters = []
  ;(device as { mode: string }).mode = 'relay'
  ;(device as { relayStatus: unknown }).relayStatus = null
  vi.mocked(serialTransport.sendAndReceive).mockReset()
})

describe('DevicePanel summary: locked signer with phones', () => {
  it('reports the firmware-known phone count, not the (unlisted) enumerated one', async () => {
    // Locked: UnlockPhones cannot authenticate to list phones, so its own
    // count binding stays null. The firmware's own unlock_phone_count (sent
    // even while locked) must still reach the summary row.
    ;(device as { masters: unknown[] }).masters = [{ slot: 0, locked: true, npub: NPUB }]
    ;(device as { relayStatus: unknown }).relayStatus = { at_rest: 'encrypted', unlock_phone_count: 2 }

    render(DevicePanel)

    const row = await screen.findByText(/Unlocks from your phone/)
    expect(row.textContent).toBe('Unlocks from your phone (2 phones)')
    expect(row.textContent).not.toContain('(0 phones)')
  })
})

describe('DevicePanel: the session override on a fresh firmware report', () => {
  it('stands down once a later FIRMWARE_INFO report disagrees with the value seen when the PIN was set', async () => {
    ;(device as { mode: string }).mode = 'serial'
    ;(device as { masters: unknown[] }).masters = [{ slot: 0, npub: NPUB }]
    // No report yet at mount (older behaviour, or just not fetched): the
    // firmware's own answer is unknown, so the panel starts on "Unknown".
    const getFirmwareVersion = (await import('../lib/device.svelte.js')).getFirmwareVersion
    vi.mocked(getFirmwareVersion).mockResolvedValueOnce(null)
    vi.mocked(serialTransport.sendAndReceive).mockResolvedValue({ type: FrameType.ACK, payload: new Uint8Array() })

    const { container } = render(DevicePanel)
    await waitFor(() => expect(screen.getAllByText(/After a power cut/).length).toBeGreaterThan(0))

    const pinInput = container.querySelector('input.field-input[type="password"]') as HTMLInputElement
    expect(pinInput).toBeTruthy()
    await fireEvent.input(pinInput, { target: { value: '1234' } })

    // Setting the PIN wins immediately: the session knows encryption just
    // turned on, well ahead of a re-read of FIRMWARE_INFO.
    const buttons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Set PIN')
    // The re-read of FIRMWARE_INFO that the PIN action triggers reports
    // `at_rest: 'none'`, deliberately disagreeing with the PIN just set, so a
    // pass demonstrates the fresh report winning rather than the session's own
    // snapshot ("PIN set" => 'sapwood') sticking forever.
    vi.mocked(getFirmwareVersion).mockResolvedValueOnce({ version: '0.18.0', board: 'heltec-v4', at_rest: 'none', unlock_phone_count: 0 })
    await fireEvent.click(buttons[0])

    // Without the fix, the session's own "PIN set" snapshot would win forever
    // and this would stay "Waits for Sapwood" even once FIRMWARE_INFO
    // disagreed; the retired override lets the fresh report show through.
    await waitFor(() => expect(screen.getAllByText('Not encrypted').length).toBeGreaterThan(0))
    expect(screen.getByText('Anyone holding it can read the keys.')).toBeTruthy()
  })
})

describe('DevicePanel: a refused PIN change says why', () => {
  async function clearPin(container: HTMLElement) {
    const button = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as HTMLButtonElement
    await fireEvent.click(button('Clear PIN'))
    const ack = container.querySelector('label.ack input[type="checkbox"]') as HTMLInputElement
    await fireEvent.click(ack)
    await fireEvent.click(button('Clear the PIN'))
  }

  beforeEach(() => {
    ;(device as { mode: string }).mode = 'serial'
    ;(device as { masters: unknown[] }).masters = [{ slot: 0, npub: NPUB }]
  })

  it("shows the signer's reason when it keeps at-rest on", async () => {
    // heartwood-esp32 refuses an empty SET_PIN while a note is sealed or
    // unreadable, and names the reason in the NACK payload.
    vi.mocked(serialTransport.sendAndReceive).mockResolvedValue({
      type: FrameType.NACK,
      payload: new TextEncoder().encode('at-rest stays on while notes cannot be read'),
    })
    const { container } = render(DevicePanel)
    await waitFor(() => expect(container.querySelector('#boot-pin-input')).toBeTruthy())

    await clearPin(container)

    await waitFor(() => expect(screen.getByText('at-rest stays on while notes cannot be read')).toBeTruthy())
    expect(screen.queryByText(/PIN cleared/)).toBeNull()
  })

  it('falls back to the generic refusal when the NACK carries no reason', async () => {
    vi.mocked(serialTransport.sendAndReceive).mockResolvedValue({ type: FrameType.NACK, payload: new Uint8Array() })
    const { container } = render(DevicePanel)
    await waitFor(() => expect(container.querySelector('#boot-pin-input')).toBeTruthy())

    await clearPin(container)

    await waitFor(() => expect(screen.getByText('The device rejected the PIN change.')).toBeTruthy())
  })
})

describe('DevicePanel: disconnect all apps', () => {
  const app = (slot_index: number) => ({ slot_index, label: `app ${slot_index}`, secret_fingerprint: `fp${slot_index}` })
  async function disconnectAll(mode: string) {
    ;(device as { mode: string }).mode = mode
    ;(device as { masters: unknown[] }).masters = [{ slot: 0, npub: NPUB }]
    ;(device as { slots: unknown[] }).slots = [app(0), app(1), app(2)]
    render(DevicePanel)
    await fireEvent.click(await screen.findByRole('button', { name: 'Disconnect all 3' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, disconnect all' }))
    return screen.findByText(/^Disconnected \d/)
  }
  beforeEach(() => {
    vi.mocked(mgmtRevokeClient).mockReset().mockResolvedValue(true)
    vi.mocked(httpTransport.clearClients).mockReset()
  })

  it('disconnects one by one over a bridge that has no bulk clear', async () => {
    // Every bridge but the Pi's answers a refusal here without sending anything.
    vi.mocked(httpTransport.clearClients).mockResolvedValue({ type: FrameType.NACK, payload: new Uint8Array() })
    const result = await disconnectAll('http')
    expect(vi.mocked(mgmtRevokeClient).mock.calls).toEqual([[2, 'fp2'], [1, 'fp1'], [0, 'fp0']])
    expect(result.textContent).toBe('Disconnected 3 apps.')
  })

  it('uses the bulk clear where the bridge has one', async () => {
    vi.mocked(httpTransport.clearClients).mockResolvedValue({ type: FrameType.ACK, payload: new Uint8Array() })
    expect((await disconnectAll('http')).textContent).toBe('Disconnected 3 apps.')
    expect(mgmtRevokeClient).not.toHaveBeenCalled()
  })

  it('counts an app the signer could not save, then stops', async () => {
    vi.mocked(mgmtRevokeClient).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const result = await disconnectAll('serial')
    expect(mgmtRevokeClient).toHaveBeenCalledTimes(2)
    expect(result.textContent).toBe('Disconnected 2 of 3, then stopped. The notice at the top says why, and what to do.')
  })
})
