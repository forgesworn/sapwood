import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { device, httpTransport, refreshBridgeBackup } from '../lib/device.svelte.js'
import { FrameType } from '../lib/frame.js'
import type { BridgeBackup as Backup } from '../lib/http.js'
import type { MasterInfo } from '../lib/types.js'
import BridgeBackup from './BridgeBackup.svelte'

vi.mock('../lib/device.svelte.js', () => {
  const device = { mode: 'http', masters: [] as MasterInfo[], awaitingButton: null as string | null }
  return {
    device,
    httpTransport: { setBackupPassphrase: vi.fn(), backUpNow: vi.fn() },
    refreshBridgeBackup: vi.fn(),
    whileAwaitingHold: async (prompt: string, run: () => Promise<unknown>) => {
      device.awaitingButton = prompt
      try { return await run() } finally { device.awaitingButton = null }
    },
  }
})

const setPassphrase = vi.mocked(httpTransport.setBackupPassphrase)
const backUp = vi.mocked(httpTransport.backUpNow)
const said = (type: number, reason = '') => ({ type, payload: new TextEncoder().encode(reason) }) as Awaited<ReturnType<typeof backUp>>

/** Show the screen. After a change, the bridge says `then`. */
function show(passphrase: Backup['passphrase'], madeAt: number | null = null, then?: Backup) {
  const { container, rerender } = render(BridgeBackup, { backup: { passphrase, madeAt } })
  vi.mocked(refreshBridgeBackup).mockImplementation(async () => { if (then) await rerender({ backup: then }) })
  return () => container.textContent?.replace(/\s+/g, ' ') ?? ''
}
const fields = () => screen.queryAllByLabelText(/passphrase/).map((el) => el.getAttribute('aria-label'))
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
async function type(values: Record<string, string>) {
  for (const [label, value] of Object.entries(values)) await fireEvent.input(screen.getByLabelText(label), { target: { value } })
}

beforeEach(() => {
  Object.assign(device, { masters: [], awaitingButton: null })
  setPassphrase.mockReset().mockResolvedValue(undefined)
  backUp.mockReset().mockResolvedValue(said(FrameType.ACK))
})

describe('BridgeBackup', () => {
  it('sets a first passphrase, having said what follows from it', async () => {
    const text = show('none', null, { passphrase: 'set', madeAt: null })
    expect(text()).toContain('The bridge makes no backups until it has a passphrase.')
    expect(text()).toContain('your signer asks for one after each change to an app')
    expect(text()).toContain('but not remove it')
    expect(fields()).toEqual(['New passphrase', 'Confirm new passphrase'])

    await type({ 'New passphrase': ' a passphrase ', 'Confirm new passphrase': ' a passphrase ' })
    await press('Set passphrase')
    await waitFor(() => expect(text()).toContain('Passphrase set. Press “Back up now” for a backup that opens with it.'))
    expect(setPassphrase.mock.calls).toEqual([[' a passphrase ', undefined]])
    expect(text()).toContain('No backup yet')
    expect(screen.getAllByLabelText(/passphrase/).map((el) => (el as HTMLInputElement).value)).toEqual(['', '', ''])
  })

  it.each([
    ['none', { 'New passphrase': 'short', 'Confirm new passphrase': 'short' }, 'Use at least 8 characters.'],
    ['none', { 'New passphrase': 'heartwood', 'Confirm new passphrase': 'heartwood' }, 'so it is public. Choose another.'],
    ['none', { 'New passphrase': 'a passphrase', 'Confirm new passphrase': 'a passphrasr' }, 'The passphrases do not match.'],
    ['set', { 'New passphrase': 'a passphrase', 'Confirm new passphrase': 'a passphrase' }, 'Enter the current passphrase.'],
  ] as const)('sends nothing it can tell is wrong: %s, %j', async (state, typed, why) => {
    const text = show(state)
    await type(typed)
    await press(state === 'none' ? 'Set passphrase' : 'Change passphrase')
    expect(text()).toContain(why)
    expect(setPassphrase).not.toHaveBeenCalled()
  })

  it('changes a passphrase, and keeps what was typed if the bridge refuses', async () => {
    const text = show('set', Date.UTC(2026, 11, 27, 12))
    await press('Back up now')
    await screen.findByText('Backup made.')
    expect(fields()).toEqual(['Current passphrase', 'New passphrase', 'Confirm new passphrase'])
    expect(text()).toMatch(/Last backup: .*2026/)
    await type({ 'Current passphrase': 'wrong', 'New passphrase': 'the next one', 'Confirm new passphrase': 'the next one' })
    setPassphrase.mockRejectedValueOnce(new Error('That is not the current passphrase, so nothing was changed.'))
    await press('Change passphrase')
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'That is not the current passphrase, so nothing was changed.')
    expect(screen.queryByText('Backup made.')).toBeNull()
    await type({ 'Current passphrase': 'the last one' })
    await press('Change passphrase')
    expect((await screen.findByText('Passphrase changed.')).closest('.card')!.textContent).toContain('Change the passphrase')
    expect(setPassphrase).toHaveBeenLastCalledWith('the next one', 'the last one')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('makes a backup now, once a board has been held', async () => {
    const text = show('set', null, { passphrase: 'set', madeAt: Date.UTC(2026, 11, 28, 12) })
    let hold = () => {}
    backUp.mockImplementationOnce(() => new Promise((resolve) => { hold = () => resolve(said(FrameType.ACK)) }))
    await press('Back up now')
    expect(device.awaitingButton).toContain('When it shows “Export backup?”, hold its button for 2 seconds')
    expect(screen.getByRole('button', { name: 'Confirm on the signer…' })).toHaveProperty('disabled', true)
    hold()
    await screen.findByText('Backup made.')
    expect(text()).toMatch(/Last backup: .*2026/)
    expect(device.awaitingButton).toBeNull()
  })

  it.each<[string, () => Promise<ReturnType<typeof said>>, string]>([
    ['a short press', async () => said(FrameType.NACK), 'Not approved on the signer. Try again'],
    ['a refusal with a reason', async () => said(FrameType.NACK, 'low memory'), 'The signer is short of memory for the export.'],
    ['a bridge that cannot', async () => { throw new Error('The bridge stopped answering.') }, 'The bridge stopped answering.'],
  ])('says that there is no new backup after %s', async (_what, reply, why) => {
    show('set')
    backUp.mockImplementationOnce(reply)
    await press('Back up now')
    expect((await screen.findByRole('alert')).textContent).toContain(`There is no new backup. ${why}`)
    expect(screen.queryByText('Backup made.')).toBeNull()
  })

  it('asks a locked signer for nothing, but lets the passphrase be changed', () => {
    device.masters = [{ slot: 0, locked: true } as MasterInfo]
    expect(show('set')()).toContain('The signer is locked. Unlock it to make a backup.')
    expect(screen.getByRole('button', { name: 'Back up now' })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: 'Change passphrase' })).toHaveProperty('disabled', false)
  })

  it('says how to start again when the stored passphrase cannot be read', () => {
    const text = show('unreadable', Date.UTC(2026, 11, 27, 12))
    expect(text()).toContain('delete backup-passphrase.json from the bridge’s data folder, then set a passphrase here')
    expect([fields(), screen.queryAllByRole('button')]).toEqual([[], []])
  })
})
