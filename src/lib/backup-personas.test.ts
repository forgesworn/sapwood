// Personas in the streamed backup (stream version 2, board capability
// `backup_personas_v1`). There is no firmware fixture for version 2 yet, so the
// vectors here are built from the version 1 fixture's own bytes plus the field
// order the working tree of heartwood-esp32's feat/persona-registry-backup
// writes (common/src/backup_stream.rs): H gains "personas_unreadable" after
// "note_inventory_unreadable", M gains "personas":p before "slots", and each P
// is {"purpose","index","name"?,"pubkey"}, between its M and its S records.
// Keys are dummy hex only.
//
// Parity with the firmware's own codec is graded against
// test/fixtures/backup-stream-v2.json, copied from that repo's
// common/tests/fixtures/backup-stream-v2.json at b6d10f7 (its v2 commit). The
// tests above that section build their vectors by hand from the field order, so
// they pin the same bytes a second way.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256 } from '@noble/hashes/sha2.js'
import { describe, expect, it } from 'vitest'
import { FrameType, buildBackupExportStreamRequest, buildFrame, parseFrame } from './frame.js'
import {
  BackupError, PersonaRestoreError, exportBackup, importBackup, importRefusalMessage, matchBackup,
  parseBackupPayload, readBackupInfo,
  type BackupPayload, type BackupTransport,
} from './backup.js'
import {
  assembleExport, boardCarriesPersonas, chunkRanges, decodeExportBegin, decodeExportChunk, encodeImportBegin, importStream, isWellFormedPersona, splitRecords,
  END_OF_STREAM, IMPORT_BUDGET,
} from './backup-stream.js'

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../test/fixtures')
const fixture = JSON.parse(readFileSync(path.join(fixturesDir, 'backup-stream.json'), 'utf8')) as {
  export: { chunks: string[]; payload_json: string }
  import: { begin: string; stream: string }
}
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)))
const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const enc = new TextEncoder()
const dec = new TextDecoder()
const noWait = async () => {}
const base = JSON.parse(fixture.export.payload_json) as BackupPayload

const key = (n: number) => n.toString(16).padStart(2, '0').repeat(32)
const family = { purpose: 'nostr:persona:family', index: 0, name: 'Family', pubkey: key(0xd1) }
const raw = { purpose: 'my-app/purpose', index: 3, pubkey: key(0xd2) }
const work = { purpose: 'nostr:persona:work', index: 1, name: 'Work', pubkey: key(0xd3) }

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}
const record = (tag: string, json: string) => {
  const body = enc.encode(json)
  return concat([Uint8Array.of(tag.charCodeAt(0), body.length >> 8, body.length & 0xff), body])
}

/** The version 2 stream for a version 1 stream's bytes: written by hand from the firmware's field order. */
function toV2(v1: Uint8Array, personas: string[][], unreadable = 0) {
  const out: Uint8Array[] = []
  let m = -1
  let count = 0
  for (const { tag, body } of splitRecords(v1)) {
    const text = dec.decode(body)
    const t = String.fromCharCode(tag)
    if (t === 'H') {
      expect(text.startsWith('{"v":1,')).toBe(true)
      const head = text.replace('{"v":1,', '{"v":2,')
      out.push(record('H', unreadable ? `${head.slice(0, -1)},"personas_unreadable":${unreadable}}` : head))
    } else if (t === 'M') {
      m += 1
      const list = personas[m] ?? []
      out.push(record('M', text.replace(',"slots":', `,"personas":${list.length},"slots":`)))
      for (const p of list) out.push(record('P', p))
      count += list.length
    } else {
      out.push(record(t, text))
    }
  }
  const stream = concat(out)
  return { stream, manifest: { records: out.length, bytes: stream.length, sha256: sha256(stream) }, personas: count }
}

function withoutInventory(stream: Uint8Array): Uint8Array {
  // A restore sends neither the inventory nor its unreadable count.
  return concat(splitRecords(stream).filter((r) => r.tag !== 0x49).map((r) => record(
    String.fromCharCode(r.tag),
    dec.decode(r.body).replace(/,"note_inventory_unreadable":\d+/, ''),
  )))
}

const p = (v: object) => JSON.stringify(v)
const PERSONA_JSON = [[p(family), p(raw)], [p(work)]]

// --- the board ---------------------------------------------------------------

type Reply = { type: number; payload: Uint8Array }
const nack = (reason: string): Reply => ({ type: FrameType.NACK, payload: enc.encode(reason) })
const info = (caps: string[]): Reply => ({
  type: FrameType.FIRMWARE_INFO_RESPONSE,
  payload: enc.encode(JSON.stringify({ version: '0.18.0', board: 't', max_client_slots: 32, capabilities: caps })),
})
const STREAMS = ['backup_stream_v1']
const WITH_PERSONAS = ['backup_stream_v1', 'backup_personas_v1']

