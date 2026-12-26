import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/svelte'
import OtaUpdate from './OtaUpdate.svelte'
import { device, getFirmwareVersion } from '../lib/device.svelte.js'

vi.mock('../lib/device.svelte.js', () => ({
  device: { connected: true, mode: 'serial', relayStatus: null, awaitingButton: null },
  serialTransport: {},
  httpTransport: {},
  getFirmwareVersion: vi.fn(),
  disconnect: vi.fn(),
}))

// beta.52 has no Heltec build, so the V4 keeps its last one.
const MANIFEST = {
  version: '0.18.0-beta.52',
  boards: {
    'heltec-v4': { version: '0.18.0-beta.39', app: 'app.bin', ota: true },
    tdisplay: { version: '0.18.0-beta.52', app: 'app.bin', ota: false },
  },
}
const PAUSED = 'Updates for this board are paused. Its newest firmware is v0.18.0-beta.39. '
  + 'Release v0.18.0-beta.52 does not include this board.'

const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? ''

async function showUsb(info: { version: string; board: string } | null) {
  vi.mocked(getFirmwareVersion).mockResolvedValue(info as Awaited<ReturnType<typeof getFirmwareVersion>>)
  render(OtaUpdate)
  await screen.findByText(info ? `v${info.version}` : 'unknown')
  await vi.waitFor(() => expect(text()).toMatch(/Bundled with this app\s*v/))
}

beforeEach(() => {
  Object.assign(device, { connected: true, mode: 'serial', relayStatus: null })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(MANIFEST))))
})
afterEach(() => { vi.unstubAllGlobals() })

describe('OtaUpdate over USB, on a board the newest release leaves out', () => {
  it("says updates are paused, not that the board's last build is up to date", async () => {
    await showUsb({ version: '0.18.0-beta.39', board: 'heltec-v4' })
    expect(text()).toContain(PAUSED)
    expect(text()).not.toContain('up to date')
    expect(screen.getByRole('button', { name: 'Re-install v0.18.0-beta.39' })).toBeTruthy()
  })

  it('still offers an older signer that last build', async () => {
    await showUsb({ version: '0.18.0-beta.36', board: 'heltec-v4' })
    expect(text()).toContain(PAUSED)
    expect(screen.getByRole('button', { name: /Update to v0\.18\.0-beta\.39/ })).toBeTruthy()
  })

  it('still warns a signer on a newer build against going back', async () => {
    await showUsb({ version: '0.18.0-beta.45', board: 'heltec-v4' })
    expect(text()).toContain(PAUSED)
    expect(text()).toContain('Your signer is ahead of the firmware bundled here')
    expect(screen.queryByRole('button', { name: /Re-install|Update to/ })).toBeNull()
  })
})

describe('OtaUpdate, where nothing is paused', () => {
  it('says a board on the newest release is up to date', async () => {
    await showUsb({ version: '0.18.0-beta.52', board: 'tdisplay' })
    expect(text()).toContain('Your signer is up to date.')
    expect(text()).not.toContain('paused')
  })

  it('claims nothing about a signer that did not name its board', async () => {
    await showUsb(null)
    expect(text()).not.toContain('paused')
  })
})

describe('OtaUpdate over WiFi', () => {
  it.each([
    ['heltec-v4', '0.18.0-beta.39', PAUSED, 'up to date'],
    ['tdisplay', '0.18.0-beta.52', 'Your signer is up to date.', 'paused'],
  ])('says where a %s stands', async (board, version, says, not) => {
    Object.assign(device, { mode: 'relay', relayStatus: { board, version } })
    render(OtaUpdate)
    await vi.waitFor(() => expect(text()).toContain(says))
    expect(text()).not.toContain(not)
  })
})
