// Connection-slot backup and restore over the frame protocol, plus the
// encrypted envelope the backup is stored in. Factored out of the UI so the
// device round-trip and the crypto can be exercised against a fake transport.
//
// A signer's connection slots (the app pairings, with their random secrets) and
// its bridge secret live only in device NVS. A factory reset or a reflash wipes
// them, so every app has to re-pair. This module reads them out (BACKUP_EXPORT,
// 0x50 → 0x51) and writes them back after re-provisioning the masters
// (BACKUP_IMPORT, 0x52 → 0x53). Both directions are button-gated on the device;
// import only restores slots for masters the device still holds (matched by
// pubkey), and the firmware verifies that match again on its side.
//
// The exported payload carries slot secrets and the bridge secret IN PLAINTEXT.
// It must never touch disk unencrypted, so the only serialised form here is the
// encrypted envelope: Argon2id (from the user's passphrase) + XChaCha20-Poly1305,
// the same scheme heartwoodd uses at rest, so the two are interchangeable.

import { argon2id } from '@noble/hashes/argon2.js'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import {
  FrameType,
  MAX_PAYLOAD,
  buildBackupExportRequest,
  buildBackupExportStreamRequest,
  buildBackupImportRequest,
  buildFirmwareInfo,
  buildFrame,
  type FrameTypeValue,
} from './frame.js'
import {
  IMPORT_BUDGET,
  RecordTooLargeError,
  assembleExport,
  boardCarriesPersonas,
  boardStreams,
  bytesEqual,
  chunkRanges,
  decodeExportBegin,
  decodeExportChunk,
  decodeImportAck,
  encodeChunkRequest,
  encodeImportBegin,
  encodeImportChunk,
  importStream,
  isWellFormedPersona,
  canonicalPersona,
  personasOf,
  PersonaStreamError,
  splitRecords,
  END_OF_STREAM,
  MAX_BACKUP_PERSONAS,
  STREAM_VERSION_PERSONAS,
  type Manifest,
} from './backup-stream.js'
import type { ConnectSlot } from './types.js'

/** One persona registry entry as a backup carries it (heartwood_common's
 *  BackupPersona): the derivation input, the owner's label and the pubkey it
 *  must re-derive to. No private key and no board-local slot number. */
export interface BackupPersona {
  /** `nostr:persona:<name>` for a named persona, any purpose for a raw derive. */
  purpose: string
  index: number
  name?: string
  /** Hex x-only key (64 lowercase chars): the check value the signer re-derives. */
  pubkey: string
}

/** A master's metadata and connection slots, mirroring heartwood_common's
 *  BackupMaster. Carries the pubkey (hex x-only) for matching, not the secret. */
export interface BackupMaster {
  slot: number
  label: string
  mode: number
  /** Absent in historical backup files; new firmware exports 0 (raw) or 1. */
  derivation_version?: number
  /** Hex x-only public key (64 chars); how a master is matched on restore. */
  pubkey: string
  connection_slots: ConnectSlot[]
  /** The identity's persona registry entries. Absent when the backup was made
   *  without them (a one-frame or version 1 export, an older file); an array
   *  (empty or not) from a signer that lists `backup_personas_v1`; `null` when
   *  the file's list could not be read, which restores the pairings and says
   *  the personas were not restored. A `null` in a file reads as absent. */
  personas?: BackupPersona[] | null
}

/** A non-spendable record of one note held when the backup was exported.
 * `commitment` is never a bearer secret: for an ordinary note (`key_index`
 * null) it is `sha256(k1)`, the mint's own ledger key; for a key note
 * (`key_index` a number) it is an x-only public key. Neither can restore or
 * spend anything -- this is a loss record, not a recovery path. */
export interface NoteBackupInventory {
  id: string
  commitment: string
  state: 'pending' | 'confirmed' | 'spent'
  amount_msat: number
  host: string
  key_index: number | null
  created_at: number
  updated_at: number
}

/** The plaintext backup payload (mirrors heartwood_common's BackupPayload).
 *  Contains the bridge secret in the clear — only ever hold it in memory or
 *  inside a {@link BackupEnvelope}. */
export interface BackupPayload {
  created_at: number
  device_id: string
  masters: BackupMaster[]
  bridge_secret: string
  /** Absent from historical backups and when leniently-parsed input had no
   *  usable inventory (wrong type, oversized, or every entry malformed --
   *  see {@link inventoryReportFor} for what was dropped). At most 16 entries. */
  note_inventory?: NoteBackupInventory[]
  /** Notes the exporting board could not read (e.g. it was locked), so the
   *  inventory above is known incomplete. Omitted when zero. */
  note_inventory_unreadable?: number
  /** Persona registry entries the signer held but could not put in this
   *  backup, so the personas above are known incomplete. Omitted when zero. */
  persona_registry_unreadable?: number
}

/** What happened while leniently parsing a backup's note inventory: how many
 *  entries survived, how many were malformed and dropped, how many the board
 *  itself could not read, and whether the whole field was ignored (wrong type
 *  or oversized). Use {@link inventoryReportFor} to read it back for a payload
 *  returned by {@link parseBackupPayload} (or anything that routes through it,
 *  such as {@link exportBackup} and {@link decryptBackup}). */
export interface NoteInventoryReport {
  entries: number
  dropped: number
  unreadable: number
  ignored: boolean
}

// Keyed on the parsed payload object itself, not the wire data: this never
// becomes an enumerable property of BackupPayload, so it is invisible to
// JSON.stringify, spreads (e.g. the import filter) and toEqual comparisons.
const inventoryReports = new WeakMap<BackupPayload, NoteInventoryReport>()

const EMPTY_REPORT: NoteInventoryReport = { entries: 0, dropped: 0, unreadable: 0, ignored: false }

/** The inventory outcome for a payload parsed by this module. Falls back to a
 *  quiet "nothing to report" shape for a payload built by hand (e.g. in a
 *  test) rather than parsed from JSON. */
export function inventoryReportFor(payload: BackupPayload): NoteInventoryReport {
  return inventoryReports.get(payload) ?? EMPTY_REPORT
}

