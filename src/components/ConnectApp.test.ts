import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { nip19 } from 'nostr-tools'
import ConnectApp from './ConnectApp.svelte'
import {
  mgmtCreateClient, mgmtNostrconnect, device,
} from '../lib/device.svelte.js'

// Mock the transport layer; the flow logic (connect-flow + client-presets) is real.
vi.mock('../lib/device.svelte.js', async () => ({
  forgetSlotsUnless: vi.fn(),
  device: (await import('../lib/reactive-mock.svelte.js')).reactive({ mode: 'relay', connected: true, error: null, relays: ['wss://relay.trotters.cc'], masters: [], selectedSlot: 0, softwareSigner: false, bridgeSigner: null }),
  mgmtCreateClient: vi.fn(),
  mgmtNostrconnect: vi.fn(),
  supportsPairingIdentity: vi.fn(() => false),
}))

const mockCreate = vi.mocked(mgmtCreateClient)
const mockNostrconnect = vi.mocked(mgmtNostrconnect)

const RESULT = {
  bunker_uri: 'bunker://abcdef?relay=wss%3A%2F%2Fr&secret=deadbeef',
  secret: 'deadbeef',
  signing_approved: true,
  slot_index: 2,
}

beforeEach(() => {
  mockCreate.mockReset().mockResolvedValue(RESULT)
  mockNostrconnect.mockReset().mockResolvedValue({ slot_index: 3, joined_relay: false })
  ;(device as { mode: string }).mode = 'relay'
})

