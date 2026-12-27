import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'
import { tick } from 'svelte'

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

it.each(['relay', 'http'] as const)('says where a persona is managed when it cannot be over %s', async (mode) => {
  const hint = () => screen.queryByText('To add, rename or remove a persona, connect the signer to this computer by USB.')
  const persona = { slot: 0, label: 'work', mode: 0, modeLabel: 'USB', npub: 'npub1persona', persona: true }
  device.mode = mode
  render(IdentityPanel)
  expect(hint()).toBeNull()
  device.masters = [...device.masters, persona]
  await tick()
  expect(hint()).toBeTruthy()
  device.mode = 'serial'
  await tick()
  expect(hint()).toBeNull()
  expect(screen.getAllByRole('button', { name: 'Rename…' })).toHaveLength(2)
})

describe('IdentityPanel over a bridge', () => {
  const add = () => screen.getByText('Add an identity to this signer').closest('details')!
  afterEach(() => { device.softwareSigner = false })

  it.each([
    [false, /Check the npub on the signer's screen, then hold its button to confirm\./],
    [true, /This deletes the key of default straight away, and nothing else will ask\./],
  ])('says what removing an identity takes, and asks about that one alone: software signer %s', async (software, words) => {
    device.mode = 'http'
    device.identitiesRead = true
    device.softwareSigner = software
    device.masters = [
      { slot: 0, label: 'default', npub: NPUB },
      { slot: 1, label: 'work', npub: 'npub1work' },
    ] as typeof device.masters
    render(IdentityPanel)
    await fireEvent.click(screen.getAllByRole('button', { name: 'Remove…' })[0]!)
    const [asked, ...others] = document.querySelectorAll('.remove-confirm')
    expect(others).toEqual([])
    const said = asked!.textContent!.replace(/\s+/g, ' ')
    expect(said).toMatch(words)
    expect(said).toContain('gone for good')
    if (software) expect(said).not.toMatch(/screen|button|phrase/)
  })

  it('sends the owner of a software signer to heartwoodd for another identity, not to a cable', async () => {
    device.mode = 'http'
    device.softwareSigner = true
    render(IdentityPanel)
    expect(add().textContent).toContain('Sapwood cannot add an identity to a software signer.')
    expect(add().textContent).not.toMatch(/USB|cable/)
    device.softwareSigner = false
    await tick()
    expect(add().textContent).toMatch(/USB cable/)
  })
})

describe('IdentityPanel for a signer over USB that is locked', () => {
  const rows = (locked: boolean) => [
    { slot: 0, label: 'default', mode: 0, modeLabel: 'USB', npub: NPUB, ...(locked ? { locked } : {}) },
    { slot: 0, label: 'work', mode: 0, modeLabel: 'USB', npub: 'npub1persona', persona: true, ...(locked ? { locked } : {}) },
  ] as typeof device.masters
  const actions = () => ['Remove…', 'Re-sync profile to signer', 'Start recovery', 'Create on my signer']
    .filter((name) => screen.queryAllByRole('button', { name }).length)

  it('names its identities and offers no change until it has unlocked', async () => {
    device.masters = rows(true)
    render(IdentityPanel)
    expect(screen.getByText('The signer is locked. Unlock it on Home to change its identities.')).toBeTruthy()
    expect([...document.querySelectorAll('.id-label')].map((label) => label.textContent)).toEqual(['default', 'work'])
    // The name shown here is this browser's, so the signer has no say in it.
    expect(screen.getAllByRole('button', { name: 'Rename…' })).toHaveLength(1)
    expect(actions()).toEqual([])
    expect(screen.queryByText(/Add a persona/)).toBeNull()

    device.masters = rows(false)
    await tick()
    expect(screen.queryByText(/The signer is locked/)).toBeNull()
    expect(actions()).toContain('Re-sync profile to signer')
    expect(actions()).toContain('Remove…')
    expect(actions()).toContain('Start recovery')
    expect(screen.getByText(/Add a persona/)).toBeTruthy()
  })
})
