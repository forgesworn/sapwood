// The connected signer as every screen sees it: one reactive object, its log, its
// activity, and the errors shown for it. It is changed by device.svelte.ts and the
// files which that re-exports.
import type { BridgeBackup, BridgeSigner } from './http.js'
import type { ConnectSlot, MasterInfo, PendingApproval } from './types.js'
import { bridgeSignerLocked } from './locked.js'
import { kindLabel } from './kinds.js'
import { markPairingBackupStale } from './pairing-backup.js'
import type { UsbNetworkState } from './network-config.js'

export type TransportMode = 'none' | 'serial' | 'http' | 'relay'

/** An app as it was listed. A disconnect takes it off the list, and repeating
 *  one the signer could not save still has to name it. */
export interface ListedApp {
  /** The identity whose list it was on. */
  npub: string
  slotIndex: number
  label: string
  fingerprint?: string
  /** The key it last connected with, which is all a Pi knows it by. */
  pubkey?: string | null
}

export interface StorageNotice {
  npub: string
  message: string
  /** The disconnect to ask for again, when that may save it. */
  repeat: ListedApp | null
}

/** Live device status reported by a wifi device over the relay (kind 24134). */
export interface RelayStatus {
  master_count: number
  slots: number
  mode: string
  relay: string
  capabilities: string[]
  /** Seconds since the signer booted (absent on older firmware). */
  uptime_s?: number
  /** Why the chip last reset: software-restart is deliberate; panic,
   *  watchdog and brownout are crashes worth investigating. */
  last_reset?: string
  /** What the signer was doing when it last crashed (only after a crash
   *  reset that left a breadcrumb), e.g. 'relay sign_event kind 1059'. */
  crashed_during?: string
  /** Total free heap (bytes). */
  free_heap?: number
  /** Largest single free block (bytes). Much smaller than free_heap means a
   *  fragmented heap — the condition behind the bulk-decrypt crashes. */
  largest_free_block?: number
  /** Whether runtime logging is dropped to warnings (calms activity LEDs
   *  wired to the log UART). */
  log_quiet?: boolean
  /** Whether the screen is turned through 180 degrees (absent on older
   *  firmware). */
  display_flip?: boolean
  /** Running firmware version (absent on older firmware). */
  version?: string
  /** Board identifier, e.g. 'tdisplay' (absent on older firmware). */
  board?: string
  /** Set when the signer trimmed this poll to the vital fields (dropping the
   *  request log and relay lists) because its heap was too fragmented to
   *  transport the full status. Telemetry degraded gracefully rather than the
   *  signer crashing; the full status returns once the heap recovers. */
  truncated?: boolean
  /** NVS entry-table stats (identity & app storage; null when the stats API
   *  failed on-device, absent on older firmware). */
  nvs?: { used_entries: number; free_entries: number; total_entries: number } | null
  /** Persona registry ceiling for this board (absent on older firmware). */
  max_personas?: number
  /** Pairings one identity can hold (full status only; absent means 16, all
   *  that older firmware supports). */
  max_client_slots?: number
  /** How the signer's seeds are protected at rest (plan G2; absent on
   *  firmware before #192, released beta.17 does not send it). `"encrypted"`
   *  means sealed, but which secret (PIN or vault) is unknown. Device
   *  operator only: never sent to a per-identity delegate. */
  at_rest?: string
  /** How many phones can unlock this board (plan G2; absent alongside
   *  `at_rest` on older firmware). `null` means a present phone record is
   *  damaged, not that there are none; always `0` once `at_rest` is
   *  `"none"`. Device operator only. */
  unlock_phone_count?: number | null
}

export interface RelayAuditEntry {
  seq?: unknown
  method?: unknown
  label?: unknown
  client?: unknown
  kind?: unknown
  preview?: unknown
  outcome?: unknown
}

export interface SignerActivityEntry {
  id: string
  at: string
  source: 'relay-audit' | 'device-log'
  method: string
  outcome: string
  action: string
  app: string
  client: string
  kind: number | null
  kindText: string
  preview: string
}

export interface PendingClient {
  pubkey: string
  firstSeen: string
  lastSeen: string
  attempts: number
}

