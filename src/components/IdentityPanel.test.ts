import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'

const { syncMock } = vi.hoisted(() => ({ syncMock: vi.fn() }))
vi.mock('../lib/device.svelte.js', async (orig) => {
  const actual = await orig<typeof import('../lib/device.svelte.js')>()
  return { ...actual, syncIdentityMeta: syncMock }
})

import { device } from '../lib/device.svelte.js'
import IdentityPanel from './IdentityPanel.svelte'
import { setIdentityName } from '../lib/identity-names.svelte.js'

const NPUB = 'npub186c5ke7vjsk98z8qx4ctdrggsl2qlu627g6xvg6yumrj5c5c6etqcfaclx'

beforeEach(() => {
  syncMock.mockReset()
  device.mode = 'serial'
  device.connected = true
  device.masters = [{ slot: 0, label: 'master', mode: 0, modeLabel: 'USB', npub: NPUB }]
})

afterEach(() => {
  device.error = null
  device.statusError = null
})

async function resync() {
  render(IdentityPanel)
  await fireEvent.click(screen.getByRole('button', { name: 'Re-sync profile to signer' }))
}

it('WiFi: says the signer is not answering only when a status read failed', async () => {
  device.mode = 'relay'
  device.masters = []
  device.relayStatus = null
  device.error = 'refused'
  render(IdentityPanel)
  expect(screen.getByText('Loading identities over the relay…')).toBeTruthy()
  device.statusError = 'timeout waiting for device (get_status)'
  expect(await screen.findByText(/the signer isn't answering/)).toBeTruthy()
  expect(screen.getByText('timeout waiting for device (get_status)')).toBeTruthy()
})

it('bridge: calls the signer empty only once its identities have been read', async () => {
  device.mode = 'http'
  device.masters = []
  device.identitiesRead = false
  render(IdentityPanel)
  expect(screen.getByText('Reading this signer’s identities…')).toBeTruthy()
  device.statusError = 'the signer is silent'
  expect(await screen.findByText('The identities on this signer could not be read.')).toBeTruthy()
  device.identitiesRead = true // and it is the app list that could not be
  expect(await screen.findByText(/^No identities yet/)).toBeTruthy()
})

describe('IdentityPanel identity card sync', () => {
  it('shows a refusal as an alert, not a status', async () => {
    syncMock.mockRejectedValue(new Error('The signer has no room for the picture (its storage is 55% full).'))
    await resync()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('no room for the picture')
    expect(alert.className).toContain('error-text')
  })

  it('shows why nothing was sent as a status, not an alert', async () => {
    const { IdentityCardSkipped } = await import('../lib/device.svelte.js')
    syncMock.mockRejectedValue(new IdentityCardSkipped('No profile for this identity came back from the profile relays (relay.one.example).'))
    await resync()
    expect(await screen.findByText(/came back from the profile relays \(relay.one.example\)/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says which picture went on success, with no alert', async () => {
    syncMock.mockResolvedValue({ name: 'alice', picture: 'small' })
    await resync()
    expect(await screen.findByText(/smaller picture, because the signer's storage is tight/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says so when the initial disc went instead of the picture', async () => {
    syncMock.mockResolvedValue({ name: 'alice', picture: 'placeholder' })
    await resync()
    expect(await screen.findByText(/initial on a disc, because the profile picture was missing or could not be loaded/)).toBeTruthy()
  })

  it('clears an earlier error when a later sync succeeds', async () => {
    syncMock.mockRejectedValueOnce(new Error('refused'))
    await resync()
    await screen.findByRole('alert')
    syncMock.mockResolvedValue({ name: 'alice', picture: 'full' })
    await fireEvent.click(screen.getByRole('button', { name: 'Re-sync profile to signer' }))
    expect(await screen.findByText(/full picture/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('IdentityPanel naming a main identity', () => {
  beforeEach(() => setIdentityName(NPUB, ''))
  it.each(['serial', 'relay'] as const)('renames it in this browser over %s, and can go back to the signer label', async (mode) => {
    device.mode = mode
    device.masters = [{ slot: 0, label: 'default', mode: 0, modeLabel: 'USB', npub: NPUB }]
    render(IdentityPanel)
    await fireEvent.click(screen.getByRole('button', { name: 'Rename…' }))
    const input = screen.getByLabelText('Name for this identity') as HTMLInputElement
    expect(input.value).toBe('default')
    await fireEvent.input(input, { target: { value: 'Alice' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save name' }))
    const shown = () => document.querySelector('.id-label')?.textContent
    expect(shown()).toBe('Alice')
    // The rest of the page names it the same way.
    if (mode === 'serial') expect(screen.getByText(/Recovering against/).textContent).toContain('Alice')
    expect(screen.getByText('Named in this browser. On the signer: default')).toBeTruthy()
    expect(syncMock).not.toHaveBeenCalled()

    await fireEvent.click(screen.getByRole('button', { name: 'Rename…' }))
    await fireEvent.input(screen.getByLabelText('Name for this identity'), { target: { value: '' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save name' }))
    expect(shown()).toBe('default')
    expect(screen.queryByText(/Named in this browser/)).toBeNull()
  })
})