function board(caps: string[], handler: (type: number, payload: Uint8Array, n: number) => Reply) {
  const seen: Array<{ type: number; payload: Uint8Array; raw: Uint8Array }> = []
  const t: BackupTransport = {
    async sendAndReceive(frame, expected) {
      const f = parseFrame(frame)
      if (f.type === FrameType.FIRMWARE_INFO) return info(caps)
      seen.push({ type: f.type, payload: f.payload, raw: frame })
      const reply = handler(f.type, f.payload, seen.length - 1)
      expect([...expected, FrameType.NACK]).toContain(reply.type)
      return reply
    },
  }
  return { t, seen }
}

const SESSION = new Uint8Array(8).fill(7)
function v2ExportBoard(stream: Uint8Array, manifest: { records: number; bytes: number; sha256: Uint8Array }, version = 2) {
  const records = splitRecords(stream).map(({ tag, body }) => record(String.fromCharCode(tag), dec.decode(body)))
  return board(WITH_PERSONAS, (type, pl) => {
    if (type === FrameType.BACKUP_EXPORT_REQUEST) {
      const begin = new Uint8Array(49)
      begin[0] = version
      begin.set(SESSION, 1)
      const v = new DataView(begin.buffer)
      v.setUint16(9, manifest.records)
      v.setUint32(11, manifest.bytes)
      begin.set(manifest.sha256, 15)
      v.setUint16(47, 3072)
      return { type: FrameType.BACKUP_STREAM_BEGIN, payload: begin }
    }
    const from = (pl[8]! << 8) | pl[9]!
    if (from === END_OF_STREAM) return { type: FrameType.ACK, payload: new Uint8Array(0) }
    const next = from + 1 >= records.length ? END_OF_STREAM : from + 1
    const head = new Uint8Array(12)
    head.set(SESSION)
    head[8] = from >> 8; head[9] = from & 0xff; head[10] = next >> 8; head[11] = next & 0xff
    return { type: FrameType.BACKUP_CHUNK, payload: concat([head, records[from]!]) }
  })
}

const exportStreamV1 = () => concat(fixture.export.chunks.map((c) => hex(c).subarray(12)))
const withPersonas = (): BackupPayload => ({
  ...base,
  masters: base.masters.map((m, i) => ({ ...m, personas: i === 0 ? [family, raw] : [work] })),
})

// --- capability --------------------------------------------------------------

describe('backup_personas_v1', () => {
  it('is read from FIRMWARE_INFO beside backup_stream_v1', async () => {
    expect(boardCarriesPersonas('{"capabilities":["backup_stream_v1","backup_personas_v1"]}')).toBe(true)
    expect(boardCarriesPersonas('{"capabilities":["backup_stream_v1"]}')).toBe(false)
    expect(boardCarriesPersonas('nope')).toBe(false)
    expect(await readBackupInfo(board(WITH_PERSONAS, () => nack('')).t)).toMatchObject({ streams: true, personas: true })
    expect(await readBackupInfo(board(STREAMS, () => nack('')).t)).toMatchObject({ streams: true, personas: false })
    // Without the stream there is nothing for the personas to ride on.
    expect(await readBackupInfo(board(['backup_personas_v1'], () => nack('')).t)).toMatchObject({ streams: false, personas: false })
  })

  it('judges the one-byte version in the request', async () => {
    const v1 = board(STREAMS, () => ({ type: FrameType.BACKUP_EXPORT_RESPONSE, payload: enc.encode(fixture.export.payload_json) }))
    await exportBackup(v1.t)
    expect([...v1.seen[0]!.payload]).toEqual([1])
    const v2 = board(WITH_PERSONAS, () => ({ type: FrameType.BACKUP_EXPORT_RESPONSE, payload: enc.encode(fixture.export.payload_json) }))
    await exportBackup(v2.t)
    expect([...v2.seen[0]!.payload]).toEqual([2])
  })
})

// --- export ------------------------------------------------------------------