/** msat to sats, integer maths only (floor -- a partial sat is not a sat). */
export function msatToSats(amountMsat: number): number {
  return Math.floor(amountMsat / 1000)
}

/** Argon2id cost parameters recorded in (and read back from) the envelope. */
export interface KdfParams {
  m_cost: number
  t_cost: number
  p_cost: number
}

/** The encrypted-at-rest form of a backup. This is the only shape that is safe
 *  to write to disk or hand to a user. */
export interface BackupEnvelope {
  version: 1
  kdf: 'argon2id'
  kdf_params: KdfParams
  /** base64, 24 bytes. */
  salt: string
  /** base64, 24 bytes (XChaCha20 nonce). */
  nonce: string
  /** base64 ciphertext (XChaCha20-Poly1305 over the payload JSON). */
  ciphertext: string
}

/** Marks a file of a browser's own keys and settings (move.ts), in the same
 *  envelope as a signer's backup. */
export const BROWSER_FILE = 'sapwood-browser'

/** heartwoodd's parameters: 64 MiB, 3 passes, 1 lane. */
export const DEFAULT_KDF_PARAMS: KdfParams = { m_cost: 65_536, t_cost: 3, p_cost: 1 }

// Bounds on a decrypted envelope's KDF params, so a crafted file cannot make us
// allocate gigabytes or hang deriving the key.
const KDF_BOUNDS = { m_cost: [1_024, 262_144], t_cost: [1, 10], p_cost: [1, 4] } as const

// The device gives the owner 30s at the OLED to press the button; allow headroom.
const BUTTON_TIMEOUT_MS = 35_000

/** The slice of a transport the backup round-trip needs. Kept minimal so tests
 *  can fake it; both the Web Serial transport and the CLI transport satisfy it. */
export interface BackupTransport {
  sendAndReceive(
    frame: Uint8Array,
    expectedTypes: FrameTypeValue[],
    timeoutMs?: number,
  ): Promise<{ type: number; payload: Uint8Array }>
}

/** A backup operation that failed, with a message fit to show the owner. */
export class BackupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupError'
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// --- base64 (standard, padded) — btoa/atob are global in browsers and Node 18+ ---

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

// --- payload parsing ---
//
// Masters and connection slots are the fields a restore actually needs, and
// are validated exactly as strictly as before (shape-checked, nothing more).
// The note inventory is cosmetic to a restore -- nobody needs it back to
// recover their identities and app pairings -- so it is parsed leniently: a
// malformed entry is dropped and counted rather than failing the payload, and
// a wrong-typed or oversized note_inventory is ignored outright. A bad
// inventory must never block a restore.

const MAX_INVENTORY_ENTRIES = 16

function isNoteEntry(value: unknown): value is NoteBackupInventory {
  if (!value || typeof value !== 'object') return false
  const note = value as Record<string, unknown>
  return typeof note.id === 'string'
    && /^[0-9a-f]{8}$/.test(note.id)
    && typeof note.commitment === 'string'
    && /^[0-9a-f]{64}$/.test(note.commitment)
    && (note.state === 'pending' || note.state === 'confirmed' || note.state === 'spent')
    && typeof note.amount_msat === 'number'
    && Number.isSafeInteger(note.amount_msat)
    && note.amount_msat >= 0
    && typeof note.host === 'string'
    && note.host.length <= 64
    && (note.key_index === null || (typeof note.key_index === 'number' && Number.isSafeInteger(note.key_index) && note.key_index >= 0))
    && typeof note.created_at === 'number'
    && Number.isSafeInteger(note.created_at)
    && note.created_at >= 0
    && typeof note.updated_at === 'number'
    && Number.isSafeInteger(note.updated_at)
    && note.updated_at >= 0
}

/** Lenient parse of the raw `note_inventory` field: keeps valid entries,
 *  drops (and counts) malformed ones, and ignores the field outright if it is
 *  not an array or has more than {@link MAX_INVENTORY_ENTRIES} entries. */
function parseNoteInventory(raw: unknown): { entries: NoteBackupInventory[]; dropped: number; ignored: boolean } {
  if (raw === undefined) return { entries: [], dropped: 0, ignored: false }
  if (!Array.isArray(raw) || raw.length > MAX_INVENTORY_ENTRIES) {
    return { entries: [], dropped: 0, ignored: true }
  }
  const entries: NoteBackupInventory[] = []
  let dropped = 0
  for (const item of raw) {
    if (isNoteEntry(item)) entries.push(item)
    else dropped++
  }
  return { entries, dropped, ignored: false }
}

/** Lenient parse of `note_inventory_unreadable`: anything other than a
 *  non-negative integer is treated as unreported (0), never as a reason to
 *  reject the payload. */
function parseUnreadable(raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0
}

/** One identity's persona list as a file holds it, read as the firmware's
 *  own reader does: all or nothing. A list that is not an array, is longer
 *  than any signer's registry, or holds one entry a registry could not take is
 *  `null` (unreadable), never a reason to reject the file. */
function readPersonaList(raw: unknown): BackupPersona[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_BACKUP_PERSONAS) return null
  if (!raw.every(isWellFormedPersona)) return null
  return raw.map(canonicalPersona)
}

/** Parse and shape-check a backup payload from raw JSON bytes. Masters and
 *  slots must match the known shape or the whole payload is rejected; the
 *  note inventory is parsed leniently (see above) and never blocks a
 *  restore. Read {@link inventoryReportFor} on the result to see what the
 *  inventory parse dropped, ignored or reported unreadable. */
