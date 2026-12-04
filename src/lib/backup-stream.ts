// The host half of Heartwood's streamed backup (frames 0x68 to 0x6E), as a pure
// codec: no transport, no UI. It is a TypeScript port of heartwood-esp32's
// scripts/lib/backup-stream.mjs (the Rust codec in common/src/backup_stream.rs
// is the authority), and src/lib/backup-stream.test.ts grades it against the
// bytes that codec wrote.
//
// A stream is whole records, each `[tag u8][len u16 BE][JSON]`: H (header), then
// per identity an M and its S pairings, then I (note inventory) if there is one.
// The SHA-256 in a manifest covers every record's header and JSON in order and
// is checked over the bytes as received, before any is parsed.

import { sha256 } from '@noble/hashes/sha2.js'
import type { BackupPayload } from './backup.js'

export const BACKUP_STREAM_CAPABILITY = 'backup_stream_v1'
export const STREAM_VERSION = 1
export const END_OF_STREAM = 0xffff
/** The most the board takes in one import chunk. */
export const IMPORT_BUDGET = 3072
export const SESSION_LEN = 8
/** The largest record the board accepts (its frame limit less 12). */
export const MAX_RECORD_JSON = 32_756
export const TAG = { HEADER: 0x48, MASTER: 0x4d, SLOT: 0x53, INVENTORY: 0x49 } as const