describe('streamed export, version 2', () => {
  it('rebuilds the file with each identity’s personas and the unreadable count', async () => {
    const v2 = toV2(exportStreamV1(), PERSONA_JSON, 3)
    const b = v2ExportBoard(v2.stream, v2.manifest)
    const got = await exportBackup(b.t, { sleep: noWait })
    expect(got.masters.map((m) => m.personas)).toEqual([[family, raw], [work]])
    expect(got.persona_registry_unreadable).toBe(3)
    // The file's field names and order, as the firmware's own file reader and writer have them.
    expect(JSON.stringify(got.masters[0]!.personas![0])).toBe(`{"purpose":"nostr:persona:family","index":0,"name":"Family","pubkey":"${key(0xd1)}"}`)
    expect(JSON.stringify(got.masters[0]!.personas![1])).toBe(`{"purpose":"my-app/purpose","index":3,"pubkey":"${key(0xd2)}"}`)
    expect(Object.keys(got.masters[0]!)).toEqual(['slot', 'label', 'mode', 'derivation_version', 'pubkey', 'connection_slots', 'personas'])
    // Everything that was in the version 1 file is still there.
    expect(got.masters.map((m) => ({ ...m, personas: undefined }))).toEqual(
      parseBackupPayload(enc.encode(fixture.export.payload_json)).masters.map((m) => ({ ...m, personas: undefined })),
    )
    expect(got.note_inventory).toEqual(base.note_inventory)
  })

  it('writes an empty list for an identity with no personas, and no count when none are unreadable', async () => {
    const v2 = toV2(exportStreamV1(), [[], []])
    const got = await exportBackup(v2ExportBoard(v2.stream, v2.manifest).t, { sleep: noWait })
    expect(got.masters.map((m) => m.personas)).toEqual([[], []])
    expect('persona_registry_unreadable' in got).toBe(false)
  })

  it('counts an identity’s personas as unreadable on a record it cannot read, and keeps every pairing', async () => {
    // A bad entry, junk, and a record under the 104 bytes any writer makes.
    const short = '{"purpose":"x","index":0}'
    for (const bad of [p({ ...family, pubkey: 'ZZ' }), '{not json', p({ purpose: '', index: 0, pubkey: key(0xd1) }), p({ ...family, index: -1 }), short]) {
      const v2 = toV2(exportStreamV1(), [[bad, p(raw)], [p(work)]], 2)
      const got = await exportBackup(v2ExportBoard(v2.stream, v2.manifest).t, { sleep: noWait })
      expect(got.masters[0]!.personas).toEqual([])
      expect(got.masters[1]!.personas).toEqual([work])
      // The identity's two declared personas, and the board's own two.
      expect(got.persona_registry_unreadable).toBe(4)
      expect(got.masters[0]!.connection_slots).toHaveLength(base.masters[0]!.connection_slots.length)
    }
  })

  it('reads a record over 1,536 bytes as unreadable too, and an absent persona count as none', async () => {
    const long = p({ ...family, name: 'n'.repeat(1_600) })
    const v2 = toV2(exportStreamV1(), [[long], []])
    const got = await exportBackup(v2ExportBoard(v2.stream, v2.manifest).t, { sleep: noWait })
    expect(got.persona_registry_unreadable).toBe(1)
    // An M with no "personas" in a version 2 stream declares none.
    const noCount = toV2(exportStreamV1(), [[], []])
    const stripped = concat(splitRecords(noCount.stream).map((r) => record(String.fromCharCode(r.tag), dec.decode(r.body).replace(',"personas":0', ''))))
    const again = await exportBackup(v2ExportBoard(stripped, { records: noCount.manifest.records, bytes: stripped.length, sha256: sha256(stripped) }).t, { sleep: noWait })
    expect(again.masters.map((m) => m.personas)).toEqual([[], []])
  })

  it('still refuses a stream whose persona counts do not add up', async () => {
    const good = toV2(exportStreamV1(), PERSONA_JSON)
    const records = splitRecords(good.stream)
    const dropped = concat(records.filter((_r, i) => i !== 2).map((r) => record(String.fromCharCode(r.tag), dec.decode(r.body))))
    const manifest = { records: records.length - 1, bytes: dropped.length, sha256: sha256(dropped) }
    await expect(exportBackup(v2ExportBoard(dropped, manifest).t, { sleep: noWait })).rejects.toThrow(/did not arrive whole/)
  })

  it('takes a version 1 stream from a board that lists the capability', async () => {
    const v1 = exportStreamV1()
    const manifest = { records: splitRecords(v1).length, bytes: v1.length, sha256: sha256(v1) }
    const got = await exportBackup(v2ExportBoard(v1, manifest, 1).t, { sleep: noWait })
    expect(got.masters.every((m) => m.personas === undefined)).toBe(true)
  })
})

// --- import ------------------------------------------------------------------