export function parseBackupPayload(bytes: Uint8Array): BackupPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(bytes))
  } catch {
    throw new BackupError('The backup data is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new BackupError('The backup data is missing expected fields.')
  }
  const p = parsed as Record<string, unknown>
  if (p.kind === BROWSER_FILE) {
    throw new BackupError('That file holds a browser\u2019s keys and settings, not a signer\u2019s backup. Open it at https://sapwood.forgesworn.dev/#/move.')
  }
  if (
    typeof p.created_at !== 'number'
    || typeof p.device_id !== 'string'
    || typeof p.bridge_secret !== 'string'
    || !Array.isArray(p.masters)
  ) {
    throw new BackupError('The backup data is missing expected fields.')
  }

  const { entries, dropped, ignored } = parseNoteInventory(p.note_inventory)
  const unreadable = parseUnreadable(p.note_inventory_unreadable)
  const personasUnreadable = parseUnreadable(p.persona_registry_unreadable)

  const payload: BackupPayload = {
    created_at: p.created_at,
    device_id: p.device_id,
    bridge_secret: p.bridge_secret,
    // Masters and slots are passed through as shaped; only `personas` is read
    // leniently, because the registry must never cost an owner their pairings.
    // A `null` is an absent list, as the firmware's reader has it.
    masters: p.masters.map((m) => {
      if (!m || typeof m !== 'object' || !('personas' in m)) return m
      const { personas, ...rest } = m as { personas?: unknown }
      return personas === null ? rest : { ...rest, personas: readPersonaList(personas) }
    }) as BackupMaster[],
  }
  // Only set note_inventory when the field was usably shaped at all (an
  // array within bounds), even if every entry in it was malformed -- that
  // still tells the UI "an inventory was attempted, nothing survived it",
  // which is different from an old backup that never had the field.
  if (Array.isArray(p.note_inventory) && p.note_inventory.length <= MAX_INVENTORY_ENTRIES) {
    payload.note_inventory = entries
  }
  if (unreadable > 0) {
    payload.note_inventory_unreadable = unreadable
  }
  if (personasUnreadable > 0) {
    payload.persona_registry_unreadable = personasUnreadable
  }

  inventoryReports.set(payload, { entries: payload.note_inventory?.length ?? 0, dropped, unreadable, ignored })
  return payload
}

// --- device round-trip ---

/** Options shared by {@link exportBackup} and {@link importBackup}. */
export interface TransferOptions {
  /** Whether the board lists `backup_stream_v1`. Read from FIRMWARE_INFO when
   *  not given, so a caller that already knows can skip the read. */
  streams?: boolean
  /** Whether the board lists `backup_personas_v1` (stream version 2, which
   *  carries the persona registry). Read with `streams` when that is not
   *  given; false when `streams` is given and this is not. */
  personas?: boolean
  /** The newest release has no firmware for this board, so no message may tell
   *  the owner to update it. */
  updatesPaused?: boolean
  /** Waits between retries. Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>
  /** Called as a streamed transfer moves: parts done of parts in all. */
  onProgress?: (done: number, total: number) => void
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// How long each streamed step waits, and how often one is tried again. Every
// loop below is bounded by these and by the totals the board declared.
const STEP_TIMEOUT_MS = 10_000
const COMMIT_TIMEOUT_MS = 90_000
const INFO_TIMEOUT_MS = 4_000
const LOW_MEMORY_RETRIES = 3
const LOW_MEMORY_PAUSE_MS = 500
/** Fresh exports asked for after "backup changed". Each is a new button hold. */
const EXPORT_RESTARTS = 2
/** Fresh imports begun after the board lost the session. */
const IMPORT_RESTARTS = 2
/** COMMIT sent again after "approval on screen", every 2 s for up to 90 s. The
 *  board keeps the staging meanwhile, within its 3-minute cap from BEGIN. */
const COMMIT_PAUSE_MS = 2_000
const COMMIT_RETRIES = 90_000 / COMMIT_PAUSE_MS
/** The most any one record can hold on the board (its frame limit less 12). */
const MAX_RECORD_BYTES = 3 + 32_756
/** Records the board can declare: 8 masters of up to 32 pairings, with their headers. */
const MAX_DECLARED_RECORDS = 1_024

export interface BoardBackupInfo {
  streams: boolean
  /** Streams, and lists `backup_personas_v1` as well. */
  personas: boolean
  maxClientSlots: number | null
}

/**
 * Read FIRMWARE_INFO for what a backup needs: whether the board streams, and
 * its pairing limit. A NACK or an answer without the list means a board that
 * does not stream. A read that fails outright is an error, never a guess:
 * sending the one-frame import to a board that streams would be wrong.
 */
export async function readBackupInfo(t: BackupTransport): Promise<BoardBackupInfo> {
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await t.sendAndReceive(
        buildFirmwareInfo(),
        [FrameType.FIRMWARE_INFO_RESPONSE, FrameType.NACK],
        INFO_TIMEOUT_MS,
      )
      if (resp.type !== FrameType.FIRMWARE_INFO_RESPONSE) return { streams: false, personas: false, maxClientSlots: null }
      const text = decoder.decode(resp.payload)
      let cap: unknown
      try { cap = (JSON.parse(text) as { max_client_slots?: unknown }).max_client_slots } catch { /* not JSON: no capability */ }
      const streams = boardStreams(text)
      return {
        streams,
        personas: streams && boardCarriesPersonas(text),
        maxClientSlots: typeof cap === 'number' && Number.isSafeInteger(cap) && cap > 0 ? cap : null,
      }
    } catch (e) {
      lastError = e
    }
  }
  throw new BackupError(`The signer did not say which backup method it supports${lastError instanceof Error && lastError.message ? ` (${lastError.message})` : ''}. Reconnect it and try again.`)
}

const nackText = (payload: Uint8Array) => decoder.decode(payload).trim()

/** Sends one streamed step; a NACK becomes a BackupError with owner-facing words. */
async function step(
  t: BackupTransport,
  frame: Uint8Array,
  expected: FrameTypeValue[],
  timeoutMs: number,
  action: 'export' | 'restore',
): Promise<{ type: number; payload: Uint8Array }> {
  const resp = await t.sendAndReceive(frame, [...expected, FrameType.NACK], timeoutMs)
  if (resp.type === FrameType.NACK) throw new NackError(nackText(resp.payload), action)
  return resp
}

/** A board NACK, kept with its reason so the caller can decide to retry. */
class NackError extends BackupError {
  constructor(readonly reason: string, action: 'export' | 'restore') {
    super(nackRefusalMessage(new TextEncoder().encode(reason), action, true)
      || `The signer refused the ${action}.`)
  }
}

