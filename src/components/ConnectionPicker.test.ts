import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'
import { nip19 } from 'nostr-tools'
import ConnectionPicker from './ConnectionPicker.svelte'
import { rememberDevice } from '../lib/known-devices.js'
import { DEFAULT_SIGNER_RELAYS, setDefaultSignerRelays } from '../lib/wizard.js'
import { connectRelay, connectSerial, device } from '../lib/device.svelte.js'
import { findAttachedGrantedPort } from '../lib/serial-ports.js'

const HEX = 'd'.repeat(64)

vi.mock('../lib/device.svelte.js', () => ({
  device: { connected: false, mode: 'none', error: null, statusError: null, portInfo: '' },
  connectSerial: vi.fn().mockResolvedValue(undefined),
  connectHttp: vi.fn().mockResolvedValue(undefined),
  connectRelay: vi.fn().mockResolvedValue(undefined),
  disconnect: vi.fn().mockResolvedValue(undefined),
  HttpTransport: class {
    static savedAddress() { return '' }
  },
}))

vi.mock('../lib/serial-ports.js', () => ({
  findAttachedGrantedPort: vi.fn().mockResolvedValue(null),
}))

vi.mock('../lib/bridge-probe.js', () => ({
  probeBridge: vi.fn().mockResolvedValue(false),
}))

vi.mock('../lib/route.svelte.js', () => ({
  navigate: vi.fn(),
}))

beforeEach(() => {
  localStorage.clear()
  Object.defineProperty(navigator, 'serial', {
    configurable: true,
    value: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
  })
  vi.mocked(connectRelay).mockClear()
  ;(device as { connected: boolean; mode: string; error: unknown; portInfo: string }).connected = false
  ;(device as { connected: boolean; mode: string; error: unknown; portInfo: string }).mode = 'none'
  ;(device as { connected: boolean; mode: string; error: unknown; portInfo: string }).error = null
  device.statusError = null
  ;(device as { connected: boolean; mode: string; error: unknown; portInfo: string }).portInfo = ''
})

describe('ConnectionPicker', () => {
  it.each([
    [null, ['no answer']],
    ['refused', ['no answer']],
    ['no answer', []],
  ])('connected: says why WiFi went quiet, unless the error above says the same: %s', (error, shown) => {
    device.connected = true
    device.mode = 'relay'
    device.error = error
    device.statusError = 'no answer'
    const { container } = render(ConnectionPicker)
    expect([...container.querySelectorAll('.error-text.error')].map((el) => el.textContent)).toEqual(shown)
  })

  it('disconnected: says why connecting failed, until that is dismissed', async () => {
    device.error = 'Connection failed'
    render(ConnectionPicker)
    expect(screen.getByText('Connection failed')).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(device.error).toBeNull()
  })

  describe('one button, with a signer on the cable', () => {
    const BUSY = 'Another program is using the port.'
    const RELAYS = ['wss://r.example']
    const cable = () => screen.findByRole('button', { name: 'Connect to my signer →' })
    const known = (...labels: string[]) => localStorage.setItem('heartwood.knownDevices', JSON.stringify(
      labels.map((label, i) => ({ pubHex: `${i + 1}`.repeat(64), relays: RELAYS, label, lastSeen: `2026-01-0${i + 1}T00:00:00Z` })),
    ))

    beforeEach(() => {
      vi.mocked(findAttachedGrantedPort).mockResolvedValue({} as SerialPort)
      // As the real one fails: it says why and returns.
      vi.mocked(connectSerial).mockReset().mockImplementation(async () => { device.error = BUSY })
    })
    afterEach(() => {
      vi.mocked(findAttachedGrantedPort).mockResolvedValue(null)
      vi.mocked(connectSerial).mockReset().mockResolvedValue(undefined)
    })
    async function press() {
      render(ConnectionPicker)
      await fireEvent.click(await cable())
      await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Connecting…' })).toBeNull())
    }

    it('stays with a cable that works', async () => {
      known('Mine')
      vi.mocked(connectSerial).mockImplementation(async () => { device.connected = true })
      await press()
      expect(connectRelay).not.toHaveBeenCalled()
    })

    it('goes over WiFi if the cable is busy, and says why', async () => {
      known('Mine')
      await press()
      expect(connectRelay).toHaveBeenCalledExactlyOnceWith(
        '1'.repeat(64), RELAYS, 'Mine', undefined, undefined, undefined,
        { notice: `${BUSY} Sapwood switched to “Mine” over WiFi.` },
      )
    })

    it('keeps offering the cable if WiFi fails too', async () => {
      known('Mine')
      vi.mocked(connectRelay).mockRejectedValueOnce(new Error('could not connect to any relay'))
      await press()
      expect(screen.getByText('Could not reach “Mine” over WiFi either: could not connect to any relay')).toBeTruthy()
      expect(device.error).toBe(BUSY)
      expect(await cable()).toBeTruthy()
    })

    it('keeps offering the cable if it knows no WiFi signer', async () => {
      await press()
      expect(connectRelay).not.toHaveBeenCalled()
      expect(await cable()).toBeTruthy()
    })

    // It cannot tell which of them is on a port it could not open.
    it('names the last one used, and waits, if it knows several', async () => {
      known('Old', 'Mine')
      await press()
      expect(connectRelay).not.toHaveBeenCalled()
      await fireEvent.click(screen.getByRole('button', { name: 'Connect to “Mine” →' }))
      expect(vi.mocked(connectRelay).mock.calls.map((call) => call[2])).toEqual(['Mine'])
    })
  })

  it('prefills and connects with every remembered relay for a WiFi signer', async () => {
    const relays = [
      'wss://relay.trotters.cc',
      'wss://nos.lol',
      'wss://relay.damus.io',
      'wss://relay.primal.net',
    ]
    rememberDevice(HEX, relays, 'TheCryptoDonkey')

    render(ConnectionPicker)

    await fireEvent.click(screen.getByRole('button', { name: /Connect by signer address/ }))

    expect((screen.getByLabelText(/Your device's address/) as HTMLInputElement).value)
      .toBe(nip19.npubEncode(HEX))
    expect((screen.getByLabelText(/The relays it uses/) as HTMLInputElement).value)
      .toBe(relays.join(', '))

    await fireEvent.click(screen.getByRole('button', { name: 'Connect remotely' }))

    expect(vi.mocked(connectRelay)).toHaveBeenCalledWith(HEX, relays, 'TheCryptoDonkey')
  })

  it('prefills the relay field with the built-in set when there is no known device and no stored default', async () => {
    render(ConnectionPicker)
    await fireEvent.click(screen.getByRole('button', { name: /Connect by signer address/ }))
    expect((screen.getByLabelText(/The relays it uses/) as HTMLInputElement).value)
      .toBe(DEFAULT_SIGNER_RELAYS.join(', '))
  })

  it('prefills the relay field with the owner\'s stored default, in order, when no device is known', async () => {
    const mine = ['wss://second.example', 'wss://first.example', 'wss://third.example']
    setDefaultSignerRelays(mine)

    render(ConnectionPicker)
    await fireEvent.click(screen.getByRole('button', { name: /Connect by signer address/ }))

    expect((screen.getByLabelText(/The relays it uses/) as HTMLInputElement).value)
      .toBe(mine.join(', '))
  })
})
