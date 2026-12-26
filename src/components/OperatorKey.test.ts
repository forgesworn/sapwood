import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'
import OperatorKey from './OperatorKey.svelte'
import { generateOperatorMnemonic, importOperatorMnemonic, peekOperatorPubHex } from '../lib/op-mgmt.js'

const usb = vi.hoisted(() => ({ setOperator: vi.fn() }))

vi.mock('../lib/device.svelte.js', () => ({
  device: {
    mode: 'none',
    usbNetworkSupport: 'unknown',
    usbNetworkState: null,
    masters: [],
  },
  setOperatorOverUsb: usb.setOperator,
}))

vi.mock('../lib/clipboard.js', () => ({
  copyText: vi.fn().mockResolvedValue(true),
}))

beforeEach(() => {
  localStorage.clear()
  usb.setOperator.mockReset()
})

describe('OperatorKey', () => {
  it('frames operator restore as the relay-timeout recovery path', () => {
    render(OperatorKey)

    expect(screen.getByText(/If Sapwood reaches the relay but the signer never answers/)).toBeTruthy()
    expect(screen.getByPlaceholderText(/matching 12\/24-word operator recovery phrase/)).toBeTruthy()
    expect(screen.getByText('Restore key')).toBeTruthy()
  })

  it('restores the matching operator key from its recovery phrase', async () => {
    const phrase = generateOperatorMnemonic()
    const expected = importOperatorMnemonic(phrase).pubHex
    localStorage.clear()
    render(OperatorKey)

    await fireEvent.input(screen.getByPlaceholderText(/matching 12\/24-word operator recovery phrase/), {
      target: { value: phrase },
    })
    await fireEvent.click(screen.getByText('Restore key'))

    expect(peekOperatorPubHex()).toBe(expected)
    expect(screen.getByText(/Restored from phrase/)).toBeTruthy()
  })

  it('separates physical operator recovery from network editing', async () => {
    const { device } = await import('../lib/device.svelte.js')
    const current = importOperatorMnemonic(generateOperatorMnemonic())
    ;(device as { mode: string }).mode = 'serial'
    ;(device as { usbNetworkSupport: string }).usbNetworkSupport = 'supported'
    ;(device as { usbNetworkState: unknown }).usbNetworkState = {
      configured: true,
      op_mgmt: 'f'.repeat(64),
    }
    usb.setOperator.mockResolvedValue({ configured: true, op_mgmt: current.pubHex })

    render(OperatorKey)
    expect(screen.getByText(/This browser's key does not match/)).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Set this browser as operator' }))
    expect(screen.getByText(/WiFi password and relays are preserved/i)).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, show device confirmation' }))

    expect(usb.setOperator).toHaveBeenCalledWith(current.pubHex)
  })

  it('shows the key that the signer trusts, and sets the main one only on request', async () => {
    const { device } = await import('../lib/device.svelte.js')
    const trusted = importOperatorMnemonic(generateOperatorMnemonic())
    const main = importOperatorMnemonic(generateOperatorMnemonic())
    Object.assign(device, {
      mode: 'serial', usbNetworkSupport: 'supported', usbNetworkState: { configured: true, op_mgmt: trusted.pubHex },
    })
    usb.setOperator.mockResolvedValue({})

    render(OperatorKey)
    expect(screen.getByText('This browser has the matching operator key.')).toBeTruthy()
    expect(screen.queryByText(/does not match/)).toBeNull()
    await fireEvent.click(screen.getAllByRole('button', { name: 'Reveal' })[0]!)
    expect(screen.getByText(trusted.mnemonic!)).toBeTruthy()

    await fireEvent.click(screen.getByRole('button', { name: 'Set the main key here' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, show device confirmation' }))
    expect(usb.setOperator).toHaveBeenCalledWith(main.pubHex)
  })

  it('shows a key just made, while the signer still trusts the old one', async () => {
    const { device } = await import('../lib/device.svelte.js')
    const old = importOperatorMnemonic(generateOperatorMnemonic())
    Object.assign(device, {
      mode: 'serial', usbNetworkSupport: 'supported', usbNetworkState: { configured: true, op_mgmt: old.pubHex },
    })
    render(OperatorKey)
    expect(screen.queryByRole('button', { name: 'Set the main key here' })).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, make one' }))
    expect(peekOperatorPubHex()).not.toBe(old.pubHex)
    expect(screen.getByText(peekOperatorPubHex()!)).toBeTruthy()
    expect(screen.getByText('This browser has the matching operator key.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Set the main key here' })).toBeTruthy()
  })
})

it('OperatorKey: a locked signer cannot say which operator it trusts, and is not called old', async () => {
  const { device } = await import('../lib/device.svelte.js')
  Object.assign(device, {
    mode: 'serial', usbNetworkSupport: 'unknown', usbNetworkState: null, masters: [{ slot: 0, npub: 'npub1x', locked: true }],
  })
  render(OperatorKey)
  expect(screen.getByText('The signer is locked. Unlock it on Home to see which operator it trusts.')).toBeTruthy()
  expect(screen.queryByText(/firmware/i)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Set this browser as operator' })).toBeNull()
})
