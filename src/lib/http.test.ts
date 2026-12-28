// HTTP transport tests with mocked fetch.

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { HttpTransport, type HttpEvent } from './http.js'
import { SlotCreateError } from './slot-create-error.js'
import { slotListRefusal } from './frame.js'

// Mock fetch globally.
const mockFetch = vi.fn()

beforeEach(() => {
  // Reset call history + queued responses so order-sensitive assertions
  // (toHaveBeenNthCalledWith) don't see calls leaked from prior tests —
  // mockFetch is module-level and vi.restoreAllMocks() doesn't clear a vi.fn().
  mockFetch.mockReset()
  vi.stubGlobal('fetch', mockFetch)
  // Closure over a local store rather than `this`, so the methods type-check
  // (the object literal's `this` doesn't see its own `store` field).
  const store: Record<string, string> = {}
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value },
    removeItem: (key: string) => { delete store[key] },
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('HttpTransport', () => {
  describe('connect', () => {
    it('Pi bridge: says which identity its apps and waiting apps belong to', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({}, 404))
      mockFetch.mockResolvedValueOnce(jsonResponse({ running: true }))
      const transport = new HttpTransport()
      await transport.connect('pi:3100')
      const events: { kind: string; masterSlot?: number }[] = []
      transport.on((e) => events.push(e as never))
      mockFetch.mockImplementation(async () => jsonResponse({ approved: {}, pending: { ab: { attempts: 1 } } }))
      await transport.fetchSlots(1)
      expect(events.filter((e) => e.kind === 'frame' || e.kind === 'pending-clients').map((e) => [e.kind, e.masterSlot]))
        .toEqual([['frame', 1], ['pending-clients', 1]])
    })

    it('connects via heartwoodd /api/info and saves address', async () => {
      // Heartwoodd path: /api/info returns 200 → bridge probe is skipped.
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main', mode: 'device-decrypts' }))

      const transport = new HttpTransport()
      await transport.connect('192.168.1.50:3100')

      expect(transport.connected).toBe(true)
      expect(mockFetch).toHaveBeenCalledWith(
        'http://192.168.1.50:3100/api/info',
        expect.objectContaining({ headers: expect.any(Object) }),
      )
      expect(localStorage.getItem('sapwood-bridge-address')).toBe('192.168.1.50:3100')
    })

    it('falls back to /api/bridge/info when heartwoodd absent', async () => {
      mockFetch
        .mockResolvedValueOnce(new Response('not found', { status: 404 })) // /api/info
        .mockResolvedValueOnce(jsonResponse({ masters: [] }))              // /api/bridge/info

      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      expect(transport.connected).toBe(true)
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'http://pi:3100/api/bridge/info',
        expect.objectContaining({ headers: expect.any(Object) }),
      )
    })

    it('normalises address without protocol', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))

      const transport = new HttpTransport()
      await transport.connect('10.0.0.5:3100')

      expect(mockFetch).toHaveBeenCalledWith(
        'http://10.0.0.5:3100/api/info',
        expect.objectContaining({ headers: expect.any(Object) }),
      )
    })

    it('preserves https if provided', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))

      const transport = new HttpTransport()
      await transport.connect('https://mypi.local:3100')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://mypi.local:3100/api/info',
        expect.objectContaining({ headers: expect.any(Object) }),
      )
    })

    it('strips trailing slash', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))

      const transport = new HttpTransport()
      await transport.connect('http://pi:3100/')

      expect(mockFetch).toHaveBeenCalledWith(
        'http://pi:3100/api/info',
        expect.objectContaining({ headers: expect.any(Object) }),
      )
    })

    it('connects in setup mode when both probes return 404', async () => {
      // Fresh Heartwood: no info yet, but the user must be able to provision.
      mockFetch
        .mockResolvedValueOnce(new Response('not found', { status: 404 }))
        .mockResolvedValueOnce(new Response('not found', { status: 404 }))

      const transport = new HttpTransport()
      await transport.connect('fresh.local:3100')

      expect(transport.connected).toBe(true)
    })

    it('fails on network error', async () => {
      // Both probes hit a network error → connect rejects.
      mockFetch
        .mockRejectedValueOnce(new Error('Failed to fetch'))
        .mockRejectedValueOnce(new Error('Failed to fetch'))

      const transport = new HttpTransport()
      const events: string[] = []
      transport.on(e => events.push(e.kind))

      await expect(transport.connect('bad-host:3100')).rejects.toThrow()
      expect(transport.connected).toBe(false)
      expect(events).toContain('error')
    })

    it('fails on non-404 bridge error', async () => {
      // /api/info absent (404), /api/bridge/info returns 500 → connect rejects.
      mockFetch
        .mockResolvedValueOnce(new Response('not found', { status: 404 }))
        .mockResolvedValueOnce(new Response('server error', { status: 500 }))

      const transport = new HttpTransport()
      await expect(transport.connect('pi:3100')).rejects.toThrow()
      expect(transport.connected).toBe(false)
    })
  })

  describe('disconnect', () => {
    it('emits disconnected event', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({}))

      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      const events: string[] = []
      transport.on(e => events.push(e.kind))
      await transport.disconnect()

      expect(transport.connected).toBe(false)
      expect(events).toContain('disconnected')
    })
  })

  describe('API methods', () => {
    let transport: HttpTransport

    beforeEach(async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ mode: 'test' }))
      transport = new HttpTransport()
      await transport.connect('pi:3100')
      mockFetch.mockClear()
    })

    it('revokeSlot returns ACK on success', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))

      const frame = await transport.revokeSlot(0, 3)
      expect(frame.type).toBe(0x06) // ACK
      expect(mockFetch).toHaveBeenCalledWith(
        'http://pi:3100/api/slots/0/3',
        expect.objectContaining({ method: 'DELETE' }),
      )
    })

    it('revokeSlot returns NACK when an older bridge passes on a refusal', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'ESP32 sent NACK' }, 502))

      const frame = await transport.revokeSlot(0, 4)
      expect(frame.type).toBe(0x15) // NACK
    })

    it('factoryReset returns ACK on success', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))

      const frame = await transport.factoryReset()
      expect(frame.type).toBe(0x06) // ACK
    })

    it('bridgeInfo returns parsed JSON', async () => {
      const info = { mode: 'device-decrypts', relays: ['wss://relay.damus.io'], uptime_secs: 3600 }
      mockFetch.mockResolvedValueOnce(jsonResponse(info))

      const result = await transport.bridgeInfo()
      expect(result.mode).toBe('device-decrypts')
      expect(result.uptime_secs).toBe(3600)
    })

    it('a list read skips a busy signer without a word', async () => {
      // The next poll reads the list again.
      mockFetch.mockResolvedValueOnce(new Response('busy', { status: 423 }))
      const events: unknown[] = []
      transport.on((e) => events.push(e))
      await transport.fetchSlots(0)
      expect(events).toEqual([])
    })

    describe('board refusals through heartwoodd', () => {
      const refused = (reason: string) => jsonResponse({ error: reason }, 422)
      const older = () => jsonResponse({ error: 'ESP32 sent NACK' }, 500)
      const reasonOf = (frame: { payload: Uint8Array }) => new TextDecoder().decode(frame.payload)

      // The outer transport probed as a plain bridge; these calls are heartwoodd's.
      beforeEach(async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main', mode: 'device-decrypts' }))
        transport = new HttpTransport()
        await transport.connect('pi:3100')
        mockFetch.mockClear()
      })

      it('updateSlot: a 422 carries the reason in a NACK, an older 500 stays a bare NACK, success is ACK', async () => {
        mockFetch.mockResolvedValueOnce(refused('label too long: at most 64 bytes'))
        const a = await transport.updateSlot(0, 1, { label: 'x' })
        expect(a.type).toBe(0x15)
        expect(reasonOf(a)).toBe('label too long: at most 64 bytes')
        mockFetch.mockResolvedValueOnce(older())
        const b = await transport.updateSlot(0, 1, { label: 'x' })
        expect(b.type).toBe(0x15)
        expect(b.payload.length).toBe(0)
        mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
        expect((await transport.updateSlot(0, 1, { label: 'x' })).type).toBe(0x06)
      })

      it('updateSlot: a declined card is a bare NACK, whichever bridge reports it', async () => {
        for (const reply of [jsonResponse({ error: 'request denied' }, 403), jsonResponse({ error: 'ESP32 sent NACK' }, 502)]) {
          mockFetch.mockResolvedValueOnce(reply)
          const frame = await transport.updateSlot(0, 1, { allowed_kinds: [1] })
          expect(frame.type).toBe(0x15)
          expect(frame.payload.length).toBe(0)
        }
      })

      it.each<[string, () => Promise<Response>, RegExp]>([
        ['does not answer', async () => jsonResponse({ error: 'device did not respond' }, 504), /^The signer did not answer, so the change may or may not have been made. Restart the bridge program/],
        ['is on its way back', async () => jsonResponse({ error: 'why', reconnecting: true }, 503), /^The bridge is waiting for its signer to come back, so this change was not sent/],
        ['is cut off', async () => { throw new TypeError('Failed to fetch') }, /^The connection to the bridge was lost, so the change may or may not have been made/],
        ['is never asked', async () => jsonResponse({ error: 'daemon is locked -- unlock via Sapwood' }, 503), /could not confirm the change: daemon is locked/],
        ['does not hold the app', async () => jsonResponse({ error: 'slot not found' }, 500), /could not confirm the change: slot not found/],
        ['is behind a token', async () => new Response('', { status: 401 }), /could not confirm the change: HTTP 401/],
      ])('an app change is not called refused when the signer %s', async (_when, reply, message) => {
        mockFetch.mockImplementationOnce(reply)
        await expect(transport.updateSlot(0, 1, { allowed_kinds: [1] })).rejects.toThrow(message)
        mockFetch.mockImplementationOnce(reply)
        await expect(transport.revokeSlot(0, 1)).rejects.toThrow(message)
      })

      it('updateSlot: refuses a field heartwoodd would drop and still answer yes to', async () => {
        await expect(transport.updateSlot(0, 1, { escalate: true })).rejects.toThrow(/does not support that change, so nothing was changed/)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('updateSlot: names a persona only to a bridge that passes it on', async () => {
        await expect(transport.updateSlot(0, 1, { bound_identity: 'ab' })).rejects.toThrow(/does not support that change/)
        mockFetch.mockResolvedValueOnce(jsonResponse({ masters: [], signer: { board: 'heltec-v4', version: '0.18.0' } }))
        await transport.fetchStatus()
        mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
        expect((await transport.updateSlot(0, 1, { bound_identity: 'ab' })).type).toBe(0x06)
      })

      it('getSlotUri: says why there is no link', async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'not found' }, 422))
        await expect(transport.getSlotUri(0, 1)).rejects.toThrow('The bridge could not get the link: not found.')
        mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
        await expect(transport.getSlotUri(0, 1)).rejects.toThrow(/^The bridge stopped answering/)
      })

      it('revokeSlot: a 422 carries the reason, an older 500 stays bare, success is ACK', async () => {
        mockFetch.mockResolvedValueOnce(refused('approval on screen'))
        const a = await transport.revokeSlot(0, 1)
        expect(a.type).toBe(0x15)
        expect(reasonOf(a)).toBe('approval on screen')
        mockFetch.mockResolvedValueOnce(older())
        expect((await transport.revokeSlot(0, 1)).payload.length).toBe(0)
        mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
        expect((await transport.revokeSlot(0, 1)).type).toBe(0x06)
      })

      it('factoryReset: a 422 carries the reason, an older 500 stays bare, success is ACK', async () => {
        mockFetch.mockResolvedValueOnce(refused('declined'))
        expect(reasonOf(await transport.factoryReset())).toBe('declined')
        mockFetch.mockResolvedValueOnce(older())
        expect((await transport.factoryReset()).payload.length).toBe(0)
        mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
        expect((await transport.factoryReset()).type).toBe(0x06)
      })

      it('createSlot: a 422 throws the SlotCreateError USB throws, an older 500 one without a reason; success returns', async () => {
        mockFetch.mockResolvedValueOnce(refused('slots full'))
        const full = await transport.createSlot(0, 'app').catch((e: unknown) => e)
        expect(full).toBeInstanceOf(SlotCreateError)
        expect((full as SlotCreateError).full).toBe(true)
        mockFetch.mockResolvedValueOnce(refused('label too long: at most 64 bytes'))
        const long = await transport.createSlot(0, 'app').catch((e: unknown) => e)
        expect(long).toBeInstanceOf(SlotCreateError)
        expect((long as Error).message).toMatch(/64 bytes/)
        mockFetch.mockResolvedValueOnce(older())
        const bare = await transport.createSlot(0, 'app').catch((e: unknown) => e)
        expect(bare).toBeInstanceOf(SlotCreateError)
        expect((bare as Error).message).toBe('The signer refused the connection.')
        mockFetch.mockResolvedValueOnce(jsonResponse({ slot_index: 2, secret: 'ab' }))
        expect((await transport.createSlot(0, 'app')).slot_index).toBe(2)
      })

      it('fetchSlots: a 422 raises the same words as USB, success emits the list', async () => {
        const events: Array<{ kind: string; message?: string; frame?: { type: number } }> = []
        transport.on((e) => events.push(e as never))
        mockFetch.mockResolvedValueOnce(refused('slot list too large'))
        await transport.fetchSlots(0)
        expect(events).toEqual([{ kind: 'read-failed', masterSlot: 0, message: slotListRefusal(new TextEncoder().encode('slot list too large')) }])
        expect(events[0]!.message).toMatch(/too large to send over USB/)
        events.length = 0
        mockFetch.mockResolvedValueOnce(refused('bad slot list cursor'))
        await transport.fetchSlots(0)
        expect(events[0]!.message).toMatch(/did not understand/)
        events.length = 0
        mockFetch.mockResolvedValueOnce(jsonResponse([]))
        await transport.fetchSlots(0)
        expect(events.map((e) => e.frame?.type)).toEqual([0x43])
      })
    })

    describe('a signer that is busy', () => {
      const busy = async () => jsonResponse({ error: 'device busy -- signing in progress' }, 423)
      /** What was said of it: whether a request is waiting. */
      let told: boolean[]

      beforeEach(async () => {
        vi.useFakeTimers()
        mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'hard' }))
        transport = new HttpTransport()
        await transport.connect('bridge:3100')
        mockFetch.mockReset()
        told = []
        transport.on((e) => { if (e.kind === 'busy') told.push(e.busy) })
      })
      afterEach(() => { vi.useRealTimers() })

      it.each<[string, unknown, () => Promise<unknown>]>([
        ['a new connection', { slot_index: 2 }, () => transport.createSlot(0, 'app')],
        ['its link', { bunker_uri: 'bunker://x' }, () => transport.getSlotUri(0, 2)],
        ['a change', { ok: true }, () => transport.updateSlot(0, 2, { label: 'x' })],
        ['a disconnect', { ok: true }, () => transport.revokeSlot(0, 2)],
        ['the app list, when asked to', [], () => transport.fetchSlots(0, true)],
        ['a backup', { version: 1 }, () => transport.backUpNow()],
      ])('is waited for: %s', async (_what, answer, ask) => {
        mockFetch.mockImplementationOnce(busy).mockImplementationOnce(busy).mockImplementationOnce(async () => jsonResponse(answer))
        let done = false
        void ask().then(() => { done = true })
        await vi.advanceTimersByTimeAsync(600)
        expect([done, told]).toEqual([false, [true]])
        await vi.advanceTimersByTimeAsync(500)
        expect([done, told]).toEqual([true, [true, false]])
        const [first, ...again] = mockFetch.mock.calls
        expect(again).toEqual([first, first])
      })

      it('is not waited for without end', async () => {
        mockFetch.mockImplementation(busy)
        const failed = Promise.all([transport.updateSlot(0, 2, { label: 'x' }), transport.getSlotUri(0, 2)]
          .map((request) => request.catch((e: Error) => e.message)))
        await vi.advanceTimersByTimeAsync(40_000) // a card stays up for 30 s
        expect(told).not.toContain(false)
        await vi.advanceTimersByTimeAsync(20_000)
        expect(await failed).toEqual(Array(2).fill('The signer is busy with another request, so it did not get this one. Try again in a moment.'))
        expect(told.at(-1)).toBe(false)
      })

      it('never has another bridge sent what was waiting for it', async () => {
        mockFetch.mockImplementation(busy)
        const failed = transport.revokeSlot(0, 2).catch((e: Error) => e.message)
        await vi.advanceTimersByTimeAsync(100)
        mockFetch.mockReset().mockImplementation(async () => jsonResponse({ tier: 'hard' }))
        await transport.connect('other:3100')
        await vi.advanceTimersByTimeAsync(5_000)
        expect(await failed).toMatch(/connection changed before this was sent/)
        expect(mockFetch.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toEqual([])
      })
    })

    describe('the backups heartwoodd makes itself', () => {
      let transport: HttpTransport
      const open = async (info: unknown, status = 200) => {
        mockFetch.mockReset().mockResolvedValueOnce(jsonResponse(info, status))
        await transport.connect('bridge:3100')
        mockFetch.mockClear()
      }
      beforeEach(async () => {
        transport = new HttpTransport()
        await open({ tier: 'hard' })
      })

      it.each([
        [{ passphrase_state: 'none', version: null, last_modified: null }, { passphrase: 'none', madeAt: null }],
        [{ passphrase_state: 'set', version: 1, last_modified: 1_700_000_000 }, { passphrase: 'set', madeAt: 1_700_000_000_000 }],
        // Its computer could not date the file.
        [{ passphrase_state: 'unreadable', version: 1, last_modified: 0 }, { passphrase: 'unreadable', madeAt: null }],
      ])('are read: %j', async (said, backup) => {
        mockFetch.mockResolvedValueOnce(jsonResponse(said))
        expect(await transport.fetchBackup()).toEqual(backup)
      })

      it('are asked about once if the bridge is too old to say, and never of a Pi or a software signer', async () => {
        for (const older of [jsonResponse({ error: 'no backup exists yet' }, 404), jsonResponse({ version: 1, last_modified: 1_700_000_000 })]) {
          await open({ tier: 'hard' })
          mockFetch.mockResolvedValueOnce(older)
          expect([await transport.fetchBackup(), await transport.fetchBackup()]).toEqual([null, null])
          expect(mockFetch).toHaveBeenCalledOnce()
        }
        mockFetch.mockReset().mockResolvedValueOnce(jsonResponse({}, 404)).mockResolvedValueOnce(jsonResponse({ running: true }))
        await transport.connect('pi:3100')
        expect(await transport.fetchBackup()).toBeNull()
        expect(mockFetch).toHaveBeenCalledTimes(2)
        await open({ tier: 'soft' })
        expect(await transport.fetchBackup()).toBeNull()
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('are asked about again after a failure, and of the next bridge whatever the last one says late', async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse({}, 500))
        await expect(transport.fetchBackup()).rejects.toThrow('HTTP 500')
        let answer = (_: Response) => {}
        mockFetch.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
        const late = transport.fetchBackup()
        await open({ tier: 'hard' })
        answer(jsonResponse({ error: 'no backup exists yet' }, 404))
        expect(await late).toBeNull()
        mockFetch.mockResolvedValueOnce(jsonResponse({ passphrase_state: 'set', last_modified: null }))
        expect(await transport.fetchBackup()).toEqual({ passphrase: 'set', madeAt: null })
      })

      it('get a first passphrase without an old one, and a new one with it', async () => {
        mockFetch.mockImplementation(async () => jsonResponse({ ok: true }))
        await transport.setBackupPassphrase(' as typed ')
        await transport.setBackupPassphrase('the next', ' as typed ')
        expect(mockFetch.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual([
          ['http://bridge:3100/api/backup/passphrase', 'PUT', { new_passphrase: ' as typed ' }],
          ['http://bridge:3100/api/backup/passphrase', 'PUT', { old_passphrase: ' as typed ', new_passphrase: 'the next' }],
        ])
      })

      it.each<[string, () => Promise<Response>, RegExp]>([
        ['a wrong one', async () => jsonResponse({ error: 'old passphrase does not match' }, 500), /^That is not the current passphrase, so nothing was changed\.$/],
        // Not the owner's mistake: the file is from before a passphrase that was lost.
        ['a backup it cannot open', async () => jsonResponse({ error: 'wrong passphrase or corrupted ciphertext' }, 500), /^The last backup was made with another passphrase.*“Back up now”/],
        ['another reason', async () => jsonResponse({ error: 'disk full' }, 500), /^The bridge could not save the passphrase: disk full\.$/],
        ['no answer', async () => { throw new TypeError('Failed to fetch') }, /may or may not have been saved/],
      ])('keep their passphrase after %s', async (_what, reply, message) => {
        mockFetch.mockImplementationOnce(reply)
        await expect(transport.setBackupPassphrase('the next', 'the last')).rejects.toThrow(message)
      })

      it('are made when asked for, unless the signer refuses', async () => {
        const reason = async (reply: Response) => {
          mockFetch.mockResolvedValueOnce(reply)
          const { type, payload } = await transport.backUpNow()
          return [type, new TextDecoder().decode(payload)]
        }
        expect(await reason(jsonResponse({ version: 1, ciphertext: 'x' }))).toEqual([0x06, ''])
        expect(mockFetch).toHaveBeenLastCalledWith('http://bridge:3100/api/backup/export', expect.objectContaining({ method: 'POST' }))
        expect(await reason(jsonResponse({ error: 'declined' }, 422))).toEqual([0x15, 'declined'])
        expect(await reason(jsonResponse({ error: 'ESP32 sent NACK' }, 500))).toEqual([0x15, ''])
      })

      it.each<[string, () => Promise<Response>, RegExp]>([
        ['its signer has gone', async () => jsonResponse({ error: 'why', reconnecting: true }, 503), /^The bridge is waiting for its signer to come back/],
        ['its signer does not answer', async () => jsonResponse({ error: 'device did not respond' }, 504), /^The signer has stopped answering the bridge/],
        ['it cannot save them', async () => jsonResponse({ error: 'write backup: disk full' }, 500), /^The bridge could not make it: write backup: disk full\.$/],
        ['it has gone', async () => { throw new TypeError('Failed to fetch') }, /^The bridge stopped answering/],
      ])('are not made when %s', async (_why, reply, message) => {
        mockFetch.mockImplementationOnce(reply)
        await expect(transport.backUpNow()).rejects.toThrow(message)
      })
    })

    describe('a software signer behind heartwoodd', () => {
      let transport: HttpTransport
      let events: HttpEvent[]
      const open = async (info: unknown, status = 200) => {
        mockFetch.mockReset().mockResolvedValueOnce(jsonResponse(info, status))
        await transport.connect('bridge:3100')
      }
      /** What the first list to arrive holds. */
      const rows = () => JSON.parse(new TextDecoder().decode(
        (events.find((e) => e.kind === 'frame') as Extract<HttpEvent, { kind: 'frame' }>).frame.payload)) as Record<string, unknown>[]
      beforeEach(() => {
        events = []
        transport = new HttpTransport()
        transport.on((e) => events.push(e))
      })

      it('is told from a board, on each connection', async () => {
        await open({ tier: 'soft', locked: true })
        await open({ tier: 'hard' })
        await open({ tier: 'soft' })
        mockFetch.mockReset().mockResolvedValueOnce(jsonResponse({}, 404)).mockResolvedValueOnce(jsonResponse({ running: true }))
        await transport.connect('pi:3100')
        expect(events.filter((e) => e.kind === 'connected').map((e) => e.software)).toEqual([true, false, true, false])
      })

      it('has its identities numbered, though older ones call the number an index', async () => {
        await open({ tier: 'soft' })
        mockFetch.mockResolvedValueOnce(jsonResponse({ masters: [{ index: 0, label: 'a' }, { index: 3, label: 'b' }, { index: 9, slot: 4, label: 'c' }] }))
        await transport.fetchStatus()
        expect(rows().map((row) => row.slot)).toEqual([0, 3, 4])
      })

      const app = (allowed_methods: string[]) => ({ slot_index: 0, allowed_methods, signing_approved: false, strict_permissions: true })
      it.each([
        // It never reads the two marks a board goes by.
        ['soft', [[false, false], [true, false]]],
        ['hard', [[false, true], [false, true]]],
      ])('says which apps sign without asking, from what decides it there: %s', async (tier, marks) => {
        await open({ tier })
        mockFetch.mockResolvedValueOnce(jsonResponse([app(['nip44_decrypt']), app(['nip44_decrypt', 'sign_event'])]))
        await transport.fetchSlots(0)
        expect(rows().map((row) => [row.signing_approved, row.strict_permissions])).toEqual(marks)
      })
    })

    describe('reading the lists', () => {
      let transport: HttpTransport
      let events: HttpEvent[]
      const open = async () => {
        mockFetch.mockReset().mockResolvedValueOnce(jsonResponse({ tier: 'hard' }))
        await transport.connect('bridge:3100')
        events = []
      }
      beforeEach(async () => {
        transport = new HttpTransport()
        transport.on((e) => events.push(e))
        await open()
      })
      const LISTS: [string, () => Promise<void>, number | undefined][] = [
        ['identities', () => transport.fetchStatus(), undefined],
        ['apps', () => transport.fetchSlots(1), 1],
      ]

      it.each(LISTS)('says when the signer has stopped answering the bridge: %s', async (_list, read, masterSlot) => {
        // heartwoodd says 504 once, then 503 until it is restarted, or 500 with the cable out.
        for (const [status, error] of [
          [504, 'device did not respond'],
          [503, 'device serial session is out of sync after a timeout; restart heartwoodd to reconnect'],
          [500, 'serial write failed: Input/output error (os error 5)'],
        ] as const) {
          mockFetch.mockResolvedValueOnce(jsonResponse({ error }, status))
          await read()
        }
        const silent = { kind: 'read-failed', masterSlot, message: expect.stringMatching(/^The signer has stopped answering the bridge.*Check its cable, restart the bridge program/) }
        expect(events).toEqual([silent, silent, silent])
        expect(transport.connected).toBe(true)
      })

      it.each(LISTS)('says when the bridge is waiting for its signer, and never to restart it: %s', async (_list, read, masterSlot) => {
        const returning = { kind: 'read-failed', masterSlot, message: expect.stringMatching(/^The bridge is waiting for its signer to come back, so what is shown may be out of date/) }
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'why', reconnecting: true }, 503))
        await read()
        expect(events).toEqual([returning])

        // One that names its signer gets it back, so the first sign of trouble says so too.
        mockFetch.mockResolvedValueOnce(jsonResponse({ masters: [], signer: { board: 'heltec-v4', version: '0.18.0' } }))
        await transport.fetchStatus()
        events = []
        for (const [status, error] of [[504, 'device did not respond'], [500, 'serial read error: the port has gone']] as const) {
          mockFetch.mockResolvedValueOnce(jsonResponse({ error }, status))
          await read()
        }
        expect(events).toEqual([returning, returning])
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'device did not respond' }, 504))
        await expect(transport.updateSlot(0, 1, { label: 'x' })).rejects.toThrow(/Check the app list once the bridge has it back\.$/)

        // The next bridge may be an older one.
        await open()
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'device did not respond' }, 504))
        await read()
        expect(events).toEqual([{ kind: 'read-failed', masterSlot, message: expect.stringMatching(/restart the bridge program/) }])
      })

      it.each(LISTS)('says when the signer refuses the bridge: %s', async (_list, read, masterSlot) => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: "the signer on the cable refuses this bridge's secret" }, 503))
        await read()
        expect(events).toEqual([{ kind: 'read-failed', masterSlot, message: expect.stringMatching(/refuses this bridge’s secret.*HEARTWOOD_BRIDGE_SECRET/) }])
      })

      it.each([
        [{ board: 'heltec-v4', version: '0.18.0' }, { board: 'heltec-v4', version: '0.18.0' }],
        [undefined, undefined],
        [{ board: '', version: '0.18.0' }, undefined],
        [{ board: 'heltec-v4' }, undefined],
        ['heltec-v4', undefined],
      ])('passes on which signer it has: %j', async (signer, told) => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ masters: [], signer }))
        await transport.fetchStatus()
        expect(events).toMatchObject([{ kind: 'frame' }])
        expect((events[0] as { signer?: unknown }).signer).toEqual(told)
      })

      it.each(LISTS)('says a locked bridge is locked, and not to unlock it in Sapwood: %s', async (_list, read, masterSlot) => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'daemon is locked -- unlock via Sapwood' }, 503))
        await read()
        expect(events).toEqual([{ kind: 'read-failed', masterSlot, message: 'The bridge is locked. It needs its passphrase, which Sapwood cannot send.' }])
      })

      it.each(LISTS)('gives the bridge its own words for any other fault: %s', async (_list, read, masterSlot) => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'ESP32 sent NACK' }, 500))
        await read()
        mockFetch.mockResolvedValueOnce(new Response('<h1>Bad Gateway</h1>', { status: 502 })) // from a proxy in front of it
        await read()
        expect(events).toEqual(['ESP32 sent NACK', 'HTTP 502'].map((why) => (
          { kind: 'read-failed', masterSlot, message: `The bridge could not read the signer: ${why}.` })))
      })

      it.each(LISTS)('says nothing, and shows no list, for what passes or is told elsewhere: %s', async (_list, read) => {
        for (const status of [423, 401, 404]) {
          mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'why' }, status))
          await read()
        }
        expect(events).toEqual([{ kind: 'auth-required', rejected: false }])
      })

      it.each([
        ['Chromium', 'Failed to fetch'], ['Safari', 'Load failed'], ['Firefox', 'NetworkError when attempting to fetch resource.'],
      ])('ends the session when the bridge cannot be reached, as %s puts it', async (_browser, words) => {
        mockFetch.mockRejectedValueOnce(new TypeError(words))
        await transport.fetchSlots(1)
        expect(events).toEqual([
          // Of no identity in particular: another may be selected by now.
          { kind: 'read-failed', message: 'The bridge stopped answering. Check that it is running, then connect again.' },
          { kind: 'disconnected' },
        ])
        expect(transport.connected).toBe(false)
      })

      it('drops what a read comes to after its session has ended', async () => {
        const held: { fail: () => void; answer: () => void }[] = []
        mockFetch.mockImplementation(() => new Promise((resolve, reject) => {
          held.push({ fail: () => reject(new TypeError('Failed to fetch')), answer: () => resolve(jsonResponse([])) })
        }))
        const reads = [transport.fetchStatus(), transport.fetchSlots(0), transport.fetchSlots(0), transport.fetchSlots(0)]
        held[0]!.fail()
        await reads[0]
        held[1]!.fail()
        await reads[1]
        expect(events.map((e) => e.kind)).toEqual(['read-failed', 'disconnected'])

        await open()
        held[2]!.fail()
        held[3]!.answer()
        await Promise.all(reads)
        expect(events).toEqual([])
        expect(transport.connected).toBe(true)
      })

      it('keeps a newer token when an ended session is told its own is wrong', async () => {
        transport.setToken('old')
        let refuse = () => {}
        mockFetch.mockImplementationOnce(() => new Promise((resolve) => { refuse = () => resolve(jsonResponse({}, 401)) }))
        const late = transport.fetchStatus()
        await transport.disconnect()
        await open()
        transport.setToken('new')
        refuse()
        await late
        expect(events).toEqual([])
        mockFetch.mockResolvedValueOnce(jsonResponse({ masters: [] }))
        await transport.fetchStatus()
        expect(mockFetch.mock.lastCall![1].headers).toEqual({ Authorization: 'Bearer new' })
      })

      it('opens no log socket for a session that is turned down as it opens', async () => {
        const socket = vi.fn()
        vi.stubGlobal('WebSocket', class { constructor() { socket() } close() {} })
        const off = transport.on((event) => { if (event.kind === 'connected') void transport.disconnect() })
        await open()
        off()
        expect([transport.connected, socket.mock.calls.length]).toEqual([false, 0])
      })

      it('keeps one log socket open, and none from an earlier session', async () => {
        vi.useFakeTimers()
        try {
          const sockets: { open: boolean; close: () => void }[] = []
          const openSockets = () => sockets.map((s) => s.open)
          vi.stubGlobal('WebSocket', class {
            onclose = () => {}
            open = true
            constructor() { sockets.push(this) }
            close() {
              if (!this.open) return // as a browser's: it closes once
              this.open = false
              this.onclose()
            }
          })
          await open()
          mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
          await transport.fetchStatus()
          expect(openSockets()).toEqual([false])
          await open()
          await open() // again, without disconnecting
          vi.advanceTimersByTime(5000)
          expect(openSockets()).toEqual([false, false, true])

          sockets[2]!.close() // by the bridge
          vi.advanceTimersByTime(5000)
          expect(openSockets()).toEqual([false, false, false, true])

          sockets[3]!.close()
          await open() // before the retry is due
          vi.advanceTimersByTime(5000)
          expect(openSockets()).toEqual([false, false, false, false, true])
        } finally {
          vi.useRealTimers()
        }
      })

      it('ends the session when connecting again fails', async () => {
        mockFetch.mockRejectedValue(new TypeError('Failed to fetch'))
        await expect(transport.connect('bridge:3100')).rejects.toThrow()
        expect(events.map((e) => e.kind)).toEqual(['error', 'disconnected'])
      })
    })

    it('otaUpload sends binary body', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))

      const firmware = new ArrayBuffer(100)
      await transport.otaUpload(firmware)

      expect(mockFetch).toHaveBeenCalledWith(
        'http://pi:3100/api/device/ota',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      )
    })
  })

  describe('app changes through a Pi bridge', () => {
    const APP = 'cd'.repeat(32), EARLIER = 'ab'.repeat(32)
    let transport: HttpTransport
    let approved: Record<string, object>
    let answer: () => Response
    let sent: unknown[]

    beforeEach(async () => {
      approved = { [APP]: { label: 'gossip', allowedKinds: [1, 7] } }
      answer = () => jsonResponse({ status: 'approved' })
      sent = []
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/api/info')) return new Response('', { status: 404 })
        if (url.endsWith('/clients')) return jsonResponse({ approved, pending: {} })
        if (!/\/clients\/(approve|revoke)$/.test(url)) return jsonResponse({ mode: 'bunker' })
        sent.push(JSON.parse(String(init?.body)))
        return answer()
      })
      transport = new HttpTransport()
      await transport.connect('pi:3100')
    })

    it('a rename keeps the kind limits: approving an app replaces its whole record', async () => {
      expect((await transport.updateSlot(0, 0, { label: 'Gossip' }, APP)).type).toBe(0x06)
      expect(sent).toEqual([{ pubkey: APP, label: 'Gossip', allowed_kinds: [1, 7] }])
    })

    it('"all kinds" is sent as no list: the Pi reads an empty one as none', async () => {
      await transport.updateSlot(0, 0, { allowed_kinds: [] }, APP)
      expect(sent).toEqual([{ pubkey: APP, label: 'gossip' }])
    })

    it('leaves an app that may sign nothing that way when it is renamed', async () => {
      approved = { [APP]: { label: 'gossip', allowedKinds: [] } }
      await transport.updateSlot(0, 0, { label: 'Gossip' }, APP)
      expect(sent).toEqual([{ pubkey: APP, label: 'Gossip', allowed_kinds: [] }])
    })

    it('changes the app it was asked to after the list has shifted', async () => {
      approved = { [EARLIER]: { label: 'newcomer' }, ...approved }
      await transport.updateSlot(0, 0, { allowed_kinds: [1] }, APP)
      expect(sent).toEqual([{ pubkey: APP, label: 'gossip', allowed_kinds: [1] }])
      expect((await transport.revokeSlot(0, 0, APP)).type).toBe(0x06)
      expect(sent[1]).toEqual({ pubkey: APP })
    })

    it('says so when it cannot make the change', async () => {
      await expect(transport.updateSlot(0, 0, { auto_approve: false }, APP)).rejects.toThrow(/does not support that change, so nothing was changed/)
      await expect(transport.updateSlot(0, 0, { label: 'x' }, EARLIER)).rejects.toThrow(/no longer lists this app, so nothing was changed/)
      expect(sent).toEqual([])
      answer = () => jsonResponse({ error: 'failed to save client list' }, 500)
      await expect(transport.updateSlot(0, 0, { label: 'x' }, APP)).rejects.toThrow(/could not confirm the change: failed to save client list/)
      await expect(transport.revokeSlot(0, 0, APP)).rejects.toThrow(/could not confirm the change: failed to save client list/)
      // A Pi may be locked when it says this, so it is not asked again.
      answer = () => jsonResponse({}, 423)
      sent = []
      await expect(transport.revokeSlot(0, 0, APP)).rejects.toThrow(/^The signer is busy/)
      expect(sent).toHaveLength(1)
    })
  })

  describe('API token', () => {
    /** Seed the per-origin token store. */
    function seedToken(origin: string, token: string) {
      localStorage.setItem('heartwood-api-tokens', JSON.stringify({ [origin]: token }))
    }
    function storedTokens(): Record<string, string> {
      return JSON.parse(localStorage.getItem('heartwood-api-tokens') ?? '{}')
    }

    it('sends no Authorization header when no token is available', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))

      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      expect(mockFetch).toHaveBeenCalledWith(
        'http://pi:3100/api/info',
        expect.objectContaining({ headers: {} }),
      )
    })

    it('probes a new origin WITHOUT its stored token, attaches it only after identification', async () => {
      seedToken('http://pi:3100', 'stored-token')
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))

      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      // First contact carries no credential, even though one is stored.
      expect(mockFetch).toHaveBeenCalledWith(
        'http://pi:3100/api/info',
        expect.objectContaining({ headers: {} }),
      )

      // The /api/info shape check identified a Heartwood bridge: the token is
      // attached from here on.
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
      await transport.factoryReset()
      const headers = mockFetch.mock.calls[1][1].headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer stored-token')
    })

    it("never sends one origin's token to a different origin", async () => {
      seedToken('http://pi:3100', 'pi-token')
      // The evil origin mimics the heartwoodd /api/info shape — identification
      // alone must not unlock another origin's token.
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main', mode: 'device-decrypts' }))

      const transport = new HttpTransport()
      await transport.connect('https://bridge.evil.example')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://bridge.evil.example/api/info',
        expect.objectContaining({ headers: {} }),
      )
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
      await transport.factoryReset()
      const headers = mockFetch.mock.calls[1][1].headers as Record<string, string>
      expect(headers.Authorization).toBeUndefined()
    })

    it('starts unauthenticated when connecting to a different origin', async () => {
      seedToken('http://pi:3100', 'pi-token')
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))
      const transport = new HttpTransport()
      await transport.connect('pi:3100')
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
      await transport.factoryReset()
      expect(
        (mockFetch.mock.calls[1][1].headers as Record<string, string>).Authorization,
      ).toBe('Bearer pi-token')

      // Reconnect elsewhere: the pi token must not follow.
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))
      await transport.connect('other.local:3100')
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
      await transport.factoryReset()
      const headers = mockFetch.mock.calls[3][1].headers as Record<string, string>
      expect(headers.Authorization).toBeUndefined()
    })

    it('uses the meta-tag token only when connecting to the origin that served the page', async () => {
      seedToken('http://pi:3100', 'stored-token')
      const meta = document.createElement('meta')
      meta.name = 'heartwood-api-token'
      meta.content = 'meta-token'
      document.head.appendChild(meta)
      try {
        // Cross-origin: the meta token belongs to the serving origin and must
        // not leak — not even after the target identifies as a bridge.
        mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))
        const cross = new HttpTransport()
        await cross.connect('pi:3100')
        let headers = mockFetch.mock.calls[0][1].headers as Record<string, string>
        expect(headers.Authorization).toBeUndefined()

        // Same-origin: the token came from this origin, so it is attached.
        mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))
        const same = new HttpTransport()
        await same.connect(window.location.origin)
        headers = mockFetch.mock.calls[1][1].headers as Record<string, string>
        expect(headers.Authorization).toBe('Bearer meta-token')
      } finally {
        meta.remove()
      }
    })

    it('treats the literal placeholder meta content as no token', async () => {
      const meta = document.createElement('meta')
      meta.name = 'heartwood-api-token'
      meta.content = '__HEARTWOOD_API_TOKEN__'
      document.head.appendChild(meta)
      try {
        mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))

        const transport = new HttpTransport()
        await transport.connect('pi:3100')

        expect(mockFetch).toHaveBeenCalledWith(
          'http://pi:3100/api/info',
          expect.objectContaining({ headers: {} }),
        )
      } finally {
        meta.remove()
      }
    })

    it('migrates a legacy single token onto the saved bridge address origin', () => {
      localStorage.setItem('heartwood-api-token', 'legacy-token')
      localStorage.setItem('sapwood-bridge-address', '192.168.1.9:3100')

      new HttpTransport()

      expect(localStorage.getItem('heartwood-api-token')).toBeNull()
      expect(storedTokens()).toEqual({ 'http://192.168.1.9:3100': 'legacy-token' })
    })

    it('setToken persists under the current origin and authenticates later requests', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))
      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      transport.setToken('  new-token  ')
      expect(storedTokens()).toEqual({ 'http://pi:3100': 'new-token' })

      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
      await transport.factoryReset()

      const headers = mockFetch.mock.calls[1][1].headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer new-token')
    })

    it('clearToken drops only the stored token for the current origin', async () => {
      seedToken('http://pi:3100', 'stored-token')
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))
      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      transport.clearToken()
      expect(storedTokens()).toEqual({})

      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }))
      await transport.factoryReset()
      const headers = mockFetch.mock.calls[1][1].headers as Record<string, string>
      expect(headers.Authorization).toBeUndefined()
    })

    it('emits auth-required with rejected=true and clears a stale stored token on 401', async () => {
      seedToken('http://pi:3100', 'stale-token')
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))
      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      const events: { kind: string; rejected?: boolean }[] = []
      transport.on(e => events.push(e))
      mockFetch.mockResolvedValueOnce(new Response('unauthorised', { status: 401 }))
      await transport.factoryReset()

      expect(events).toContainEqual({ kind: 'auth-required', rejected: true })
      expect(storedTokens()).toEqual({})
    })

    it('reports rejected=false when a 401 arrives with no token at all', async () => {
      mockFetch
        .mockResolvedValueOnce(new Response('unauthorised', { status: 401 })) // /api/info
        .mockResolvedValueOnce(new Response('unauthorised', { status: 401 })) // /api/bridge/info

      const transport = new HttpTransport()
      const events: { kind: string; rejected?: boolean }[] = []
      transport.on(e => events.push(e))

      await expect(transport.connect('pi:3100')).rejects.toThrow('HTTP 401')
      expect(events).toContainEqual({ kind: 'auth-required', rejected: false })
      // Emitted once despite both probes failing.
      expect(events.filter(e => e.kind === 'auth-required')).toHaveLength(1)
    })

    it('does not clear an unsent stored token when an unauthenticated probe gets a 401', async () => {
      // A front-end proxy 401s even /api/info: the stored token was never sent,
      // so it must survive for the retry after the operator confirms it.
      seedToken('http://pi:3100', 'stored-token')
      mockFetch
        .mockResolvedValueOnce(new Response('unauthorised', { status: 401 }))
        .mockResolvedValueOnce(new Response('unauthorised', { status: 401 }))

      const transport = new HttpTransport()
      const events: { kind: string; rejected?: boolean }[] = []
      transport.on(e => events.push(e))

      await expect(transport.connect('pi:3100')).rejects.toThrow('HTTP 401')
      expect(events).toContainEqual({ kind: 'auth-required', rejected: false })
      expect(storedTokens()).toEqual({ 'http://pi:3100': 'stored-token' })
    })

    it('re-prompts with rejected=true after a newly entered token also fails', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))
      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      transport.setToken('wrong-token')
      mockFetch.mockResolvedValueOnce(new Response('unauthorised', { status: 401 }))

      const events: { kind: string; rejected?: boolean }[] = []
      transport.on(e => events.push(e))
      await transport.factoryReset()

      expect(events).toContainEqual({ kind: 'auth-required', rejected: true })
      expect(storedTokens()).toEqual({})
    })

    it('appends the origin token to the log WebSocket once the origin is trusted', async () => {
      const wsUrls: string[] = []
      vi.stubGlobal('WebSocket', class {
        onmessage: unknown = null
        onerror: unknown = null
        onclose: unknown = null
        constructor(url: string) { wsUrls.push(url) }
        close() { /* */ }
      })
      seedToken('http://pi:3100', 'stored-token')
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))

      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      expect(wsUrls).toEqual(['ws://pi:3100/api/logs?token=stored-token'])
    })

    it('opens the log WebSocket without a token when the origin has none', async () => {
      const wsUrls: string[] = []
      vi.stubGlobal('WebSocket', class {
        onmessage: unknown = null
        onerror: unknown = null
        onclose: unknown = null
        constructor(url: string) { wsUrls.push(url) }
        close() { /* */ }
      })
      mockFetch.mockResolvedValueOnce(jsonResponse({ tier: 'main' }))

      const transport = new HttpTransport()
      await transport.connect('pi:3100')

      expect(wsUrls).toEqual(['ws://pi:3100/api/logs'])
    })
  })

  describe('savedAddress', () => {
    it('returns null when nothing saved', () => {
      expect(HttpTransport.savedAddress()).toBeNull()
    })

    it('returns saved address after connect', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({}))
      const transport = new HttpTransport()
      await transport.connect('pi:3100')
      expect(HttpTransport.savedAddress()).toBe('pi:3100')
    })
  })
})
