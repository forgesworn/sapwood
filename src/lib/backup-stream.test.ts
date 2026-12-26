// The streamed-backup codec against the bytes heartwood-esp32's own codec wrote
// (test/fixtures/backup-stream.json, copied from that repo's
// common/tests/fixtures/backup-stream.json at 6af85ff; dummy keys only), and the
// export and import walks against a scripted board.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { FrameType, buildFrame, parseFrame } from './frame.js'
import {
  BackupError, exportBackup, importBackup, parseBackupPayload,
  type BackupPayload, type BackupTransport,
} from './backup.js'
import {
  assembleExport, boardStreams, chunkRanges, decodeExportBegin, decodeExportChunk, decodeImportAck,
  encodeChunkRequest, encodeImportBegin, encodeImportChunk, importStream, splitRecords,
  END_OF_STREAM, IMPORT_BUDGET,
} from './backup-stream.js'

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../test/fixtures')
const fixture = JSON.parse(readFileSync(path.join(fixturesDir, 'backup-stream.json'), 'utf8')) as {
  export: { begin: string; chunks: string[]; manifest: { records: number; bytes: number; sha256: string }; payload_json: string }
  import: { ack: string; begin: string; chunks: Array<{ from: number; payload: string }>; manifest: { records: number; bytes: number; sha256: string }; stream: string }
}
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)))
const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const payload = JSON.parse(fixture.export.payload_json) as BackupPayload
const manifestOf = (m: { records: number; bytes: number; sha256: string }) => ({ records: m.records, bytes: m.bytes, sha256: hex(m.sha256) })
const enc = new TextEncoder()
const noWait = async () => {}

function walkExport() {
  const begin = decodeExportBegin(hex(fixture.export.begin))!
  const parts: Uint8Array[] = []
  let from = 0
  for (const c of fixture.export.chunks) {
    const chunk = decodeExportChunk(hex(c))!
    expect(chunk.from).toBe(from)
    parts.push(chunk.records)
    from = chunk.next
  }
  expect(from).toBe(END_OF_STREAM)
  const stream = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { stream.set(p, at); at += p.length }
  return { begin, stream }
}

describe('parity with the firmware codec', () => {
  it('rebuilds the v1 payload from the firmware export stream', () => {
    const { begin, stream } = walkExport()
    expect(begin.manifest).toEqual(manifestOf(fixture.export.manifest))
    expect(fixture.export.chunks.length).toBeGreaterThan(2)
    expect(assembleExport(stream, begin.manifest)).toEqual(payload)
  })

  it('refuses a changed, short or reordered stream before parsing it', () => {
    const { begin, stream } = walkExport()
    const flipped = stream.slice()
    flipped[flipped.length - 3]! ^= 1
    expect(() => assembleExport(flipped, begin.manifest)).toThrow(/manifest/)
    expect(() => assembleExport(stream.slice(0, stream.length - 1), begin.manifest)).toThrow()
    const r = splitRecords(stream).map(({ tag, body }) => {
      const out = new Uint8Array(3 + body.length)
      out[0] = tag; out[1] = body.length >> 8; out[2] = body.length & 0xff; out.set(body, 3)
      return out
    })
    const swapped = [r[0]!, r[2]!, r[1]!, ...r.slice(3)]
    const joined = new Uint8Array(stream.length)
    let at = 0
    for (const p of swapped) { joined.set(p, at); at += p.length }
    expect(() => assembleExport(joined, begin.manifest)).toThrow(/manifest/)
  })

  it('writes the import stream byte for byte as the firmware codec does', () => {
    const { stream, manifest } = importStream(payload)
    expect(toHex(stream)).toBe(fixture.import.stream)
    expect(manifest).toEqual(manifestOf(fixture.import.manifest))
    expect(toHex(encodeImportBegin(manifest))).toBe(fixture.import.begin)
    const session = new Uint8Array(8).fill(7)
    const sent = chunkRanges(stream, IMPORT_BUDGET).map(({ from, start, end }) => ({
      from, payload: toHex(encodeImportChunk(session, from, stream.subarray(start, end))),
    }))
    expect(sent).toEqual(fixture.import.chunks)
    expect(decodeImportAck(hex(fixture.import.ack))).toEqual({ session, next: 2, budget: IMPORT_BUDGET })
  })

  it('holds whole records in each chunk', () => {
    const { stream } = importStream(payload)
    for (const budget of [1, 200, 600, IMPORT_BUDGET]) {
      const chunks = chunkRanges(stream, budget)
      expect(chunks[0]!.start).toBe(0)
      expect(chunks.at(-1)!.end).toBe(stream.length)
      for (const { start, end } of chunks) {
        expect(splitRecords(stream.subarray(start, end)).length === 1 || end - start <= budget).toBe(true)
      }
    }
  })

  it('reads frames and capabilities', () => {
    expect([...encodeChunkRequest(new Uint8Array(8).fill(9), 0x0102).subarray(8)]).toEqual([1, 2])
    expect(decodeExportBegin(new Uint8Array(48))).toBeNull()
    expect(boardStreams('{"capabilities":["backup_stream_v1"]}')).toBe(true)
    expect(boardStreams('{"version":"0.18.0-beta.43"}')).toBe(false)
    expect(boardStreams('not json')).toBe(false)
  })
})