export const device = $state({
  connected: false,
  mode: 'none' as TransportMode,
  portInfo: '',
  /** heartwoodd with no board behind it. It has no button, screen or cable:
   *  what it must ask about waits in Sapwood for approval. */
  softwareSigner: false,
  masters: [] as MasterInfo[],
  slots: [] as ConnectSlot[],
  /** Bunker links captured at create time, keyed by slot index. Updated WiFi
   *  firmware can re-issue pending links over operator management; this cache
   *  keeps the common same-session copy path instant. */
  slotUris: {} as Record<number, string>,
  pendingClients: [] as PendingClient[],
  approvals: [] as PendingApproval[],
  selectedSlot: 0,
  logs: [] as string[],
  signerActivity: [] as SignerActivityEntry[],
  /** Why something the owner asked for did not happen, or what the cable
   *  reported. Stays until it is dismissed, an app or the device is changed
   *  again, or the connection ends. */
  error: null as string | null,
  /** WiFi or a bridge: why the last status read failed, until one works. Kept
   *  apart from `error`, so the polling neither hides nor clears it. */
  statusError: null as string | null,
  /** When set, the signer is waiting on a physical button hold and this is the
   *  instruction to show (e.g. the one-time USB pairing). Cleared when done. */
  awaitingButton: null as string | null,
  /** A bridge: a request is waiting for the signer to finish another one, which
   *  may need its button. */
  signerBusy: false,
  /** A change the signer made but could not fully save. Kept apart from
   *  `error`, which the next app change clears: after a restart a
   *  disconnected app may have its access back. */
  storageNotice: null as StorageNotice | null,
  /** "Disconnect all apps" that had to stop, for the identity `npub`. Kept
   *  apart from `error` too: some of its apps may still have access. */
  revokeAllStopped: null as { npub: string; message: string } | null,
  /** Sapwood let go of the cable after a minute with nothing happening, so
   *  other tools can open the port. The connect screen says so. */
  idleReleased: false,
  /** The signer's last WiFi-join failure reason, lifted out of the log stream so
   *  it can be surfaced instead of buried. Cleared once WiFi comes up. */
  wifiJoinError: null as string | null,
  bridgeInfo: null as Record<string, unknown> | null,
  /** What the bridge says its signer is. Null if it does not. */
  bridgeSigner: null as BridgeSigner | null,
  /** What the bridge says of the backups it makes of its board. Null if it does not. */
  bridgeBackup: null as BridgeBackup | null,
  /** A bridge: whether this connection has read the identities yet. Until it
   *  has, none listed does not mean the signer has none. */
  identitiesRead: false,
  relayStatus: null as RelayStatus | null,
  /** Relay: the relays this signer is reachable on (set on a relay connect). A
   *  nostrconnect app can only pair when it shares one of these. */
  relays: [] as string[],
  /** Relay: exact active relays read back through authenticated management.
   * `relays` may temporarily be an A+B recovery union; only this device-proven
   * set is safe to export in a phone handoff. Null means not proven yet. */
  relayConfiguredRelays: null as string[] | null,
  /** Relay: the operator pubkey Sapwood signs management with (must match the device's baked op_mgmt). */
  operatorPub: '',
  /** Exact relay-management target, independent of the display/master response. */
  relayDevicePub: '',
  /** Monotonic local connection epoch. Async UI reads bind to this so a late
   * response from a prior transport cannot populate a newly connected signer. */
  connectionGeneration: 0,
  /** USB-direct: true once the bridge session is authenticated (client mgmt allowed). */
  bridgeAuthed: false,
  /** USB-direct: the signer refused this browser's USB pairing because it is
   *  paired to another browser or bridge. Drives the hand-over offer. */
  usbPairingRefused: false,
  /** USB-direct: the signer's usb_move_v1 state, read by `refreshUsbMoveState`.
   *  Null until read; `supported: false` for firmware without it. */
  usbMove: null as { supported: boolean; required: boolean; operatorPubHex: string | null } | null,
  /** HTTP: the bridge answered 401 — it requires an API token we do not have
   *  (or it rejected ours). Drives the token-entry prompt. */
  apiTokenRequired: false,
  /** HTTP: the last token the operator entered was rejected, so the prompt
   *  re-opens with a "wrong token" error rather than the first-run copy. */
  apiTokenRejected: false,
  /** USB-direct: probing whether the freshly-connected device answers frames. */
  usbProbing: false,
  /** USB-direct: device is connected at the port level but answers no frames.
   *  Firmware v0.9.10+ serves USB in every mode, so silence now means older
   *  WiFi firmware (whose relay loop ignored the cable), a device still
   *  booting, or a port that isn't a signer. Drives the retry / "manage over
   *  WiFi" guidance. */
  usbSilent: false,
  /** Relay: a locked WiFi signer asking for its vault key (kind 24135).
   *  `unlockPub` is the announcement's one-time author pubkey — the NIP-44
   *  delivery target. Re-announced roughly every 60s while locked, so
   *  `lastSeen` going stale means the signer unlocked (or went quiet). */
  vaultUnlockRequest: null as { unlockPub: string; operatorPub: string; lastSeen: number } | null,
  /** Relay: the signer we tried to reach and could not, because it is locked.
   *  A locked signer never completes the management handshake, so `mode`
   *  stays 'none' and nothing else remembers who we were dialling; the unlock
   *  banner and the post-delivery reconnect both need it. */
  vaultRelayTarget: null as { pubHex: string; relays: string[]; label?: string } | null,
  /** Relay: after a vault-key delivery, the automatic reconnect that waits for
   *  the signer to unseal and rejoin its relays. `attempt` counts dials. */
  vaultReconnect: null as { attempt: number; startedAt: number } | null,
  /** Exact state read from the attached signer; never contains a password. */
  usbNetworkState: null as UsbNetworkState | null,
  usbNetworkSupport: 'unknown' as 'unknown' | 'supported' | 'unsupported',
  /** USB: pairings one identity can hold, from FIRMWARE_INFO's
   *  `max_client_slots` (16 when the board answered without it). Null until a
   *  FIRMWARE_INFO read succeeds on this connection. */
  maxClientSlots: null as number | null,
})

