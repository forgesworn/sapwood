import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'
import Flasher from './Flasher.svelte'
import { flashDevice, BOARDS, WrongChipError } from './lib/flasher.js'

// Mock only the flash itself; keep BOARDS real so the board step renders.
vi.mock('./lib/flasher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/flasher.js')>()
  return { ...actual, flashDevice: vi.fn().mockResolvedValue(undefined) }
})

const mockFlash = vi.mocked(flashDevice)

function setWebSerial(present: boolean) {
  if (present) {
    Object.defineProperty(navigator, 'serial', { value: {}, configurable: true })
  } else if ('serial' in navigator) {
    // @ts-expect-error remove the stub
    delete navigator.serial
  }
}

beforeEach(() => {
  mockFlash.mockClear()
  localStorage.clear()
})
afterEach(() => setWebSerial(false))

describe('Flasher — unsupported browser', () => {
  it('explains the requirement and disables Start when Web Serial is missing', () => {
    setWebSerial(false)
    render(Flasher)
    expect(screen.getByText('Set up your Heartwood')).toBeTruthy()
    expect(screen.getByText(/needs a computer running Chrome or Edge/i)).toBeTruthy()
    expect((screen.getByText('Start') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('Flasher — happy path', () => {
  beforeEach(() => setWebSerial(true))

  it('walks welcome → board → network → review → flash → done and flashes with the entered config', async () => {
    const { container } = render(Flasher)

    // Welcome → board
    await fireEvent.click(screen.getByText('Start'))
    expect(screen.getByText('Which device do you have?')).toBeTruthy()

    // Pick the first board → Next
    await fireEvent.click(screen.getByText('Heltec WiFi LoRa 32 V4'))
    await fireEvent.click(screen.getByText('Next'))
    expect(screen.getByText('How will it connect?')).toBeTruthy()

    // Wi-Fi is the default mode; fill it in (ssid first input, password second)
    const inputs = container.querySelectorAll('input')
    await fireEvent.input(inputs[0], { target: { value: 'home-wifi' } })
    await fireEvent.input(inputs[1], { target: { value: 'hunter2hunter2' } })
    await fireEvent.click(screen.getByText('Next'))
    expect(screen.getByText('Ready to flash')).toBeTruthy()

    // Flash
    await fireEvent.click(screen.getByText('Flash'))

    // Lands on the done screen
    expect(await screen.findByText('Your signer is flashed')).toBeTruthy()

    // Flashed once, with the board + a wifi config carrying an operator key
    expect(mockFlash).toHaveBeenCalledTimes(1)
    const [board, cfg, handlers] = mockFlash.mock.calls[0]
    expect(board.id).toBe('heltec-v4')
    expect(cfg.ssid).toBe('home-wifi')
    expect(cfg.mode).toBe('wifi')
    expect(cfg.password).toBe('hunter2hunter2')
    expect(cfg.op_mgmt).toMatch(/^[0-9a-f]{64}$/)
    expect(handlers?.writeConfig).toBe(true)
  })

  it.each<[string, () => Error, string, boolean]>([
    ['the wrong chip', () => new WrongChipError('ESP32-C6', BOARDS[0]), 'That port has an ESP32-C6 chip', false],
    ['a port that will not open', () => new Error('Failed to open serial port.'), 'Failed to open serial port.', true],
  ])('says what stopped it, with cable advice only where that can help: %s', async (_what, error, says, cableAdvice) => {
    mockFlash.mockRejectedValueOnce(error())
    const { container } = render(Flasher)
    await fireEvent.click(screen.getByText('Start'))
    await fireEvent.click(screen.getByText('Heltec WiFi LoRa 32 V4'))
    await fireEvent.click(screen.getByText('Next'))
    await fireEvent.input(container.querySelectorAll('input')[0], { target: { value: 'home-wifi' } })
    await fireEvent.click(screen.getByText('Next'))
    await fireEvent.click(screen.getByText('Flash'))
    expect(await screen.findByText('Something went wrong')).toBeTruthy()
    expect(container.textContent).toContain(says)
    expect(!!screen.queryByText(/the cable carries data/)).toBe(cableAdvice)

    // The way back to the board choice.
    await fireEvent.click(screen.getByText('Try again'))
    await fireEvent.click(screen.getByText('Back'))
    await fireEvent.click(screen.getByText('Back'))
    expect(screen.getByText('Which device do you have?')).toBeTruthy()
  })

  it('reveals and re-hides the wifi password via the eye toggle', async () => {
    const { container } = render(Flasher)
    await fireEvent.click(screen.getByText('Start'))
    await fireEvent.click(screen.getByText('Heltec WiFi LoRa 32 V4'))
    await fireEvent.click(screen.getByText('Next'))

    const password = container.querySelectorAll('input')[1]
    await fireEvent.input(password, { target: { value: 'hunter2hunter2' } })
    expect(password.type).toBe('password')

    const eye = screen.getByLabelText('Show password')
    await fireEvent.click(eye)
    expect(password.type).toBe('text')
    expect(password.value).toBe('hunter2hunter2')

    await fireEvent.click(screen.getByLabelText('Hide password'))
    expect(password.type).toBe('password')
  })

  it('blocks Next on the network step until the wifi name is valid', async () => {
    const { container } = render(Flasher)
    await fireEvent.click(screen.getByText('Start'))
    await fireEvent.click(screen.getByText('Heltec WiFi LoRa 32 V4'))
    await fireEvent.click(screen.getByText('Next'))

    // No SSID yet → Next disabled
    expect((screen.getByText('Next') as HTMLButtonElement).disabled).toBe(true)

    const inputs = container.querySelectorAll('input')
    await fireEvent.input(inputs[0], { target: { value: 'home-wifi' } })
    expect((screen.getByText('Next') as HTMLButtonElement).disabled).toBe(false)
  })

  it('recognises the board from an already-granted cable and preselects it', async () => {
    // A granted, physically-attached CP210x bridge → Heltec V3, no prompts.
    const port = { connected: true, getInfo: () => ({ usbVendorId: 0x10c4, usbProductId: 0xea60 }) }
    Object.defineProperty(navigator, 'serial', {
      value: { getPorts: async () => [port] },
      configurable: true,
    })

    render(Flasher)
    await fireEvent.click(screen.getByText('Start'))

    expect(await screen.findByText(/Recognised a CP210x USB bridge/)).toBeTruthy()
    const v3 = screen.getByText(/Heltec WiFi LoRa 32 V3/).closest('button') as HTMLButtonElement
    expect(v3.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText('on your cable')).toBeTruthy()
  })

  it('says on the card when the newest release leaves a board out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      version: '0.18.0-beta.52',
      boards: {
        'heltec-v4': { version: '0.18.0-beta.39' },
        tdisplay: { version: '0.18.0-beta.52' },
        esp8266: { version: '0.18.0-beta.51' },
      },
    }))))
    try {
      render(Flasher)
      await fireEvent.click(screen.getByText('Start'))
      const card = (name: RegExp) => screen.getByRole('button', { name })
      await vi.waitFor(() => expect(card(/Heltec WiFi LoRa 32 V4/).textContent).toContain('Updates paused at v0.18.0-beta.39'))
      expect(card(/ESP8266/).textContent).toContain('Updates paused at v0.18.0-beta.51')
      expect(card(/T-Display/).textContent).not.toContain('paused')
      // Not in the manifest at all: nothing is known, so nothing is said.
      expect(card(/Heltec WiFi LoRa 32 V3/).textContent).not.toContain('paused')
      // It informs the choice and does not stop it.
      await fireEvent.click(card(/Heltec WiFi LoRa 32 V4/))
      expect((screen.getByText('Next') as HTMLButtonElement).disabled).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('flashes a USB-only (hardened) signer with the radio off and no WiFi details', async () => {
    render(Flasher)
    await fireEvent.click(screen.getByText('Start'))
    await fireEvent.click(screen.getByText('Heltec WiFi LoRa 32 V4'))
    await fireEvent.click(screen.getByText('Next'))

    // Choose the hardened path — no WiFi fields, and it explains the daemon.
    await fireEvent.click(screen.getByText(/USB-only/))
    expect(screen.getByText('What USB-only means')).toBeTruthy()
    expect(screen.getByText(/heartwood bridge\s*daemon/)).toBeTruthy()
    expect((screen.getByText('Next') as HTMLButtonElement).disabled).toBe(false)

    await fireEvent.click(screen.getByText('Next'))
    expect(screen.getByText(/USB-only, radio off/)).toBeTruthy()
    await fireEvent.click(screen.getByText('Flash'))
    expect(await screen.findByText('Your signer is flashed')).toBeTruthy()

    const [, cfg] = mockFlash.mock.calls[0]
    expect(cfg.mode).toBe('usb')
    expect(cfg.ssid).toBe('')
    expect(cfg.relays).toEqual([])
    expect(cfg.op_mgmt).toMatch(/^[0-9a-f]{64}$/)
    // The done screen carries the bridge-daemon guidance.
    expect(screen.getByText(/To let Nostr apps reach this signer remotely/)).toBeTruthy()
  })
})