// --- a scripted board -------------------------------------------------------

type Reply = { type: number; payload: Uint8Array }
const nack = (reason: string): Reply => ({ type: FrameType.NACK, payload: enc.encode(reason) })
const info = (streams: boolean, slots = 32): Reply => ({
  type: FrameType.FIRMWARE_INFO_RESPONSE,
  payload: enc.encode(JSON.stringify({ version: '0.18.0', board: 't', max_client_slots: slots, ...(streams ? { capabilities: ['backup_stream_v1'] } : {}) })),
})

function board(streams: boolean, handler: (type: number, payload: Uint8Array, n: number) => Reply) {
  const seen: Array<{ type: number; payload: Uint8Array; raw: Uint8Array }> = []
  const t: BackupTransport = {
    async sendAndReceive(frame, expected) {
      const f = parseFrame(frame)
      if (f.type === FrameType.FIRMWARE_INFO) return info(streams)
      seen.push({ type: f.type, payload: f.payload, raw: frame })
      const reply = handler(f.type, f.payload, seen.length - 1)
      expect([...expected, FrameType.NACK]).toContain(reply.type)
      return reply
    },
  }
  return { t, seen }
}

const fixtureBegin = (): Reply => ({ type: FrameType.BACKUP_STREAM_BEGIN, payload: hex(fixture.export.begin) })
const chunkFor = (from: number): Reply | null => {
  const c = fixture.export.chunks.map((h) => hex(h)).find((b) => (b[8]! << 8 | b[9]!) === from)
  return c ? { type: FrameType.BACKUP_CHUNK, payload: c } : null
}
const ack: Reply = { type: FrameType.ACK, payload: new Uint8Array(0) }

/** A board that serves the fixture; `tweak` may replace any reply. */
function exportBoard(tweak?: (type: number, payload: Uint8Array, n: number, base: Reply) => Reply | undefined) {
  return board(true, (type, p, n) => {
    let base: Reply
    if (type === FrameType.BACKUP_EXPORT_REQUEST) base = fixtureBegin()
    else {
      const from = (p[8]! << 8) | p[9]!
      base = from === END_OF_STREAM ? ack : chunkFor(from) ?? nack('bad backup cursor')
    }
    return tweak?.(type, p, n, base) ?? base
  })
}

const expected = parseBackupPayload(enc.encode(fixture.export.payload_json))

