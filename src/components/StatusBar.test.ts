import { it, expect, vi } from 'vitest'
import { render } from '@testing-library/svelte'
import StatusBar from './StatusBar.svelte'
import { device } from '../lib/device.svelte.js'

vi.mock('../lib/device.svelte.js', () => ({
  device: { connected: true, mode: 'serial', masters: [], slots: [], bridgeInfo: null },
}))

it.each([
  ['a signer over USB that counts its apps', 'serial', { locked: false, apps: 2 }, '1 identity 2 apps'],
  ['one with a single app', 'serial', { apps: 1 }, '1 identity 1 app'],
  ['one that is locked, so cannot', 'serial', { locked: true }, '1 identity locked'],
  ['one behind heartwoodd that is locked', 'http', { locked: true }, '1 identity locked'],
  ['a Pi, whose identities can each have a lock', 'http', { locked: true, apps: 2, instanceName: 'personal' }, '1 identity 2 apps'],
])('sums up %s', (_what, mode, row, says) => {
  Object.assign(device, { mode, masters: [{ slot: 0, label: 'master', npub: 'npub1x', ...row }] })
  render(StatusBar)
  expect(document.querySelector('.status-bar')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(says)
})