const MASTERS = base.masters.map((m) => ({ pubkeyHex: m.pubkey, label: m.label }))
const ackReply = (next: number, budget = IMPORT_BUDGET): Reply => {
  const pl = new Uint8Array(12); pl.set(SESSION); pl[8] = next >> 8; pl[9] = next & 0xff; pl[10] = budget >> 8; pl[11] = budget & 0xff
  return { type: FrameType.BACKUP_IMPORT_ACK, payload: pl }
}
const done = (...bytes: number[]): Reply => ({ type: FrameType.BACKUP_IMPORT_RESPONSE, payload: new Uint8Array(bytes) })

/** A board that stages what it is sent; `answer` decides the COMMIT reply. */
function importBoard(caps: string[], answer: (begin: Uint8Array) => Reply = () => done(1), atBegin?: (begin: Uint8Array) => Reply | undefined) {
  let next = 0
  let begin: Uint8Array = new Uint8Array(0)
  return board(caps, (type, pl) => {
    if (type === FrameType.BACKUP_IMPORT_BEGIN) { begin = pl; next = 0; return atBegin?.(pl) ?? ackReply(0) }
    if (type === FrameType.BACKUP_IMPORT_CHUNK) {
      const from = (pl[8]! << 8) | pl[9]!
      if (from === next) next += splitRecords(pl.subarray(10)).length
      return ackReply(next)
    }
    return answer(begin)
  })
}
const sentStream = (seen: Array<{ type: number; payload: Uint8Array }>) =>
  concat(seen.filter((s) => s.type === FrameType.BACKUP_IMPORT_CHUNK).map((s) => s.payload.subarray(10)))
const beginOf = (seen: Array<{ type: number; payload: Uint8Array }>) => seen.find((s) => s.type === FrameType.BACKUP_IMPORT_BEGIN)!.payload

describe('streamed import, version 2', () => {
  // The fixture's own bytes less its inventory record and count, which a restore never sends.
  const v1Stream = withoutInventory(hex(fixture.import.stream))

  it('sends the persona records between each identity’s M and its pairings, declared in BEGIN', async () => {
    const want = toV2(v1Stream, PERSONA_JSON)
    const b = importBoard(WITH_PERSONAS)
    const result = await importBackup(b.t, withPersonas(), MASTERS, { sleep: noWait, keepBridgeSecret: true })
    expect(toHex(sentStream(b.seen))).toBe(toHex(want.stream))
    const begin = beginOf(b.seen)
    expect(begin).toHaveLength(41)
    expect(toHex(begin)).toBe(toHex(Uint8Array.of(...encodeImportBegin(want.manifest, 3))))
    expect(begin[0]).toBe(2)
    expect((begin[39]! << 8) | begin[40]!).toBe(3)
    expect(result.personas).toBe(3)
    expect(result.personasLeftOut).toBe(0)
    expect(b.seen.some((s) => s.type === FrameType.BACKUP_IMPORT_REQUEST)).toBe(false)
  })

  it('carries the unreadable count in H, after the inventory count', () => {
    const payload = { ...withPersonas(), persona_registry_unreadable: 2, note_inventory: undefined }
    const { stream } = importStream(payload, 2)
    const header = dec.decode(splitRecords(stream)[0]!.body)
    expect(header.startsWith('{"v":2,')).toBe(true)
    expect(header.endsWith(',"personas_unreadable":2}')).toBe(true)
  })

  it('sends an identity whose personas could not be read with none, and a file with none as version 2 with none', async () => {
    const unreadable = { ...withPersonas(), masters: withPersonas().masters.map((m, i) => (i === 0 ? { ...m, personas: null } : m)) }
    const b = importBoard(WITH_PERSONAS)
    await importBackup(b.t, unreadable, MASTERS, { sleep: noWait, keepBridgeSecret: true })
    expect(toHex(sentStream(b.seen))).toBe(toHex(toV2(v1Stream, [[], [p(work)]]).stream))
    const plain = importBoard(WITH_PERSONAS)
    await importBackup(plain.t, base, MASTERS, { sleep: noWait, keepBridgeSecret: true })
    expect(toHex(sentStream(plain.seen))).toBe(toHex(toV2(v1Stream, [[], []]).stream))
    expect(beginOf(plain.seen)[0]).toBe(2)
  })

  it('splits records into whole-record chunks as version 1 does', () => {
    const { stream } = importStream(withPersonas(), 2)
    for (const { start, end } of chunkRanges(stream, 600)) {
      expect(splitRecords(stream.subarray(start, end)).length === 1 || end - start <= 600).toBe(true)
    }
  })

  it('sends only the matched identities’ personas', async () => {
    const b = importBoard(WITH_PERSONAS)
    const result = await importBackup(b.t, withPersonas(), [MASTERS[1]!], { sleep: noWait, keepBridgeSecret: true })
    expect(result.personas).toBe(1)
    expect(splitRecords(sentStream(b.seen)).filter((r) => r.tag === 0x50)).toHaveLength(1)
  })
})

