import { afterEach, expect, it } from 'vitest'
import { render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { nip19 } from 'nostr-tools'
import Nip05Card from './Nip05Card.svelte'
import { device } from '../lib/device.svelte.js'
import { recordLastRelays } from '../lib/wizard.js'

afterEach(() => { Object.assign(device, { connected: false, mode: 'none', masters: [], softwareSigner: false }) })

it('does not give a software signer the relays of the last board flashed from here', async () => {
  recordLastRelays(['wss://relay.example'])
  Object.assign(device, { connected: true, mode: 'http', masters: [{ slot: 0, label: 'a', npub: nip19.npubEncode('c'.repeat(64)) }] })
  render(Nip05Card)
  expect(screen.getByPlaceholderText('you')).toBeTruthy()
  device.softwareSigner = true
  await tick()
  expect(screen.queryByPlaceholderText('you')).toBeNull()
  expect(screen.getByText(/Sapwood does not know which relays this signer uses/)).toBeTruthy()
})
