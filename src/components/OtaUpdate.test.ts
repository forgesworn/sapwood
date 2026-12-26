import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/svelte'
import OtaUpdate from './OtaUpdate.svelte'
import { device, getFirmwareVersion } from '../lib/device.svelte.js'
import { usbUpdate } from '../lib/usb-update.svelte.js'

// Reactive, as in DevicePanel.test.ts, so a test can change the connection.
vi.mock('../lib/device.svelte.js', async () => {
  const { createSubscriber } = await import('svelte/reactivity')
  let notify = () => {}
  const subscribe = createSubscriber((update) => { notify = update; return () => { notify = () => {} } })
  const device = new Proxy({ connected: true, mode: 'serial', relayStatus: null, awaitingButton: null } as Record<string, unknown>, {
    get(target, key) { subscribe(); return Reflect.get(target, key) },
    set(target, key, value) { const ok = Reflect.set(target, key, value); notify(); return ok },
  })
  return { device, serialTransport: {}, httpTransport: {}, getFirmwareVersion: vi.fn(), disconnect: vi.fn() }
})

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
/** Every button that would put firmware on the signer without a file being chosen. */
const offers = () => screen.queryAllByRole('button', { name: /update|re-install/i }).map((b) => b.textContent?.trim())

async function showUsb(info: { version: string; board: string }) {
  vi.mocked(getFirmwareVersion).mockResolvedValue(info as Awaited<ReturnType<typeof getFirmwareVersion>>)
  render(OtaUpdate)
  await screen.findByText(`v${info.version}`)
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

  it('offers a single-slot board its own firmware over USB', async () => {
    await showUsb({ version: '0.18.0-beta.50', board: 'tdisplay' })
    expect(offers()).toEqual(['Update to v0.18.0-beta.52 over USB →'])
  })
})

const settled = () => new Promise((done) => setTimeout(done, 50))

describe('OtaUpdate, when the board is not known', () => {
  it('offers no firmware over a bridge, and says why', async () => {
    Object.assign(device, { mode: 'http' })
    render(OtaUpdate)
    await settled()
    expect(offers()).toEqual([])
    expect(text()).toContain('Sapwood cannot tell which board a bridge is using')
    expect(text()).toContain('leave it with the bridge')
    expect(text()).not.toContain('v0.18.0')
    // A file the owner picked is their own choice, and still goes through.
    await fireEvent.click(screen.getByRole('button', { name: /install a firmware file/ }))
    expect(text()).toContain('Choose a firmware .bin file')
  })

  it('does not take the board on the cable for the one behind a bridge', async () => {
    await showUsb({ version: '0.18.0-beta.36', board: 'heltec-v4' })
    expect(offers()).not.toEqual([])
    Object.assign(device, { mode: 'http' })
    await settled()
    expect(offers()).toEqual([])
    expect(text()).not.toContain('v0.18.0')
  })

  it('ignores an answer that comes after the cable has gone', async () => {
    let answer: (info: Awaited<ReturnType<typeof getFirmwareVersion>>) => void = () => {}
    vi.mocked(getFirmwareVersion).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    render(OtaUpdate)
    await settled()
    Object.assign(device, { mode: 'http' })
    await settled()
    answer({ version: '0.18.0-beta.36', board: 'heltec-v4' })
    await settled()
    expect(offers()).toEqual([])
    expect(text()).not.toContain('v0.18.0')
  })

  it('offers nothing over USB until the signer has answered', async () => {
    vi.mocked(getFirmwareVersion).mockReturnValue(new Promise(() => {}))
    render(OtaUpdate)
    await settled()
    expect(offers()).toEqual([])
    expect(text()).toContain('Reading')
    expect(text()).not.toMatch(/did not say|No bundled firmware/)
  })

  it('offers nothing over USB when the signer never says what it is', async () => {
    vi.mocked(getFirmwareVersion).mockResolvedValue(null)
    render(OtaUpdate)
    await settled()
    expect(offers()).toEqual([])
    expect(text()).toContain('Your signer did not say which board it is')
    expect(text()).not.toMatch(/bridge|No bundled firmware|paused/)
    expect(screen.getByRole('link', { name: 'Flasher' }).getAttribute('href')).toBe('#/flash')
  })
})