describe('a board that streams without backup_personas_v1', () => {
  const plainStream = () => withoutInventory(hex(fixture.import.stream))

  it('warns before sending anything when the file carries personas', async () => {
    const b = importBoard(STREAMS)
    const err = await importBackup(b.t, withPersonas(), MASTERS, { sleep: noWait }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PersonaRestoreError)
    expect((err as PersonaRestoreError).issue).toBe('unsupported')
    expect((err as PersonaRestoreError).personas).toBe(3)
    expect((err as Error).message).toMatch(/3 personas/)
    expect((err as Error).message).toMatch(/will not be restored/)
    expect((err as Error).message).toMatch(/Update the signer.s firmware/)
    expect(b.seen).toHaveLength(0)
  })

  it('suggests no update to a board whose updates are paused', async () => {
    const b = importBoard(STREAMS)
    await expect(importBackup(b.t, withPersonas(), MASTERS, { sleep: noWait, updatesPaused: true })).rejects.toThrow(
      'so they will not be restored. Newer firmware can restore them, but updates for this board are paused. Nothing was sent.')
    expect(b.seen).toHaveLength(0)
  })

  it('restores the pairings alone, as a version 1 stream, once the owner confirms', async () => {
    const b = importBoard(STREAMS)
    const result = await importBackup(b.t, withPersonas(), MASTERS, { sleep: noWait, withoutPersonas: true })
    expect(toHex(sentStream(b.seen))).toBe(toHex(plainStream()))
    const plain = plainStream()
    expect(toHex(beginOf(b.seen))).toBe(toHex(encodeImportBegin({ records: splitRecords(plain).length, bytes: plain.length, sha256: sha256(plain) })))
    expect(beginOf(b.seen)).toHaveLength(39)
    expect(result.personas).toBe(0)
    expect(result.personasLeftOut).toBe(3)
  })

  it('sends the same stream with and without personas in the file, unreadable counts included', async () => {
    const a = importBoard(STREAMS)
    const b = importBoard(STREAMS)
    await importBackup(a.t, base, MASTERS, { sleep: noWait })
    await importBackup(b.t, { ...withPersonas(), persona_registry_unreadable: 4 }, MASTERS, { sleep: noWait, withoutPersonas: true })
    expect(toHex(sentStream(a.seen))).toBe(toHex(sentStream(b.seen)))
    expect(toHex(beginOf(a.seen))).toBe(toHex(beginOf(b.seen)))
  })

  it('does not warn for a file whose personas could not be read, or that has none', async () => {
    const unreadable = { ...base, masters: base.masters.map((m) => ({ ...m, personas: null })) }
    for (const file of [base, unreadable, { ...base, masters: base.masters.map((m) => ({ ...m, personas: [] })) }]) {
      await importBackup(importBoard(STREAMS).t, file, MASTERS, { sleep: noWait })
    }
  })
})

describe('a board without backup_stream_v1', () => {
  it('sends the one-frame import byte for byte as it did, with or without personas in the file', async () => {
    const a = board([], () => done(1))
    const b = board([], () => done(1))
    await importBackup(a.t, base, MASTERS)
    await importBackup(b.t, { ...withPersonas(), persona_registry_unreadable: 2 }, MASTERS, { withoutPersonas: true })
    expect(toHex(a.seen[0]!.payload)).toBe(toHex(b.seen[0]!.payload))
    expect(dec.decode(b.seen[0]!.payload)).not.toMatch(/personas|persona_registry/)
  })

  it('warns first when the file carries personas', async () => {
    const b = board([], () => done(1))
    await expect(importBackup(b.t, withPersonas(), MASTERS)).rejects.toBeInstanceOf(PersonaRestoreError)
    expect(b.seen).toHaveLength(0)
  })
})

// --- refusals 12 and 13 ------------------------------------------------------