/** Marks an export the board says changed underneath us. */
class ChangedError extends BackupError {}

async function exportStreamed(
  t: BackupTransport,
  first: { type: number; payload: Uint8Array },
  sleep: (ms: number) => Promise<void>,
  onProgress?: (done: number, total: number) => void,
): Promise<Record<string, unknown>> {
  const begin = decodeExportBegin(first.payload)
  if (!begin) throw new BackupError('The signer sent a backup this version of Sapwood cannot read. Update Sapwood, then try again.')
  const { session, manifest } = begin
  if (manifest.records > MAX_DECLARED_RECORDS || manifest.bytes < manifest.records * 3 || manifest.bytes > manifest.records * MAX_RECORD_BYTES) {
    throw new BackupError('The signer described a backup that cannot be right, so Sapwood stopped. Nothing was saved.')
  }
  const kept: Uint8Array[] = []
  let have = 0
  let from = 0
  let chunks = 0
  while (from !== END_OF_STREAM) {
    // The cursor must move forward, so a board cannot keep us here.
    if (chunks++ > manifest.records) throw new BackupError('The signer kept sending the backup without finishing it. Nothing was saved.')
    let resp: { type: number; payload: Uint8Array } | null = null
    for (let tries = 0; resp === null; tries++) {
      try {
        resp = await step(t, buildFrame(FrameType.BACKUP_CHUNK_REQUEST, encodeChunkRequest(session, from)), [FrameType.BACKUP_CHUNK], STEP_TIMEOUT_MS, 'export')
      } catch (e) {
        if (e instanceof NackError && /^backup changed/i.test(e.reason)) throw new ChangedError(e.message)
        if (e instanceof NackError && /^low memory/i.test(e.reason) && tries < LOW_MEMORY_RETRIES) {
          await sleep(LOW_MEMORY_PAUSE_MS)
          continue
        }
        throw e
      }
    }
    const chunk = decodeExportChunk(resp.payload)
    if (!chunk) throw new BackupError('The signer sent a part of the backup that could not be read. Nothing was saved.')
    if (!bytesEqual(chunk.session, session) || chunk.from !== from) {
      throw new BackupError('The signer sent a part of the backup out of turn. Nothing was saved. Try the export again.')
    }
    if (chunk.next !== END_OF_STREAM && (chunk.next <= from || chunk.next > manifest.records)) {
      throw new BackupError('The signer sent a part of the backup out of order. Nothing was saved. Try the export again.')
    }
    if (have + chunk.records.length > manifest.bytes) {
      throw new BackupError('The signer sent more backup data than it said it would. Nothing was saved.')
    }
    let count: number
    try { count = splitRecords(chunk.records).length } catch { count = -1 }
    if (count !== (chunk.next === END_OF_STREAM ? manifest.records : chunk.next) - from) {
      throw new BackupError('The signer sent a part of the backup that does not add up. Nothing was saved. Try the export again.')
    }
    kept.push(chunk.records)
    have += chunk.records.length
    from = chunk.next
    onProgress?.(chunks, manifest.records)
  }
  // Close the session. The stream is already whole, so a board that has
  // ended it itself is not a failure.
  try {
    await t.sendAndReceive(
      buildFrame(FrameType.BACKUP_CHUNK_REQUEST, encodeChunkRequest(session, END_OF_STREAM)),
      [FrameType.ACK, FrameType.NACK],
      STEP_TIMEOUT_MS,
    )
  } catch { /* nothing left to protect */ }
  const stream = new Uint8Array(have)
  let at = 0
  for (const part of kept) { stream.set(part, at); at += part.length }
  // The manifest first, then the parse: nothing is read from a stream that is
  // not the one the board declared.
  try {
    return assembleExport(stream, manifest)
  } catch {
    throw new BackupError('The backup did not arrive whole or intact, so Sapwood discarded it. Nothing was saved. Try the export again.')
  }
}

/**
 * Read the full backup from the device. A board that lists `backup_stream_v1`
 * is asked for a record stream (0x50 with `[0x01]`, or `[0x02]` when it also
 * lists `backup_personas_v1`, then 0x69 chunk requests), checked against its
 * manifest and rebuilt as the v1 file, with each identity's `personas` when
 * the stream carried them; any other board
 * gets the empty 0x50 and answers one frame, exactly as before. Either way the
 * owner confirms on the button. Resolves with the plaintext payload, or throws
 * {@link BackupError}. A partial backup is never returned.
 */
export async function exportBackup(t: BackupTransport, options: TransferOptions = {}): Promise<BackupPayload> {
  const info = options.streams === undefined ? await readBackupInfo(t) : null
  const streams = options.streams ?? info?.streams ?? false
  const personas = streams && (options.personas ?? info?.personas ?? false)
  if (!streams) return exportOneFrame(t, options.updatesPaused)
  const sleep = options.sleep ?? defaultSleep
  for (let attempt = 0; ; attempt++) {
    const first = await t.sendAndReceive(
      buildBackupExportStreamRequest(personas ? STREAM_VERSION_PERSONAS : undefined),
      [FrameType.BACKUP_STREAM_BEGIN, FrameType.BACKUP_EXPORT_RESPONSE, FrameType.NACK],
      BUTTON_TIMEOUT_MS,
    )
    if (first.type === FrameType.NACK) throw new BackupError(exportRefusalMessage(first.payload, true))
    if (first.type === FrameType.BACKUP_EXPORT_RESPONSE) return parseBackupPayload(first.payload)
    try {
      const assembled = await exportStreamed(t, first, sleep, options.onProgress)
      return parseBackupPayload(encoder.encode(JSON.stringify(assembled)))
    } catch (e) {
      // Each restart is a new card and a new hold on the board.
      if (e instanceof ChangedError && attempt < EXPORT_RESTARTS) continue
      if (e instanceof ChangedError) {
        throw new BackupError('The signer\u2019s pairings kept changing during the export. Leave the signer alone while it exports, then try again.')
      }
      throw e
    }
  }
}