export interface Manifest {
  records: number
  bytes: number
  sha256: Uint8Array
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

const view = (p: Uint8Array) => new DataView(p.buffer, p.byteOffset, p.byteLength)

/** Whether a FIRMWARE_INFO JSON reply lists the stream. */
export function boardStreams(infoJson: string): boolean {
  try {
    const caps = (JSON.parse(infoJson) as { capabilities?: unknown }).capabilities
    return Array.isArray(caps) && caps.includes(BACKUP_STREAM_CAPABILITY)
  } catch {
    return false
  }
}

/** BACKUP_STREAM_BEGIN (0x68), or null for a version or length this reader does not know. */
export function decodeExportBegin(p: Uint8Array): { session: Uint8Array; manifest: Manifest; budget: number } | null {
  if (p.length !== 49 || p[0] !== STREAM_VERSION) return null
  const v = view(p)
  const records = v.getUint16(9)
  if (records === 0 || records === END_OF_STREAM) return null
  return {
    session: p.slice(1, 9),
    manifest: { records, bytes: v.getUint32(11), sha256: p.slice(15, 47) },
    budget: v.getUint16(47),
  }
}

export function encodeChunkRequest(session: Uint8Array, from: number): Uint8Array {
  const out = new Uint8Array(SESSION_LEN + 2)
  out.set(session, 0)
  view(out).setUint16(SESSION_LEN, from)
  return out
}

/** BACKUP_CHUNK (0x6A), or null. */
export function decodeExportChunk(p: Uint8Array): { session: Uint8Array; from: number; next: number; records: Uint8Array } | null {
  if (p.length < SESSION_LEN + 4) return null
  const v = view(p)
  return { session: p.slice(0, SESSION_LEN), from: v.getUint16(SESSION_LEN), next: v.getUint16(SESSION_LEN + 2), records: p.slice(SESSION_LEN + 4) }
}

/** Every record in `bytes`, in order. Throws on a record that runs past the end. */
export function splitRecords(bytes: Uint8Array): Array<{ tag: number; body: Uint8Array }> {
  const out: Array<{ tag: number; body: Uint8Array }> = []
  const v = view(bytes)
  let at = 0
  while (at < bytes.length) {
    if (at + 3 > bytes.length) throw new Error('a record header runs past the stream')
    const len = v.getUint16(at + 1)
    if (at + 3 + len > bytes.length) throw new Error('a record runs past the stream')
    out.push({ tag: bytes[at]!, body: bytes.subarray(at + 3, at + 3 + len) })
    at += 3 + len
  }
  return out
}

/**
 * Check a whole export stream against its manifest, then rebuild the v1
 * payload. Throws on any mismatch; the digest is checked first.
 */
export function assembleExport(stream: Uint8Array, manifest: Manifest): Record<string, unknown> {
  if (stream.length !== manifest.bytes || !bytesEqual(sha256(stream), manifest.sha256)) {
    throw new Error('the stream does not match its manifest')
  }
  const records = splitRecords(stream)
  if (records.length !== manifest.records) throw new Error('the stream does not match its manifest')
  type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  let payload: Json | null = null
  let mastersLeft = 0
  let slotsLeft = 0
  let inventorySeen = false
  for (const { tag, body } of records) {
    if (inventorySeen) throw new Error('a record after the inventory')
    const json = JSON.parse(decoder.decode(body)) as Json
    if (tag === TAG.HEADER) {
      if (payload) throw new Error('a second header')
      if (json.v !== STREAM_VERSION) throw new Error('header version')
      mastersLeft = json.masters
      payload = {
        created_at: json.created_at ?? 0,
        device_id: json.device_id ?? '',
        masters: [],
        bridge_secret: json.bridge_secret,
      }
      if (json.note_inventory_unreadable) payload.note_inventory_unreadable = json.note_inventory_unreadable
    } else if (tag === TAG.MASTER) {
      if (!payload || slotsLeft !== 0 || mastersLeft === 0) throw new Error('a master out of place')
      mastersLeft -= 1
      slotsLeft = json.slots
      payload.masters.push({
        slot: json.slot,
        label: json.label,
        mode: json.mode,
        derivation_version: json.derivation_version,
        pubkey: json.pubkey,
        connection_slots: [],
      })
    } else if (tag === TAG.SLOT) {
      if (!payload || slotsLeft === 0) throw new Error('a slot out of place')
      payload.masters.at(-1).connection_slots.push(json)
      slotsLeft -= 1
    } else if (tag === TAG.INVENTORY) {
      if (!payload || slotsLeft !== 0 || mastersLeft !== 0) throw new Error('an inventory before the last pairing')
      payload.note_inventory = json
      inventorySeen = true
    } else {
      throw new Error(`unknown record 0x${tag.toString(16)}`)
    }
  }
  if (!payload || slotsLeft !== 0 || mastersLeft !== 0) throw new Error('the stream ends before its last pairing')
  return payload
}

/** Thrown by {@link importStream} for a record the board could not take. */
export class RecordTooLargeError extends Error {
  constructor(readonly masterSlot: number, readonly slotIndex: number | null) {
    super('a record is too large to send')
    this.name = 'RecordTooLargeError'
  }
}

function record(tag: number, value: unknown, masterSlot: number, slotIndex: number | null): Uint8Array {
  const body = encoder.encode(JSON.stringify(value))
  if (body.length > MAX_RECORD_JSON) throw new RecordTooLargeError(masterSlot, slotIndex)
  const head = new Uint8Array(3)
  head[0] = tag
  view(head).setUint16(1, body.length)
  return concat([head, body])
}

/**
 * The record stream a host sends to restore a v1 `payload`, and its manifest.
 * Field order follows the firmware's own writer, so the bytes match
 * `backup_stream::import_stream`'s.
 */
export function importStream(payload: BackupPayload): { stream: Uint8Array; manifest: Manifest } {
  const header: Record<string, unknown> = {
    v: STREAM_VERSION,
    created_at: payload.created_at ?? 0,
    device_id: payload.device_id ?? '',
    bridge_secret: payload.bridge_secret ?? '',
    masters: payload.masters.length,
  }
  if (payload.note_inventory_unreadable) header.note_inventory_unreadable = payload.note_inventory_unreadable
  const parts: Uint8Array[] = [record(TAG.HEADER, header, 0, null)]
  for (const m of payload.masters) {
    parts.push(record(TAG.MASTER, {
      slot: m.slot,
      label: m.label,
      mode: m.mode,
      derivation_version: m.derivation_version,
      pubkey: m.pubkey,
      slots: m.connection_slots.length,
    }, m.slot, null))
    for (const s of m.connection_slots) parts.push(record(TAG.SLOT, s, m.slot, s.slot_index))
  }
  if (payload.note_inventory !== undefined && payload.note_inventory !== null) {
    parts.push(record(TAG.INVENTORY, payload.note_inventory, 0, null))
  }
  const stream = concat(parts)
  return { stream, manifest: { records: parts.length, bytes: stream.length, sha256: sha256(stream) } }
}

/** `[ver][records u16][bytes u32][sha256 32]`, 39 bytes. */
export function encodeImportBegin(manifest: Manifest): Uint8Array {
  const out = new Uint8Array(39)
  out[0] = STREAM_VERSION
  const v = view(out)
  v.setUint16(1, manifest.records)
  v.setUint32(3, manifest.bytes)
  out.set(manifest.sha256, 7)
  return out
}

/** BACKUP_IMPORT_ACK (0x6C), or null. */
export function decodeImportAck(p: Uint8Array): { session: Uint8Array; next: number; budget: number } | null {
  if (p.length !== SESSION_LEN + 4) return null
  const v = view(p)
  return { session: p.slice(0, SESSION_LEN), next: v.getUint16(SESSION_LEN), budget: v.getUint16(SESSION_LEN + 2) }
}

export function encodeImportChunk(session: Uint8Array, from: number, records: Uint8Array): Uint8Array {
  const head = new Uint8Array(SESSION_LEN + 2)
  head.set(session, 0)
  view(head).setUint16(SESSION_LEN, from)
  return concat([head, records])
}

/** The chunks a stream is sent in: whole records filled to `budget`, a record past it alone. */
export function chunkRanges(stream: Uint8Array, budget: number): Array<{ from: number; start: number; end: number }> {
  const chunks: Array<{ from: number; start: number; end: number }> = []
  let start = 0
  let first = 0
  let at = 0
  let n = 0
  for (const { body } of splitRecords(stream)) {
    const len = 3 + body.length
    if (at > start && at - start + len > budget) {
      chunks.push({ from: first, start, end: at })
      start = at
      first = n
    }
    at += len
    n += 1
  }
  if (at > start) chunks.push({ from: first, start, end: at })
  return chunks
}
