import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import ErrorNotice from './ErrorNotice.svelte'
import { connectSerial, device } from '../lib/device.svelte.js'

vi.mock('../lib/device.svelte.js', async (orig) => {
  const actual = await orig<typeof import('../lib/device.svelte.js')>()
  return { ...actual, connectSerial: vi.fn() }
})

const reconnect = () => screen.queryByRole('button', { name: 'Reconnect' })

beforeEach(() => {
  Object.defineProperty(navigator, 'serial', { configurable: true, value: {} })
  device.connected = true
  device.mode = 'relay'
  device.error = null
  device.usbPairingRefused = false
  vi.mocked(connectSerial).mockReset()
})

describe('ErrorNotice', () => {
  it('says what went wrong until it is dismissed', async () => {
    const { container } = render(ErrorNotice)
    expect(container.textContent).toBe('')
    flushSync(() => { device.error = 'refused' })
    expect(screen.getByRole('alert').textContent).toContain('refused')
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(device.error).toBeNull()
    expect(container.textContent).toBe('')
  })

  it('leaves the connect screen to show its own', () => {
    device.connected = false
    device.mode = 'none'
    device.error = 'Connection failed'
    render(ErrorNotice)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('offers to reconnect a cable, where that can help', async () => {
    device.error = 'No response from the device'
    render(ErrorNotice)
    expect(reconnect()).toBeNull()
    flushSync(() => { device.mode = 'serial' })
    let open = () => {}
    vi.mocked(connectSerial).mockReturnValueOnce(new Promise((resolve) => { open = resolve }))
    await fireEvent.click(reconnect()!)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Reconnecting…' }).disabled).toBe(true)
    open()
    await waitFor(() => expect(reconnect()).toBeTruthy())
    // A refused pairing is offered as a hand-over instead.
    flushSync(() => { device.usbPairingRefused = true })
    expect(reconnect()).toBeNull()
  })
})