describe('streamed export', () => {
  it('walks every chunk, closes the session and rebuilds the v1 payload', async () => {
    const b = exportBoard()
    const got = await exportBackup(b.t, { sleep: noWait })
    expect(got).toEqual(expected)
    expect(b.seen[0]!.type).toBe(FrameType.BACKUP_EXPORT_REQUEST)
    expect([...b.seen[0]!.payload]).toEqual([1])
    const froms = b.seen.slice(1).map((s) => (s.payload[8]! << 8) | s.payload[9]!)
    expect(froms.at(-1)).toBe(END_OF_STREAM)
    expect(froms.length).toBe(fixture.export.chunks.length + 1)
    expect(froms[0]).toBe(0)
  })

  it('takes a one-frame 0x51 answer to the stream request as the whole backup', async () => {
    const b = board(true, () => ({ type: FrameType.BACKUP_EXPORT_RESPONSE, payload: enc.encode(fixture.export.payload_json) }))
    expect(await exportBackup(b.t, { sleep: noWait })).toEqual(expected)
    expect(b.seen).toHaveLength(1)
  })

  it('asks for the same chunk again after low memory, then goes on', async () => {
    let refused = 0
    const b = exportBoard((type, p, _n, base) => {
      if (type === FrameType.BACKUP_CHUNK_REQUEST && ((p[8]! << 8) | p[9]!) === 0 && refused < 2) { refused++; return nack('low memory') }
      return base
    })
    expect(await exportBackup(b.t, { sleep: noWait })).toEqual(expected)
    expect(b.seen.filter((s) => s.type === FrameType.BACKUP_CHUNK_REQUEST && s.payload[9] === 0 && s.payload[8] === 0)).toHaveLength(3)
  })

  it('gives up after repeated low memory', async () => {
    const b = exportBoard((type, _p, _n, base) => type === FrameType.BACKUP_CHUNK_REQUEST ? nack('low memory') : base)
    await expect(exportBackup(b.t, { sleep: noWait })).rejects.toThrow(/short of memory/)
    expect(b.seen.length).toBeLessThanOrEqual(1 + 4)
  })

  it('starts the export again after "backup changed", a bounded number of times', async () => {
    let changed = true
    const once = exportBoard((type, _p, _n, base) => {
      if (type === FrameType.BACKUP_CHUNK_REQUEST && changed) { changed = false; return nack('backup changed; export again') }
      return base
    })
    expect(await exportBackup(once.t, { sleep: noWait })).toEqual(expected)
    expect(once.seen.filter((s) => s.type === FrameType.BACKUP_EXPORT_REQUEST)).toHaveLength(2)

    const always = exportBoard((type, _p, _n, base) => type === FrameType.BACKUP_CHUNK_REQUEST ? nack('backup changed; export again') : base)
    await expect(exportBackup(always.t, { sleep: noWait })).rejects.toThrow(/kept changing/)
    expect(always.seen.filter((s) => s.type === FrameType.BACKUP_EXPORT_REQUEST)).toHaveLength(3)
  })

  it('refuses a chunk for another session', async () => {
    const b = exportBoard((type, _p, _n, base) => {
      if (type !== FrameType.BACKUP_CHUNK_REQUEST || base.type !== FrameType.BACKUP_CHUNK) return base
      const p = base.payload.slice(); p[0]! ^= 0xff
      return { type: base.type, payload: p }
    })
    await expect(exportBackup(b.t, { sleep: noWait })).rejects.toThrow(/out of turn/)
  })

  it('refuses a chunk that answers a different cursor', async () => {
    const b = exportBoard((type, _p, _n, base) => {
      if (type !== FrameType.BACKUP_CHUNK_REQUEST || base.type !== FrameType.BACKUP_CHUNK) return base
      const p = base.payload.slice(); p[9]! ^= 1
      return { type: base.type, payload: p }
    })
    await expect(exportBackup(b.t, { sleep: noWait })).rejects.toThrow(/out of turn/)
  })

  it('refuses a cursor that does not move forward', async () => {
    const b = exportBoard((type, _p, _n, base) => {
      if (type !== FrameType.BACKUP_CHUNK_REQUEST || base.type !== FrameType.BACKUP_CHUNK) return base
      const p = base.payload.slice(); p[10] = 0; p[11] = 0
      return { type: base.type, payload: p }
    })
    await expect(exportBackup(b.t, { sleep: noWait })).rejects.toThrow(/out of order/)
  })

  it('refuses a stream whose SHA-256 differs from the one declared', async () => {
    const b = exportBoard((type, _p, _n, base) => {
      if (type !== FrameType.BACKUP_EXPORT_REQUEST) return base
      const p = base.payload.slice(); p[20]! ^= 1
      return { type: base.type, payload: p }
    })
    await expect(exportBackup(b.t, { sleep: noWait })).rejects.toThrow(/did not arrive whole/)
  })

  it('refuses more bytes than the board declared', async () => {
    const b = exportBoard((type, _p, _n, base) => {
      if (type !== FrameType.BACKUP_EXPORT_REQUEST) return base
      const p = base.payload.slice(); p[11] = 0; p[12] = 0; p[13] = 0; p[14] = 100 // bytes: 100
      return { type: base.type, payload: p }
    })
    await expect(exportBackup(b.t, { sleep: noWait })).rejects.toThrow(/more backup data|cannot be right/)
  })

  it('refuses an endless stream and a stream that ends early', async () => {
    const early = exportBoard((type, _p, _n, base) => {
      if (type !== FrameType.BACKUP_CHUNK_REQUEST || base.type !== FrameType.BACKUP_CHUNK) return base
      const p = base.payload.slice(); p[10] = 0xff; p[11] = 0xff
      return { type: base.type, payload: p }
    })
    await expect(exportBackup(early.t, { sleep: noWait })).rejects.toBeInstanceOf(BackupError)
  })

  it('words each new NACK reason', async () => {
    const cases: Array<[string, RegExp]> = [
      ['backup session unknown', /waited or took too long/],
      ['bad backup cursor', /lost their place/],
      ['export failed on the board', /could not finish reading/],
      ['backup pairing too large: identity 1 slot 4', /identity 1 slot 4/],
      ['backup identity too large: identity 2', /identity 2/],
      ['backup too large', /too big to send in one go/],
    ]
    for (const [reason, re] of cases) {
      const b = exportBoard((type) => type === FrameType.BACKUP_EXPORT_REQUEST ? nack(reason) : undefined)
      await expect(exportBackup(b.t, { sleep: noWait })).rejects.toThrow(re)
    }
  })
})

