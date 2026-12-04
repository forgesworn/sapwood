// The host half of Heartwood's streamed backup (frames 0x68 to 0x6E), as a pure
// codec: no transport, no UI. It is a TypeScript port of heartwood-esp32's
// scripts/lib/backup-stream.mjs (the Rust codec in common/src/backup_stream.rs
// is the authority), and src/lib/backup-stream.test.ts grades it against the
// bytes that codec wrote.
//
// A stream is whole records, each `[tag u8][len u16 BE][JSON]`: H (header), then
// per identity an M and its S pairings, then I (note inventory) if there is one.
// Stream version 2 (board capability `backup_personas_v1`) adds the persona
// registry: each M gains "personas": p and is followed by its p P records
// (purpose, index, name?, pubkey) before its S pairings, and H may carry
// "personas_unreadable". Version 1 is untouched and is what a board without
// the capability gets, byte for byte. Built against the working tree of
// heartwood-esp32's feat/persona-registry-backup (common/src/backup_stream.rs).
// The SHA-256 in a manifest covers every record's header and JSON in order and
// is checked over the bytes as received, before any is parsed.

import { sha256 } from '@noble/hashes/sha2.js'
import type { BackupPayload, BackupPersona } from './backup.js'

export const BACKUP_STREAM_CAPABILITY = 'backup_stream_v1'
export const BACKUP_PERSONAS_CAPABILITY = 'backup_personas_v1'
export const STREAM_VERSION = 1
/** Stream version 1 plus the persona registry. */
export const STREAM_VERSION_PERSONAS = 2
/** The most personas a backup carries in all: the largest board's registry. */
export const MAX_BACKUP_PERSONAS = 64
/** The most a persona's record holds, header included. */
export const MAX_PERSONA_RECORD = 1_536
/** The shortest a `P` record can be, header included: `{"purpose":"x","index":0,"pubkey":"<64 hex>"}`. */
export const MIN_PERSONA_RECORD = 104
const MAX_PURPOSE_BYTES = 128
const MAX_NAME_BYTES = 64
export const END_OF_STREAM = 0xffff
/** The most the board takes in one import chunk. */
export const IMPORT_BUDGET = 3072
export const SESSION_LEN = 8
/** The largest record the board accepts (its frame limit less 12). */
export const MAX_RECORD_JSON = 32_756
export const TAG = { HEADER: 0x48, MASTER: 0x4d, SLOT: 0x53, INVENTORY: 0x49, PERSONA: 0x50 } as const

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

function listsCapability(infoJson: string, capability: string): boolean {
  try {
    const caps = (JSON.parse(infoJson) as { capabilities?: unknown }).capabilities
    return Array.isArray(caps) && caps.includes(capability)
  } catch {
    return false
  }
}

/** Whether a FIRMWARE_INFO JSON reply lists the stream. */
export function boardStreams(infoJson: string): boolean {
  return listsCapability(infoJson, BACKUP_STREAM_CAPABILITY)
}

/** Whether a FIRMWARE_INFO JSON reply lists the persona registry in the stream
 *  (stream version 2). Only meaningful beside {@link boardStreams}. */
export function boardCarriesPersonas(infoJson: string): boolean {
  return listsCapability(infoJson, BACKUP_PERSONAS_CAPABILITY)
}

const byteLength = (s: string) => encoder.encode(s).length
// Rust's char::is_whitespace (the board's `trim`), not JavaScript's trim(), which differs at U+0085 and U+180E.
const ONLY_WHITESPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/u

/** A purpose the board's `validate_purpose` accepts within the registry's 128 bytes. */
export function validPurpose(purpose: unknown): purpose is string {
  return typeof purpose === 'string' && purpose.length > 0 && byteLength(purpose) <= MAX_PURPOSE_BYTES
    && !purpose.includes('\0') && !purpose.includes('|') && !ONLY_WHITESPACE.test(purpose)
}

/**
 * Whether `value` is a persona entry a registry can take, by the firmware's
 * own rules (BackupPersona::well_formed): a purpose of 1 to 128 bytes with no
 * NUL or `|` and not blank, an index that fits a u32, a label of 1 to 64 bytes
 * or none, and a pubkey of 64 lowercase hex digits.
 */
export function isWellFormedPersona(value: unknown): value is BackupPersona {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const p = value as Record<string, unknown>
  if (!validPurpose(p.purpose) || typeof p.pubkey !== 'string') return false
  if (typeof p.index !== 'number' || !Number.isInteger(p.index) || p.index < 0 || p.index > 0xffff_ffff) return false
  if (p.name !== undefined && p.name !== null) {
    if (typeof p.name !== 'string') return false
    const nameBytes = byteLength(p.name)
    if (nameBytes === 0 || nameBytes > MAX_NAME_BYTES) return false
  }
  return /^[0-9a-f]{64}$/.test(p.pubkey)
}