describe('ConnectApp — happy path', () => {
  it('walks hero → name → permissions → result and creates the connection', async () => {
    const { container } = render(ConnectApp)

    // Hero opens the flow
    await fireEvent.click(screen.getByText('Connect an app'))
    expect(screen.getByText('What are you connecting?')).toBeTruthy()

    // Continue is gated until a name is entered
    expect((screen.getByText('Continue') as HTMLButtonElement).disabled).toBe(true)
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'Damus on my phone' } })
    expect((screen.getByText('Continue') as HTMLButtonElement).disabled).toBe(false)
    await fireEvent.click(screen.getByText('Continue'))

    // Permissions step, default "posting only" → create
    expect(screen.getByText('Posting only')).toBeTruthy()
    await fireEvent.click(screen.getByText('Create connection'))

    // Lands on the result with a scannable QR
    expect(await screen.findByText('Connection ready')).toBeTruthy()
    expect(container.querySelector('.qr svg')).toBeTruthy()

    // One atomic create carries the full method + kind policy.
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate).toHaveBeenCalledWith('Damus on my phone', {
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: [1, 5, 6, 7, 30023, 30078],
      auto_approve: true,
    }, undefined)
  })

  it('applies a kind limit when a restricting preset is chosen', async () => {
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'chat app' } })
    await fireEvent.click(screen.getByText('Continue'))

    await fireEvent.click(screen.getByText('Messages only'))
    await fireEvent.click(screen.getByText('Create connection'))

    await screen.findByText('Connection ready')
    expect(mockCreate).toHaveBeenCalledWith('chat app', {
      allowed_methods: ['get_public_key', 'nip44_encrypt', 'nip44_decrypt', 'nip04_encrypt', 'nip04_decrypt', 'sign_event'],
      allowed_kinds: [4, 13, 1059, 20460],
      auto_approve: true,
    }, undefined)
  })

  it('applies the KithMoot private rooms preset with exact methods and kinds', async () => {
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'KithMoot' } })
    await fireEvent.click(screen.getByText('Continue'))

    await fireEvent.click(screen.getByText('KithMoot private rooms'))
    await fireEvent.click(screen.getByText('Create connection'))

    await screen.findByText('Connection ready')
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate).toHaveBeenCalledWith('KithMoot', {
      allowed_methods: ['get_public_key', 'sign_event', 'nip44_encrypt', 'nip44_decrypt'],
      allowed_kinds: [20460, 21236, 30078],
      auto_approve: true,
    }, undefined)
  })

  it('lets custom permissions include a numeric kind', async () => {
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'custom app' } })
    await fireEvent.click(screen.getByText('Continue'))

    await fireEvent.click(screen.getByText('Let me choose'))
    await fireEvent.click(screen.getByText('Note'))
    await fireEvent.input(screen.getByLabelText('Custom kind number'), { target: { value: '999999' } })
    await fireEvent.click(screen.getByText('Add kind'))
    await fireEvent.click(screen.getByText('Create connection'))

    await screen.findByText('Connection ready')
    expect(mockCreate).toHaveBeenCalledWith('custom app', {
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: [1, 999999],
      auto_approve: true,
    }, undefined)
  })

  it('does not let an empty custom preset become unrestricted', async () => {
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'empty custom app' } })
    await fireEvent.click(screen.getByText('Continue'))

    await fireEvent.click(screen.getByText('Let me choose'))
    await fireEvent.click(screen.getByText('Create connection'))

    expect(screen.getByText('Choose at least one kind, or choose Everything.')).toBeTruthy()
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('addresses the pairing to a chosen persona (D2)', async () => {
    const personaHex = 'c'.repeat(64)
    const d = device as unknown as { masters: unknown[]; selectedSlot: number }
    d.masters = [
      { slot: 0, label: 'family', npub: nip19.npubEncode('a'.repeat(64)) },
      { slot: 0, label: 'Ada', npub: nip19.npubEncode(personaHex), persona: true },
    ]
    d.selectedSlot = 0
    try {
      const { container } = render(ConnectApp)
      await fireEvent.click(screen.getByText('Connect an app'))
      await fireEvent.input(container.querySelector('input')!, { target: { value: 'Ada app' } })

      const picker = container.querySelector('select')!
      expect(picker.textContent).toContain('Ada — persona')
      await fireEvent.change(picker, { target: { value: `p:0:${nip19.npubEncode(personaHex)}` } })

      await fireEvent.click(screen.getByText('Continue'))
      await fireEvent.click(screen.getByText('Create connection'))
      await screen.findByText('Connection ready')

      expect(mockCreate).toHaveBeenCalledWith('Ada app', {
        allowed_methods: ['get_public_key', 'sign_event'],
        allowed_kinds: [1, 5, 6, 7, 30023, 30078],
        auto_approve: true,
      }, personaHex)
    } finally {
      d.masters = []
      d.selectedSlot = 0
    }
  })

  it('surfaces a creation failure without advancing', async () => {
    mockCreate.mockRejectedValueOnce(new Error('slots full'))
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'x' } })
    await fireEvent.click(screen.getByText('Continue'))
    await fireEvent.click(screen.getByText('Create connection'))

    expect(await screen.findByText('slots full')).toBeTruthy()
    expect(screen.queryByText('Connection ready')).toBeNull()
  })

  it('shows and forwards exact nostrconnect permissions', async () => {
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.click(screen.getByText(/Have a connect link/))
    const uri = `nostrconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.trotters.cc&secret=sek&name=Chat&perms=nip44_decrypt%2Csign_event%3A13%2Csign_event%3A1059`
    await fireEvent.input(container.querySelector('textarea')!, { target: { value: uri } })

    expect(await screen.findByText(/sign the event kinds below; NIP-44 decrypt/)).toBeTruthy()
    // Requested kinds render as labelled chips from the kind registry, not
    // bare numbers: 1059 is a common kind, 13 falls back to the label map.
    expect(screen.getByText('Gift Wrap')).toBeTruthy()
    expect(screen.getByText('Seal (13)')).toBeTruthy()
    await fireEvent.click(screen.getByText('Pair this app'))
    expect(mockNostrconnect).toHaveBeenCalledWith({
      clientPubkey: 'a'.repeat(64),
      secret: 'sek',
      label: 'Chat',
      policy: {
        allowed_methods: ['get_public_key', 'nip44_decrypt', 'sign_event'],
        allowed_kinds: [13, 1059],
        auto_approve: true,
      },
      // The shared relay is always named: the connect ACK must be published
      // where the APP listens, not on whichever session received the request.
      relay: 'wss://relay.trotters.cc',
    })
  })

  it('labels the V4V gated kinds with their risk on the approval card', async () => {
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.click(screen.getByText(/Have a connect link/))
    const uri = `nostrconnect://${'b'.repeat(64)}?relay=wss%3A%2F%2Frelay.trotters.cc&secret=sek&name=v4v&perms=sign_event%3A27117%2Csign_event%3A30808`
    await fireEvent.input(container.querySelector('textarea')!, { target: { value: uri } })

    const deposit = await screen.findByText('Gated Deposit Auth')
    expect(deposit.closest('.nc-kind-chip')?.getAttribute('data-risk')).toBe('high')
    expect(deposit.closest('.nc-kind-chip')?.getAttribute('title')).toContain('kind 27117')
    const content = screen.getByText('Gated Content')
    expect(content.closest('.nc-kind-chip')?.getAttribute('data-risk')).toBe('medium')
    expect((screen.getByText('Pair this app') as HTMLButtonElement).disabled).toBe(false)
  })

  it('blocks a nostrconnect link with an unknown permission', async () => {
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.click(screen.getByText(/Have a connect link/))
    const uri = `nostrconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.trotters.cc&secret=sek&perms=delete_everything`
    await fireEvent.input(container.querySelector('textarea')!, { target: { value: uri } })

    expect(await screen.findByText('Unknown permission “delete_everything”.')).toBeTruthy()
    expect((screen.getByText('Pair this app') as HTMLButtonElement).disabled).toBe(true)
    expect(mockNostrconnect).not.toHaveBeenCalled()
  })
})