const MAX_LOG_LINES = 500
const MAX_ACTIVITY_LINES = 100
let signerActivitySeq = 0

/** Why a bridge's last read of each list failed. It reads them in turn, so
 *  with one reason for both, reading one would hide what is wrong with the other. */
const bridgeReads: Record<'identities' | 'apps', string | null> = { identities: null, apps: null }

/** What a read over a bridge came to: `failed` is null if it worked, and
 *  `masterSlot` says whose apps it was for, or that it was for the identities. */
export function bridgeRead(masterSlot: number | undefined, failed: string | null): void {
  if (device.mode !== 'http' || (masterSlot !== undefined && masterSlot !== device.selectedSlot)) return
  bridgeReads[masterSlot === undefined ? 'identities' : 'apps'] = failed
  // A locked signer refuses to list its apps, which is no fault to report. It
  // may have been asked before it was known to be locked.
  if (bridgeSignerLocked(device)) bridgeReads.apps = null
  // With no identity there are no apps to read, and some bridges call that a fault.
  device.statusError = bridgeReads.identities ?? (device.masters.length ? bridgeReads.apps : null)
}

/** A new connection, or none, starts with nothing wrong. */
export function clearErrors(): void {
  device.error = null
  device.statusError = null
  bridgeReads.identities = bridgeReads.apps = null
}

/** A transport the session has moved off still reports: a cable that is being
 *  let go of, or a bridge that answers late. That is not this
 *  session's trouble. With no session, it is why one could not be opened. */
export function transportError(from: 'serial' | 'http', message: string): void {
  if (device.mode === from || device.mode === 'none') device.error = message
}

export function addLog(line: string) {
  device.logs.push(line)
  if (device.logs.length > MAX_LOG_LINES) {
    device.logs = device.logs.slice(-MAX_LOG_LINES)
  }
  const activity = signerActivityFromDeviceLog(line)
  if (activity) appendSignerActivity(activity)
  // Lift the signer's WiFi-join outcome out of the log stream. The firmware
  // retries a failed join every 3s (relay.rs), so a bad SSID/password otherwise
  // just scrolls past unnoticed; surface the reason and clear it once WiFi is up.
  const failed = line.match(/wifi connect failed:\s*(.+?)(?:;|$)/i)
  if (failed) device.wifiJoinError = failed[1]!.trim()
  else if (/wifi up\b/i.test(line)) device.wifiJoinError = null
}