/** A persona in the order the firmware writes its fields. */
export function canonicalPersona(p: BackupPersona): BackupPersona {
  const out: BackupPersona = { purpose: p.purpose, index: p.index, pubkey: p.pubkey }
  return typeof p.name === 'string' ? { purpose: p.purpose, index: p.index, name: p.name, pubkey: p.pubkey } : out
}

/** BACKUP_STREAM_BEGIN (0x68), or null for a version or length this reader does not know. */
export function decodeExportBegin(p: Uint8Array): { version: number; session: Uint8Array; manifest: Manifest; budget: number } | null {
  if (p.length !== 49 || (p[0] !== STREAM_VERSION && p[0] !== STREAM_VERSION_PERSONAS)) return null
  const v = view(p)
  const records = v.getUint16(9)
  if (records === 0 || records === END_OF_STREAM) return null
  return {
    version: p[0]!,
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
  let v2 = false
  let mastersLeft = 0
  let slotsLeft = 0
  let personasLeft = 0
  let personasTotal = 0
  // Identities whose persona records could not be read, and how many each declared.
  const unreadable = new Map<Json, number>()
  let inventorySeen = false
  for (const { tag, body } of records) {
    if (inventorySeen) throw new Error('a record after the inventory')
    // A persona record that does not read, or is outside the 104 to 1,536
    // bytes any writer makes, is that identity's personas unreadable, never a
    // reason to lose its pairings (the digest has already vouched for the
    // bytes); every other record must parse.
    let json: Json
    try {
      json = JSON.parse(decoder.decode(body)) as Json
    } catch (e) {
      if (tag !== TAG.PERSONA) throw e
      json = null as unknown as Json
    }
    if (tag === TAG.HEADER) {
      if (payload) throw new Error('a second header')
      if (json.v !== STREAM_VERSION && json.v !== STREAM_VERSION_PERSONAS) throw new Error('header version')
      v2 = json.v === STREAM_VERSION_PERSONAS
      mastersLeft = json.masters
      payload = {
        created_at: json.created_at ?? 0,
        device_id: json.device_id ?? '',
        masters: [],
        bridge_secret: json.bridge_secret,
      }
      if (json.note_inventory_unreadable) payload.note_inventory_unreadable = json.note_inventory_unreadable
      if (v2 && Number.isSafeInteger(json.personas_unreadable) && json.personas_unreadable > 0) {
        payload.persona_registry_unreadable = json.personas_unreadable
      }
    } else if (tag === TAG.MASTER) {
      if (!payload || slotsLeft !== 0 || personasLeft !== 0 || mastersLeft === 0) throw new Error('a master out of place')
      mastersLeft -= 1
      slotsLeft = json.slots
      const master: Json = {
        slot: json.slot,
        label: json.label,
        mode: json.mode,
        derivation_version: json.derivation_version,
        pubkey: json.pubkey,
        connection_slots: [],
      }
      if (v2) {
        // An absent count reads as 0, as the firmware's reader has it.
        const declared = json.personas ?? 0
        if (!Number.isSafeInteger(declared) || declared < 0) throw new Error('a master with a bad persona count')
        personasLeft = declared
        personasTotal += personasLeft
        if (personasTotal > MAX_BACKUP_PERSONAS) throw new Error('too many personas')
        master.personas = []
      }
      payload.masters.push(master)
    } else if (tag === TAG.PERSONA) {
      if (!v2 || !payload || personasLeft === 0) throw new Error('a persona out of place')
      personasLeft -= 1
      const master = payload.masters.at(-1)
      const size = 3 + body.length
      if (unreadable.has(master)) continue
      if (size >= MIN_PERSONA_RECORD && size <= MAX_PERSONA_RECORD && isWellFormedPersona(json)) {
        master.personas.push(canonicalPersona(json))
      } else {
        unreadable.set(master, master.personas.length + 1 + personasLeft)
        master.personas = []
      }
    } else if (tag === TAG.SLOT) {
      if (!payload || slotsLeft === 0 || personasLeft !== 0) throw new Error('a slot out of place')
      payload.masters.at(-1).connection_slots.push(json)
      slotsLeft -= 1
    } else if (tag === TAG.INVENTORY) {
      if (!payload || slotsLeft !== 0 || personasLeft !== 0 || mastersLeft !== 0) throw new Error('an inventory before the last pairing')
      payload.note_inventory = json
      inventorySeen = true
    } else {
      throw new Error(`unknown record 0x${tag.toString(16)}`)
    }
  }
  if (!payload || slotsLeft !== 0 || personasLeft !== 0 || mastersLeft !== 0) throw new Error('the stream ends before its last pairing')
  // An identity whose personas could not be read goes into the file with none,
  // and its personas are counted as unreadable, so the file does not read as
  // complete. The pairings are untouched.
  for (const [, count] of unreadable) {
    payload.persona_registry_unreadable = (payload.persona_registry_unreadable ?? 0) + count
  }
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

/** Why a persona cannot be put in the stream the board is sent. */
export class PersonaStreamError extends Error {
  constructor(readonly reason: 'too-many' | 'too-large' | 'duplicate') {
    super(reason === 'too-many'
      ? 'a backup holds more personas than any signer takes'
      : reason === 'too-large'
        ? 'a persona is too large to send'
        : 'a persona appears twice or is an identity\u2019s own key')
    this.name = 'PersonaStreamError'
  }
}

/** A master's readable personas: the list when every entry is well formed,
 *  else none (as the firmware's file reader and its JavaScript twin have it). */
export const personasOf = (m: { personas?: BackupPersona[] | null }): BackupPersona[] =>
  Array.isArray(m.personas) && m.personas.every(isWellFormedPersona) ? m.personas : []

/**
 * The record stream a host sends to restore `payload`, its manifest and, for
 * version 2, how many `P` records it holds (BEGIN declares that). Version 1
 * (the default) never writes a persona, so it is byte for byte what a board
 * without `backup_personas_v1` has always been sent. Field order follows the
 * firmware's own writer, so the bytes match `backup_stream::import_stream_for`.
 * Version 2 writes each identity's readable personas after its `M` (an
 * unreadable list as none) and throws {@link PersonaStreamError} for what the
 * board would refuse as malformed, so the owner can be offered the restore
 * without them.
 */
export function importStream(payload: BackupPayload, version: number = STREAM_VERSION): { stream: Uint8Array; manifest: Manifest; personas: number } {
  const v2 = version === STREAM_VERSION_PERSONAS
  const header: Record<string, unknown> = {
    v: version,
    created_at: payload.created_at ?? 0,
    device_id: payload.device_id ?? '',
    bridge_secret: payload.bridge_secret ?? '',
    masters: payload.masters.length,
  }
  if (payload.note_inventory_unreadable) header.note_inventory_unreadable = payload.note_inventory_unreadable
  if (v2 && payload.persona_registry_unreadable) header.personas_unreadable = payload.persona_registry_unreadable
  let personas = 0
  if (v2) {
    const keys = new Set<string>()
    for (const m of payload.masters) keys.add(m.pubkey.toLowerCase())
    for (const m of payload.masters) {
      for (const p of personasOf(m)) {
        personas += 1
        if (personas > MAX_BACKUP_PERSONAS) throw new PersonaStreamError('too-many')
        if (keys.has(p.pubkey)) throw new PersonaStreamError('duplicate')
        keys.add(p.pubkey)
      }
    }
  }
  const parts: Uint8Array[] = [record(TAG.HEADER, header, 0, null)]
  for (const m of payload.masters) {
    const carried = v2 ? personasOf(m) : []
    parts.push(record(TAG.MASTER, {
      slot: m.slot,
      label: m.label,
      mode: m.mode,
      derivation_version: m.derivation_version,
      pubkey: m.pubkey,
      ...(v2 ? { personas: carried.length } : {}),
      slots: m.connection_slots.length,
    }, m.slot, null))
    for (const p of carried) {
      const body = encoder.encode(JSON.stringify(canonicalPersona(p)))
      if (3 + body.length > MAX_PERSONA_RECORD) throw new PersonaStreamError('too-large')
      parts.push(record(TAG.PERSONA, canonicalPersona(p), m.slot, null))
    }
    for (const s of m.connection_slots) parts.push(record(TAG.SLOT, s, m.slot, s.slot_index))
  }
  if (payload.note_inventory !== undefined && payload.note_inventory !== null) {
    parts.push(record(TAG.INVENTORY, payload.note_inventory, 0, null))
  }
  const stream = concat(parts)
  return { stream, manifest: { records: parts.length, bytes: stream.length, sha256: sha256(stream) }, personas }
}

/**
 * BEGIN: `[ver][records u16][bytes u32][sha256 32]`, 39 bytes. With `personas`
 * (version 2) the version byte is 2 and `[personas u16]`, how many `P` records
 * the stream holds, follows: 41 bytes.
 */
export function encodeImportBegin(manifest: Manifest, personas?: number): Uint8Array {
  const out = new Uint8Array(personas === undefined ? 39 : 41)
  out[0] = personas === undefined ? STREAM_VERSION : STREAM_VERSION_PERSONAS
  const v = view(out)
  v.setUint16(1, manifest.records)
  v.setUint32(3, manifest.bytes)
  out.set(manifest.sha256, 7)
  if (personas !== undefined) v.setUint16(39, personas)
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