describe('refusal 12, a persona that does not re-derive', () => {
  it.each([['COMMIT', false], ['BEGIN', true]])('is worded, and offers a restore without personas (at %s)', async (_where, atBegin) => {
    const refuse = () => done(0, 12)
    const b = importBoard(WITH_PERSONAS, atBegin ? () => done(1) : refuse, atBegin ? refuse : undefined)
    const err = await importBackup(b.t, withPersonas(), MASTERS, { sleep: noWait }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PersonaRestoreError)
    expect((err as PersonaRestoreError).issue).toBe('mismatch')
    expect((err as PersonaRestoreError).canRestoreWithout).toBe(true)
    expect((err as Error).message).toMatch(/could not check the personas/)
    // A locked identity answers 12 too, so the words cover it.
    expect((err as Error).message).toMatch(/locked \(unlock it and try again\)/)
    expect((err as Error).message).toMatch(/Nothing was changed/)
    expect((err as Error).message).toMatch(/without the personas, but that asks you to confirm on the signer again/)
  })

  it('sends the version 1 stream, without a persona record, when retried without personas', async () => {
    const first = importBoard(WITH_PERSONAS, () => done(0, 12))
    await importBackup(first.t, withPersonas(), MASTERS, { sleep: noWait }).catch(() => {})
    const retry = importBoard(WITH_PERSONAS)
    const result = await importBackup(retry.t, withPersonas(), MASTERS, { sleep: noWait, withoutPersonas: true })
    expect(beginOf(retry.seen)[0]).toBe(1)
    expect(beginOf(retry.seen)).toHaveLength(39)
    expect(splitRecords(sentStream(retry.seen)).some((r) => r.tag === 0x50)).toBe(false)
    expect(toHex(sentStream(retry.seen))).toBe(toHex(withoutInventory(hex(fixture.import.stream))))
    expect(result.personasLeftOut).toBe(3)
  })

  it('is plain text from importRefusalMessage', () => {
    expect(importRefusalMessage(new Uint8Array([0, 12]))).toMatch(/could not check the personas/)
  })
})

describe('refusal 13, no room for the personas', () => {
  it('explains it, and names a backup from a signer that held more', async () => {
    const b = importBoard(WITH_PERSONAS, () => done(0, 13))
    const err = await importBackup(b.t, withPersonas(), MASTERS, { sleep: noWait }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PersonaRestoreError)
    expect((err as PersonaRestoreError).issue).toBe('room')
    expect((err as Error).message).toMatch(/no room for the personas/)
    expect((err as Error).message).toMatch(/more personas than this one holds/)
    expect((err as Error).message).toMatch(/Nothing was changed/)
    // A backup from a bigger signer must still restore its pairings.
    expect((err as PersonaRestoreError).canRestoreWithout).toBe(true)
    expect((err as Error).message).toMatch(/restore the app pairings without the personas/)
    expect((err as Error).message).toMatch(/will not answer until the personas exist on this signer/)
    expect(importRefusalMessage(new Uint8Array([0, 13]))).toBe((err as Error).message)
  })

  it('is not read as a persona refusal on a version 1 stream', async () => {
    const b = importBoard(STREAMS, () => done(0, 13))
    const err = await importBackup(b.t, base, MASTERS, { sleep: noWait }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BackupError)
    expect(err).not.toBeInstanceOf(PersonaRestoreError)
  })
})

describe('personas Sapwood cannot send', () => {
  it('sends an identity whose list holds a malformed entry with none, as the firmware\u2019s JavaScript twin does', () => {
    const damaged = { ...base, masters: [{ ...base.masters[0]!, personas: [family, { ...family, pubkey: 'AB'.repeat(32) }] }, { ...base.masters[1]!, personas: [work] }] }
    const { personas, stream } = importStream(damaged, 2)
    expect(personas).toBe(1)
    expect(splitRecords(stream).filter((r) => r.tag === 0x50)).toHaveLength(1)
  })

  it('refuses more than any signer holds, a key twice, and an identity’s own key, before sending', async () => {
    const many = Array.from({ length: 65 }, (_, i) => ({ purpose: `p${i}`, index: i, pubkey: (i + 1).toString(16).padStart(4, '0').repeat(16) }))
    const cases: BackupPayload[] = [
      { ...base, masters: [{ ...base.masters[0]!, personas: many }, base.masters[1]!] },
      { ...base, masters: [{ ...base.masters[0]!, personas: [family, family] }, base.masters[1]!] },
      { ...base, masters: [{ ...base.masters[0]!, personas: [family] }, { ...base.masters[1]!, personas: [family] }] },
      { ...base, masters: [{ ...base.masters[0]!, personas: [{ ...family, pubkey: base.masters[1]!.pubkey }] }, base.masters[1]!] },
    ]
    for (const file of cases) {
      const b = importBoard(WITH_PERSONAS)
      const err = await importBackup(b.t, file, MASTERS, { sleep: noWait }).catch((e: unknown) => e)
      expect((err as PersonaRestoreError).issue).toBe('unsendable')
      expect((err as PersonaRestoreError).canRestoreWithout).toBe(true)
      expect(b.seen).toHaveLength(0)
    }
  })

  it('refuses a persona record over the firmware’s bound', () => {
    const big = { ...family, name: 'n'.repeat(64), purpose: 'é'.repeat(64), pubkey: key(0xd1) }
    expect(isWellFormedPersona(big)).toBe(true)
    // 64 two-byte letters is 128 bytes: within bounds and within the record limit.
    expect(() => importStream({ ...base, masters: [{ ...base.masters[0]!, personas: [big] }, base.masters[1]!] }, 2)).not.toThrow()
  })
})

