import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'
import { nip19 } from 'nostr-tools'
import ConnectionPicker from './ConnectionPicker.svelte'
import { rememberDevice } from '../lib/known-devices.js'
import { DEFAULT_SIGNER_RELAYS, setDefaultSignerRelays } from '../lib/wizard.js'
import { connectRelay, device } from '../lib/device.svelte.js'

const HEX = 'd'.repeat(64)

vi.mock('../lib/device.svelte.js', () => ({
  device: { connected: false, mode: 'none', error: null, relayStatusError: null, portInfo: '' },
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
  device.relayStatusError = null
  ;(device as { connected: boolean; mode: string; error: unknown; portInfo: string }).portInfo = ''
})

describe('ConnectionPicker', () => {
  it.each([
    ['refused', 'no answer', ['refused', 'no answer']],
    ['no answer', 'no answer', ['no answer']],
  ])('shows what failed and why WiFi went quiet, the same words once: %s, %s', (error, relayStatusError, shown) => {
    device.connected = true
    device.mode = 'relay'
    device.error = error
    device.relayStatusError = relayStatusError
    const { container } = render(ConnectionPicker)
    expect([...container.querySelectorAll('.error-text.error')].map((el) => el.firstChild?.textContent?.trim())).toEqual(shown)
  })

  it('lets an error be dismissed, but not a signer that went quiet', async () => {
    device.error = 'refused'
    device.relayStatusError = 'no answer'
    render(ConnectionPicker)
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect([device.error, device.relayStatusError]).toEqual([null, 'no answer'])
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