export function appendSignerActivity(entry: Omit<SignerActivityEntry, 'id' | 'at'> & { at?: string }) {
  const next: SignerActivityEntry = {
    ...entry,
    id: `activity-${++signerActivitySeq}`,
    at: entry.at ?? new Date().toISOString(),
  }
  device.signerActivity.push(next)
  if (device.signerActivity.length > MAX_ACTIVITY_LINES) {
    device.signerActivity = device.signerActivity.slice(-MAX_ACTIVITY_LINES)
  }
}

function signerActivityFromDeviceLog(line: string): Omit<SignerActivityEntry, 'id' | 'at'> | null {
  if (/^Sign audit:/i.test(line)) return null
  const signed = line.match(/^sign_event\s+([^:]+):\s+(.+?)(?:\s+\((\d+)\))?\s+for\s+(.+?)(?:\s+[—-]\s+(.+))?$/i)
  if (!signed) return null
  const outcome = signed[1]!.trim()
  const kindName = signed[2]!.trim()
  const kind = signed[3] ? Number(signed[3]) : NaN
  const app = signed[4]!.trim() || 'unknown app'
  const preview = signed[5]?.trim() ?? ''
  return {
    source: 'device-log',
    method: 'sign_event',
    outcome,
    action: auditAction('sign_event', outcome),
    app,
    client: '',
    kind: Number.isFinite(kind) ? kind : null,
    kindText: Number.isFinite(kind) ? `${kindName} (kind ${kind})` : kindName,
    preview,
  }
}

function auditKindLabel(kind: number): string {
  const label = kindLabel(kind)
  const known = /^(.+) \((\d+)\)$/.exec(label)
  return known ? `${known[1]} (kind ${known[2]})` : `unknown Nostr kind ${kind}`
}

function auditAction(method: string, outcome: string): string {
  if (method === 'sign_event' && outcome === 'signed') return 'signed'
  if (outcome.startsWith('error:')) return `${method} failed (${outcome.slice('error:'.length).trim()})`
  return `${method} ${outcome}`
}

export function relayAuditLine(entry: RelayAuditEntry): string {
  const activity = signerActivityFromRelayAudit(entry)
  const method = activity.method
  const outcome = activity.outcome
  const label = activity.app
  const client = activity.client
  const fromClient = client ? ` from client ${client}` : ''
  const preview = activity.preview ? `; preview: ${activity.preview}` : ''
  const action = auditAction(method, outcome)
  const target = activity.kind !== null ? ` ${activity.kindText}` : ''
  return `Sign audit: ${action}${target} for ${label}${fromClient}${preview}`
}

export function signerActivityFromRelayAudit(entry: RelayAuditEntry): Omit<SignerActivityEntry, 'id' | 'at'> {
  const method = typeof entry.method === 'string' && entry.method ? entry.method : 'sign_event'
  const rawKind = entry.kind
  const kind = typeof rawKind === 'number' || typeof rawKind === 'string' ? Number(rawKind) : NaN
  const outcome = typeof entry.outcome === 'string' && entry.outcome ? entry.outcome : 'handled'
  const app = typeof entry.label === 'string' && entry.label ? entry.label : 'unknown app'
  const client = typeof entry.client === 'string' && entry.client ? entry.client.slice(0, 8) : ''
  const preview = typeof entry.preview === 'string' && entry.preview ? entry.preview : ''
  return {
    source: 'relay-audit',
    method,
    outcome,
    action: auditAction(method, outcome),
    app,
    client,
    kind: Number.isFinite(kind) ? kind : null,
    kindText: Number.isFinite(kind) ? auditKindLabel(kind) : '',
    preview,
  }
}

// The backup exports all masters held by this signer in one encrypted envelope,
// so its freshness marker is scoped to the complete non-secret identity set,
// not merely the currently selected numeric slot.
function pairingBackupScope(): string | null {
  const identities = device.masters
    .filter((master) => !master.persona)
    .map((master) => master.npub.trim().toLowerCase())
    .filter(Boolean)
    .sort()
  return identities.length ? identities.join('|') : null
}

export function notePairingBackupStale(): void {
  const scope = pairingBackupScope()
  if (scope) markPairingBackupStale(scope)
}