// --- import ------------------------------------------------------------------

const SESSION = new Uint8Array(8).fill(5)
const ackReply = (next: number, budget = IMPORT_BUDGET): Reply => {
  const p = new Uint8Array(12); p.set(SESSION); p[8] = next >> 8; p[9] = next & 0xff; p[10] = budget >> 8; p[11] = budget & 0xff
  return { type: FrameType.BACKUP_IMPORT_ACK, payload: p }
}
const done = (...bytes: number[]): Reply => ({ type: FrameType.BACKUP_IMPORT_RESPONSE, payload: new Uint8Array(bytes) })
const MASTERS = payload.masters.map((m) => ({ pubkeyHex: m.pubkey, label: m.label }))

/** A board that stages what it is sent and checks it as the real one does. */
function importBoard(opts: {
  budget?: number
  tweak?: (type: number, payload: Uint8Array, n: number, base: Reply | null) => Reply | undefined
} = {}) {
  let next = 0
  let got: number[] = []
  let manifestBytes = 0
  return board(true, (type, p, n) => {
    let base: Reply | null = null
    if (type === FrameType.BACKUP_IMPORT_BEGIN) { next = 0; got = []; manifestBytes = (p[3]! << 24 | p[4]! << 16 | p[5]! << 8 | p[6]!) >>> 0; base = ackReply(0, opts.budget) }
    else if (type === FrameType.BACKUP_IMPORT_CHUNK) {
      const from = (p[8]! << 8) | p[9]!
      const body = p.subarray(10)
      if (from === next) { got.push(...body); next += splitRecords(body).length }
      base = ackReply(next, opts.budget)
    } else if (type === FrameType.BACKUP_IMPORT_COMMIT) {
      base = got.length === manifestBytes ? done(1) : done(0, 10)
    }
    return opts.tweak?.(type, p, n, base) ?? base!
  })
}