describe('OtaUpdate over USB, when the list of bundled firmware is not there', () => {
  const LOADING = 'Checking for updates…'
  const FAILED = 'The list of firmware bundled with this app did not load, so none is offered here.'
  const NEITHER = /Checking for updates|did not load/
  const unreachable = async () => { throw new TypeError('Failed to fetch') }
  const retry = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'Try again' })
  const signer = (info: { version: string; board: string } | null) =>
    vi.mocked(getFirmwareVersion).mockResolvedValue(info as Awaited<ReturnType<typeof getFirmwareVersion>>)

  beforeEach(() => { signer({ version: '0.18.0-beta.36', board: 'heltec-v4' }) })

  it('is still looking until the list arrives', async () => {
    let arrive!: (list: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { arrive = resolve })))
    render(OtaUpdate)
    await settled()
    expect(text()).toContain(LOADING)
    expect(text()).not.toMatch(/did not load|No bundled firmware/)
    expect(offers()).toEqual([])
    arrive(new Response(JSON.stringify(MANIFEST)))
    await vi.waitFor(() => expect(offers()).toContain('Update to v0.18.0-beta.39 →'))
    expect(text()).not.toMatch(NEITHER)
  })

  it.each([
    ['is out of reach', unreachable],
    ['is missing', async () => new Response('', { status: 404 })],
    ['turns out to be a web page', async () => new Response('<!doctype html>')],
  ])('says the list did not load when it %s', async (_why, read) => {
    vi.stubGlobal('fetch', vi.fn(read))
    render(OtaUpdate)
    await settled()
    expect(text()).toContain(FAILED)
    expect(text()).not.toMatch(/Checking for updates|No bundled firmware/)
    expect(offers()).toEqual([])
    expect(retry()).toBeTruthy()
    // A file the owner picked is their own choice, and still goes through.
    await fireEvent.click(screen.getByRole('button', { name: /install a firmware file/ }))
    expect(text()).toContain('Choose a firmware .bin file')
  })

  it('tries again when asked, and says so to the page it is on', async () => {
    const onretry = vi.fn()
    vi.stubGlobal('fetch', vi.fn(unreachable))
    render(OtaUpdate, { props: { onretry } })
    await settled()

    let fail!: (why: Error) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise((_, reject) => { fail = reject })))
    await fireEvent.click(retry()!)
    expect(text()).toContain(LOADING)
    fail(new TypeError('Failed to fetch'))
    await vi.waitFor(() => expect(text()).toContain(FAILED))

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(MANIFEST))))
    await fireEvent.click(retry()!)
    await vi.waitFor(() => expect(offers()).toContain('Update to v0.18.0-beta.39 →'))
    expect(text()).not.toMatch(NEITHER)
    expect(onretry).toHaveBeenCalledTimes(2)
  })

  it('does not try again in the middle of an install', async () => {
    vi.stubGlobal('fetch', vi.fn(unreachable))
    render(OtaUpdate)
    await settled()
    expect(retry()?.disabled).toBe(false)
    usbUpdate.status = 'uploading'
    await vi.waitFor(() => expect(retry()?.disabled).toBe(true))
    usbUpdate.status = 'idle'
  })

  it.each([
    ['has not answered', () => { vi.mocked(getFirmwareVersion).mockReturnValue(new Promise(() => {})) }, 'Reading which firmware your signer has'],
    ['did not name its board', () => { signer(null) }, 'Your signer did not say which board it is'],
    ['is behind a bridge', () => { Object.assign(device, { mode: 'http' }) }, 'Sapwood cannot tell which board a bridge is using'],
  ])('says the more useful thing about a signer that %s', async (_what, given, says) => {
    for (const read of [unreachable, () => new Promise(() => {})]) {
      document.body.replaceChildren()
      vi.stubGlobal('fetch', vi.fn(read))
      given()
      render(OtaUpdate)
      await settled()
      expect(text()).toContain(says)
      expect(text()).not.toMatch(NEITHER)
    }
  })

  it('says there is none only when the list has nothing for the board', async () => {
    signer({ version: '0.18.0-beta.36', board: 'heltec-v3' })
    render(OtaUpdate)
    await settled()
    expect(text()).toContain('No bundled firmware was found. Use your own .bin below.')
    expect(retry()).toBeNull()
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