async function exportOneFrame(t: BackupTransport, updatesPaused?: boolean): Promise<BackupPayload> {
  const resp = await t.sendAndReceive(
    buildBackupExportRequest(),
    [FrameType.BACKUP_EXPORT_RESPONSE, FrameType.NACK],
    BUTTON_TIMEOUT_MS,
  )
  if (resp.type !== FrameType.BACKUP_EXPORT_RESPONSE) {
    throw new BackupError(exportRefusalMessage(resp.payload, false, updatesPaused))
  }
  return parseBackupPayload(resp.payload)
}

/** How a backup master lines up against the device on restore. */
export interface MasterMatch {
  pubkey: string
  label: string
  slots: number
  matched: boolean
  /** Personas the backup holds for this identity. Absent when the backup has
   *  no persona list for it at all. */
  personas?: number
  /** True when the backup has a persona list for this identity that could not
   *  be read, so its personas are not restored. */
  personasUnreadable?: true
}

/** A provisioned master, as needed to match a backup against the device. */
export interface DeviceMaster {
  pubkeyHex: string
  label: string
}

/**
 * Line a backup up against the masters the device currently holds. Only slots
 * for a master whose pubkey is still provisioned can be restored; the rest are
 * reported as skipped so the UI can say why. Pure — no device involved.
 */
export function matchBackup(
  payload: BackupPayload,
  deviceMasters: DeviceMaster[],
): { matched: BackupMaster[]; report: MasterMatch[] } {
  const present = new Set(deviceMasters.map((m) => m.pubkeyHex.toLowerCase()))
  const matched: BackupMaster[] = []
  const report: MasterMatch[] = []
  for (const master of payload.masters) {
    const isMatched = present.has(master.pubkey.toLowerCase())
    const row: MasterMatch = {
      pubkey: master.pubkey,
      label: master.label,
      slots: master.connection_slots.length,
      matched: isMatched,
    }
    if (master.personas !== undefined) {
      row.personas = personasOf(master).length
      if (master.personas === null) row.personasUnreadable = true
    }
    report.push(row)
    if (isMatched) matched.push(master)
  }
  return { matched, report }
}

// --- refusal reasons ---

const PERSONA_MISMATCH = 'The signer could not check the personas in this backup against its identity, so it restored nothing. The identity may be locked (unlock it and try again), it may have been set up again a different way, or the backup may not be for it. Nothing was changed. You can restore the app pairings without the personas, but that asks you to confirm on the signer again.'
const PERSONA_ROOM = 'The signer has no room for the personas in this backup, or its persona storage needs repair first. If the signer screen asks you to restart it, restart it and try again; if it says to retry, try the same backup again. Signers hold different numbers of personas, so a backup from a signer with more personas than this one holds cannot be restored in full. Nothing was changed. You can restore the app pairings without the personas; apps paired to those personas will not answer until the personas exist on this signer. Or remove personas the signer no longer needs, then try again.'

/**
 * Why the signer refused a restore: the byte after 0x00 in
 * BACKUP_IMPORT_RESPONSE (heartwood_common::backup::ImportRefusal). Firmware
 * before these sent the 0x00 alone. Every refusal used to read as "confirm the
 * prompt", including a restore the owner had approved that then ran out of
 * storage.
 */
const IMPORT_REFUSALS: Record<number, string> = {
  // 1 is worded in importRefusalMessage: some boards have no update to install.
  2: 'This backup holds no app pairings to restore.',
  // 3 is worded in importRefusalMessage: it names a number only when the board reported it.
  4: 'The signer refused a pairing in this backup that fails its safety checks. Nothing was changed.',
  5: 'This backup lists the same identity twice, so the signer refused it. Nothing was changed.',
  6: 'None of the backup’s identities are on this signer. Re-provision them first, then import.',
  7: 'The restore was declined on the signer, or its prompt timed out. Nothing was changed.',
  8: 'The signer could not save the pairings and put everything back as it was. Nothing was changed. Try the restore again; if it keeps failing, restart the signer first.',
  9: 'The signer could not store the pairings, and could not confirm the old ones were put back. Restart it, check its app pairings, and import again.',
  10: 'The backup did not reach the signer whole, so it refused it. Nothing was changed. Try the restore again.',
  11: 'The signer is short of memory to hold this restore. Nothing was changed. Close any other work on the signer, restart it if it keeps happening, then try again.',
  12: PERSONA_MISMATCH,
  13: PERSONA_ROOM,
}

const PAUSED = 'updates for this board are paused'

/** The owner-facing reason for a refused BACKUP_IMPORT_RESPONSE payload. */
export function importRefusalMessage(payload: Uint8Array, maxClientSlots?: number | null, paused = false): string {
  if (payload.length > 1 && payload[1] === 1) {
    return `The signer could not read this backup. ${paused ? `Newer firmware may read it, but ${PAUSED}.` : 'Update its firmware, then try again.'}`
  }
  if (payload.length > 1 && payload[1] === 3) {
    // The limit is the board's own (16 on older firmware, 32 on newer): name it
    // only when it was read, never a number Sapwood cannot know.
    return `This backup holds more app pairings for one identity than the signer can store${typeof maxClientSlots === 'number' ? ` (${maxClientSlots})` : ''}.`
  }
  const reason = payload.length > 1 ? IMPORT_REFUSALS[payload[1]!] : undefined
  return reason ?? 'The signer did not restore the backup. If it showed a prompt, it was declined or timed out; if its screen flashed red, it could not store the pairings.'
}

const NOT_PAIRED = 'This browser is not paired to the signer over USB, so it refused. Reconnect and try again.'

/** A NACK's reason text, mapped to what the owner should do. `streams` is
 *  whether the board streams backups: true or false once known, undefined when not. */
