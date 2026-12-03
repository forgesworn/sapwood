import { describe, it, expect, vi, afterEach } from 'vitest'
import { checkForUpdate, firmwareBoardKey } from './update-check'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('checkForUpdate', () => {
  it('flags an upgrade only when the running version is known and older', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: '0.15.0' }))))
    expect(await checkForUpdate('0.14.0')).toEqual({
      latest: '0.15.0',
      running: '0.14.0',
      upgrade: true,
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
      .toMatchObject({ latest: '0.18.0-beta.39', upgrade: false })
    expect(await checkForUpdate('0.18.0-beta.40', 'esp32c6'))
      .toMatchObject({ latest: '0.18.0-beta.41', upgrade: true })
    expect(await checkForUpdate('0.18.0-beta.39', 'heltec-v3')).toBeNull()
    expect(firmwareBoardKey(manifest, 'heltec-v3')).toBeNull()
    expect(firmwareBoardKey(manifest, null)).toBe('heltec-v4')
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
