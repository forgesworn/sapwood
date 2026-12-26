import { describe, it, expect, vi, afterEach } from 'vitest'
import { checkForUpdate, firmwareBoardKey, releaseWithoutBoard, signerFirmware, updatesThroughFirmware } from './update-check'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('signerFirmware', () => {
  const [wifi, bridge, usb] = ['wifi', 'bridge', 'usb'].map((board) => ({ board, version: `1.0.0-${board}` }))
  it.each([['relay', wifi], ['http', bridge], ['serial', usb], ['none', { board: null, version: null }]])('on %s takes only what came that way', (mode, says) => {
    expect(signerFirmware({ mode, relayStatus: wifi!, bridgeSigner: bridge! }, usb)).toEqual(says)
  })

  it.each(['relay', 'http', 'serial'])('on %s says so when nothing has', (mode) => {
    expect(signerFirmware({ mode, relayStatus: { board: '' }, bridgeSigner: null }, undefined)).toEqual({ board: null, version: null })
  })
})

describe('checkForUpdate', () => {
  it('flags an upgrade only when the running version is known and older', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: '0.15.0' }))))
    expect(await checkForUpdate('0.14.0')).toEqual({
      latest: '0.15.0',
      running: '0.14.0',
      upgrade: true,
      releaseWithoutBoard: null,
      throughFirmware: false,
    })
    expect(await checkForUpdate('0.15.0')).toMatchObject({ upgrade: false })
    // A signer ahead of the bundle must not be offered a downgrade.
    expect(await checkForUpdate('0.16.0')).toMatchObject({ upgrade: false })
    expect(await checkForUpdate(null)).toMatchObject({ upgrade: false })
  })

  it('returns null on fetch failure or a manifest without a version', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    expect(await checkForUpdate('0.14.0')).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    expect(await checkForUpdate('0.14.0')).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })))
    expect(await checkForUpdate('0.14.0')).toBeNull()
  })

  it('uses the release available for the connected board in a mixed bundle', async () => {
    const manifest = {
      version: '0.18.0-beta.41',
      boards: {
        tdisplay: { version: '0.18.0-beta.41', ota: false },
        c6: { version: '0.18.0-beta.41', ota: false },
        'heltec-v4': { version: '0.18.0-beta.39', ota: true },
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(manifest))))

    expect(await checkForUpdate('0.18.0-beta.40', 'tdisplay'))
      .toMatchObject({ latest: '0.18.0-beta.41', upgrade: true })
    expect(await checkForUpdate('0.18.0-beta.39', 'heltec-v4'))
      .toMatchObject({ latest: '0.18.0-beta.39', upgrade: false, releaseWithoutBoard: '0.18.0-beta.41' })
    expect(await checkForUpdate('0.18.0-beta.40', 'esp32c6'))
      .toMatchObject({ latest: '0.18.0-beta.41', upgrade: true })
    expect(await checkForUpdate('0.18.0-beta.39', 'heltec-v3')).toBeNull()
    expect(firmwareBoardKey(manifest, 'heltec-v3')).toBeNull()
  })

  it('does not guess a board the signer did not name', async () => {
    const manifest = { version: '0.18.0-beta.41', boards: { 'heltec-v4': { version: '0.18.0-beta.39', ota: true } } }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(manifest))))
    for (const board of [null, '']) {
      expect(firmwareBoardKey(manifest, board)).toBeNull()
      expect(await checkForUpdate('0.18.0-beta.36', board)).toBeNull()
    }
  })

  it('supports manifests that specify a single version for every board', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      version: '0.18.0-beta.36',
      boards: { tdisplay: { ota: false } },
    }))))
    expect(await checkForUpdate('0.18.0-beta.35', 'tdisplay'))
      .toMatchObject({ latest: '0.18.0-beta.36', upgrade: true })
  })
})

describe('updatesThroughFirmware', () => {
  const manifest = { version: '0.18.0', boards: { 'heltec-v4': { ota: true }, 'heltec-v3': {}, tdisplay: { ota: false }, c6: { ota: false } } }

  it.each([
    ['heltec-v4', true], ['heltec-v3', true], ['tdisplay', false], ['esp32c6', false], ['something-else', false], [null, false],
  ])('%s: %s', async (board, through) => {
    expect(updatesThroughFirmware(manifest, board)).toBe(through)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(manifest))))
    expect((await checkForUpdate('0.17.0', board))?.throughFirmware ?? false).toBe(through)
  })
})

describe('releaseWithoutBoard', () => {
  const manifest = {
    version: '0.18.0-beta.52',
    boards: {
      'heltec-v4': { version: '0.18.0-beta.39', ota: true },
      'heltec-v3': { version: '0.18.0-beta.39', ota: true },
      tdisplay: { version: '0.18.0-beta.52', ota: false },
      c6: { version: '0.18.0-beta.52', ota: false },
    },
  }

  it('names the release that left a board out', () => {
    expect(releaseWithoutBoard(manifest, 'heltec-v4')).toBe('0.18.0-beta.52')
    expect(releaseWithoutBoard(manifest, 'heltec-v3')).toBe('0.18.0-beta.52')
  })

  it('says nothing of a board the release covers', () => {
    expect(releaseWithoutBoard(manifest, 'tdisplay')).toBeNull()
    expect(releaseWithoutBoard(manifest, 'esp32c6')).toBeNull()
    const back = { ...manifest, boards: { ...manifest.boards, 'heltec-v4': { version: '0.18.0-beta.52', ota: true } } }
    expect(releaseWithoutBoard(back, 'heltec-v4')).toBeNull()
  })

  it('says nothing when the signer did not name its board', () => {
    expect(releaseWithoutBoard(manifest, null)).toBeNull()
  })

  it('says nothing without a version of the board\'s own to compare', () => {
    expect(releaseWithoutBoard(manifest, 'unheard-of')).toBeNull()
    expect(releaseWithoutBoard({ version: '0.18.0-beta.36', boards: { 'heltec-v4': { ota: true } } }, 'heltec-v4')).toBeNull()
    expect(releaseWithoutBoard({}, 'heltec-v4')).toBeNull()
  })
})