function nackRefusalMessage(payload: Uint8Array, action: 'export' | 'restore', streams?: boolean, paused = false): string {
  const reason = decoder.decode(payload).trim()
  if (/bridge auth required/i.test(reason)) return NOT_PAIRED
  if (/approval on screen/i.test(reason)) return `The signer is showing another approval. Answer it on the signer, then try the ${action} again.`
  if (/backup (pairing|identity) too large/i.test(reason)) {
    // The firmware names the identity and slot; pass them on as it wrote them.
    return `The signer cannot send one of its app pairings or identities because its name or label is too long (${reason.replace(/^backup /i, '')}). Shorten it on the signer, then try again.`
  }
  if (/backup too large/i.test(reason)) {
    return streams === false && !paused
      ? 'The signer\u2019s backup is too big to send in one go over USB. Update the signer\u2019s firmware, which can send it in parts, then try again.'
      : 'The signer\u2019s backup is too big to send in one go over USB. Remove app pairings or identities it no longer needs, then try again.'
  }
  if (/backup session unknown/i.test(reason)) return `The signer ended the ${action} because it waited or took too long (it allows a few minutes in all). Nothing was changed. Try the ${action} again.`
  if (/backup changed/i.test(reason)) return 'The signer\u2019s pairings changed during the export. Try the export again.'
  if (/bad backup cursor/i.test(reason)) return `The signer and Sapwood lost their place in the ${action}. Nothing was changed. Try again.`
  if (/low memory/i.test(reason)) return `The signer is short of memory for the ${action}. Nothing was changed. Try again in a moment.`
  if (/export failed on the board/i.test(reason)) return 'The signer could not finish reading its pairings for the export. Try again; if it keeps failing, restart the signer.'
  if (/declined/i.test(reason)) return `The ${action} was declined on the signer, or its prompt timed out. Nothing was changed.`
  if (reason) return `The signer refused the ${action}: ${reason}.`
  return ''
}

/** The owner-facing reason for a NACKed BACKUP_EXPORT_REQUEST. */
export function exportRefusalMessage(payload: Uint8Array, streams?: boolean, paused = false): string {
  // Firmware before reason texts NACKed empty both for "not paired" and for
  // "declined", so the old two-way message is the fallback.
  return nackRefusalMessage(payload, 'export', streams, paused)
    || 'The signer refused the export. If it showed a prompt, confirm it with the button; if it showed nothing, this browser is not paired to it over USB (the export needs an authenticated bridge session).'
}

/** How to restore. */
export interface ImportOptions extends TransferOptions {
  /** False sends the backup without its bridge secret, so the signer keeps
   *  its current USB pairing and skips the "Replace bridge secret?" prompt.
   *  Default true. */
  keepBridgeSecret?: boolean
  /** The signer's pairing limit per identity, when it was read (FIRMWARE_INFO's
   *  `max_client_slots`, 16 if absent). Only used to word refusal 3. */
  maxClientSlots?: number | null
  /** The owner chose to restore the pairings without the personas in the
   *  backup. The stream sent is then the version 1 stream, as before personas
   *  existed. Without it, a backup that carries personas is never sent to a
   *  signer that cannot take them: {@link PersonaRestoreError} is thrown first. */
  withoutPersonas?: boolean
}

/** The result of a restore: how many slots were sent, and the per-master report. */
export interface ImportResult {
  restored: number
  /** Persona records sent. The signer adds the ones it did not already hold, so
   *  this is what was offered, not what was added. */
  personas: number
  /** Readable personas in the matched identities that were left out because
   *  the owner chose to restore without them. */
  personasLeftOut: number
  masters: MasterMatch[]
}

/** Why a persona-carrying restore did not go ahead. Nothing was sent or
 *  changed. The owner may retry with `withoutPersonas`. */
export type PersonaIssue =
  /** The signer's firmware cannot take personas in a backup. */
  | 'unsupported'
  /** Refusal 12: a persona does not re-derive to its pubkey. */
  | 'mismatch'
  /** Refusal 13: the signer has no room for them. */
  | 'room'
  /** Sapwood cannot send them: more than any signer holds, a record too long, or a key twice. */
  | 'unsendable'

export class PersonaRestoreError extends BackupError {
  constructor(readonly issue: PersonaIssue, readonly personas: number, paused = false) {
    super(personaIssueMessage(issue, personas, paused))
    this.name = 'PersonaRestoreError'
  }

  /** Whether restoring without the personas is the way on. Always: a backup
   *  from a bigger signer must still be able to restore its pairings. Kept as
   *  a getter so the screen and the CLI follow one rule. */
  get canRestoreWithout(): boolean {
    return true
  }
}

function personaIssueMessage(issue: PersonaIssue, personas: number, paused: boolean): string {
  switch (issue) {
    case 'unsupported':
      return `This backup holds ${personas} persona${personas === 1 ? '' : 's'}, but this signer\u2019s firmware cannot restore personas, so ${personas === 1 ? 'it' : 'they'} will not be restored. ${paused
        ? `Newer firmware can restore them, but ${PAUSED}.`
        : `Update the signer\u2019s firmware to restore ${personas === 1 ? 'it' : 'them'}.`} Nothing was sent.`
    case 'mismatch':
      return PERSONA_MISMATCH
    case 'room':
      return PERSONA_ROOM
    case 'unsendable':
      return 'This backup holds personas Sapwood cannot send: more than any signer holds, one that is too long, or a key listed twice. Nothing was sent. You can restore the app pairings without the personas.'
  }
}

/**
 * Restore a backup onto the device. Filters to masters the device still holds,
 * sends BACKUP_IMPORT_REQUEST, and waits for the owner to confirm on the button.
 * Throws {@link BackupError} if nothing matches, or the signer refuses.
 */