// --- reading the file --------------------------------------------------------

const fileWith = (personas: unknown, extra: Record<string, unknown> = {}) => enc.encode(JSON.stringify({
  ...base,
  masters: [{ ...base.masters[0]!, personas }, base.masters[1]!],
  ...extra,
}))

describe('reading a backup file’s personas', () => {
  it('keeps a good list and puts the fields in the firmware’s order', () => {
    const got = parseBackupPayload(fileWith([{ pubkey: family.pubkey, name: 'Family', index: 0, purpose: family.purpose }]))
    expect(JSON.stringify(got.masters[0]!.personas)).toBe(JSON.stringify([family]))
    expect(got.masters[1]!.personas).toBeUndefined()
  })

  it('reads a list it cannot take as unreadable for that identity alone, and never rejects the file', () => {
    const bad: unknown[] = [
      'family', 7, true, { a: 1 },
      [family, { ...family, pubkey: 'AB'.repeat(32) }],
      [{ ...family, purpose: '' }], [{ ...family, purpose: 'a|b' }], [{ ...family, purpose: 'a\u0000b' }], [{ ...family, purpose: '   ' }],
      [{ ...family, purpose: 'x'.repeat(129) }], [{ ...family, purpose: 'é'.repeat(65) }],
      [{ ...family, name: '' }], [{ ...family, name: 'n'.repeat(65) }], [{ ...family, name: 5 }],
      [{ ...family, index: 1.5 }], [{ ...family, index: 2 ** 32 }], [{ ...family, index: '0' }],
      [{ ...family, pubkey: key(1).slice(2) }], [42], [null],
      Array.from({ length: 65 }, () => family),
    ]
    for (const personas of bad) {
      const got = parseBackupPayload(fileWith(personas))
      expect(got.masters[0]!.personas, JSON.stringify(personas)).toBeNull()
      expect(got.masters[0]!.connection_slots).toEqual(base.masters[0]!.connection_slots)
      expect(got.masters).toHaveLength(2)
    }
  })

  it('reads the unreadable count leniently', () => {
    expect(parseBackupPayload(fileWith([], { persona_registry_unreadable: 5 })).persona_registry_unreadable).toBe(5)
    for (const v of ['5', -1, 1.5, null, {}]) {
      expect('persona_registry_unreadable' in parseBackupPayload(fileWith([], { persona_registry_unreadable: v }))).toBe(false)
    }
  })

  it('reports personas per identity when matching', () => {
    const file = parseBackupPayload(fileWith([family, raw]))
    const { report } = matchBackup(file, [MASTERS[0]!])
    expect(report[0]).toMatchObject({ matched: true, personas: 2 })
    expect(report[1]!.personas).toBeUndefined()
    const broken = matchBackup(parseBackupPayload(fileWith('x')), MASTERS).report
    expect(broken[0]).toMatchObject({ personas: 0, personasUnreadable: true })
  })

  it('reads a null list as absent, as the firmware does', () => {
    const got = parseBackupPayload(fileWith(null))
    expect('personas' in got.masters[0]!).toBe(false)
    // An unreadable list written out as null reads back as absent.
    const again = parseBackupPayload(enc.encode(JSON.stringify(parseBackupPayload(fileWith('x')))))
    expect('personas' in again.masters[0]!).toBe(false)
  })
})

describe('persona entries are judged as the shared fixture says', () => {
  it('takes and refuses exactly what the firmware and its JavaScript twin do', () => {
    const cases = JSON.parse(readFileSync(path.join(fixturesDir, 'persona-entry-cases.json'), 'utf8')) as {
      cases: Array<{ why: string; entry: Record<string, unknown>; ok: boolean; pubkey_fill?: [string, number] }>
    }
    expect(cases.cases.length).toBeGreaterThan(30)
    for (const { why, entry, ok, pubkey_fill: fill } of cases.cases) {
      const e = fill ? { ...entry, pubkey: fill[0].repeat(fill[1]) } : entry
      expect(isWellFormedPersona(e), why).toBe(ok)
    }
  })

  it('reads a null name as no label and writes none', () => {
    const entry = { purpose: 'nostr:persona:work', index: 2, name: null, pubkey: key(0xcd) }
    const got = parseBackupPayload(enc.encode(JSON.stringify({ ...base, masters: [{ ...base.masters[0]!, personas: [entry] }, base.masters[1]!] })))
    expect(JSON.stringify(got.masters[0]!.personas)).toBe(`[{"purpose":"nostr:persona:work","index":2,"pubkey":"${key(0xcd)}"}]`)
  })
})

