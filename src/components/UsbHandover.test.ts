import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'
import UsbHandover from './UsbHandover.svelte'
import { device, replaceUsbPairing } from '../lib/device.svelte.js'

vi.mock('../lib/device.svelte.js', () => ({
  device: { mode: 'serial', usbPairingRefused: true },
  replaceUsbPairing: vi.fn(),
}))

const state = device as { mode: string; usbPairingRefused: boolean }
const handOver = vi.mocked(replaceUsbPairing)

beforeEach(() => {
  state.mode = 'serial'
  state.usbPairingRefused = true
  handOver.mockReset()
})

describe('UsbHandover', () => {
  it('offers the hand-over when the signer refused this browser over USB', () => {
    render(UsbHandover)
    expect(screen.getByText('This signer is managed from another computer')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Make this computer the USB manager' })).toBeTruthy()
  })

  it('stays hidden when the pairing was accepted, or off the cable', () => {
    state.usbPairingRefused = false
    const { container, unmount } = render(UsbHandover)
    expect(container.textContent).toBe('')
    unmount()
    state.usbPairingRefused = true
    state.mode = 'relay'
    expect(render(UsbHandover).container.textContent).toBe('')
  })

  it('asks before moving management, then asks the signer', async () => {
    handOver.mockResolvedValue(undefined)
    render(UsbHandover)
    await fireEvent.click(screen.getByRole('button', { name: 'Make this computer the USB manager' }))
    expect(handOver).not.toHaveBeenCalled()
    expect(screen.getByText(/will no longer manage it over USB/)).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, ask the signer' }))
    expect(handOver).toHaveBeenCalledTimes(1)
  })

  it('shows why the signer did not take it', async () => {
    handOver.mockRejectedValue(new Error('The signer did not get a 2-second hold, so nothing changed.'))
    render(UsbHandover)
    await fireEvent.click(screen.getByRole('button', { name: 'Make this computer the USB manager' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, ask the signer' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'The signer did not get a 2-second hold, so nothing changed.')
  })
})