export async function importBackup(
  t: BackupTransport,
  payload: BackupPayload,
  deviceMasters: DeviceMaster[],
  options: ImportOptions = {},
): Promise<ImportResult> {
  const { matched, report } = matchBackup(payload, deviceMasters)
  if (matched.length === 0) {
    throw new BackupError('None of the backup’s identities are on this signer. Re-provision them first, then import.')
  }
  // The device drops the note inventory on import anyway (it is exported by
  // the board, not restored to it), and BACKUP_IMPORT_REQUEST has a 32 KB
  // frame budget the inventory would eat into for nothing. Strip it here so
  // masters and slots are the only thing sent.
  const { note_inventory: _inventory, note_inventory_unreadable: _unreadable, persona_registry_unreadable: _registry, ...withoutInventory } = payload
  const info = options.streams === undefined ? await readBackupInfo(t) : null
  const streams = options.streams ?? info?.streams ?? false
  const boardPersonas = streams && (options.personas ?? info?.personas ?? false)
  const maxClientSlots = options.maxClientSlots ?? info?.maxClientSlots ?? null
  const carried = matched.reduce((total, master) => total + personasOf(master).length, 0)
  // A signer that cannot take personas is only ever sent what it always was:
  // the owner has to say so first, and then `personas` is stripped from the
  // masters, so the bytes of a version 1 stream and of the one-frame import
  // are those of the same backup without personas.
  if (carried > 0 && !boardPersonas && !options.withoutPersonas) throw new PersonaRestoreError('unsupported', carried, options.updatesPaused)
  const sendPersonas = boardPersonas && !options.withoutPersonas
  // Without the bridge secret the signer skips its second prompt
  // ("Replace bridge secret?") and keeps the USB pairing it has.
  const filtered: BackupPayload = {
    ...withoutInventory,
    masters: sendPersonas ? matched : matched.map(({ personas: _personas, ...master }) => master),
    bridge_secret: options.keepBridgeSecret === false ? '' : withoutInventory.bridge_secret,
  }
  if (sendPersonas && payload.persona_registry_unreadable) filtered.persona_registry_unreadable = payload.persona_registry_unreadable
  if (streams) {
    await importStreamed(t, filtered, { ...options, maxClientSlots }, sendPersonas)
  } else {
    const json = encoder.encode(JSON.stringify(filtered))
    if (json.length > MAX_PAYLOAD) {
      throw new BackupError(`This backup is too big for the signer's firmware to restore in one go. ${options.updatesPaused
        ? `Newer firmware takes it in parts, but ${PAUSED}.`
        : 'Update the signer\'s firmware, then try again.'} Nothing was sent.`)
    }
    const resp = await t.sendAndReceive(
      buildBackupImportRequest(JSON.stringify(filtered)),
      [FrameType.BACKUP_IMPORT_RESPONSE, FrameType.NACK],
      BUTTON_TIMEOUT_MS,
    )
    if (resp.type === FrameType.NACK) {
      throw new BackupError(nackRefusalMessage(resp.payload, 'restore', false, options.updatesPaused))
    }
    if (resp.payload[0] !== 0x01) {
      throw new BackupError(importRefusalMessage(resp.payload, maxClientSlots, options.updatesPaused))
    }
  }
  const restored = matched.reduce((total, master) => total + master.connection_slots.length, 0)
  return { restored, personas: sendPersonas ? carried : 0, personasLeftOut: sendPersonas ? 0 : carried, masters: report }
}

/** Raised inside {@link importStreamed} when the board has lost the session. */
class SessionGoneError extends BackupError {}

/** One import attempt: BEGIN, every chunk, COMMIT. Resolves on a restore, throws otherwise. */
async function importAttempt(
  t: BackupTransport,
  stream: Uint8Array,
  manifest: Manifest,
  options: ImportOptions,
  sleep: (ms: number) => Promise<void>,
  personas: number | null,
): Promise<void> {
  const answer = (payload: Uint8Array): void => {
    if (payload[0] === 0x01) return
    // Only a version 2 stream can be refused for its personas.
    if (personas !== null && payload.length > 1 && (payload[1] === 12 || payload[1] === 13)) {
      throw new PersonaRestoreError(payload[1] === 12 ? 'mismatch' : 'room', personas)
    }
    throw new BackupError(importRefusalMessage(payload, options.maxClientSlots, options.updatesPaused))
  }
  const guard = async (frame: Uint8Array, expected: FrameTypeValue[], timeoutMs: number) => {
    try {
      return await step(t, frame, expected, timeoutMs, 'restore')
    } catch (e) {
      if (e instanceof NackError && /^backup session unknown/i.test(e.reason)) throw new SessionGoneError(e.message)
      throw e
    }
  }
  const reply = await guard(
    buildFrame(FrameType.BACKUP_IMPORT_BEGIN, encodeImportBegin(manifest, personas ?? undefined)),
    [FrameType.BACKUP_IMPORT_ACK, FrameType.BACKUP_IMPORT_RESPONSE],
    STEP_TIMEOUT_MS,
  )
  if (reply.type === FrameType.BACKUP_IMPORT_RESPONSE) return answer(reply.payload)
  const ack = decodeImportAck(reply.payload)
  if (!ack) throw new BackupError('The signer answered the restore in a way Sapwood cannot read. Nothing was changed.')
  const budget = Math.min(Math.max(ack.budget, 1), IMPORT_BUDGET)
  const ranges = chunkRanges(stream, budget)
  let next = ack.next
  let sends = 0
  // Chunks go back to back: the board's session has an idle end and a lifetime.
  while (next < manifest.records) {
    const range = ranges.find((r) => r.from === next)
    if (!range) throw new BackupError('The signer asked to resume in the middle of a part. Nothing was changed. Try the restore again.')
    if (++sends > 2 * ranges.length) throw new BackupError('The restore is not getting anywhere. Nothing was changed. Try again.')
    const resp = await guard(
      buildFrame(FrameType.BACKUP_IMPORT_CHUNK, encodeImportChunk(ack.session, range.from, stream.subarray(range.start, range.end))),
      [FrameType.BACKUP_IMPORT_ACK, FrameType.BACKUP_IMPORT_RESPONSE],
      STEP_TIMEOUT_MS,
    )
    if (resp.type === FrameType.BACKUP_IMPORT_RESPONSE) return answer(resp.payload)
    const acked = decodeImportAck(resp.payload)
    if (!acked || !bytesEqual(acked.session, ack.session)) {
      throw new BackupError('The signer answered the restore out of turn. Nothing was changed. Try again.')
    }
    next = acked.next
    options.onProgress?.(Math.min(next, manifest.records), manifest.records)
  }
  for (let tries = 0; ; tries++) {
    try {
      const resp = await guard(
        buildFrame(FrameType.BACKUP_IMPORT_COMMIT, ack.session),
        [FrameType.BACKUP_IMPORT_RESPONSE],
        COMMIT_TIMEOUT_MS,
      )
      return answer(resp.payload)
    } catch (e) {
      // A card of the board's own is up: its staging stays for now, so ask again.
      if (e instanceof NackError && /^approval on screen/i.test(e.reason) && tries < COMMIT_RETRIES) {
        await sleep(COMMIT_PAUSE_MS)
        continue
      }
      throw e
    }
  }
}