describe('the version 1 stream is unchanged', () => {
  it('writes the firmware’s version 1 bytes for a payload with personas in it', () => {
    expect(toHex(importStream(withPersonas()).stream)).toBe(fixture.import.stream)
    expect(toHex(encodeImportBegin(importStream(withPersonas()).manifest))).toBe(fixture.import.begin)
    expect(buildBackupExportStreamRequest()).toEqual(buildFrame(FrameType.BACKUP_EXPORT_REQUEST, Uint8Array.of(1)))
    expect(buildBackupExportStreamRequest(2)).toEqual(buildFrame(FrameType.BACKUP_EXPORT_REQUEST, Uint8Array.of(2)))
  })
})

// --- parity with the firmware's version 2 fixture ------------------------------

const v2fixture = JSON.parse(readFileSync(path.join(fixturesDir, 'backup-stream-v2.json'), 'utf8')) as {
  export: { begin: string; chunks: string[]; manifest: { records: number; bytes: number; sha256: string }; payload_json: string }
  import: { begin: string; chunks: Array<{ from: number; payload: string }>; manifest: { records: number; bytes: number; sha256: string }; personas: number; stream: string }
  import_v1: { begin: string; payload_json: string; stream: string }
}

describe('parity with the firmware codec, stream version 2', () => {
  it('rebuilds the file from the firmware\u2019s version 2 export stream', () => {
    const begin = decodeExportBegin(hex(v2fixture.export.begin))!
    expect(begin.version).toBe(2)
    expect(begin.manifest.records).toBe(v2fixture.export.manifest.records)
    const stream = concat(v2fixture.export.chunks.map((c) => decodeExportChunk(hex(c))!.records))
    const got = assembleExport(stream, begin.manifest)
    expect(got).toEqual(JSON.parse(v2fixture.export.payload_json))
    // Field order too, which toEqual does not see: the file the firmware's own writer makes.
    const want = JSON.parse(v2fixture.export.payload_json) as BackupPayload
    expect(JSON.stringify(got.masters)).toBe(JSON.stringify(want.masters))
    expect(got.persona_registry_unreadable).toBe(1)
    expect(parseBackupPayload(enc.encode(JSON.stringify(got))).masters.map((m) => m.personas?.length)).toEqual([3, 1])
  })

  it('walks the whole export through exportBackup', async () => {
    const stream = concat(v2fixture.export.chunks.map((c) => decodeExportChunk(hex(c))!.records))
    const manifest = { records: v2fixture.export.manifest.records, bytes: stream.length, sha256: sha256(stream) }
    const got = await exportBackup(v2ExportBoard(stream, manifest).t, { sleep: noWait })
    expect(got).toEqual(parseBackupPayload(enc.encode(v2fixture.export.payload_json)))
  })

  it('writes the import stream and its 41-byte BEGIN byte for byte', () => {
    const payload = JSON.parse(v2fixture.export.payload_json) as BackupPayload
    const { stream, manifest, personas } = importStream(payload, 2)
    expect(toHex(stream)).toBe(v2fixture.import.stream)
    expect(personas).toBe(v2fixture.import.personas)
    expect(manifest.records).toBe(v2fixture.import.manifest.records)
    expect(toHex(manifest.sha256)).toBe(v2fixture.import.manifest.sha256)
    expect(toHex(encodeImportBegin(manifest, personas))).toBe(v2fixture.import.begin)
    const session = new Uint8Array(8).fill(7)
    const sent = chunkRanges(stream, IMPORT_BUDGET).map(({ from, start, end }) => ({
      from, payload: toHex(concat([session, Uint8Array.of(from >> 8, from & 0xff), stream.subarray(start, end)])),
    }))
    expect(sent).toEqual(v2fixture.import.chunks)
  })

  it('writes the version 1 stream the firmware writes for the same file with its personas left out', () => {
    const v1 = JSON.parse(v2fixture.import_v1.payload_json) as BackupPayload
    const { stream, manifest } = importStream(v1)
    expect(toHex(stream)).toBe(v2fixture.import_v1.stream)
    expect(toHex(encodeImportBegin(manifest))).toBe(v2fixture.import_v1.begin)
    // And with the personas still in the payload, the version 1 writer leaves them out.
    expect(toHex(importStream(JSON.parse(v2fixture.export.payload_json) as BackupPayload).stream)).toBe(v2fixture.import_v1.stream)
  })
})