describe('ConnectApp approval signpost', () => {
  async function toPermissions() {
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'Damus' } })
    await fireEvent.click(screen.getByText('Continue'))
  }

  it('says before creating over USB that the signer needs a hold', async () => {
    ;(device as { mode: string }).mode = 'serial'
    await toPermissions()
    expect(screen.getByText(/“Update Damus\?”, hold its button for 2 seconds/)).toBeTruthy()
  })

  it('does not ask for a hold over WiFi, where none is needed', async () => {
    await toPermissions()
    expect(screen.queryByText(/hold its button/)).toBeNull()
  })
})

describe('ConnectApp over a bridge', () => {
  afterEach(() => { Object.assign(device, { masters: [], softwareSigner: false, bridgeSigner: null }) })

  it.each([
    [false, /“Update Damus\?”, hold its button for 2 seconds/, /waits for your approval/],
    [true, /Anything else the app asks for waits for your approval in Sapwood/, /button/],
  ])('says how its signer asks: software signer %s', async (softwareSigner, says, never) => {
    Object.assign(device, { mode: 'http', softwareSigner })
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'Damus' } })
    await fireEvent.click(screen.getByText('Continue'))
    expect(container.textContent).toMatch(says)
    expect(container.textContent).not.toMatch(never)
  })

  it('offers a persona only where the bridge can record which one the app uses', async () => {
    const identity = (label: string, key: string, persona = false) => ({ slot: 0, label, npub: nip19.npubEncode(key.repeat(64)), persona })
    Object.assign(device, { mode: 'http', masters: [identity('family', 'a'), identity('Ada', 'c', true)] })
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    expect(container.querySelector('select')).toBeNull()
    Object.assign(device, { bridgeSigner: { board: 'heltec-v4', version: '0.18.0' } })
    await tick()
    expect(container.querySelector('select')!.textContent).toContain('Ada')
  })
})

describe('ConnectApp: a signer over USB that is locked', () => {
  const becomes = (locked: boolean) => Object.assign(device, { mode: 'serial', masters: [{ slot: 0, npub: 'npub1x', locked }] })
  afterEach(() => { device.masters = [] })

  it('is not offered an app until it has unlocked', async () => {
    becomes(true)
    render(ConnectApp)
    expect(screen.queryByText('Connect an app')).toBeNull()
    becomes(false)
    await tick()
    expect(screen.getByText('Connect an app')).toBeTruthy()
  })

  it('keeps the link it made just before a restart, which is shown only once', async () => {
    becomes(false)
    const { container } = render(ConnectApp)
    await fireEvent.click(screen.getByText('Connect an app'))
    await fireEvent.input(container.querySelector('input')!, { target: { value: 'Damus' } })
    await fireEvent.click(screen.getByText('Continue'))
    await fireEvent.click(screen.getByText('Create connection'))
    await screen.findByText('Connection ready')
    becomes(true)
    await tick()
    expect(screen.getByText(RESULT.bunker_uri)).toBeTruthy()
    await fireEvent.click(screen.getByText('Done'))
    expect(screen.queryByText('Connect an app')).toBeNull()
  })
})