describe('streamed import', () => {
  const filtered = () => ({ ...payload })

  it('sends BEGIN, whole-record chunks within the budget, then COMMIT', async () => {
    const b = importBoard({ budget: 600 })
    const result = await importBackup(b.t, filtered(), MASTERS, { sleep: noWait })
    expect(result.restored).toBeGreaterThan(0)
    expect(b.seen[0]!.type).toBe(FrameType.BACKUP_IMPORT_BEGIN)
    const chunks = b.seen.filter((s) => s.type === FrameType.BACKUP_IMPORT_CHUNK)
    expect(chunks.length).toBeGreaterThan(2)
    for (const c of chunks) expect(c.payload.length - 10 <= 600 || splitRecords(c.payload.subarray(10)).length === 1).toBe(true)
    expect(b.seen.at(-1)!.type).toBe(FrameType.BACKUP_IMPORT_COMMIT)
    expect(b.seen.some((s) => s.type === FrameType.BACKUP_IMPORT_REQUEST)).toBe(false)
  })

  it('declares the manifest of the stream it then sends', async () => {
    const b = importBoard()
    await importBackup(b.t, filtered(), MASTERS, { sleep: noWait })
    const { manifest } = importStream({ ...payload, note_inventory: undefined, note_inventory_unreadable: undefined })
    expect(toHex(b.seen[0]!.payload)).toBe(toHex(encodeImportBegin(manifest)))
  })

  it('resumes from the board\'s next after a lost acknowledgement', async () => {
    let dropped = false
    const b = importBoard({
      budget: 600,
      tweak: (type, _p, _n, base) => {
        if (type === FrameType.BACKUP_IMPORT_CHUNK && !dropped) { dropped = true; return ackReply(0, 600) }
        return base ?? undefined
      },
    })
    await importBackup(b.t, filtered(), MASTERS, { sleep: noWait })
    const froms = b.seen.filter((s) => s.type === FrameType.BACKUP_IMPORT_CHUNK).map((s) => (s.payload[8]! << 8) | s.payload[9]!)
    expect(froms[0]).toBe(0)
    expect(froms[1]).toBe(0) // sent again from the board's next
  })

  it('stops a board that never moves forward', async () => {
    const b = importBoard({ budget: 600, tweak: (type, _p, _n, base) => type === FrameType.BACKUP_IMPORT_CHUNK ? ackReply(0, 600) : base ?? undefined })
    await expect(importBackup(b.t, filtered(), MASTERS, { sleep: noWait })).rejects.toThrow(/not getting anywhere/)
  })

  it('sends COMMIT again after "approval on screen", every 2 s for 90 s at most', async () => {
    let refused = 2
    const b = importBoard({
      tweak: (type, _p, _n, base) => {
        if (type === FrameType.BACKUP_IMPORT_COMMIT && refused-- > 0) return nack('approval on screen')
        return base ?? undefined
      },
    })
    await importBackup(b.t, filtered(), MASTERS, { sleep: noWait })
    expect(b.seen.filter((s) => s.type === FrameType.BACKUP_IMPORT_COMMIT)).toHaveLength(3)

    const stuck = importBoard({ tweak: (type, _p, _n, base) => type === FrameType.BACKUP_IMPORT_COMMIT ? nack('approval on screen') : base ?? undefined })
    const waits: number[] = []
    await expect(importBackup(stuck.t, filtered(), MASTERS, { sleep: async (ms) => { waits.push(ms) } })).rejects.toThrow(/another approval/)
    expect(stuck.seen.filter((s) => s.type === FrameType.BACKUP_IMPORT_COMMIT)).toHaveLength(46)
    expect(waits).toHaveLength(45)
    expect(waits.every((ms) => ms === 2_000)).toBe(true)
    expect(waits.reduce((a, b) => a + b, 0)).toBe(90_000)
  })

  it('begins again when the board has lost the session, a bounded number of times', async () => {
    let lost = true
    const b = importBoard({
      tweak: (type, _p, _n, base) => {
        if (type === FrameType.BACKUP_IMPORT_COMMIT && lost) { lost = false; return nack('backup session unknown') }
        return base ?? undefined
      },
    })
    await importBackup(b.t, filtered(), MASTERS, { sleep: noWait })
    expect(b.seen.filter((s) => s.type === FrameType.BACKUP_IMPORT_BEGIN)).toHaveLength(2)

    const gone = importBoard({ tweak: (type, _p, _n, base) => type === FrameType.BACKUP_IMPORT_COMMIT ? nack('backup session unknown') : base ?? undefined })
    await expect(importBackup(gone.t, filtered(), MASTERS, { sleep: noWait })).rejects.toThrow(/waited or took too long/)
    expect(gone.seen.filter((s) => s.type === FrameType.BACKUP_IMPORT_BEGIN)).toHaveLength(3)
  })

  it('says why the board refused, for every code, at BEGIN, a chunk or COMMIT', async () => {
    const words: Record<number, RegExp> = {
      1: /could not read this backup/, 2: /no app pairings/, 3: /can store \(32\)\./, 4: /safety checks/, 5: /twice/,
      6: /None of the backup/, 7: /declined on the signer/, 8: /could not save the pairings[^]*Nothing was changed/,
      9: /could not confirm/, 10: /did not reach the signer whole/, 11: /short of memory/,
    }
    for (const [code, re] of Object.entries(words)) {
      for (const at of [FrameType.BACKUP_IMPORT_BEGIN, FrameType.BACKUP_IMPORT_CHUNK, FrameType.BACKUP_IMPORT_COMMIT]) {
        const b = importBoard({ tweak: (type, _p, _n, base) => type === at ? done(0, Number(code)) : base ?? undefined })
        await expect(importBackup(b.t, filtered(), MASTERS, { sleep: noWait })).rejects.toThrow(re)
      }
    }
  })

  it('words the NACKs', async () => {
    const b = importBoard({ tweak: (type, _p, _n, base) => type === FrameType.BACKUP_IMPORT_BEGIN ? nack('bridge auth required') : base ?? undefined })
    await expect(importBackup(b.t, filtered(), MASTERS, { sleep: noWait })).rejects.toThrow(/not paired/)
  })

  it('words code 2 for a file whose only pairing data is a bridge secret', async () => {
    const b = importBoard({ tweak: (type, _p, _n, base) => type === FrameType.BACKUP_IMPORT_COMMIT ? done(0, 2) : base ?? undefined })
    const err = await importBackup(b.t, filtered(), MASTERS, { sleep: noWait }).catch((e: Error) => e)
    expect((err as Error).message).toBe('This backup holds no app pairings to restore.')
  })

  it('refuses a record too big for the board before sending anything', async () => {
    const big = { ...payload, masters: [{ ...payload.masters[0]!, connection_slots: [{ ...payload.masters[0]!.connection_slots[0]!, label: 'x'.repeat(33_000) }] }] }
    const b = importBoard()
    await expect(importBackup(b.t, big, [{ pubkeyHex: big.masters[0]!.pubkey, label: 'a' }], { sleep: noWait })).rejects.toThrow(/too long/)
    expect(b.seen).toHaveLength(0)
  })

  it('sends no 0x52 to a board that streams', async () => {
    const b = importBoard()
    await importBackup(b.t, filtered(), MASTERS, { sleep: noWait })
    expect(b.seen.every((s) => s.type !== FrameType.BACKUP_IMPORT_REQUEST)).toBe(true)
  })
})