async function importStreamed(t: BackupTransport, filtered: BackupPayload, options: ImportOptions, withPersonas: boolean): Promise<void> {
  let built: { stream: Uint8Array; manifest: Manifest; personas: number }
  try {
    built = importStream(filtered, withPersonas ? STREAM_VERSION_PERSONAS : undefined)
  } catch (e) {
    if (e instanceof PersonaStreamError) {
      throw new PersonaRestoreError('unsendable', filtered.masters.reduce((total, m) => total + personasOf(m).length, 0))
    }
    if (e instanceof RecordTooLargeError) {
      throw new BackupError(`The backup holds ${e.slotIndex === null ? 'an identity' : 'an app pairing'} the signer cannot take because its label is too long (identity ${e.masterSlot}${e.slotIndex === null ? '' : `, slot ${e.slotIndex}`}). Nothing was sent.`)
    }
    throw e
  }
  const sleep = options.sleep ?? defaultSleep
  for (let attempt = 0; ; attempt++) {
    try {
      return await importAttempt(t, built.stream, built.manifest, options, sleep, withPersonas ? built.personas : null)
    } catch (e) {
      // The board dropped the session (idle end or its lifetime): start again from BEGIN.
      if (e instanceof SessionGoneError && attempt < IMPORT_RESTARTS) continue
      throw e
    }
  }
}

// --- encrypted envelope ---

function assertBound(name: keyof typeof KDF_BOUNDS, value: unknown): number {
  const [min, max] = KDF_BOUNDS[name]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BackupError(`The backup file has an out-of-range ${name}.`)
  }
  return value
}

/**
 * Encrypt a backup payload into an envelope safe to store or download. Derives
 * the key from the passphrase with Argon2id, then seals the payload JSON with
 * XChaCha20-Poly1305. Params default to heartwoodd's; a lighter set can be
 * passed (tests), and they are recorded so decrypt is self-describing.
 */
export function encryptBackup(
  payload: BackupPayload,
  passphrase: string,
  params: KdfParams = DEFAULT_KDF_PARAMS,
): BackupEnvelope {
  return sealJson(payload, passphrase, params)
}

/** The envelope of {@link encryptBackup}, around any JSON. */
export function sealJson(value: unknown, passphrase: string, params: KdfParams = DEFAULT_KDF_PARAMS): BackupEnvelope {
  if (!passphrase) throw new BackupError('A passphrase is required to encrypt the backup.')
  const salt = randomBytes(24)
  const nonce = randomBytes(24)
  const key = argon2id(encoder.encode(passphrase), salt, {
    t: params.t_cost,
    m: params.m_cost,
    p: params.p_cost,
    dkLen: 32,
  })
  const plaintext = encoder.encode(JSON.stringify(value))
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(plaintext)
  return {
    version: 1,
    kdf: 'argon2id',
    kdf_params: { ...params },
    salt: toBase64(salt),
    nonce: toBase64(nonce),
    ciphertext: toBase64(ciphertext),
  }
}

/** Parse untrusted JSON into a validated {@link BackupEnvelope}, or throw. */
export function parseBackupEnvelope(text: string): BackupEnvelope {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new BackupError('That is not a valid backup file.')
  }
  const e = parsed as Record<string, unknown>
  if (!e || typeof e !== 'object') throw new BackupError('That is not a valid backup file.')
  if (e.version !== 1) throw new BackupError('Unsupported backup file version.')
  if (e.kdf !== 'argon2id') throw new BackupError('Unsupported backup key-derivation.')
  const params = e.kdf_params as Record<string, unknown> | undefined
  if (!params || typeof params !== 'object') throw new BackupError('The backup file is missing its KDF parameters.')
  const kdf_params: KdfParams = {
    m_cost: assertBound('m_cost', params.m_cost),
    t_cost: assertBound('t_cost', params.t_cost),
    p_cost: assertBound('p_cost', params.p_cost),
  }
  if (typeof e.salt !== 'string' || typeof e.nonce !== 'string' || typeof e.ciphertext !== 'string') {
    throw new BackupError('The backup file is missing its ciphertext.')
  }
  return { version: 1, kdf: 'argon2id', kdf_params, salt: e.salt, nonce: e.nonce, ciphertext: e.ciphertext }
}

/**
 * Decrypt an envelope back to its payload. Reads the KDF params from the
 * envelope (bounded), re-derives the key, and opens the ciphertext. A wrong
 * passphrase or a tampered file fails the Poly1305 tag and throws.
 */
export function decryptBackup(envelope: BackupEnvelope, passphrase: string): BackupPayload {
  return parseBackupPayload(openSealed(envelope, passphrase))
}

/** The JSON bytes in an envelope, whatever they hold. */
export function openSealed(envelope: BackupEnvelope, passphrase: string): Uint8Array {
  const salt = fromBase64(envelope.salt)
  const nonce = fromBase64(envelope.nonce)
  const ciphertext = fromBase64(envelope.ciphertext)
  const key = argon2id(encoder.encode(passphrase), salt, {
    t: envelope.kdf_params.t_cost,
    m: envelope.kdf_params.m_cost,
    p: envelope.kdf_params.p_cost,
    dkLen: 32,
  })
  try {
    return xchacha20poly1305(key, nonce).decrypt(ciphertext)
  } catch {
    throw new BackupError('Wrong passphrase, or the backup file is corrupt.')
  }
}
