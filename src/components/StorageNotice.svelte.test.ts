import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import StorageNotice from './StorageNotice.svelte'
import { canRepeatDisconnect, device, repeatDisconnect } from '../lib/device.svelte.js'

vi.mock('../lib/device.svelte.js', () => {
  const device = $state({ storageNotice: null, revokeAllStopped: null })
  return { device, canRepeatDisconnect: vi.fn(), repeatDisconnect: vi.fn() }
})

const state = device as {
  storageNotice: { message: string; repeat: object | null } | null
  revokeAllStopped: { message: string } | null
}
const warn = (app: string, repeat: object | null = {}) => {
  state.storageNotice = { message: `${app} is disconnected for now.`, repeat }
}
const again = () => screen.queryByRole('button', { name: 'Try saving again' })
const STILL = 'The signer still could not save it.'

beforeEach(() => {
  state.storageNotice = null
  state.revokeAllStopped = null
  vi.mocked(canRepeatDisconnect).mockReset().mockReturnValue(true)
  vi.mocked(repeatDisconnect).mockReset()
})

describe('StorageNotice', () => {
  it('appears with the warning, and goes once it is saved', async () => {
    const { container } = render(StorageNotice)
    expect(container.textContent).toBe('')
    flushSync(() => warn('gossip'))
    expect(screen.getByRole('alert').textContent).toContain('gossip is disconnected for now.')
    vi.mocked(repeatDisconnect).mockImplementationOnce(async () => { state.storageNotice = null })
    await fireEvent.click(again()!)
    await vi.waitFor(() => expect(container.textContent).toBe(''))
  })

  it('offers no repeat where one cannot work', () => {
    vi.mocked(canRepeatDisconnect).mockReturnValue(false)
    warn('gossip')
    render(StorageNotice)
    expect(again()).toBeNull()
  })

  it('says how a repeat failed, but not on the next warning', async () => {
    warn('gossip')
    render(StorageNotice)
    vi.mocked(repeatDisconnect).mockImplementationOnce(async () => warn('gossip'))
    await fireEvent.click(again()!)
    expect(await screen.findByText(STILL)).toBeTruthy()
    vi.mocked(repeatDisconnect).mockRejectedValueOnce(new Error('timeout waiting for device'))
    await fireEvent.click(again()!)
    expect(await screen.findByText('timeout waiting for device')).toBeTruthy()
    expect(screen.queryByText(STILL)).toBeNull()
    flushSync(() => warn('coracle'))
    expect(screen.getByRole('alert').textContent).toContain('coracle')
    expect(screen.queryByText('timeout waiting for device')).toBeNull()
  })

  it('leaves a warning that says something new to speak for itself', async () => {
    warn('gossip')
    render(StorageNotice)
    vi.mocked(repeatDisconnect).mockImplementationOnce(async () => warn('gossip', null))
    await fireEvent.click(again()!)
    await vi.waitFor(() => expect(screen.queryByText('Saving…')).toBeNull())
    expect(screen.getByRole('alert').textContent).toContain('gossip is disconnected for now.')
    expect(screen.queryByText(STILL)).toBeNull()
  })

  it('says that "Disconnect all apps" had to stop, until that is dismissed', async () => {
    const left = 'Disconnected 1 of 3 apps, then stopped: no answer.'
    state.revokeAllStopped = { message: left }
    render(StorageNotice)
    expect(screen.getByText('Some apps may still be connected')).toBeTruthy()
    expect(screen.queryByText('The signer could not save everything')).toBeNull()
    // One box for both, so neither covers the other.
    flushSync(() => warn('gossip'))
    expect(screen.getByRole('alert').textContent).toContain(left)
    await fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[1]!)
    expect(state.revokeAllStopped).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('gossip is disconnected for now.')
    expect(screen.queryByText(left)).toBeNull()
  })

  it('can be dismissed', async () => {
    warn('gossip')
    render(StorageNotice)
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(state.storageNotice).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
