import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/svelte'
import OtaUpdate from './OtaUpdate.svelte'
import { device, forgetBridgeAuth, getFirmwareVersion, httpTransport, refreshMasters } from '../lib/device.svelte.js'
import { OtaError, OtaRefused, OtaStatus, streamOta } from '../lib/ota.js'
import { clearUsbUpdate, usbUpdate } from '../lib/usb-update.svelte.js'

vi.mock('../lib/ota.js', async (real) => ({ ...(await real<typeof import('../lib/ota.js')>()), streamOta: vi.fn() }))

// Reactive one property at a time, like the real one, so a test can change the
// connection or the identity list and only what reads it runs again.
vi.mock('../lib/device.svelte.js', async () => {
  const { SvelteMap } = await import('svelte/reactivity')
  const state = new SvelteMap<string | symbol, unknown>()
  const device = new Proxy({}, {
    get: (_target, key) => state.get(key),
    set(_target, key, value) { state.set(key, value); return true },
  })
  Object.assign(device, { connected: true, mode: 'serial', relayStatus: null, bridgeSigner: null, awaitingButton: null, masters: [] })
  return {
    device, serialTransport: {}, httpTransport: { otaUpload: vi.fn() },
    getFirmwareVersion: vi.fn(), disconnect: vi.fn(), refreshMasters: vi.fn(), forgetBridgeAuth: vi.fn(),
  }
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

/** What the signer's identity list says, with a persona, which never says. */
const lock = (locked: boolean) => Object.assign(device, { masters: [{ slot: 0, locked }, { slot: 0, persona: true }] })
const REFUSES_UPDATES = 'Your signer is locked, so it refuses updates until it is unlocked.'

beforeEach(() => {
  Object.assign(device, { connected: true, mode: 'serial', relayStatus: null, bridgeSigner: null, masters: [] })
  vi.mocked(refreshMasters).mockReset()
  vi.mocked(forgetBridgeAuth).mockReset()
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

describe('OtaUpdate over USB, on a locked signer', () => {
  const fileForm = () => screen.queryByRole('button', { name: /install a firmware file/ })

  it.each([
    // The small print stays: a re-flash does not go through the locked firmware.
    ['an update', '0.18.0-beta.36', 'Update to v0.18.0-beta.39 →', ['Update over USB instead']],
    ['a re-install', '0.18.0-beta.39', 'Re-install v0.18.0-beta.39', []],
    ['a firmware file alone', '0.18.0-beta.45', null, []],
  ])('offers %s only once it is unlocked', async (_what, version, offer, still) => {
    lock(true)
    await showUsb({ version, board: 'heltec-v4' })
    expect(offers()).toEqual(still)
    expect(fileForm()).toBeNull()
    expect(text()).toContain(REFUSES_UPDATES)

    // A phone can unlock it without Sapwood hearing of it.
    await fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(refreshMasters).toHaveBeenCalledTimes(1)
    lock(false)
    await settled()
    expect(offers()).toEqual(offer ? [offer, ...still] : still)
    expect(fileForm()).toBeTruthy()
    expect(text()).not.toMatch(/locked|Check again/)
  })

  it('still offers a board with one firmware slot its update, but takes no firmware file', async () => {
    lock(true)
    await showUsb({ version: '0.18.0-beta.50', board: 'tdisplay' })
    expect(offers()).toEqual(['Update to v0.18.0-beta.52 over USB →'])
    expect(text()).not.toContain('locked')
    await fireEvent.click(fileForm()!)
    // Not "until it is unlocked": with one slot it cannot take one then either.
    expect(text()).toContain('Your signer is locked, so it refuses a firmware file.')
    expect(document.querySelector('input[type=file]')).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(refreshMasters).toHaveBeenCalledTimes(1)
    lock(false)
    await settled()
    expect(text()).not.toContain('locked')
    expect(document.querySelector('input[type=file]')).toBeTruthy()
  })

  it('takes no file for one behind heartwoodd either, until it is unlocked', async () => {
    Object.assign(device, { mode: 'http' })
    lock(true)
    render(OtaUpdate)
    await settled()
    await fireEvent.click(fileForm()!)
    expect(text()).toContain('Your signer is locked, so it refuses a firmware file.')
    lock(false)
    await settled()
    expect(text()).toContain('Choose a firmware .bin file')
  })
})

describe('OtaUpdate, when the board is not known', () => {
  it('offers no firmware over a bridge that does not say, and says why', async () => {
    Object.assign(device, { mode: 'http' })
    render(OtaUpdate)
    await settled()
    expect(offers()).toEqual([])
    expect(text()).toContain('This bridge does not say which board it is using')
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
    ['is behind an older bridge', () => { Object.assign(device, { mode: 'http' }) }, 'This bridge does not say which board it is using'],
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

describe('OtaUpdate over USB, after an install', () => {
  type Info = Awaited<ReturnType<typeof getFirmwareVersion>>
  const RESTARTING = 'Your signer is restarting with the new firmware.'
  // Each question the panel asks the signer, held until the test answers it.
  let asked: Array<(info: Info) => void> = []
  const answer = async (version: string | null, board = 'heltec-v4') => {
    await vi.waitFor(() => expect(asked).not.toHaveLength(0))
    asked.shift()!(version ? { version, board } as Info : null)
    await settled()
  }
  const shows = (version: string) => expect(text()).toMatch(new RegExp(`On your signer\\s*v${version} ?Bundled`))
  const showsNone = () => expect(text()).not.toMatch(/On your signer\s*v|up to date|Confirmed|reports/)

  const bundled = () => fireEvent.click(screen.getByRole('button', { name: /^(Update to|Re-install) v0\.18\.0-beta\.39/ }))
  const ownFile = async () => {
    await fireEvent.click(screen.getByRole('button', { name: /install a firmware file/ }))
    const files = [new File([new Uint8Array(8)], 'own-build.bin')]
    await fireEvent.change(document.querySelector('input[type=file]')!, { target: { files } })
    await fireEvent.click(await screen.findByRole('button', { name: /^Update over USB →/ }))
  }

  beforeEach(() => {
    asked = []
    vi.mocked(getFirmwareVersion).mockReset().mockImplementation(() => new Promise((resolve) => { asked.push(resolve) }))
    vi.mocked(streamOta).mockReset().mockResolvedValue(undefined)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.endsWith('version.json') ? JSON.stringify(MANIFEST) : new Uint8Array(8))))
  })
  afterEach(() => { clearUsbUpdate() })

  it.each([
    ['their own file, over the bundled version', '0.18.0-beta.39', ownFile],
    ['their own file, over an older version', '0.18.0-beta.36', ownFile],
    ['the bundled version again', '0.18.0-beta.39', bundled],
    ['the bundled version, over an older one', '0.18.0-beta.36', bundled],
  ])('claims no version after %s until the signer reports one', async (_what, before, install) => {
    const onreading = vi.fn()
    render(OtaUpdate, { props: { onreading } })
    await answer(before)
    shows(before)
    await install()
    await vi.waitFor(() => expect(text()).toContain(RESTARTING))
    await settled()
    showsNone()
    expect(text()).toContain('Reading which firmware your signer has')
    expect(onreading.mock.calls).toEqual([[null]])

    await answer('0.18.0-beta.40')
    shows('0.18.0-beta.40')
    expect(text()).toContain('Your signer has restarted and reports v0.18.0-beta.40.')
    expect(text()).not.toContain(RESTARTING)
    expect(onreading.mock.calls).toEqual([[null], [{ version: '0.18.0-beta.40', board: 'heltec-v4' }]])
  })

  it('shows the old version, and offers the update again, when the signer went back to it', async () => {
    render(OtaUpdate)
    await answer('0.18.0-beta.36')
    await bundled()
    await answer('0.18.0-beta.36')
    shows('0.18.0-beta.36')
    expect(text()).toContain('Your signer has restarted and reports v0.18.0-beta.36.')
    expect(offers()).toContain('Update to v0.18.0-beta.39 →')
  })

  it('gives a signer that is slow to start a few chances to answer', async () => {
    render(OtaUpdate)
    await answer('0.18.0-beta.36')
    await bundled()
    await answer(null)
    await answer(null)
    showsNone()
    expect(text()).toContain(RESTARTING)
    await answer('0.18.0-beta.39')
    shows('0.18.0-beta.39')
  })

  it('says so when the signer never answers, and does not send its owner to the Flasher', async () => {
    render(OtaUpdate)
    await answer('0.18.0-beta.36')
    await bundled()
    for (let i = 0; i < 3; i++) await answer(null)
    expect(asked).toHaveLength(0)
    expect(refreshMasters).not.toHaveBeenCalled()
    showsNone()
    expect(text()).toContain('Your signer has not answered since the update. Disconnect and connect again to see which firmware it runs.')
    expect(text()).not.toContain(RESTARTING)
    expect(screen.queryByRole('link', { name: 'Flasher' })).toBeNull()
  })

  it('keeps what the signer said when the install fails', async () => {
    const onreading = vi.fn()
    vi.mocked(streamOta).mockRejectedValue(new OtaError('It refused.', OtaStatus.ERR_SIG))
    render(OtaUpdate, { props: { onreading } })
    await answer('0.18.0-beta.36')
    await bundled()
    await vi.waitFor(() => expect(text()).toContain('It refused.'))
    await settled()
    shows('0.18.0-beta.36')
    expect(offers()).toContain('Update to v0.18.0-beta.39 →')
    expect(asked).toHaveLength(0)
    expect(onreading).not.toHaveBeenCalled()
    // It did not restart, so its lock and the USB session are as they were.
    expect(refreshMasters).not.toHaveBeenCalled()
    expect(forgetBridgeAuth).not.toHaveBeenCalled()
  })

  // A PIN or a vault key locks the signer again at every restart.
  it('offers nothing more to a signer that came back locked', async () => {
    vi.mocked(refreshMasters).mockImplementation(async () => { lock(true) })
    render(OtaUpdate)
    await answer('0.18.0-beta.36')
    await bundled()
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    // The restart ended the USB session. The list waits until the signer is back.
    expect(forgetBridgeAuth).toHaveBeenCalledTimes(1)
    expect(refreshMasters).not.toHaveBeenCalled()
    await answer('0.18.0-beta.39')
    expect(refreshMasters).toHaveBeenCalledTimes(1)
    // A new list is no reason to ask for the version again.
    expect(asked).toHaveLength(0)
    shows('0.18.0-beta.39')
    expect(text()).toContain('Your signer has restarted and reports v0.18.0-beta.39.')
    expect(text()).toContain(REFUSES_UPDATES)
    expect(offers()).toEqual([])
  })

  it('learns that the signer is locked when it refuses', async () => {
    vi.mocked(refreshMasters).mockImplementation(async () => { lock(true) })
    vi.mocked(streamOta).mockRejectedValue(new OtaRefused('It took no part in it.'))
    render(OtaUpdate)
    await answer('0.18.0-beta.36')
    await bundled()
    await vi.waitFor(() => expect(text()).toContain('It took no part in it.'))
    await settled()
    // It locks only by restarting, which ended the USB session too.
    expect(forgetBridgeAuth).toHaveBeenCalledTimes(1)
    expect(refreshMasters).toHaveBeenCalledTimes(1)
    shows('0.18.0-beta.36')
    expect(text()).toContain(REFUSES_UPDATES)
    expect(offers()).toEqual(['Update over USB instead'])
  })

  it.each(['0.18.0-beta.40', null])('takes nothing from the old connection once the cable has gone (%s)', async (late) => {
    const onreading = vi.fn()
    render(OtaUpdate, { props: { onreading } })
    await answer('0.18.0-beta.36')
    await bundled()
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    Object.assign(device, { mode: 'http' })
    await settled()
    await answer(late)
    expect(text()).not.toContain('v0.18.0')
    expect(asked).toHaveLength(0)
    expect(onreading.mock.calls).toEqual([[null]])
  })

  it('leaves the message alone once another file is chosen', async () => {
    render(OtaUpdate)
    await answer('0.18.0-beta.36')
    await ownFile()
    await vi.waitFor(() => expect(text()).toContain(RESTARTING))
    await fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File([new Uint8Array(8)], 'next.bin')] } })
    await answer('0.18.0-beta.40')
    shows('0.18.0-beta.40')
    expect(text()).not.toMatch(/restarted|restarting/)
  })

  describe('that rewrote the board over USB', () => {
    beforeEach(() => {
      Object.assign(usbUpdate, { status: 'done', message: 'Firmware v0.18.0-beta.52 is written.', installedVersion: '0.18.0-beta.52' })
    })

    it('claims no version until the signer reports one, and drops the lot when dismissed', async () => {
      render(OtaUpdate)
      await settled()
      showsNone()
      await answer('0.18.0-beta.52', 'tdisplay')
      shows('0.18.0-beta.52')
      expect(text()).toContain('Confirmed: the signer itself reports v0.18.0-beta.52.')
      await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(text()).not.toMatch(/Confirmed|is written/)
      shows('0.18.0-beta.52')
    })

    it('claims no version for a signer that never answers', async () => {
      render(OtaUpdate)
      await answer(null)
      expect(asked).toHaveLength(0)
      showsNone()
      expect(text()).toContain('Last step: press RESET on the board')
    })

    it('still asks for RESET when the signer reports another version', async () => {
      render(OtaUpdate)
      await answer('0.18.0-beta.50', 'tdisplay')
      shows('0.18.0-beta.50')
      expect(text()).toContain('Last step: press RESET on the board')
      expect(text()).not.toContain('Confirmed')
    })

    it.each([
      ['over WiFi', { mode: 'relay', relayStatus: { board: 'tdisplay' } }],
      ['behind a bridge', { mode: 'http' }],
    ])('does not claim it of a signer %s', async (_where, connection) => {
      Object.assign(device, connection)
      render(OtaUpdate)
      await settled()
      showsNone()
    })
  })
})

describe('OtaUpdate behind a bridge that names its board', () => {
  const SIGNATURE = 'ab'.repeat(64)
  const names = (version: string, board = 'heltec-v4') => Object.assign(device, { mode: 'http', bridgeSigner: { board, version } })
  const shown = async () => { render(OtaUpdate); await settled() }

  beforeEach(() => {
    vi.mocked(httpTransport.otaUpload).mockReset().mockResolvedValue(undefined)
    const boards = { ...MANIFEST.boards, 'heltec-v4': { ...MANIFEST.boards['heltec-v4'], signature: SIGNATURE } }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(
      url.endsWith('version.json') ? JSON.stringify({ ...MANIFEST, boards }) : new Uint8Array([1, 2, 3]))))
  })

  it.each([
    // Nothing here reaches a cable, so there is no small print about one.
    ['an older one the update', '0.18.0-beta.36', ['Update to v0.18.0-beta.39 →']],
    ['a current one the same again', '0.18.0-beta.39', ['Re-install v0.18.0-beta.39']],
    ['a newer one nothing', '0.18.0-beta.45', []],
  ])('offers %s, once it is unlocked', async (_what, version, offer) => {
    names(version)
    lock(true)
    await shown()
    expect(offers()).toEqual([])
    expect(text()).toContain(REFUSES_UPDATES)
    lock(false)
    await settled()
    expect(offers()).toEqual(offer)
    expect(text()).toContain(PAUSED)
    expect(text()).not.toMatch(/does not say which board|Stop the bridge/)
  })

  it('sends the build for that board, signed, and reports only what the signer comes back with', async () => {
    names('0.18.0-beta.36')
    await shown()
    await fireEvent.click(screen.getByRole('button', { name: 'Update to v0.18.0-beta.39 →' }))
    await vi.waitFor(() => expect(text()).toContain('Waiting for your signer to come back'))
    expect(vi.mocked(fetch).mock.lastCall![0]).toMatch(/\/v4\/app\.bin$/)
    const [sent, signature] = vi.mocked(httpTransport.otaUpload).mock.lastCall!
    expect([[...new Uint8Array(sent)], signature]).toEqual([[1, 2, 3], SIGNATURE])
    expect(text()).toContain('Your signer is restarting with the new firmware.')
    expect(text()).not.toMatch(/On your signer\s*v|up to date|does not say which board/)
    expect(offers()).toEqual([])

    // It may have gone back to the old one.
    names('0.18.0-beta.36')
    await settled()
    expect(text()).toMatch(/On your signer\s*v0\.18\.0-beta\.36/)
    expect(text()).toContain('Your signer has restarted and reports v0.18.0-beta.36.')
    expect(offers()).toEqual(['Update to v0.18.0-beta.39 →'])
  })

  it('keeps what the bridge said when the install fails', async () => {
    vi.mocked(httpTransport.otaUpload).mockRejectedValue(new Error('request denied'))
    names('0.18.0-beta.36')
    await shown()
    await fireEvent.click(screen.getByRole('button', { name: 'Update to v0.18.0-beta.39 →' }))
    await vi.waitFor(() => expect(text()).toContain('request denied'))
    expect(offers()).toEqual(['Update to v0.18.0-beta.39 →'])
  })

  it('tells the owner of a board with one firmware slot to update it over the cable', async () => {
    names('0.18.0-beta.50', 'tdisplay')
    await shown()
    expect(offers()).toEqual([])
    expect(text()).toContain('This board cannot take an update through the bridge.')
    expect(text()).toContain('Plug the board into this computer and connect over USB.')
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