// --- boards without the capability ------------------------------------------

describe('a board without backup_stream_v1', () => {
  it('exports with the empty 0x50 exactly as before', async () => {
    const b = board(false, () => ({ type: FrameType.BACKUP_EXPORT_RESPONSE, payload: enc.encode(fixture.export.payload_json) }))
    expect(await exportBackup(b.t)).toEqual(expected)
    expect(b.seen).toHaveLength(1)
    // 0x50, no payload: the frame an older Sapwood sent.
    expect(toHex(b.seen[0]!.raw)).toBe(toHex(buildFrame(0x50)))
    expect(b.seen[0]!.payload).toHaveLength(0)
  })

  it('imports with one 0x52 holding the v1 JSON, with no stream frames', async () => {
    const b = board(false, () => done(1))
    await importBackup(b.t, payload, MASTERS)
    expect(b.seen).toHaveLength(1)
    expect(b.seen[0]!.type).toBe(FrameType.BACKUP_IMPORT_REQUEST)
    const sent = JSON.parse(new TextDecoder().decode(b.seen[0]!.payload)) as BackupPayload
    expect(sent.masters.map((m) => m.pubkey)).toEqual(payload.masters.map((m) => m.pubkey))
    expect(sent.note_inventory).toBeUndefined()
  })

  it('tells the owner to update the firmware, and sends nothing, when the backup will not fit one frame', async () => {
    const slot = payload.masters[0]!.connection_slots[0]!
    const many = { ...payload, masters: [{ ...payload.masters[0]!, connection_slots: Array.from({ length: 120 }, (_, i) => ({ ...slot, slot_index: i, label: 'y'.repeat(400) })) }] }
    const b = board(false, () => done(1))
    await expect(importBackup(b.t, many, [{ pubkeyHex: many.masters[0]!.pubkey, label: 'a' }])).rejects.toThrow(/Update the signer.s firmware/)
    expect(b.seen).toHaveLength(0)
  })

  it('points a "backup too large" NACK at a firmware update', async () => {
    const b = board(false, () => nack('backup too large for one frame'))
    await expect(exportBackup(b.t)).rejects.toThrow(/Update the signer.s firmware/)
  })

  it('suggests no update to a board whose updates are paused', async () => {
    const slot = payload.masters[0]!.connection_slots[0]!
    const many = { ...payload, masters: [{ ...payload.masters[0]!, connection_slots: Array.from({ length: 120 }, (_, i) => ({ ...slot, slot_index: i, label: 'y'.repeat(400) })) }] }
    const says = async (run: (options: { updatesPaused?: boolean }) => Promise<unknown>) => {
      const refused = (options: { updatesPaused?: boolean }) => run(options).then(() => '', (e: unknown) => (e as Error).message)
      expect(await refused({})).toMatch(/Update (its|the signer.s) firmware/)
      return refused({ updatesPaused: true })
    }
    const paused = /ewer firmware .*, but updates for this board are paused\./
    expect(await says((o) => importBackup(board(false, () => done(1)).t, many, MASTERS, o))).toMatch(paused)
    expect(await says((o) => importBackup(board(false, () => ({ type: FrameType.BACKUP_IMPORT_RESPONSE, payload: Uint8Array.of(0, 1) })).t, payload, MASTERS, o))).toMatch(paused)
    // Making the backup smaller works on any firmware.
    expect(await says((o) => exportBackup(board(false, () => nack('backup too large for one frame')).t, o)))
      .toBe('The signer\u2019s backup is too big to send in one go over USB. Remove app pairings or identities it no longer needs, then try again.')
  })

  it('treats a NACK to FIRMWARE_INFO as no capability, and a dead read as an error', async () => {
    const nacking: BackupTransport = { async sendAndReceive(f) { return parseFrame(f).type === FrameType.FIRMWARE_INFO ? nack('') : { type: FrameType.BACKUP_EXPORT_RESPONSE, payload: enc.encode(fixture.export.payload_json) } } }
    expect(await exportBackup(nacking)).toEqual(expected)
    const dead: BackupTransport = { async sendAndReceive() { throw new Error('timed out') } }
    await expect(exportBackup(dead)).rejects.toThrow(/did not say which backup method/)
  })
})
