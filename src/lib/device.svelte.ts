import { appIdentity, linkIdentity } from './app-identity.js'
import { HOLD_MISSED, holdPrompt, holdRefusal, updateCard } from './button-prompt.js'
import { parseClientApprovals } from './client-consent.js'
import { awayApprovalNotApplied } from './away-approval.js'
// Reactive device state shared across all components.
// Supports two transport modes: Web Serial (direct USB) and HTTP (bridge API).

import { transport as serialTransport, type ReadRetryOptions, type SerialEvent } from './serial.js'
import { httpTransport, HttpTransport, type BridgeSigner, type HttpEvent } from './http.js'
import {
  buildSetNetConfig, FrameType, buildProvisionList, type NetConfig,
  buildGetNetConfig, buildPatchNetConfig, buildSetOperator, type LocalNetConfigPatch,
  buildSessionAuth, buildSessionEnd, buildSetBridgeSecret, buildGenerateIdentity, buildRestoreIdentity,
  buildFirmwareInfo, buildWifiScan, buildDisplayFlip, buildPhoneUnlockCmd,
  buildConnSlotCreate, buildConnSlotList, buildConnSlotRevoke, buildConnSlotUpdate, buildConnSlotUri,
  buildDeriveIdentity, buildProvisionRemove, slotListRefusal,
  buildUsbMoveChallenge, buildUsbMove, buildUsbMoveSetting, parseUsbMoveChallenge, type UsbMoveChallenge,
  type Frame,
  type FrameTypeValue,
} from './frame.js'
import { usbMoveDigest, usbMoveSettingDigest, signWithOperator, OPERATOR_REQUIRED_REASON } from './usb-move.js'
import type { ConnectSlot, ExactClientPolicy, MasterInfo } from './types.js'
import { policiesEqual, managerClientPolicy, MANAGER_METHODS, MANAGER_SLOT_LABEL } from './client-policy.js'
import {
  clientPubkeyHex as nip46UsbClientPubkeyHex,
  connectWithSecret as nip46UsbConnect,
  derivePersona as nip46UsbDerivePersona,
  removePersona as nip46UsbRemovePersona,
  renamePersona as nip46UsbRenamePersona,
  decryptAsIdentity as nip46UsbDecrypt,
  isUnpairedError,
  type DerivedPersona,
} from './nip46-usb.js'
import { dedupeIdentities } from './identity-key.js'
import { bridgeSignerLocked, signerLocked } from './locked.js'
import { bunkerUriWithEndpoint } from './bunker.js'
import { dedupeBy } from './dedupe.js'
import { loadAvatarRungs, placeholderAvatar, buildSetIdentityMeta, type Avatar } from './avatar.js'
import { PICTURE_LADDER, pickPictureStart, type PictureRung, type PictureSide } from './nvs-room.js'
import { buildProvisionFrame, type ProvisionMode } from './provision.js'
import { resolveProfiles, profileDisplayName } from './profiles.js'
import { getProfileRelays } from './profile-relays.js'
import {
  FirstFulfilledError,
  firstFulfilled,
  RelayTransport,
  throwIfSignalAborted,
} from './relay-transport.js'
import { getOperatorCandidates, findStoredOperatorByPubHex } from './op-mgmt.js'
import {
  clearPendingNetworkHandoff, networkRecoveryRelays, pendingNetworkHandoff,
  rememberDevice, replaceDeviceRelays, savePendingNetworkHandoff, npubShort,
} from './known-devices.js'
import { VaultAnnouncementWatcher, publishVaultDelivery, loadVaultKey, serialVaultLockedSlots } from './vault.js'
import {
  PHONE_UNLOCK_CAPABILITY, RELAY_ENROL_CAPABILITY, parsePhoneList, type UnlockPhoneList,
} from './phone-unlock.js'
import { DEFAULT_SIGNER_RELAYS, defaultSignerRelays, storedLastRelays } from './wizard.js'
import { relayAddressProblem } from './relay-rule.js'
import { nip19 } from 'nostr-tools'
import { SimplePool } from 'nostr-tools/pool'
import { kindLabel } from './kinds.js'
import {
  DEFAULT_MAX_CLIENT_SLOTS, LIST_CLIENTS_PAGED_CAPABILITY, LIST_TOO_LARGE, parseMaxClientSlots, relayListRefusal, relayPage,
  slotsFullText, usbPage, usbPagingApplies, walkSlotPages, SlotPageError,
} from './slot-pages.js'
import { assertLabelFits, clampLabel } from './slot-label.js'
import { updatesPaused } from './update-check.js'
import { identityName } from './identity-names.svelte.js'
import { SlotCreateError } from './slot-create-error.js'
import { plainReason, storageOutcome } from './storage-outcomes.js'
import { markPairingBackupStale } from './pairing-backup.js'
import { permissionChanges, permissionSlotUnchanged, upgradeBlockedReason, type PresetPermissionReview } from './client-permission-upgrade.js'

// --- Reactive state ---

export type TransportMode = 'none' | 'serial' | 'http' | 'relay'

/** An app as it was listed. A disconnect takes it off the list, and repeating
 *  one the signer could not save still has to name it. */
interface ListedApp {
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

/** Network state returned by relay management. Password material is never
 * returned: `password_set` is the only credential information the UI sees. */
export interface RedactedNetworkConfig {
  mode: 'usb' | 'wifi'
  ssid: string
  relays: string[]
  password_set: boolean
  /** Ordered fallback networks (redacted). Present (possibly empty) exactly
   * when the firmware supports the network list; absent on older firmware. */
  networks?: Array<{ ssid: string; password_set: boolean }>
}

export interface NetworkConfigTrial extends RedactedNetworkConfig {
  transaction_id: string
  attempted: number
  phase: 'staged' | 'trying'
}

export interface RemoteNetworkState {
  revision: number
  active: RedactedNetworkConfig
  /** Which network in `active` the signer joined (`0` for `ssid`, `n` for
   * `networks[n - 1]`), when its firmware reports it. See `joinedSsid`. */
  joined_index?: number
  trial: NetworkConfigTrial | null
  last_result: {
    transaction_id: string
    revision: number
    outcome: 'committed' | 'aborted' | 'rolled_back'
  } | null
}

/** Current password-redacted state read directly from this USB-attached signer. */
export interface UsbNetworkState {
  version: 1
  configured: boolean
  revision: number
  mode?: 'usb' | 'wifi'
  ssid?: string
  relays?: string[]
  password_set?: boolean
  /** Ordered fallback networks after the primary SSID (redacted). Present
   * (possibly empty) exactly when the firmware supports the network list —
   * older firmware omits it and rejects `networks` in patches. */
  networks?: Array<{ ssid: string; password_set: boolean }>
  /** Which stored network the station actually joined, from the firmware's
   * `runtime.wifi_index`: `0` for `ssid`, `n` for `networks[n - 1]`. Absent
   * while WiFi is down, on older firmware, or when the value is not one we
   * understand. Display only: resolve it with `joinedSsid` (joined-network.ts). */
  joined_index?: number
  op_mgmt?: string
  recovery_ok: boolean
  /** A non-null value means the stored active route is not proof of the route
   * this boot is actually trying. Phone handoff must remain locked until the
   * firmware reports a terminal state. */
  trial: {
    transaction_id: string
    revision: number
    phase: 'staged' | 'trying' | 'committed'
    mode: 'usb' | 'wifi'
    ssid: string
    relays: string[]
    password_set: boolean
    attempted: boolean
  } | null
}

export type RemotePasswordChange =
  | { action: 'keep' }
  | { action: 'set'; value: string }
  | { action: 'clear' }

/** Remote management deliberately cannot switch the signer to USB-only or
 * rotate `op_mgmt`: either would let a remote session lock out its owner. */
export interface RemoteNetworkPatch {
  mode?: 'wifi'
  ssid?: string
  relays?: string[]
  password?: RemotePasswordChange
  /** Replacement fallback-network list (saved order; firmware chooses join policy). Per-entry `keep`
   * reuses the password the signer already stores for that SSID. Only valid
   * against firmware that reports a `networks` array in its active state. */
  networks?: Array<{ ssid: string; password: RemotePasswordChange }>
}

interface RelayAuditEntry {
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
  masters: [] as MasterInfo[],
  slots: [] as ConnectSlot[],
  /** Bunker links captured at create time, keyed by slot index. Updated WiFi
   *  firmware can re-issue pending links over operator management; this cache
   *  keeps the common same-session copy path instant. */
  slotUris: {} as Record<number, string>,
  pendingClients: [] as PendingClient[],
  approvals: [] as Record<string, unknown>[],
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
  vaultUnlockRequest: null as { unlockPub: string; lastSeen: number } | null,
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
function bridgeRead(masterSlot: number | undefined, failed: string | null): void {
  if (device.mode !== 'http' || (masterSlot !== undefined && masterSlot !== device.selectedSlot)) return
  bridgeReads[masterSlot === undefined ? 'identities' : 'apps'] = failed
  // A locked signer refuses to list its apps, which is no fault to report. It
  // may have been asked before it was known to be locked.
  if (bridgeSignerLocked(device)) bridgeReads.apps = null
  // With no identity there are no apps to read, and some bridges call that a fault.
  device.statusError = bridgeReads.identities ?? (device.masters.length ? bridgeReads.apps : null)
}

/** A new connection, or none, starts with nothing wrong. */
function clearErrors(): void {
  device.error = null
  device.statusError = null
  bridgeReads.identities = bridgeReads.apps = null
}

const USB_NOT_ANSWERING = 'The signer is not answering over the cable. It may be waiting for its button, or joining WiFi. If this goes on, press RESET on the board. One with a PIN or vault key then needs unlocking.'

/** What holds only for the cable session it was learnt in. */
function forgetCable(): void {
  device.statusError = null
  lastAskedAt = 0
  device.slotUris = {}
  device.bridgeAuthed = false
  sessionMayBeOpen = false
  device.usbPairingRefused = false
  device.usbMove = null
  device.usbProbing = false
  device.usbSilent = false
  device.usbNetworkState = null
  device.usbNetworkSupport = 'unknown'
  device.maxClientSlots = null
  usbCapTried = false
}

/** A transport the session has moved off still reports: a cable that is being
 *  let go of, or a bridge that answers late. That is not this
 *  session's trouble. With no session, it is why one could not be opened. */
function transportError(from: 'serial' | 'http', message: string): void {
  if (device.mode === from || device.mode === 'none') device.error = message
}

// --- Serial transport listener ---

serialTransport.on((event: SerialEvent) => {
  switch (event.kind) {
    case 'connected':
      // WiFi or a bridge may have connected while the owner was choosing a port.
      endReplacedSession()
      stopVaultWatcher()
      cancelVaultReconnect()
      device.connectionGeneration += 1
      device.connected = true
      device.mode = 'serial'
      device.slotUris = {}
      device.relayDevicePub = ''
      device.portInfo = event.port
      clearErrors()
      device.signerActivity = []
      device.usbSilent = false
      device.usbNetworkState = null
      device.usbNetworkSupport = 'unknown'
      device.maxClientSlots = null
      usbCapTried = false
      void probeSerial()
      break
    case 'disconnected':
      if (device.mode === 'serial') {
        device.connectionGeneration += 1
        device.connected = false
        device.mode = 'none'
        device.portInfo = ''
        device.masters = []
        device.slots = []
        device.selectedSlot = 0
        device.signerActivity = []
        forgetCable() // A cable pull bypasses disconnect().
      }
      break
    case 'frame':
      // Closing the port takes a moment, and WiFi may be in charge by then.
      if (device.mode !== 'serial') break
      device.statusError = null
      handleFrame(event.frame)
      break
    case 'silent':
      // With no identity on screen nothing calls it live, and Home has a card
      // of its own for a port that never answered.
      if (device.mode === 'serial' && device.masters.length) device.statusError = USB_NOT_ANSWERING
      break
    case 'log':
      addLog(event.line)
      break
    case 'error':
      transportError('serial', event.message)
      break
  }
})

// --- HTTP transport listener ---

httpTransport.on((event: HttpEvent) => {
  switch (event.kind) {
    case 'connected':
      // The owner connected another way while this one was being opened.
      if (device.mode === 'serial' || device.mode === 'relay') {
        void httpTransport.disconnect()
        break
      }
      stopVaultWatcher()
      cancelVaultReconnect()
      device.connectionGeneration += 1
      device.connected = true
      device.mode = 'http'
      device.relayDevicePub = ''
      device.portInfo = event.port
      clearErrors()
      device.signerActivity = []
      device.apiTokenRequired = false
      device.apiTokenRejected = false
      device.identitiesRead = false
      device.bridgeSigner = null
      refreshMasters()
      break
    case 'disconnected':
      if (device.mode === 'http') {
        device.connectionGeneration += 1
        device.connected = false
        device.mode = 'none'
        device.portInfo = ''
        device.masters = []
        device.slots = []
        device.selectedSlot = 0
        device.pendingClients = []
        device.approvals = []
        device.signerActivity = []
        device.bridgeInfo = null
        device.bridgeSigner = null
      }
      break
    case 'frame':
      handleFrame(event.frame, event.masterSlot)
      if (event.masterSlot === undefined) {
        device.identitiesRead = true
        device.bridgeSigner = event.signer ?? null
      }
      bridgeRead(event.masterSlot, null)
      break
    case 'read-failed':
      bridgeRead(event.masterSlot, event.message)
      break
    case 'pending-clients':
      // Approving one acts on the selected identity, so a late answer for
      // another identity must never be listed under it.
      if (device.mode === 'http' && event.masterSlot === device.selectedSlot) device.pendingClients = event.clients
      break
    case 'log':
      addLog(event.line)
      break
    case 'error':
      transportError('http', event.message)
      break
    case 'auth-required':
      device.apiTokenRequired = true
      device.apiTokenRejected = event.rejected
      break
  }
})

function handleFrame(frame: { type: number; payload: Uint8Array }, masterSlot?: number) {
  const decoder = new TextDecoder()
  switch (frame.type) {
    case FrameType.PROVISION_LIST_RESPONSE:
      try {
        const wasLocked = signerLocked(device)
        device.masters = dedupeIdentities(JSON.parse(decoder.decode(frame.payload)) as MasterInfo[])
        if (signerLocked(device) !== wasLocked) {
          // It has unlocked, or restarted and locked. Either ends the USB session.
          forgetBridgeAuth()
          if (wasLocked) {
            // Both were refused while it was locked, so they are still unread.
            device.usbMove = null
            void refreshUsbNetworkState()
          }
        }
        // A selection carried over from another signer must not silently target
        // a different identity's slot table here.
        if (!device.masters.some((m) => m.slot === device.selectedSlot)) {
          const next = device.masters[0]?.slot ?? 0
          forgetSlotsUnless(next)
          device.selectedSlot = next
        }
        // Knowing the master npub is all we need to dress the signer's screen.
        void autoSyncIdentityMeta()
      } catch {
        device.error = 'Failed to parse master list'
      }
      break
    case 0x43: // CONNSLOT_LIST_RESP
      try {
        // A list does not say which identity it is for. Over USB only the
        // request that asked knows, so `refreshSlots` takes the answer itself;
        // the bridge says. A late list for another identity is dropped.
        if (device.mode === 'serial') break
        if (masterSlot !== undefined && masterSlot !== device.selectedSlot) break
        const parsed: unknown = JSON.parse(decoder.decode(frame.payload))
        if (Array.isArray(parsed)) device.slots = parsed as ConnectSlot[]
      } catch {
        device.error = 'Failed to parse slot list'
      }
      break
  }
}

function addLog(line: string) {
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

function appendSignerActivity(entry: Omit<SignerActivityEntry, 'id' | 'at'> & { at?: string }) {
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

// --- Actions ---

/** What a connection says when it opens after the owner has connected another way. */
const OVERTAKEN = 'Another connection was made first.'

export async function connectSerial(baudRate = 115200, port?: SerialPort) {
  resetIdMetaSync() // a reconnect should retry the identity-card push, not stay given-up
  device.wifiJoinError = null
  await serialTransport.connect(baudRate, port)
  device.idleReleased = false
  lastUserActivityAt = Date.now()
  startIdleRelease()
}

// --- Letting go of an idle cable ---
//
// Holding the port open blocks every other tool (the CLI, esptool, a second
// tab) until someone clicks Disconnect. After a minute with no frame on the
// cable, no click or key in Sapwood, no request in flight and no card on the
// signer, Sapwood ends its bridge session and closes the port. The connect
// screen then reconnects in one click, without the port chooser.
const SERIAL_IDLE_RELEASE_MS = 60_000
let lastUserActivityAt = Date.now()
let idleWatcher: ReturnType<typeof setInterval> | null = null

function startIdleRelease(): void {
  if (idleWatcher || typeof window === 'undefined') return
  const touch = () => { lastUserActivityAt = Date.now() }
  window.addEventListener('pointerdown', touch, { capture: true, passive: true })
  window.addEventListener('keydown', touch, { capture: true, passive: true })
  idleWatcher = setInterval(async () => { if (!await releaseIdleSerial()) await askQuietSigner() }, 5_000)
}

/** Close an idle serial session (exported for tests). Returns true if it did. */
export async function releaseIdleSerial(now = Date.now()): Promise<boolean> {
  if (device.mode !== 'serial' || !device.connected) return false
  if (serialTransport.busy || device.awaitingButton) return false
  const last = Math.max(serialTransport.lastActivityAt, lastUserActivityAt)
  if (now - last < SERIAL_IDLE_RELEASE_MS) return false
  addLog('USB idle for a minute: ended the bridge session and released the port')
  await disconnect()
  device.idleReleased = true
  return true
}

// --- Noticing a signer that has stopped answering ---
//
// Nothing arrives over the cable unless Sapwood asks, so a signer that freezes
// looks no different from an idle one.
const SERIAL_QUIET_MS = 15_000
let lastAskedAt = 0

/** Ask a signer that has been quiet for its identities, which every firmware
 *  answers. The transport says if nothing comes back. Only after the owner has
 *  done something since: asking by itself would keep an idle port open.
 *  Exported for tests. */
export async function askQuietSigner(now = Date.now()): Promise<void> {
  if (device.mode !== 'serial' || !device.connected || device.usbProbing) return
  if (serialTransport.busy || device.awaitingButton) return
  const last = Math.max(serialTransport.lastHeardAt, lastAskedAt)
  if (now - last < SERIAL_QUIET_MS || lastUserActivityAt <= last) return
  lastAskedAt = now
  await isLockedNow()
}

/**
 * End the signer's bridge session before the port goes. The signer otherwise
 * keeps it authenticated until it reboots, and whatever opens the port next
 * inherits it. Bounded and best effort: older firmware NACKs the frame.
 */
async function endBridgeSession(): Promise<void> {
  if (device.mode !== 'serial' || !(device.bridgeAuthed || sessionMayBeOpen)) return
  device.bridgeAuthed = false
  sessionMayBeOpen = false
  try {
    await serialTransport.sendAndReceive(buildSessionEnd(bridgeSecret()), [FrameType.ACK, FrameType.NACK], 2_000)
  } catch { /* the port is closing anyway */ }
}

/** Uint8Array → base64, chunked so String.fromCharCode never overflows argv. */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}

/** Which picture reached the signer's identity card. */
export type IdentityCardPicture = 'full' | 'full-fewer-colours' | 'small' | 'placeholder'

export interface IdentityCardSync {
  name: string
  /** `full` is 64x64, `full-fewer-colours` is 64x64 in one byte per pixel (the
   *  signer's storage was too tight for two), `small` is 48x48, `placeholder` is the initial on a disc
   *  (the profile had no picture, or its host refused the fetch). */
  picture: IdentityCardPicture
}

/** A refusal the signer gave as its answer; resending the frame cannot change it. */
class IdentityCardRefused extends Error {}

/** Nothing was sent, for a reason a later try may clear. The message says which. */
export class IdentityCardSkipped extends Error {}

const relayHost = (url: string): string => url.replace(/^wss?:\/\//, '').replace(/\/+$/, '')

/** The result line when the signer's storage cannot take the picture. */
const PICTURE_STORAGE_FULL =
  "The picture was not stored because the signer's storage is full. Removing a pairing frees room. The signer keeps what it had, and signing is not affected."

/** The signer's `storage_full:` refusal (USB NACK text, or the relay reply's error). */
const isStorageFull = (text: string): boolean => /(^|[^a-z_])storage_full\b/.test(text)

/** What firmware before v0.18.0-beta.40 answers to an RGB332 length over the relay
 *  (`avatar length N != w*h*2`; beta.40 says `... is neither w*h*2 nor w*h` of a bad length). */
const OLD_FIRMWARE_LENGTH_REFUSAL = /avatar length \d+ (!= w\*h\*2|is neither)/

/** Relay pictures: 48x48 only, RGB332 first, then Rgb565 for older firmware. */
const RELAY_RUNGS: { side: PictureSide; format: 'rgb565' | 'rgb332' }[] = [
  { side: 48, format: 'rgb332' },
  { side: 48, format: 'rgb565' },
]

/** The signer dropped a USB session this page still believed was open. */
class StaleUsbSession extends Error {}

/** How full the signer's storage is, as a whole percentage, when it said. */
function nvsPercentFull(info: FirmwareInfo | null): number | null {
  const total = info?.nvs_total_entries
  const free = info?.nvs_free_entries
  if (total === undefined || free === undefined || total <= 0) return null
  return Math.min(100, Math.max(0, Math.round(((total - free) / total) * 100)))
}

/**
 * Fetch the master's kind-0 profile, resize its avatar in-browser to a small
 * bitmap (Rgb565 or RGB332), and push the name + avatar to the signer — over USB
 * (SET_IDENTITY_META, 0x5b) or over the relay management channel
 * (`set_identity_meta`, firmware ≥0.9.12). The signer stores it and shows it
 * on its identity card; it never fetches or decodes images itself. If the
 * picture is missing or its host refuses the fetch (CORS), an initial-on-disc
 * placeholder is pushed so the card still carries the name. Over USB the
 * picture size follows the signer's free storage and its refusals (64x64, else
 * 48x48); over the relay it is 48x48 only. Returns
 * what was synced, or null on a transport that cannot take the card. Throws
 * IdentityCardSkipped, whose message says why, when there is nothing to send
 * yet: no identity, no profile on the profile relays, no name, or the WiFi link down.
 */
export async function syncIdentityMeta(): Promise<IdentityCardSync | null> {
  if (device.mode !== 'serial' && device.mode !== 'relay') return null
  const master = device.masters[0]
  if (!master?.npub) {
    throw new IdentityCardSkipped("The signer hasn't reported its identity yet. Wait a moment and try again.")
  }
  let pubHex: string
  try {
    pubHex = nip19.decode(master.npub).data as string
  } catch {
    throw new IdentityCardSkipped("The signer reported an identity Sapwood can't read, so there is no profile to look up.")
  }

  const relays = getProfileRelays() // never empty: falls back to the defaults
  const profile = (await resolveProfiles([pubHex], relays)).get(pubHex)
  if (!profile) {
    const hosts = relays.map((r) => relayHost(r.url)).join(', ')
    throw new IdentityCardSkipped(
      `No profile for this identity came back from the profile relays (${hosts}). They may not have it, or may not have answered in time. Check the list under Profile relays and try again.`,
    )
  }
  const name = profileDisplayName(profile)
  if (!name) {
    throw new IdentityCardSkipped('The profile was found but has no name to show. Set a display name in your Nostr client, then try again.')
  }

  if (device.mode === 'relay') {
    // Relay pushes travel inside a NIP-44 event a classic ESP32 must parse while
    // its TLS session already occupies the heap, so 48x48 halves the bytes end to
    // end (a 64x64 relay push OOM-rebooted a T-Display). RGB332 goes first: one
    // byte a pixel, and the signer stores it that way. Firmware before
    // v0.18.0-beta.40 refuses that length, and only that refusal falls back to
    // 48x48 Rgb565. `storage_full` is final: a bigger picture cannot fit.
    let avatars: Avatar[]
    let picture: IdentityCardPicture = 'small'
    try {
      if (!profile.picture) throw new Error('no picture')
      avatars = await loadAvatarRungs(profile.picture, RELAY_RUNGS)
    } catch {
      avatars = RELAY_RUNGS.map((r) => placeholderAvatar(name, r.side, r.format))
      picture = 'placeholder'
    }
    if (!relayTransport) {
      throw new IdentityCardSkipped('The WiFi link to the signer dropped. Reconnect and try again.')
    }
    for (let i = 0; i < avatars.length; i++) {
      const avatar = avatars[i]!
      try {
        await relayTransport.request(
          'set_identity_meta',
          { name, w: avatar.w, h: avatar.h, avatar_b64: bytesToBase64(avatar.bytes) },
          30_000,
        )
        return { name, picture }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        if (isStorageFull(message)) throw new IdentityCardRefused(PICTURE_STORAGE_FULL)
        if (i < avatars.length - 1 && OLD_FIRMWARE_LENGTH_REFUSAL.test(message)) continue
        throw e
      }
    }
    return null
  }

  // A wifi-mode signer only drains USB in windows (fast polls while wifi
  // retries, ~1s polls while its relay session is idle, nothing in between).
  // An 8KB frame launched into a dead window overflows the 4KB UART ring and
  // dies, so gate each attempt on a fresh FIRMWARE_INFO round-trip — a reply
  // means the signer polled the cable within the last instant, and the paced
  // frame sent right behind it lands inside the same window. The same reply
  // carries the signer's free NVS entries, which pick the picture size.
  // Only timeouts and lost frames are retried: a NACK is the signer's answer.
  // Every picture is prepared up front: a fetch and resize between the ping
  // reply and the frame would let the frame slip out of the window.
  // The ladder: 64x64 Rgb565, 64x64 RGB332 (fewer colours), 48x48 Rgb565, 48x48
  // RGB332. Released firmware answers RGB332 with a plain NACK, so it steps on.
  const kindOf = (r: PictureRung): IdentityCardPicture =>
    r.side === 64 ? (r.format === 'rgb332' ? 'full-fewer-colours' : 'full') : 'small'
  let pictures: { avatar: Avatar; picture: IdentityCardPicture }[]
  try {
    // One fetch and decode serves every rung.
    if (!profile.picture) throw new Error('no picture')
    const avatars = await loadAvatarRungs(profile.picture, PICTURE_LADDER.map((r) => ({ side: r.side, format: r.format })))
    pictures = avatars.map((avatar, i) => ({ avatar, picture: kindOf(PICTURE_LADDER[i]!) }))
  } catch {
    // image host refused: name + disc beats nothing
    pictures = PICTURE_LADDER.map((r) => ({ avatar: placeholderAvatar(name, r.side, r.format), picture: 'placeholder' as const }))
  }
  let lastErr: unknown = null
  let reopened = false
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // A paired signer takes the card only from an open USB session, so open
      // it here, ahead of the ping: nothing may sit between the ping's reply
      // and the frame.
      if ((await presentUsbPairing()) === 'wrong') throw new IdentityCardRefused(WRONG_USB_PAIRING)
      const ping = await serialTransport.sendAndReceive(
        buildFirmwareInfo(),
        [FrameType.FIRMWARE_INFO_RESPONSE, FrameType.NACK],
        USB_READ_DEADLINE_MS,
        USB_READ_RETRY,
      )
      if (ping.type === FrameType.NACK) throw new Error('device rejected the version query')
      const info = parseFirmwareInfo(ping.payload)
      const start = pickPictureStart({ free: info?.nvs_free_entries, total: info?.nvs_total_entries })
      // Without stats, start at the top. With them, the estimate picks the
      // first rung that fits; a refusal after "fits" still steps down.
      let lastReason = ''
      for (const entry of pictures.slice(start)) {
        const frame = buildSetIdentityMeta(pubHex, name, entry.avatar)
        const reply = await serialTransport.sendAndReceive(frame, [FrameType.ACK, FrameType.NACK], 20_000)
        if (reply.type === FrameType.ACK) return { name, picture: entry.picture }
        const reason = new TextDecoder().decode(reply.payload).trim()
        lastReason = reason
        if (reason === 'bridge auth required') {
          // No pairing in this browser: the signer belongs to another one.
          if (!hasUsbPairing()) {
            device.usbPairingRefused = true
            throw new IdentityCardRefused(WRONG_USB_PAIRING)
          }
          if (reopened) {
            throw new IdentityCardRefused(
              'The signer refused the identity card although it accepted this browser\'s USB pairing. Unplug the signer, plug it back in and connect again. Signing is not affected.',
            )
          }
          // The signer restarted under us and lost the session: open it again, once.
          reopened = true
          device.bridgeAuthed = false
          throw new StaleUsbSession()
        }
      }
      if (!lastReason && await isLockedNow()) throw new IdentityCardSkipped('The signer is locked. Unlock it to send the card.')
      // Beta.40 and later say `storage_full:` when the pairings need the room.
      if (isStorageFull(lastReason)) throw new IdentityCardRefused(PICTURE_STORAGE_FULL)
      const pct = nvsPercentFull(info)
      throw new IdentityCardRefused(
        `The signer has no room for the picture${pct === null ? '' : ` (its storage is ${pct}% full)`}. Signing is not affected; the signer's card shows an initial instead.`,
      )
    } catch (e) {
      if (e instanceof IdentityCardRefused || e instanceof IdentityCardSkipped) throw e
      if (e instanceof StaleUsbSession) { attempt--; continue }
      lastErr = e // dead window or lost frame — wait out the blackout and retry
      await new Promise((r) => setTimeout(r, 2_000))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('signer did not accept the identity card')
}

// Auto-push bookkeeping per npub per page load: dedupe successes, and cap
// fruitless rounds so the relay path's 4-second status poll doesn't hammer
// the profile relays (or an old-firmware device) forever.
const idMetaSynced = new Set<string>()
const idMetaAttempts = new Map<string, number>()
const ID_META_MAX_ATTEMPTS = 3

/** Clear the auto-sync guard so a fresh connection retries the identity-card
 *  push from scratch. A provision reboots a WiFi signer and kills the USB drain
 *  window, so the first push often exhausts its attempts and gives up; without
 *  this reset, only a full page reload — not a reconnect — would try again, which
 *  is exactly why a restored signer showed no avatar until it was reconnected. */
function resetIdMetaSync() {
  idMetaSynced.clear()
  idMetaAttempts.clear()
}

/**
 * Push the identity card to the signer as soon as we know who it is — fired
 * whenever a serial master list lands or a relay status refresh resolves the
 * master, so connecting is enough and no manual sync step is needed. Quiet
 * best-effort: failures (and "no profile yet") release the guard so a later
 * refresh retries, up to ID_META_MAX_ATTEMPTS per page load.
 */
async function autoSyncIdentityMeta() {
  if (device.mode !== 'serial' && device.mode !== 'relay') return
  if (signerLocked(device)) return // The list it sends once unlocked comes back here.
  const npub = device.masters[0]?.npub
  if (!npub || idMetaSynced.has(npub)) return
  if ((idMetaAttempts.get(npub) ?? 0) >= ID_META_MAX_ATTEMPTS) return
  idMetaSynced.add(npub) // claim before the await so overlapping triggers no-op
  try {
    const synced = await syncIdentityMeta()
    if (synced) {
      const what = synced.picture === 'full' ? 'full picture'
        : synced.picture === 'full-fewer-colours' ? 'full picture in fewer colours'
        : synced.picture === 'small' ? 'small picture' : 'initial disc'
      addLog(`identity card synced to signer: ${synced.name} (${what})`)
    } else {
      // A transport that cannot take the card: release for a later refresh.
      idMetaSynced.delete(npub)
      idMetaAttempts.set(npub, (idMetaAttempts.get(npub) ?? 0) + 1)
    }
  } catch (e) {
    idMetaSynced.delete(npub)
    if (e instanceof IdentityCardSkipped) {
      // Nothing to send yet (no profile, no name, link down): a later refresh retries.
      idMetaAttempts.set(npub, (idMetaAttempts.get(npub) ?? 0) + 1)
      addLog(`identity card not synced: ${e.message}`)
      return
    }
    // A refusal is the signer's answer, so asking again unprompted cannot
    // change it (and a wrong pairing must not be presented over and over).
    idMetaAttempts.set(npub, e instanceof IdentityCardRefused ? ID_META_MAX_ATTEMPTS : (idMetaAttempts.get(npub) ?? 0) + 1)
    addLog(`identity card sync failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

let pollTimer: ReturnType<typeof setInterval> | null = null

export async function connectHttp(address: string) {
  await httpTransport.connect(address)
  if (device.mode !== 'http') throw new Error(OVERTAKEN)
  // Fetch bridge info after connecting.
  try {
    device.bridgeInfo = await httpTransport.bridgeInfo()
  } catch { /* non-fatal */ }

  // Poll for state changes every 3 seconds while connected via HTTP.
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = setInterval(async () => {
    if (!device.connected || device.mode !== 'http') {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
      return
    }
    try {
      await refreshMasters()
      await refreshSlots()
      device.approvals = await httpTransport.fetchApprovals()
    } catch { /* non-fatal */ }
  }, 3000)
}

/** Save an operator-entered API token and reconnect with it. A wrong token
 *  surfaces as another 401, which re-opens the prompt with an error. */
export async function submitApiToken(token: string): Promise<void> {
  httpTransport.setToken(token)
  device.apiTokenRequired = false
  device.apiTokenRejected = false
  const address = HttpTransport.savedAddress()
  if (!address) return
  try {
    await connectHttp(address)
  } catch { /* connect already surfaced the failure; a 401 re-opens the prompt */ }
}

/** Close the token prompt without saving (the bridge stays unreachable). */
export function dismissApiTokenPrompt(): void {
  device.apiTokenRequired = false
  device.apiTokenRejected = false
}

// --- Relay transport (wifi-standalone devices, kind 24134) ---

let relayTransport: RelayTransport | null = null
let lastRelayAuditSeq = 0

// The signer's relay loop is single-threaded: a sign_event awaiting the physical
// button parks it for up to APPROVAL_TIMEOUT_SECS (30s, see firmware
// nip46_handler.rs) during which no other request is answered. Management writes
// must outwait that window, or a create/update issued while a signature is
// pending reports a spurious "timeout" (and a create loses its one-shot link).
const MGMT_WRITE_TIMEOUT_MS = 35_000
/** Pairing that may dial a new relay: TLS + WS handshake on the signer adds
 * up to ~10s of connect timeout on top of the normal management round trip. */
const MGMT_DIAL_TIMEOUT_MS = 50_000
const RELAY_STATUS_TIMEOUT_MS = 75_000
const HANDOFF_STATUS_REPUBLISH_MS = 5_000
const RELAY_POLL_MS = 4_000
let lastRelayRefreshLog = ''
const SLOT_FINGERPRINT_RE = /^[0-9a-f]{64}$/

function stopRelayPoll(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function startRelayPoll(): void {
  stopRelayPoll()
  pollTimer = setInterval(() => {
    if (!device.connected || device.mode !== 'relay') {
      stopRelayPoll()
      return
    }
    void relayRefresh()
  }, RELAY_POLL_MS)
}

function relaySummary(relays: string[]): string {
  if (relays.length === 0) return ''
  if (relays.length === 1) return relays[0]
  return `${relays.length} relays`
}

function sameRelayList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((relay, index) => relay === b[index])
}

interface RelaySelection {
  transport: RelayTransport
  status?: Record<string, unknown>
}

export type RelayConnectProgress =
  | 'opening-relays'
  | 'relay-opened'
  | 'request-published'
  | 'waiting-for-signer'
  | 'response-authenticated'

function closeRelayTransports(transports: RelayTransport[], keep: RelayTransport): void {
  for (const t of transports) {
    if (t !== keep) t.close()
  }
}

async function selectRelayTransport(
  devicePubHex: string,
  relays: string[],
  requiredOperatorPubHex?: string,
  signal?: AbortSignal,
  onProgress?: (stage: RelayConnectProgress) => void,
): Promise<RelaySelection> {
  const operators = getOperatorCandidates()
  if (requiredOperatorPubHex) {
    const required = requiredOperatorPubHex.toLowerCase()
    const operator = operators.find((candidate) => candidate.pubHex === required)
    if (!operator) throw new Error('the imported operator credential is unavailable')
    const transport = new RelayTransport(devicePubHex, relays, operator.skHex)
    try {
      await transport.connect(signal)
      throwIfSignalAborted(signal)
      onProgress?.('relay-opened')
      // A phone handoff is not complete merely because a relay subscription
      // opened. Require an authenticated reply from this exact signer/operator.
      const status = await transport.requestReadWithRepublish(
        'get_status',
        {},
        RELAY_STATUS_TIMEOUT_MS,
        HANDOFF_STATUS_REPUBLISH_MS,
        {
          onPublishSubmitted: () => onProgress?.('request-published'),
          onPublishAccepted: () => onProgress?.('waiting-for-signer'),
        },
      )
      throwIfSignalAborted(signal)
      onProgress?.('response-authenticated')
      return { transport, status }
    } catch (error) {
      transport.close()
      throw error
    }
  }
  if (operators.length === 1) {
    const transport = new RelayTransport(devicePubHex, relays, operators[0]!.skHex)
    console.log(`[hw] relay connect → signer ${devicePubHex.slice(0, 8)}… on [${relays.join(', ')}] as operator ${transport.operatorPub.slice(0, 8)}…`)
    await transport.connect()
    return { transport }
  }

  console.log(`[hw] relay connect → signer ${devicePubHex.slice(0, 8)}… on [${relays.join(', ')}] trying ${operators.length} saved operator keys`)
  const transports = operators.map((op) => new RelayTransport(devicePubHex, relays, op.skHex))
  try {
    const selection = await firstFulfilled(transports.map(async (transport): Promise<RelaySelection> => {
      await transport.connect()
      const status = await transport.request('get_status', {}, RELAY_STATUS_TIMEOUT_MS)
      return { transport, status }
    }))
    closeRelayTransports(transports, selection.transport)
    console.log(`[hw] relay: signer answered operator ${selection.transport.operatorPub.slice(0, 8)}…`)
    return selection
  } catch (e) {
    transports.forEach((t) => t.close())
    if (e instanceof FirstFulfilledError) {
      const first = e.errors.find((err) => err instanceof Error) as Error | undefined
      throw first ?? new Error('timeout waiting for device (get_status)')
    }
    throw e
  }
}

function isNvsStats(
  value: unknown,
): value is { used_entries: number; free_entries: number; total_entries: number } {
  return typeof value === 'object' && value !== null
    && typeof (value as Record<string, unknown>).used_entries === 'number'
    && typeof (value as Record<string, unknown>).free_entries === 'number'
    && typeof (value as Record<string, unknown>).total_entries === 'number'
}

function applyRelayStatus(raw: Record<string, unknown>) {
  appendRelayAudit(Array.isArray(raw.audit) ? raw.audit as RelayAuditEntry[] : [])
  // A truncated reply (low-heap fallback, `minimal_status_json` in
  // firmware/src/relay.rs) drops `capabilities` and `slots` to save the
  // allocation their policy-engine calls would cost; it is not saying the
  // signer has none. Carry the previous poll's values forward instead of
  // collapsing them to empty/zero, or a manager watching a fragmented-heap
  // signer sees pairing capability vanish and persona pairing breaks until
  // the heap recovers and a full poll lands. `at_rest`/`unlock_phone_count`
  // need no such carry-forward: the truncated reply still sends them fresh.
  const truncated = raw.truncated === true
  const previous = device.relayStatus
  const status: RelayStatus = {
    master_count: Number(raw.master_count ?? 0),
    slots: typeof raw.slots === 'number'
      ? raw.slots
      : truncated && previous ? previous.slots : Number(raw.slots ?? 0),
    mode: String(raw.mode ?? 'wifi-standalone'),
    relay: String(raw.relay ?? ''),
    capabilities: Array.isArray(raw.capabilities)
      ? raw.capabilities.filter((value): value is string => typeof value === 'string')
      : truncated && previous ? previous.capabilities : [],
    ...(typeof raw.uptime_s === 'number' ? { uptime_s: raw.uptime_s } : {}),
    ...(typeof raw.last_reset === 'string' ? { last_reset: raw.last_reset } : {}),
    ...(typeof raw.crashed_during === 'string' ? { crashed_during: raw.crashed_during } : {}),
    ...(typeof raw.free_heap === 'number' ? { free_heap: raw.free_heap } : {}),
    ...(typeof raw.largest_free_block === 'number' ? { largest_free_block: raw.largest_free_block } : {}),
    ...(typeof raw.log_quiet === 'boolean' ? { log_quiet: raw.log_quiet } : {}),
    ...(typeof raw.display_flip === 'boolean' ? { display_flip: raw.display_flip } : {}),
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    ...(typeof raw.board === 'string' ? { board: raw.board } : {}),
    ...(raw.truncated === true ? { truncated: true } : {}),
    ...(isNvsStats(raw.nvs) ? { nvs: raw.nvs } : {}),
    ...(typeof raw.max_personas === 'number' ? { max_personas: raw.max_personas } : {}),
    // Carried over a truncated poll like `capabilities`: the low-heap reply
    // drops it to save an allocation, which does not change the board's cap.
    ...(() => {
      const cap = parseMaxClientSlots(raw.max_client_slots)
        ?? (truncated ? previous?.max_client_slots : undefined)
      return cap === undefined ? {} : { max_client_slots: cap }
    })(),
    ...(typeof raw.at_rest === 'string' ? { at_rest: raw.at_rest } : {}),
    ...('unlock_phone_count' in raw
      ? { unlock_phone_count: typeof raw.unlock_phone_count === 'number' ? raw.unlock_phone_count : null }
      : {}),
  }
  device.relayStatus = status
  const masterHex = String(raw.master_npub_hex ?? '')
  if (masterHex) {
    let npub = masterHex
    try { npub = nip19.npubEncode(masterHex) } catch { /* keep hex */ }
    // Seed the addressed master only when it is not already known: the full
    // list_identities inventory supersedes this single entry, and re-seeding
    // on every status poll made the identity list flap between one and many
    // entries (the page visibly shuffled every few seconds).
    if (!device.masters.some((m) => m.npub === npub)) {
      const known = device.masters[0]
      device.masters = [{
        slot: 0,
        label: known?.label ?? 'master',
        mode: -1,
        modeLabel: status.mode.toUpperCase(),
        npub,
      }]
    }
  }
  // Knowing the master npub is all we need to dress the signer's screen —
  // over the relay too (firmware ≥0.9.12 accepts set_identity_meta).
  if (device.masters.length > 0) void autoSyncIdentityMeta()
}

// --- Vault (encrypted-at-rest): locked-boot announcements over the relay ---
//
// A locked WiFi signer cannot serve authenticated management replies — the
// keys that would decrypt them are exactly what's locked — so it announces on
// kind 24135 (one-time unlock keypair, p-tagged to the operator) and Sapwood
// watches on a lightweight pool of its own, independent of the management
// transport. The vault key is only ever delivered in answer to a FRESH
// announcement (never to a standing, retrievable ciphertext target), and only
// on a manual tap.

let vaultWatcher: VaultAnnouncementWatcher | null = null

function stopVaultWatcher(): void {
  try { vaultWatcher?.close() } catch { /* ignore */ }
  vaultWatcher = null
  device.vaultUnlockRequest = null
}

function startVaultWatcher(relays: string[], operatorPubHex: string | string[]): void {
  stopVaultWatcher()
  try {
    vaultWatcher = new VaultAnnouncementWatcher(relays, operatorPubHex, (unlockPub) => {
      device.vaultUnlockRequest = { unlockPub, lastSeen: Date.now() }
    })
    vaultWatcher.start()
  } catch { /* watching is best-effort; management still works without it */ }
}

/**
 * Deliver the vault key to a locked WiFi signer that is asking for it (kind
 * 24136), NIP-44-encrypted from the session operator key to the announced
 * one-time unlock pubkey. Never automatic — the caller is a manual tap. Uses
 * the stored key for this device unless one is pasted in. Clears the pending
 * request and kicks a status refresh so the UI recovers as soon as the signer
 * unlocks.
 */
export async function sendVaultKeyOverRelay(keyHex?: string): Promise<void> {
  const request = device.vaultUnlockRequest
  const target = device.vaultRelayTarget
  if ((device.mode !== 'relay' && !target) || !request) {
    throw new Error('The signer is not asking for its vault key right now.')
  }
  const key = keyHex ?? loadVaultKey(vaultRelayDevicePub())
  if (!key) {
    throw new Error('This browser does not hold the vault key for this signer. Paste your escrowed copy.')
  }
  const operator = getOperatorCandidates().find((o) => o.pubHex === device.operatorPub)
    ?? getOperatorCandidates()[0]
  if (!operator) throw new Error('No operator key is available in this browser.')
  const relays = device.mode === 'relay' ? device.relays : (target?.relays ?? [])
  if (vaultWatcher) {
    await vaultWatcher.publishDelivery(operator.skHex, request.unlockPub, key)
  } else {
    // The watcher failed to start (relay trouble): fall back to a one-shot pool.
    const pool = new SimplePool()
    try {
      await publishVaultDelivery(pool, relays, operator.skHex, request.unlockPub, key)
    } finally {
      try { pool.destroy() } catch { /* ignore */ }
    }
  }
  device.vaultUnlockRequest = null
  if (relayTransport) {
    // Still connected from before the reboot: refresh so status/clients
    // recover without waiting for the next poll tick.
    void relayRefresh()
  } else if (target) {
    // Never got a session (the signer was locked when we dialled): the unseal
    // takes ~25 s an identity and the WiFi rejoin another ~20 s, so keep
    // dialling until it answers rather than leaving the operator to guess.
    void reconnectAfterVaultUnlock(target)
  }
}

/** The pubkey a relay signer's vault key is stored against, connected or not. */
export function vaultRelayDevicePub(): string {
  return device.relayDevicePub || device.vaultRelayTarget?.pubHex || ''
}

const VAULT_RECONNECT_WINDOW_MS = 300_000
const VAULT_RECONNECT_PAUSE_MS = 10_000
// How long to give the board to unseal and rejoin before a persisting "locked"
// announcement is read as a real failure rather than the board still working.
// The unseal is ~25s per sealed identity (three ≈ 74s measured) plus ~20s to
// rejoin WiFi and its relays; this sits above that with margin.
const VAULT_UNSEAL_GRACE_MS = 120_000
let vaultReconnectRun = 0

/**
 * During a post-delivery reconnect, decide whether a locked-boot announcement
 * means the unlock genuinely failed, rather than the board still unsealing. The
 * board re-announces every 60s while locked and relays forward those ephemerals
 * for seconds more, so an announcement within the unseal budget is expected
 * noise; only one stamped past the budget is a real "still locked" signal.
 * Exported for tests — this is the exact judgement the old loop got wrong.
 */
export function vaultReconnectShouldAbort(
  announcementLastSeen: number | null | undefined,
  startedAt: number,
  graceMs: number = VAULT_UNSEAL_GRACE_MS,
): boolean {
  return typeof announcementLastSeen === 'number' && announcementLastSeen > startedAt + graceMs
}

/**
 * After a relay vault-key delivery, dial the signer until it comes back, gives
 * up, or something else takes over.
 *
 * The subtlety is that a locked board re-announces on kind 24135 every 60s and
 * relays forward those ephemerals for a few seconds more, so an announcement
 * arriving just after delivery is the board still unsealing, not a delivery
 * that failed. Acting on it (the previous behaviour) flipped the UI back to the
 * ask banner and abandoned a working unlock mid-unseal. So this silences the
 * watcher for the unseal budget and dials on regardless; only past the budget,
 * with a session still not forming, does it re-arm the watcher and let a
 * genuinely-still-locked signer bring the ask banner back.
 */
async function reconnectAfterVaultUnlock(
  target: { pubHex: string; relays: string[]; label?: string },
): Promise<void> {
  const run = ++vaultReconnectRun
  const startedAt = Date.now()
  device.vaultReconnect = { attempt: 0, startedAt }
  stopVaultWatcher() // clears vaultUnlockRequest; no strays abort the unseal
  const current = () => vaultReconnectRun === run && device.vaultReconnect !== null
  let rearmed = false
  try {
    while (current() && Date.now() - startedAt < VAULT_RECONNECT_WINDOW_MS) {
      if (device.connected) return
      device.vaultReconnect = { attempt: device.vaultReconnect!.attempt + 1, startedAt }
      try {
        await connectRelay(target.pubHex, target.relays, target.label, undefined, undefined, undefined, { surfaceLockedSigner: false })
        return
      } catch { /* still unsealing or rejoining — dial again after a pause */ }
      if (!current()) return
      // Past the unseal budget without a session: re-arm the watcher once, so a
      // real, sustained "locked" announcement (a wrong key, a lost delivery)
      // can surface the ask banner, and honour one stamped beyond the budget.
      if (!rearmed && Date.now() - startedAt > VAULT_UNSEAL_GRACE_MS) {
        rearmed = true
        const pubs = getOperatorCandidates().map((o) => o.pubHex)
        if (pubs.length) startVaultWatcher(target.relays, pubs)
      }
      if (vaultReconnectShouldAbort(device.vaultUnlockRequest?.lastSeen, startedAt)) return
      await new Promise((resolve) => setTimeout(resolve, VAULT_RECONNECT_PAUSE_MS))
    }
  } finally {
    if (vaultReconnectRun === run) device.vaultReconnect = null
  }
}

/** Abandon the post-unlock reconnect (the operator dialled elsewhere or left). */
export function cancelVaultReconnect(): void {
  vaultReconnectRun += 1
  device.vaultReconnect = null
}

/**
 * Connect to a wifi-standalone device over its relay, as the operator.
 * `devicePubHex` is the device MASTER pubkey (the kind-24134 mgmt address);
 * `relays` is where it listens. Uses the persisted operator secret to sign.
 */
export async function connectRelay(
  devicePubHex: string,
  relays: string[],
  label?: string,
  requiredOperatorPubHex?: string,
  signal?: AbortSignal,
  onProgress?: (stage: RelayConnectProgress) => void,
  /** `notice` is shown once it has moved: why WiFi, when the owner asked for
   *  something else. */
  opts: { surfaceLockedSigner?: boolean; notice?: string } = {},
) {
  resetIdMetaSync() // a reconnect should retry the identity-card push, not stay given-up
  const dialledFrom = device.connectionGeneration
  // A killed/reloaded mobile tab may have left an activated handoff whose
  // terminal route is not known yet. Subscribe to B + A from the password-free
  // journal so either commit or rollback remains reachable.
  const recoveryRelays = networkRecoveryRelays(devicePubHex, relays)
  onProgress?.('opening-relays')
  let selected: RelaySelection
  try {
    selected = await selectRelayTransport(
      devicePubHex,
      recoveryRelays,
      requiredOperatorPubHex,
      signal,
      onProgress,
    )
  } catch (error) {
    // A locked signer can never answer get_status — its keys are sealed — so a
    // connect timeout is exactly what a vault-locked device looks like. Start
    // the announcement watcher even though the handshake failed, so the
    // "Signer is locked" banner appears instead of a bare connect error.
    // The post-delivery reconnect manages the watcher itself and must not have
    // each of its failed probes re-arm it — a re-armed watcher catches the
    // board's still-in-flight "locked" announcement and abandons a good unlock.
    if (opts.surfaceLockedSigner !== false) {
      const pubs = getOperatorCandidates()
        .filter((o) => !requiredOperatorPubHex || o.pubHex === requiredOperatorPubHex.toLowerCase())
        .map((o) => o.pubHex)
      if (pubs.length) {
        startVaultWatcher(recoveryRelays, pubs)
        device.vaultRelayTarget = { pubHex: devicePubHex, relays, label }
      }
    }
    throw error
  }
  const { transport: t, status } = selected
  /** Throws if this was called off, or if the owner connected another way, while
   *  it was dialling. */
  const checkStillWanted = () => {
    const overtaken = device.connected && device.connectionGeneration !== dialledFrom
    if (signal?.aborted || overtaken) t.close()
    throwIfSignalAborted(signal)
    if (overtaken) throw new Error(OVERTAKEN)
  }
  checkStillWanted()
  const fromCable = device.mode === 'serial'
  if (fromCable) {
    await endBridgeSession()
    checkStillWanted()
  }
  endReplacedSession()
  relayTransport = t
  resetRelayRefreshGuard()
  device.connectionGeneration += 1
  device.connected = true
  device.mode = 'relay'
  device.relayDevicePub = t.devicePub
  device.operatorPub = t.operatorPub
  device.vaultRelayTarget = null
  device.vaultReconnect = null
  device.portInfo = `${npubShort(devicePubHex)} · ${relaySummary(recoveryRelays)}`
  clearErrors()
  device.error = opts.notice ?? null
  device.masters = []
  device.slots = []
  // A relay session manages a single master; slot indices from a previous
  // USB or bridge session do not apply here.
  device.selectedSlot = 0
  device.signerActivity = []
  device.relays = recoveryRelays
  device.relayConfiguredRelays = null
  device.relayStatus = null
  lastRelayAuditSeq = 0
  if (fromCable) {
    // Not `disconnect()`, which would show the connect screen on the way.
    usbAuthorityMutationToken = null
    forgetCable()
    void serialTransport.disconnect()
  }
  rememberDevice(devicePubHex, relays, label)
  // Watch for a locked signer asking for its vault key. This has to run even
  // when management replies never come (a locked signer can't answer them), so
  // it lives on its own pool rather than the management transport.
  startVaultWatcher(recoveryRelays, t.operatorPub)

  // First load, then poll for live status/clients every 4s while connected. A
  // protected phone handoff already proved the signer with get_status above;
  // surface that success immediately while the client list finishes in the
  // background. Normal/manual connects preserve their existing await contract.
  const initialRefresh = relayRefresh(status)
  if (requiredOperatorPubHex) {
    startRelayPoll()
    void initialRefresh
  } else {
    await initialRefresh
    startRelayPoll()
  }
}

/** Refresh masters (get_status) and clients (list_clients) over the relay.
 *  Guarded against overlap: on a slow link a refresh can outlast the 4s poll,
 *  and piling more requests onto a struggling connection only makes it worse, so
 *  a tick that finds one already in flight simply skips. */
let relayRefreshing = false
let relayRefreshRun = 0
let relayNetworkConfigUnsupported = false
let relayAuthorityEpoch = 0

/** Whether the connected signer pages `list_clients` (`list_clients_paged_v1`
 *  in its last full status). */
function relaySupportsPagedList(): boolean {
  return device.relayStatus?.capabilities?.includes(LIST_CLIENTS_PAGED_CAPABILITY) ?? false
}

/** The pairings one identity can hold, as far as Sapwood knows: the board's own
 *  `max_client_slots` (16 when it answered without one), or null while the
 *  board has not been read. */
export function clientSlotLimit(): number | null {
  if (device.mode === 'relay') {
    return device.relayStatus ? device.relayStatus.max_client_slots ?? DEFAULT_MAX_CLIENT_SLOTS : null
  }
  return device.maxClientSlots
}

/** Rethrow a failed `list_clients` in the owner's words, where there are any. */
async function failRelayList(error: unknown): Promise<never> {
  const message = error instanceof Error ? error.message : String(error)
  const words = relayListRefusal(message, LIST_TOO_LARGE.test(message) && await updatesPaused(device.relayStatus?.board))
  throw words === message ? error : new Error(words)
}

/** Walk a paged relay `list_clients` and return every entry or throw. `stillCurrent`
 *  is checked after each page, so a walk that outlives its connection stops. */
async function walkRelayClients(
  transport: RelayTransport,
  target: string | undefined,
  stillCurrent: () => boolean,
): Promise<unknown[]> {
  const limit = relayLimitForWalk()
  return walkSlotPages(async (from) => {
    const raw = await transport.request('list_clients', { from }, RELAY_STATUS_TIMEOUT_MS, target).catch(failRelayList)
    if (!stillCurrent()) throw new SlotPageError('The connection changed while the app list was being read.')
    return relayPage(raw)
  }, limit)
}

/** One identity's whole app list. A board that advertises paging is walked page
 *  by page, and nothing is returned unless every page arrived; any other board
 *  gets the request it always did. */
async function listRelayClients(
  transport: RelayTransport, target: string | undefined, stillCurrent: () => boolean,
): Promise<Array<Record<string, unknown>>> {
  if (relaySupportsPagedList()) {
    return await walkRelayClients(transport, target, stillCurrent) as Array<Record<string, unknown>>
  }
  const res = await transport.request('list_clients', {}, RELAY_STATUS_TIMEOUT_MS, target).catch(failRelayList)
  return (res.clients as Array<Record<string, unknown>>) ?? []
}

function relayLimitForWalk(): number | undefined {
  return device.relayStatus?.max_client_slots
}

function resetRelayRefreshGuard(): void {
  relayRefreshRun += 1
  relayRefreshing = false
  relayNetworkConfigUnsupported = false
  relayAuthorityEpoch += 1
}

function invalidateRelayAuthorityReads(): void {
  relayAuthorityEpoch += 1
}

/** Read everything again after a change. A refresh already under way may have
 *  read the apps before it was made, so drop that one. */
async function relayRefreshAfterChange(): Promise<void> {
  invalidateRelayAuthorityReads()
  relayRefreshing = false
  await relayRefresh()
}

function relayRefreshIsCurrent(
  current: RelayTransport,
  generation: number,
  authorityEpoch: number,
): boolean {
  return relayTransport === current
    && device.connected
    && device.mode === 'relay'
    && device.connectionGeneration === generation
    && relayAuthorityEpoch === authorityEpoch
}

async function relayRefresh(prefetchedStatus?: Record<string, unknown>) {
  if (!relayTransport || relayRefreshing) return
  const current = relayTransport
  const generation = device.connectionGeneration
  const authorityEpoch = relayAuthorityEpoch
  const run = ++relayRefreshRun
  // The identity whose apps this run lists, once it has asked.
  let listed: number | null = null
  relayRefreshing = true
  try {
    const raw = prefetchedStatus ?? await current.request('get_status', {}, RELAY_STATUS_TIMEOUT_MS)
    if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) return
    applyRelayStatus(raw)
    const configuredRead = await readRelayConfiguredRelays(current)
    if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) return
    if (configuredRead.unsupported) relayNetworkConfigUnsupported = true
    const configuredRelays = configuredRead.relays
    const previousConfiguredRelays = device.relayConfiguredRelays
    device.relayConfiguredRelays = configuredRelays
    if (configuredRelays?.length
      && (!previousConfiguredRelays
        || !sameRelayList(previousConfiguredRelays, configuredRelays))) {
      replaceDeviceRelays(current.devicePub, configuredRelays)
    }
    // Full identity inventory: every master (and derived persona) the signer
    // serves, not just the addressed one. The addressed identity stays first —
    // masters[0] drives the identity card, phone handoff and NIP-05 defaults.
    // Best-effort: an older signer only reports the addressed master here.
    try {
      const inv = await current.request('list_identities', {}, RELAY_STATUS_TIMEOUT_MS)
      if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) return
      const rows = Array.isArray(inv.identities)
        ? inv.identities as Array<Record<string, unknown>>
        : []
      if (rows.length) {
        const addressedHex = current.devicePub.toLowerCase()
        const mapped = rows.map((r, i): MasterInfo => {
          const hex = String(r.npub_hex ?? '').toLowerCase()
          let npub = hex
          try { npub = nip19.npubEncode(hex) } catch { /* keep hex */ }
          if (r.kind === 'persona') {
            return { slot: Number(r.slot ?? 0), label: String(r.label ?? ''), npub, persona: true }
          }
          const addressed = typeof r.addressed === 'boolean' ? r.addressed : hex === addressedHex
          return {
            slot: Number(r.slot ?? i),
            label: String(r.label ?? ''),
            mode: -1,
            modeLabel: addressed
              ? (device.relayStatus?.mode ?? 'wifi-standalone').toUpperCase()
              : 'MASTER',
            npub,
            addressed,
            ...(typeof r.apps === 'number' ? { apps: r.apps } : {}),
          }
        })
        mapped.sort((a, b) =>
          Number(b.addressed ?? false) - Number(a.addressed ?? false)
          || Number(a.persona ?? false) - Number(b.persona ?? false)
          || a.slot - b.slot)
        // Only assign on real change: this refresh runs every few seconds and
        // replacing identical state makes the page shuffle under the user
        // (identity cards re-render while they are typing a new name).
        const firstInventory = !device.masters.some((m) => m.addressed !== undefined)
        // A row the signer reports twice (or two rows whose npub_hex failed to
        // decode to the same empty string) must never reach a keyed each.
        const unique = dedupeIdentities(mapped)
        if (JSON.stringify(device.masters) !== JSON.stringify(unique)) {
          device.masters = unique
        }
        // Pre-select the identity this session was connected to; after that
        // the operator's choice sticks.
        if (firstInventory) {
          device.selectedSlot = mapped.find((m) => m.addressed)?.slot ?? mapped[0]?.slot ?? 0
        }
      }
    } catch { /* older firmware — keep the status-derived single master */ }
    listed = device.selectedSlot
    const clients = await listRelayClients(
      current, relayMgmtTarget(),
      () => relayRefreshIsCurrent(current, generation, authorityEpoch),
    )
    if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) return
    // Another identity was chosen meanwhile: this list is not its list.
    if (device.selectedSlot !== listed) return
    // Slot URIs are reusable credentials and numeric indices compact on revoke.
    // Never carry an index-keyed cache across a fresh authoritative listing;
    // remote reissue below is fingerprint-bound and can safely fetch it again.
    const nextSlots = clients.map((c) => ({
      slot_index: Number(c.slot_index),
      label: String(c.label ?? ''),
      secret: '',
      current_pubkey: (c.current_pubkey as string | null) ?? null,
      authorized_pubkeys: Array.isArray(c.authorized_pubkeys)
        ? c.authorized_pubkeys.filter((pk): pk is string => typeof pk === 'string')
        : [],
      allowed_methods: (c.allowed_methods as string[]) ?? [],
      allowed_kinds: (c.allowed_kinds as number[]) ?? [],
      auto_approve: Boolean(c.auto_approve),
      signing_approved: Boolean(c.signing_approved),
      strict_permissions: Boolean(c.strict_permissions),
      secret_fingerprint: typeof c.secret_fingerprint === 'string'
        && SLOT_FINGERPRINT_RE.test(c.secret_fingerprint.toLowerCase())
        ? c.secret_fingerprint.toLowerCase()
        : undefined,
      client_approvals: parseClientApprovals(c.client_approvals),
      approved_identities: Array.isArray(c.approved_identities)
        ? c.approved_identities.filter((tag): tag is string => typeof tag === 'string')
        : [],
      bound_identity: typeof c.bound_identity === 'string' ? c.bound_identity : null,
      escalate: Boolean(c.escalate),
      petition_on_deny: Boolean(c.petition_on_deny),
      audit_child_wrap: Boolean(c.audit_child_wrap),
      guardian_notice_wrap: Boolean(c.guardian_notice_wrap),
    }))
    // Assign only on real change so the periodic refresh doesn't make the
    // Apps list (and everything below it) re-render under the user.
    if (JSON.stringify(device.slots) !== JSON.stringify(nextSlots)) {
      device.slotUris = {}
      device.slots = nextSlots
    }
    await recoverPendingNetworkRoute()
    if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) return
    device.statusError = null
    lastRelayRefreshLog = ''
  } catch (e) {
    if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) return
    const message = e instanceof Error ? e.message : 'Relay request failed'
    // A failed authenticated cycle cannot leave its preceding status/route
    // masquerading as current authority for phone pairing.
    device.relayStatus = null
    device.relayConfiguredRelays = null
    device.statusError = message
    logRelayRefreshIssue(message)
  } finally {
    if (relayRefreshRun === run) {
      relayRefreshing = false
      // The refresh asked for on switching identity was turned away while this
      // one ran, so run it now rather than leaving it to the next poll.
      if (listed !== null && device.selectedSlot !== listed
        && relayRefreshIsCurrent(current, generation, authorityEpoch)) void relayRefresh()
    }
  }
}

/** Resolve the exact configured relay route from the same authenticated signer
 * session used for status. Cached/imported addresses only locate the signer;
 * they are never exported to another phone as if the device had confirmed
 * them. A live network trial remains intentionally unproven until terminal. */
interface RelayConfiguredRead {
  relays: string[] | null
  unsupported: boolean
}

async function readRelayConfiguredRelays(current: RelayTransport): Promise<RelayConfiguredRead> {
  if (relayNetworkConfigUnsupported) return { relays: [], unsupported: true }
  try {
    const state = await getNetworkConfigFrom(current, NETWORK_PROBE_TIMEOUT_MS)
    // Active A is not current-route proof while firmware is serving a live B
    // trial. Returning null explicitly invalidates any prior poll's A proof.
    if (state.trial) return { relays: null, unsupported: false }
    return {
      relays: state.active.mode === 'wifi' ? [...state.active.relays] : [],
      unsupported: false,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Old firmware cannot provide an authenticated route. Mark the read as
    // terminally unavailable so the 4s poll does not hammer an unknown method;
    // the handoff UI remains failed closed with upgrade guidance.
    if (/unknown method.*get_network_config/i.test(message)) {
      return { relays: [], unsupported: true }
    }
    throw error
  }
}

let recoveringNetworkRoute = false

/**
 * Finish a network handoff that survived a mobile tab kill/reload. The journal
 * contains no SSID or password, only the two relay routes and tx/revision. We
 * collapse it only after authenticated device state proves a terminal outcome
 * (or reports a later revision with one of those routes active).
 */
async function recoverPendingNetworkRoute(): Promise<void> {
  const current = relayTransport
  if (!current || recoveringNetworkRoute) return
  const generation = device.connectionGeneration
  const authorityEpoch = relayAuthorityEpoch
  const pending = pendingNetworkHandoff(current.devicePub)
  if (!pending) return
  recoveringNetworkRoute = true
  try {
    const state = await getNetworkConfigFrom(current, NETWORK_PROBE_TIMEOUT_MS)
    if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) return
    const terminal = state.last_result?.transaction_id === pending.transactionId
      && state.last_result.revision === pending.revision
      ? state.last_result.outcome
      : null
    const activeRelays = state.active.relays
    let terminalRelays: string[] | null = null
    if (terminal === 'committed' && sameRelayList(activeRelays, pending.candidateRelays)) {
      terminalRelays = pending.candidateRelays
    } else if ((terminal === 'aborted' || terminal === 'rolled_back')
      && sameRelayList(activeRelays, pending.oldRelays)) {
      terminalRelays = pending.oldRelays
    } else if (!state.trial && state.revision >= pending.revision) {
      // The one-record terminal result may eventually be superseded by a later
      // physical change. The signer's current redacted active route is still an
      // authenticated source of truth for safely collapsing this old journal.
      if (sameRelayList(activeRelays, pending.candidateRelays)) terminalRelays = pending.candidateRelays
      else if (sameRelayList(activeRelays, pending.oldRelays)) terminalRelays = pending.oldRelays
    }
    if (!terminalRelays) return

    // Persist the proven route before deleting the union journal. If storage is
    // unavailable, leave the journal intact so another reload still tries A+B.
    if (!replaceDeviceRelays(current.devicePub, terminalRelays)) return
    if (!clearPendingNetworkHandoff(current.devicePub)) return

    // Narrow this live session too. Failure is non-destructive: the current
    // union remains connected, while the next reload uses the proven route.
    let liveTransport = current
    let liveGeneration = generation
    let liveAuthorityEpoch = authorityEpoch
    if (!sameRelayList(current.relays, terminalRelays)) {
      const operators = getOperatorCandidates()
      const operator = operators.find((candidate) => candidate.pubHex === current.operatorPub)
        ?? (operators.length === 1 ? operators[0] : undefined)
      if (operator) {
        const narrowed = new RelayTransport(current.devicePub, terminalRelays, operator.skHex)
        try {
          await narrowed.connect()
          if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) {
            narrowed.close()
            return
          }
          await narrowed.request('get_status', {}, NETWORK_PROBE_TIMEOUT_MS)
          if (!relayRefreshIsCurrent(current, generation, authorityEpoch)) {
            narrowed.close()
            return
          }
          relayTransport = narrowed
          resetRelayRefreshGuard()
          device.connectionGeneration += 1
          liveTransport = narrowed
          liveGeneration = device.connectionGeneration
          liveAuthorityEpoch = relayAuthorityEpoch
          current.close()
        } catch {
          narrowed.close()
        }
      }
    }
    if (!relayRefreshIsCurrent(liveTransport, liveGeneration, liveAuthorityEpoch)) return
    device.relays = [...terminalRelays]
    device.relayConfiguredRelays = [...terminalRelays]
    device.portInfo = `${npubShort(liveTransport.devicePub)} · ${relaySummary(terminalRelays)}`
    addLog(`Recovered network transaction ${pending.transactionId}; using its ${terminal === 'committed' ? 'committed' : 'last known-good'} relay route.`)
  } catch {
    // Still pending/offline: keep A+B and retry after the next successful poll.
  } finally {
    recoveringNetworkRoute = false
  }
}

function logRelayRefreshIssue(message: string) {
  const timedOut = /timeout waiting for device \((get_status|list_clients)\)/i.test(message)
  const line = timedOut
    ? `WiFi status read timed out; signer may be busy signing or reconnecting. Signed-event audit will appear after the next successful refresh. (${message})`
    : `WiFi status refresh failed: ${message}`
  if (line === lastRelayRefreshLog) return
  lastRelayRefreshLog = line
  addLog(line)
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

function relayAuditLine(entry: RelayAuditEntry): string {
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

function signerActivityFromRelayAudit(entry: RelayAuditEntry): Omit<SignerActivityEntry, 'id' | 'at'> {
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

function appendRelayAudit(entries: RelayAuditEntry[]) {
  for (const entry of entries) {
    const seq = Number(entry.seq ?? 0)
    if (!Number.isFinite(seq) || seq <= lastRelayAuditSeq) continue
    lastRelayAuditSeq = Math.max(lastRelayAuditSeq, seq)
    appendSignerActivity(signerActivityFromRelayAudit(entry))
    addLog(relayAuditLine(entry))
  }
}

/**
 * Hex pubkey of the identity relay management should address — the SELECTED
 * identity when it differs from the session's primary. The firmware resolves
 * the target from the request's #p tag, so every identity the signer serves is
 * manageable from one session; undefined addresses the primary.
 */
function relayMgmtTarget(master = device.selectedSlot): string | undefined {
  if (!relayTransport) return undefined
  const m = device.masters.find((x) => !x.persona && x.slot === master)
  if (!m) return undefined
  try {
    const decoded = nip19.decode(m.npub)
    if (decoded.type !== 'npub') return undefined
    const hex = (decoded.data as string).toLowerCase()
    return hex === relayTransport.devicePub ? undefined : hex
  } catch { return undefined }
}

/** Whether the connected signer's firmware mints persona-addressed pairings
 *  itself (`params.identity` on create_client_v2 / nostrconnect_v2 /
 *  client_uri — the D2 route). Relay-only knowledge: the capability rides
 *  `get_status`. Sync view for the UI — null until the background status
 *  refresh lands; the write paths use `relayCapabilities()` instead so they
 *  never mis-route on a race. */
export function supportsPairingIdentity(): boolean {
  return device.relayStatus?.capabilities?.includes('pairing_identity_v1') ?? false
}

/** Whether the connected signer serves `enrol_unlock_phone` over the relay,
 *  not only the cable. Older firmware NACKs it with "unknown method"; a panel
 *  should keep offering the cable-only flow until this is true. Sync view for
 *  the UI, same caveat as `supportsPairingIdentity`. */
export function supportsPhoneEnrolRelay(): boolean {
  return device.relayStatus?.capabilities?.includes(RELAY_ENROL_CAPABILITY) ?? false
}

/** The signer's capability list, probing `get_status` once when the
 *  background refresh has not populated it yet. */
async function relayCapabilities(): Promise<string[]> {
  if (device.relayStatus) return device.relayStatus.capabilities
  if (!relayTransport) return []
  try {
    const raw = await relayTransport.request('get_status', {}, RELAY_STATUS_TIMEOUT_MS) as Record<string, unknown>
    return Array.isArray(raw.capabilities)
      ? raw.capabilities.filter((value): value is string => typeof value === 'string')
      : []
  } catch {
    return []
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

function notePairingBackupStale(): void {
  const scope = pairingBackupScope()
  if (scope) markPairingBackupStale(scope)
}

/**
 * Create a client over the relay with one exact, atomic policy. The versioned
 * method makes older firmware fail before mutation instead of ignoring fields.
 *
 * `identityHex` addresses the pairing to a persona the signer serves (D2).
 * Firmware with `pairing_identity_v1` mints it on-device (and defaults the
 * slot's `bound_identity`); older firmware gets the master-addressed URI
 * re-addressed locally — the slot is endpoint-agnostic either way.
 */
export async function relayCreateClient(
  label: string,
  policy: ExactClientPolicy,
  identityHex?: string,
): Promise<{ bunker_uri: string; secret: string; signing_approved: boolean; slot_index: number; secret_fingerprint: string }> {
  if (!relayTransport) throw new Error('not connected over relay')
  // Capture once so the create and any cleanup revoke address the SAME identity.
  const target = relayMgmtTarget()
  const identityOnDevice = Boolean(identityHex)
    && (await relayCapabilities()).includes('pairing_identity_v1')
  let res: Record<string, unknown>
  try {
    res = await relayTransport.request('create_client_v2', {
      label,
      policy,
      ...(identityOnDevice ? { identity: identityHex } : {}),
    }, MGMT_WRITE_TIMEOUT_MS, target)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/unknown method.*create_client_v2/i.test(message)) {
      throw new Error('This signer firmware is too old for safe scoped remote signing. Update the signer over USB, then try again.')
    }
    return rethrowAfterManagementConflict(error)
  }
  const slotIndex = Number(res.slot_index ?? -1)
  const fingerprint = typeof res.secret_fingerprint === 'string'
    ? res.secret_fingerprint.toLowerCase()
    : ''
  const validSlot = Number.isSafeInteger(slotIndex) && slotIndex >= 0 && slotIndex <= 255
  const validFingerprint = SLOT_FINGERPRINT_RE.test(fingerprint)
  // A device-side identity mint must echo the addressed identity back
  // (`npub_hex` is the URI's endpoint) — fail closed like the policy echo.
  const identityConfirmed = !identityOnDevice
    || String(res.npub_hex ?? '').toLowerCase() === identityHex
  if (Number(res.policy_version) !== 2 || !policiesEqual(policy, res) || !validSlot || !validFingerprint || !identityConfirmed) {
    if (validSlot && validFingerprint) {
      try {
        await relayTransport.request('revoke_client', {
          slot_index: slotIndex,
          expected_secret_fingerprint: fingerprint,
        }, MGMT_WRITE_TIMEOUT_MS, target)
      }
      catch { /* do not expose the credential when cleanup cannot be confirmed */ }
    }
    await relayRefreshAfterChange()
    throw new Error('The signer did not confirm the exact app policy and slot credential, so the connection was not exposed.')
  }
  await relayRefreshAfterChange()
  notePairingBackupStale()
  const uri = String(res.bunker_uri ?? '')
  return {
    bunker_uri: identityHex && !identityOnDevice && uri
      ? bunkerUriWithEndpoint(uri, identityHex)
      : uri,
    secret: String(res.secret ?? ''),
    signing_approved: Boolean(res.signing_approved),
    slot_index: slotIndex,
    secret_fingerprint: fingerprint,
  }
}

function isManagementConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /Another phone or manager changed this signer first|slot.*(?:fingerprint|credential).*(?:mismatch|changed)|expected_secret_fingerprint/i.test(message)
}

function requireExpectedSlotFingerprint(slotIndex: number, expectedFingerprint?: string): string {
  const clean = expectedFingerprint?.trim().toLowerCase() ?? ''
  if (!SLOT_FINGERPRINT_RE.test(clean)) {
    throw new Error(`App slot ${slotIndex} has no safe credential fingerprint. Refresh it; if the problem remains, update the signer over USB before changing remote apps.`)
  }
  return clean
}

async function rethrowAfterManagementConflict(error: unknown): Promise<never> {
  if (isManagementConflict(error)) {
    // An index-sensitive action must not be offered against the stale slot list:
    // another manager may have revoked and reused that numeric slot. Refresh
    // before returning control to the UI; the operation itself is never retried.
    await relayRefreshAfterChange()
  }
  throw error
}

/** Grant a slot signing authority over the relay (operator-authorised). */
export async function relayApproveSigning(slotIndex: number, expectedFingerprint?: string): Promise<void> {
  if (!relayTransport) throw new Error('not connected over relay')
  const fingerprint = requireExpectedSlotFingerprint(slotIndex, expectedFingerprint)
  try {
    await relayTransport.request('approve_signing', {
      slot_index: slotIndex,
      expected_secret_fingerprint: fingerprint,
    }, MGMT_WRITE_TIMEOUT_MS, relayMgmtTarget())
  } catch (error) {
    return rethrowAfterManagementConflict(error)
  }
  await relayRefreshAfterChange()
  notePairingBackupStale()
}

// --- Changes the signer makes but cannot save ---

function identityNpub(master: number): string {
  return device.masters.find((m) => !m.persona && m.slot === master)?.npub ?? ''
}

function listedApp(slotIndex: number, master = device.selectedSlot): ListedApp {
  const slot = device.selectedSlot === master ? device.slots.find((s) => s.slot_index === slotIndex) : undefined
  return {
    npub: identityNpub(master),
    slotIndex,
    label: slot?.label || 'The app',
    fingerprint: slot?.secret_fingerprint,
    pubkey: slot?.current_pubkey,
  }
}

/** Keep the signer's warning about a change it made but could not fully save.
 *  False when `reply` is an ordinary refusal, so nothing changed. */
function noteUnsaved(reply: unknown, npub: string, change: string, repeat: ListedApp | null = null): boolean {
  const outcome = storageOutcome(reply instanceof Error ? reply.message : String(reply), change)
  if (!outcome) return false
  device.storageNotice = { npub, message: outcome.message, repeat: outcome.repeatable ? repeat : null }
  return true
}

/** The signer writes an identity's whole app list each time, so one clean
 *  save also saves an earlier change it could not. */
function noteSaved(npub: string): void {
  if (device.storageNotice?.npub === npub) device.storageNotice = null
}

/** Whether the disconnect in the notice can be asked for again from here. */
export function canRepeatDisconnect(): boolean {
  const app = device.storageNotice?.repeat
  return !!app && device.connected && (device.mode === 'serial' || device.mode === 'relay')
    && identityNpub(device.selectedSlot) === app.npub
}

/** Ask again for a disconnect the signer could not save. Throws, and keeps the
 *  notice, when that cannot be asked safely. */
export async function repeatDisconnect(): Promise<void> {
  const notice = device.storageNotice
  const app = notice?.repeat
  if (!app || !canRepeatDisconnect()) return
  const master = device.selectedSlot
  // The signer gives a freed slot to the next app, and over USB a disconnect
  // names only the slot.
  const slots = device.mode === 'serial' ? await serialFetchSlots(master) : device.slots
  const holder = slots.find((s) => s.slot_index === app.slotIndex)
  if (holder && !(app.fingerprint && holder.secret_fingerprint)) {
    throw new Error('Sapwood cannot tell which app is in its place now. Check the app list, and disconnect it there if it is back.')
  }
  // Another app there means the list was saved since, without this one.
  if (holder && holder.secret_fingerprint !== app.fingerprint) return noteSaved(app.npub)
  try {
    if (device.mode === 'relay') await relayRevokeClient(app.slotIndex, app.fingerprint, master, app)
    else await serialRevokeClient(app.slotIndex, master, app)
  } catch (error) {
    if (!(error instanceof Error && /no such slot/i.test(error.message))) throw error
  }
  // Still this notice: the signer found no such app to save. A later change may
  // have saved the list, but a list it cannot read gets the same answer.
  if (device.storageNotice === notice) {
    device.storageNotice = {
      npub: app.npub,
      message: `${app.label} is disconnected, and the signer found nothing more to save for it. Check the app list after the next restart.`,
      repeat: null,
    }
  }
}

/** Revoke a client slot over the relay (operator-authorised). False when the
 *  app is off but the signer could not fully save that: see `storageNotice`. */
export async function relayRevokeClient(
  slotIndex: number, expectedFingerprint?: string, master = device.selectedSlot, app = listedApp(slotIndex, master),
): Promise<boolean> {
  if (!relayTransport) throw new Error('not connected over relay')
  const fingerprint = requireExpectedSlotFingerprint(slotIndex, expectedFingerprint)
  let saved = true
  try {
    await relayTransport.request('revoke_client', {
      slot_index: slotIndex,
      expected_secret_fingerprint: fingerprint,
    }, MGMT_WRITE_TIMEOUT_MS, relayMgmtTarget(master))
    noteSaved(app.npub)
  } catch (error) {
    if (!noteUnsaved(error, app.npub, `${app.label} is disconnected`, { ...app, fingerprint })) {
      return rethrowAfterManagementConflict(error)
    }
    saved = false
  }
  await relayRefreshAfterChange()
  notePairingBackupStale()
  return saved
}

/** The fields a client update may carry. `escalate` is the owner's
 *  away-approval switch: a request that needs the button is held on the
 *  signer and can be answered from the owner's phone instead. */
export type ClientUpdate = {
  label?: string
  allowed_methods?: string[]
  allowed_kinds?: number[]
  auto_approve?: boolean
  escalate?: boolean
  /** The persona this app uses (64 lowercase hex). Approves it for the app. */
  bound_identity?: string
}

/** Update a client slot (label / kind perms / auto-approve) over the relay.
 *  False when it took hold but the signer could not fully save it. */
export async function relayUpdateClient(
  slotIndex: number,
  changes: ClientUpdate,
  expectedFingerprint?: string,
): Promise<boolean> {
  if (!relayTransport) throw new Error('not connected over relay')
  const fingerprint = requireExpectedSlotFingerprint(slotIndex, expectedFingerprint)
  const app = listedApp(slotIndex)
  let saved = true
  try {
    await relayTransport.request('update_client', {
      slot_index: slotIndex,
      expected_secret_fingerprint: fingerprint,
      ...changes,
    }, MGMT_WRITE_TIMEOUT_MS, relayMgmtTarget())
    noteSaved(app.npub)
  } catch (error) {
    if (!noteUnsaved(error, app.npub, `${app.label} has its new permissions`)) {
      return rethrowAfterManagementConflict(error)
    }
    saved = false
  }
  await relayRefreshAfterChange()
  notePairingBackupStale()
  return saved
}

/**
 * Set the signer's runtime log verbosity over the relay. Quiet keeps warnings
 * only — on boards whose activity LED is wired to the log UART (the
 * T-Display's blue light), this is the calm-the-light control.
 */
export async function relaySetLogQuiet(quiet: boolean): Promise<void> {
  if (!relayTransport) throw new Error('not connected over relay')
  await relayTransport.request('set_log_level', { quiet }, MGMT_WRITE_TIMEOUT_MS)
  await relayRefreshAfterChange()
}

// --- Screen orientation ---
//
// A board sits whichever way its case, cable or owner's hand suits, and the
// buttons live on one edge, so the signer can turn its picture through 180
// degrees (the button labels on its cards follow). Also settable on the board:
// hold its button on the DEVICE page.

/** Ask a USB signer whether its screen is flipped. Null when the firmware
 *  predates the setting (it NACKs), or the cable is not the transport. */
export async function usbDisplayFlip(): Promise<boolean | null> {
  if (device.mode !== 'serial') return null
  try {
    const resp = await serialTransport.sendAndReceive(buildDisplayFlip(), [FrameType.DISPLAY_FLIP_RESP, FrameType.NACK], USB_READ_DEADLINE_MS, USB_READ_RETRY)
    return resp.type === FrameType.DISPLAY_FLIP_RESP ? resp.payload[0] === 1 : null
  } catch {
    return null
  }
}

/** Turn the signer's screen through 180 degrees, or back upright. Returns the
 *  orientation the signer reports. */
export async function setDisplayFlip(flip: boolean): Promise<boolean> {
  if (device.mode === 'relay') {
    if (!relayTransport) throw new Error('not connected over relay')
    await relayTransport.request('set_display_flip', { flip }, MGMT_WRITE_TIMEOUT_MS)
    await relayRefreshAfterChange()
    return flip
  }
  if (device.mode !== 'serial') throw new Error('Connect to the signer first.')
  await ensureBridgeAuth()
  const resp = await serialTransport.sendAndReceive(buildDisplayFlip(flip), [FrameType.DISPLAY_FLIP_RESP, FrameType.NACK], SERIAL_RTT_MS)
  if (resp.type !== FrameType.DISPLAY_FLIP_RESP) {
    throw new Error(`The signer did not change its screen: ${new TextDecoder().decode(resp.payload) || 'no reason given'}.`)
  }
  return resp.payload[0] === 1
}

// --- Phones that can unlock ---
//
// Phones enrolled with Cambium can unlock the signer after a restart
// (src/lib/phone-unlock.ts). Listing, revoking and the operator-announcement
// switch work over the cable (frame 0x64, authenticated bridge session) and
// over the relay. Adding a phone always needs a press on the board; over the
// relay it also needs firmware advertising RELAY_ENROL_CAPABILITY (older
// firmware has no route to it and refuses the method outright), so that
// firmware keeps the cable-only flow.

/** The signer asked for the bridge session before answering. */
export class PhoneUnlockAuthRequired extends Error {
  constructor() { super('The signer wants this browser to authenticate over USB before it lists its phones.') }
}

// A card on the board waits 45 s for the press, and will not accept a hold
// in its first 12 s; the frame must outlast a person reaching for it, and a
// timeout closes the serial session.
const PHONE_ENROL_TIMEOUT_MS = 90_000

// Over the relay the request waits behind the deferred-card queue (up to 90 s
// behind another card) and then up to 45 s on the board's own screen, which
// will not accept a hold in its first 12 s; give it comfortably more than
// both, and never retry it automatically (the signer refuses a reused
// enrolment key, and a second card could not be raised until the first
// resolves anyway).
const PHONE_ENROL_RELAY_TIMEOUT_MS = 180_000

async function usbPhoneCommand(command: Record<string, unknown>, timeoutMs = SERIAL_RTT_MS): Promise<unknown | null> {
  const resp = await serialTransport.sendAndReceive(
    buildPhoneUnlockCmd(command),
    [FrameType.PHONE_UNLOCK_RESP, FrameType.NACK],
    timeoutMs,
  )
  if (resp.type === FrameType.PHONE_UNLOCK_RESP) return JSON.parse(new TextDecoder().decode(resp.payload)) as unknown
  const reason = new TextDecoder().decode(resp.payload).trim()
  // Firmware older than 0.18.0-beta.17 NACKs the unknown frame with no reason.
  if (!reason) return null
  if (/bridge auth required/i.test(reason)) throw new PhoneUnlockAuthRequired()
  throw new Error(`The signer refused: ${reason}.`)
}

/**
 * The phones this signer holds, or null when its firmware has no phone
 * unlock. Over the cable, `authenticate` opens the bridge session first (which
 * on a browser that never paired asks for a press); without it an
 * unauthenticated session throws PhoneUnlockAuthRequired, so a panel can show
 * a button instead of raising a card on its own.
 */
export async function listUnlockPhones({ authenticate = false } = {}): Promise<UnlockPhoneList | null> {
  if (device.mode === 'relay') {
    if (!relayTransport) throw new Error('not connected over relay')
    if (!(await relayCapabilities()).includes(PHONE_UNLOCK_CAPABILITY)) return null
    return parsePhoneList(await relayTransport.request('list_unlock_phones', {}, MGMT_WRITE_TIMEOUT_MS))
  }
  if (device.mode !== 'serial') return null
  if (authenticate) await ensureBridgeAuth()
  const answer = await usbPhoneCommand({ op: 'list' })
  return answer === null ? null : parsePhoneList(answer)
}

/** Remove a phone's authority to unlock. No press: removing authority is always allowed. */
export async function revokeUnlockPhone(id: number): Promise<void> {
  if (device.mode === 'relay') {
    if (!relayTransport) throw new Error('not connected over relay')
    await relayTransport.request('revoke_unlock_phone', { id }, MGMT_WRITE_TIMEOUT_MS)
    return
  }
  if (device.mode !== 'serial') throw new Error('Connect to the signer first.')
  await ensureBridgeAuth()
  if (await usbPhoneCommand({ op: 'revoke', id }) === null) throw new Error('This firmware has no phone unlock.')
}

/** Whether a locked signer still posts the announcement tagged to the
 *  operator (the one stable tag on the wire), from its next locked boot. */
export async function setAnnounceOperator(on: boolean): Promise<void> {
  if (device.mode === 'relay') {
    if (!relayTransport) throw new Error('not connected over relay')
    await relayTransport.request('set_announce_operator', { on }, MGMT_WRITE_TIMEOUT_MS)
    return
  }
  if (device.mode !== 'serial') throw new Error('Connect to the signer first.')
  await ensureBridgeAuth()
  if (await usbPhoneCommand({ op: 'set_announce_operator', on }) === null) throw new Error('This firmware has no phone unlock.')
}

/**
 * Ask the signer to add a phone: over USB, or over the relay when the signer
 * advertises RELAY_ENROL_CAPABILITY. Either way the board shows a card that
 * must be pressed, and this is sent exactly once with no automatic retry (the
 * signer refuses a reused enrolment key anyway, and a stray retry over the
 * relay would raise a second card behind the first, or be refused outright
 * while one is pending). Resolves with the board's raw answer, which holds
 * only the hand-off key and ciphertext sealed to the phone.
 */
export async function enrolUnlockPhone(enrolPubkey: string, label: string, prompt?: string): Promise<unknown> {
  if (device.mode === 'relay') {
    if (!relayTransport) throw new Error('not connected over relay')
    if (!(await relayCapabilities()).includes(RELAY_ENROL_CAPABILITY)) {
      throw new Error('Adding a phone over the relay needs newer signer firmware. Use the USB cable, or update the signer.')
    }
    return await relayTransport.request(
      'enrol_unlock_phone',
      { enrol_pubkey: enrolPubkey, label },
      PHONE_ENROL_RELAY_TIMEOUT_MS,
    )
  }
  if (device.mode !== 'serial') throw new Error('Adding a phone needs the signer on the USB cable, or over the relay on newer firmware.')
  // Authenticate first: a first-time pairing shows (and then clears) its own
  // button prompt, which must not replace the one for the enrol card.
  await ensureBridgeAuth()
  if (prompt) device.awaitingButton = prompt
  try {
    const answer = await usbPhoneCommand({ op: 'enrol', enrol_pubkey: enrolPubkey, label }, PHONE_ENROL_TIMEOUT_MS)
    if (answer === null) throw new Error('This firmware has no phone unlock. Update the signer first.')
    return answer
  } finally {
    if (prompt) device.awaitingButton = null
  }
}

export async function refreshRelayAudit(): Promise<void> {
  if (device.mode !== 'relay') throw new Error('Connect over WiFi to refresh signer audit.')
  await relayRefresh()
}

export async function disconnect() {
  device.connectionGeneration += 1
  stopVaultWatcher()
  cancelVaultReconnect()
  device.vaultRelayTarget = null
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  device.slotUris = {} // session-only links; don't carry them to the next signer
  device.wifiJoinError = null
  if (device.mode === 'serial') {
    // Any late mutation continuation is generation-stale and must not be able
    // to read/publish authority from a subsequently attached signer.
    usbAuthorityMutationToken = null
    await endBridgeSession()
    await serialTransport.disconnect()
  } else if (device.mode === 'http') {
    await httpTransport.disconnect()
    clearErrors()
  } else if (device.mode === 'relay') {
    endRelaySession()
  }
}

/** Another connection is taking over: end the WiFi or bridge session on screen,
 *  or stop asking for the token of a bridge that never opened. The cable takes
 *  longer to let go of, so `connectRelay` sees to that one. */
function endReplacedSession(): void {
  if (device.mode === 'relay') endRelaySession()
  else if (device.mode === 'http') void httpTransport.disconnect()
  device.apiTokenRequired = false
}

function endRelaySession(): void {
  relayTransport?.close()
  relayTransport = null
  resetRelayRefreshGuard() // let the next connection's first refresh run
  lastRelayAuditSeq = 0
  lastRelayRefreshLog = ''
  device.connected = false
  device.mode = 'none'
  device.relayDevicePub = ''
  device.portInfo = ''
  device.masters = []
  device.slots = []
  device.relays = []
  device.relayConfiguredRelays = null
  device.signerActivity = []
  device.relayStatus = null
  clearErrors()
}

/**
 * Re-attempt the relay connection to the same signer — the "Try again" after a
 * WiFi management timeout. Reuses the current transport's target (npub + relays)
 * so nothing needs re-entering, tears the stale transport down first, then
 * reconnects. Throws, with nothing connected, if that fails.
 */
export async function reconnectRelay(): Promise<void> {
  const t = relayTransport
  if (!t) return
  const pubHex = t.devicePub
  const relays = [...t.relays]
  const label = device.masters[0]?.label
  await disconnect()
  await connectRelay(pubHex, relays, label)
}

const NETWORK_RECONNECT_WINDOW_MS = 120_000
const NETWORK_PROBE_TIMEOUT_MS = 8_000
const NETWORK_PROBE_PAUSE_MS = 1_200

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function redactedNetworkConfig(value: unknown): RedactedNetworkConfig {
  const raw = record(value)
  if (!raw) throw new Error('The signer returned an invalid network configuration.')
  const mode = raw.mode === 'usb' ? 'usb' : raw.mode === 'wifi' ? 'wifi' : null
  if (!mode) throw new Error('The signer returned an invalid network mode.')
  let networks: RedactedNetworkConfig['networks']
  if (raw.networks !== undefined) {
    if (!Array.isArray(raw.networks) || raw.networks.length > 8) {
      throw new Error('The signer returned an invalid fallback-network list.')
    }
    networks = raw.networks.map((entry) => {
      const item = record(entry)
      if (!item || typeof item.ssid !== 'string' || item.ssid.length > 32) {
        throw new Error('The signer returned an invalid fallback-network entry.')
      }
      return { ssid: item.ssid, password_set: item.password_set === true }
    })
  }
  return {
    mode,
    ssid: typeof raw.ssid === 'string' ? raw.ssid : '',
    relays: Array.isArray(raw.relays)
      ? raw.relays.filter((relay): relay is string => typeof relay === 'string' && !!relay.trim())
      : [],
    password_set: raw.password_set === true,
    ...(networks !== undefined ? { networks } : {}),
  }
}

function remoteNetworkState(raw: Record<string, unknown>): RemoteNetworkState {
  // `network_revision` was used by the first firmware implementation; accept
  // it as a read-only alias while all mutation checks still bind the value.
  const revision = Number(raw.revision ?? raw.network_revision)
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('The signer returned an invalid network configuration revision.')
  }
  const active = redactedNetworkConfig(raw.active)
  // The relay reply carries the index at top level, the USB frame in `runtime`.
  const joinedIndex = parseJoinedIndex(raw)
  const joined = joinedIndex !== undefined ? { joined_index: joinedIndex } : {}
  const lastRaw = record(raw.last_result)
  const lastOutcome = lastRaw?.outcome
  const lastRevision = Number(lastRaw?.revision)
  const lastResult = lastRaw
    && typeof lastRaw.transaction_id === 'string'
    && !!lastRaw.transaction_id
    && Number.isSafeInteger(lastRevision)
    && (lastOutcome === 'committed' || lastOutcome === 'aborted' || lastOutcome === 'rolled_back')
    ? {
        transaction_id: lastRaw.transaction_id,
        revision: lastRevision,
        outcome: lastOutcome,
      } as RemoteNetworkState['last_result']
    : null
  if (raw.trial === null || raw.trial === undefined) {
    return { revision, active, ...joined, trial: null, last_result: lastResult }
  }
  const trialRaw = record(raw.trial)
  if (!trialRaw || typeof trialRaw.transaction_id !== 'string' || !trialRaw.transaction_id) {
    throw new Error('The signer returned an invalid staged network transaction.')
  }
  if (trialRaw.phase !== 'staged' && trialRaw.phase !== 'trying') {
    throw new Error('The signer returned an invalid staged network phase.')
  }
  const trialRevision = Number(trialRaw.revision ?? revision)
  if (trialRevision !== revision) {
    throw new Error('The signer returned a staged transaction under the wrong network revision.')
  }
  return {
    revision,
    active,
    ...joined,
    last_result: lastResult,
    trial: {
      ...redactedNetworkConfig(trialRaw),
      transaction_id: trialRaw.transaction_id,
      attempted: Number.isFinite(Number(trialRaw.attempted)) ? Number(trialRaw.attempted) : 0,
      phase: trialRaw.phase,
    },
  }
}

async function getNetworkConfigFrom(
  transport: RelayTransport,
  timeoutMs = MGMT_WRITE_TIMEOUT_MS,
): Promise<RemoteNetworkState> {
  const raw = await transport.request('get_network_config', {}, timeoutMs)
  return remoteNetworkState(raw)
}

/** Read the active network config over authenticated relay management. The
 * password is always redacted by the signer and discarded again here. */
export async function getNetworkConfig(): Promise<RemoteNetworkState> {
  if (device.mode !== 'relay' || !relayTransport) {
    throw new Error('Remote network settings need a WiFi management connection.')
  }
  try {
    return await getNetworkConfigFrom(relayTransport)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/unknown method.*get_network_config/i.test(message)) {
      throw new Error('This signer firmware is too old for safe remote network changes. Update it over USB first.')
    }
    throw error
  }
}

/** Discard an inert staged transaction left behind by a closed/reloaded phone.
 * A TRYING transaction is owned by firmware's reconnect/rollback state machine
 * and is intentionally not mutated through this recovery action. */
export async function abortNetworkConfig(transactionId: string): Promise<RemoteNetworkState> {
  if (device.mode !== 'relay' || !relayTransport) {
    throw new Error('Remote network settings need a WiFi management connection.')
  }
  const before = await getNetworkConfigFrom(relayTransport)
  if (!before.trial || before.trial.transaction_id !== transactionId) {
    throw new Error('That staged network transaction is no longer pending.')
  }
  if (before.trial.phase !== 'staged') {
    throw new Error('This network change is already being tried. Wait for it to commit or roll back.')
  }
  const response = await relayTransport.request('abort_network_config', {
    transaction_id: transactionId,
    revision: before.revision,
  }, MGMT_WRITE_TIMEOUT_MS)
  if (response.transaction_id !== transactionId
    || response.revision !== before.revision
    || response.aborted !== true) {
    throw new Error('The signer did not confirm that the staged network change was discarded.')
  }
  const after = await getNetworkConfigFrom(relayTransport)
  if (!after.trial) device.relayConfiguredRelays = [...after.active.relays]
  return after
}

function cleanRelaySet(
  relays: string[],
  options: { deduplicate?: boolean; maxRelays?: number } = {},
): string[] {
  const deduplicate = options.deduplicate ?? false
  const maxRelays = options.maxRelays ?? 8
  const seen = new Set<string>()
  const clean: string[] = []
  for (const value of relays) {
    const relay = value
    const problem = relayAddressProblem(relay)
    if (problem) throw new Error(problem)
    const key = relay.replace(/\/+$/, '').toLowerCase()
    if (seen.has(key)) {
      if (deduplicate) continue
      throw new Error(`Remote relay URLs must not be duplicated (${value})`)
    }
    seen.add(key)
    clean.push(relay)
  }
  if (clean.length > maxRelays) {
    const limit = maxRelays === 8 ? 'eight' : String(maxRelays)
    throw new Error(`Remote network settings support at most ${limit} relays.`)
  }
  return clean
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}

/** Pre-network-list firmware stores at most 512 B; firmware that reports a
 * `networks` array raised the ceiling to 1024 B alongside it. */
const REMOTE_NET_CONFIG_MAX_BYTES = 512
const REMOTE_NET_CONFIG_MAX_BYTES_WITH_LIST = 1024

/** Whether this config stores a password for `ssid` (primary or fallback).
 * `null` means the SSID is unknown to the config, so a `keep` cannot resolve. */
function knownPasswordSet(active: RedactedNetworkConfig, ssid: string): boolean | null {
  if (active.ssid === ssid) return active.password_set
  const entry = active.networks?.find((network) => network.ssid === ssid)
  return entry ? entry.password_set : null
}

/** Mirror firmware's serialized NVS candidate ceiling. `get_network_config`
 * redacts a kept password, so model its largest valid JSON representation:
 * 63 quote bytes become 126 escaped bytes. The management pubkey is always a
 * fixed 64-hex field on an authenticated relay connection. */
function validateRemoteCandidateSerializedSize(
  active: RedactedNetworkConfig,
  patch: RemoteNetworkPatch,
): void {
  const worstCaseKept = (passwordSet: boolean | null) => (passwordSet ? '"'.repeat(63) : '')
  const password = patch.password ?? { action: 'keep' as const }
  const candidatePassword = password.action === 'set'
    ? password.value
    : password.action === 'clear'
      ? ''
      : worstCaseKept(knownPasswordSet(active, patch.ssid ?? active.ssid) ?? active.password_set)
  const networks = patch.networks !== undefined
    ? patch.networks.map((entry) => ({
        ssid: entry.ssid,
        password: entry.password.action === 'set'
          ? entry.password.value
          : entry.password.action === 'clear'
            ? ''
            : worstCaseKept(knownPasswordSet(active, entry.ssid)),
      }))
    : (active.networks ?? []).map((entry) => ({
        ssid: entry.ssid,
        password: worstCaseKept(entry.password_set),
      }))
  const candidate = {
    ssid: patch.ssid ?? active.ssid,
    password: candidatePassword,
    relays: patch.relays ?? active.relays,
    mode: 'wifi',
    op_mgmt: '0'.repeat(64),
    // Firmware skips an empty list on serialisation.
    ...(networks.length ? { networks } : {}),
  }
  const limit = active.networks !== undefined
    ? REMOTE_NET_CONFIG_MAX_BYTES_WITH_LIST
    : REMOTE_NET_CONFIG_MAX_BYTES
  const serializedBytes = utf8Length(JSON.stringify(candidate))
  if (serializedBytes > limit) {
    throw new Error(`The staged network configuration may serialize to ${serializedBytes} bytes, exceeding the signer's ${limit}-byte limit.`)
  }
}

function assertSafeSsid(ssid: string): void {
  const length = utf8Length(ssid)
  if (length < 1 || length > 32) throw new Error('A WiFi SSID must be 1–32 bytes.')
  if ([...ssid].some((char) => char.codePointAt(0)! < 0x20 || char.codePointAt(0) === 0x7f)) {
    throw new Error('A WiFi SSID cannot contain control characters.')
  }
}

function safePasswordChange(password: RemotePasswordChange | undefined): RemotePasswordChange {
  const change = password ?? { action: 'keep' as const }
  if (change.action === 'set') {
    const length = utf8Length(change.value)
    const rawPsk = length === 64 && /^[0-9a-f]{64}$/i.test(change.value)
    if (!(length >= 8 && length <= 63) && !rawPsk) {
      throw new Error('A WiFi password must be 8–63 bytes, or a 64-character hexadecimal PSK.')
    }
    if ([...change.value].some((char) => char.codePointAt(0)! < 0x20 || char.codePointAt(0) === 0x7f)) {
      throw new Error('A WiFi password cannot contain control characters.')
    }
    return { action: 'set', value: change.value }
  }
  return change.action === 'clear' ? { action: 'clear' } : { action: 'keep' }
}

function safeRemoteNetworkPatch(patch: RemoteNetworkPatch): RemoteNetworkPatch {
  const safe: RemoteNetworkPatch = {}
  if (patch.mode !== undefined) {
    if (patch.mode !== 'wifi') throw new Error('A remote session cannot switch the signer to USB-only mode.')
    safe.mode = 'wifi'
  }
  if (patch.ssid !== undefined) {
    assertSafeSsid(patch.ssid)
    safe.ssid = patch.ssid
  }
  if (patch.relays !== undefined) {
    const relays = cleanRelaySet(patch.relays)
    if (relays.length === 0) throw new Error('WiFi mode needs at least one relay.')
    safe.relays = relays
  }
  safe.password = safePasswordChange(patch.password)
  if (patch.networks !== undefined) {
    if (patch.networks.length > 7) {
      throw new Error('The signer stores up to 7 fallback networks beside the primary.')
    }
    const seen = new Set<string>()
    safe.networks = patch.networks.map((entry) => {
      assertSafeSsid(entry.ssid)
      if (seen.has(entry.ssid)) throw new Error(`Duplicate network "${entry.ssid}" in the fallback list.`)
      seen.add(entry.ssid)
      return { ssid: entry.ssid, password: safePasswordChange(entry.password) }
    })
  }
  return safe
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function newNetworkTransactionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function expectedRemoteNetworkConfig(
  active: RedactedNetworkConfig,
  patch: RemoteNetworkPatch,
): RedactedNetworkConfig {
  const ssid = patch.ssid ?? active.ssid
  const password = patch.password ?? { action: 'keep' as const }
  // `keep` resolves by SSID on the firmware: unchanged primary keeps its own
  // password; a promote pulls the stored fallback's.
  const keptSet = knownPasswordSet(active, ssid) ?? active.password_set
  const networks = patch.networks !== undefined
    ? patch.networks.map((entry) => ({
        ssid: entry.ssid,
        password_set: entry.password.action === 'set' ? true
          : entry.password.action === 'clear' ? false
            : knownPasswordSet(active, entry.ssid) === true,
      }))
    : active.networks?.map((entry) => ({ ...entry }))
  return {
    mode: 'wifi',
    ssid,
    relays: patch.relays ?? active.relays,
    password_set: password.action === 'set' ? true
      : password.action === 'clear' ? false
        : keptSet,
    ...(networks !== undefined ? { networks } : {}),
  }
}

function sameRedactedNetworkConfig(a: RedactedNetworkConfig, b: RedactedNetworkConfig): boolean {
  const an = a.networks
  const bn = b.networks
  const networksMatch = an === undefined && bn === undefined
    ? true
    : Array.isArray(an) && Array.isArray(bn)
      && an.length === bn.length
      && an.every((entry, index) => entry.ssid === bn[index].ssid
        && entry.password_set === bn[index].password_set)
  return a.mode === b.mode
    && a.ssid === b.ssid
    && a.password_set === b.password_set
    && a.relays.length === b.relays.length
    && a.relays.every((relay, index) => relay === b.relays[index])
    && networksMatch
}

function isCommittedNetworkState(
  state: RemoteNetworkState,
  transactionId: string,
  revision: number,
  expectedActive: RedactedNetworkConfig,
): boolean {
  return state.revision === revision
    && state.trial === null
    && sameRedactedNetworkConfig(state.active, expectedActive)
    && state.last_result?.transaction_id === transactionId
    && state.last_result.revision === revision
    && state.last_result.outcome === 'committed'
}

/**
 * Safely change a remote signer's WiFi config:
 *
 * 1. read a revision, open a handoff subscription across old + candidate relays;
 * 2. stage under a caller-generated transaction id without changing the live network;
 * 3. explicitly activate, then reconnect and require that transaction in trial mode;
 * 4. commit, then (and only then) replace the locally remembered relay set.
 *
 * A failed observation or commit sends a best-effort abort. Firmware also owns
 * the trial rollback timer, so losing the phone mid-flight cannot strand the
 * signer on an unconfirmed network.
 */
export async function configureNetworkRemotely(patch: RemoteNetworkPatch): Promise<RemoteNetworkState> {
  const originalTransport = relayTransport
  if (device.mode !== 'relay' || !originalTransport) {
    throw new Error('Remote network settings need a WiFi management connection.')
  }

  const safePatch = safeRemoteNetworkPatch(patch)
  const operators = getOperatorCandidates()
  const operator = operators.find((candidate) => candidate.pubHex === originalTransport.operatorPub)
    ?? (operators.length === 1 ? operators[0] : undefined)
  if (!operator) throw new Error('The operator key for this signer is no longer available in this browser.')

  stopRelayPoll()
  let before: RemoteNetworkState
  let originalRelays: string[]
  let nextRelays: string[]
  let candidateRelays: string[]
  try {
    before = await getNetworkConfigFrom(originalTransport)
    // The live transport can be an A+B crash-recovery union. Firmware's
    // authenticated active config is the exact committed A route and the
    // default candidate relay set for a password/SSID-only patch.
    originalRelays = cleanRelaySet(before.active.relays)
    device.relayConfiguredRelays = before.trial ? null : [...originalRelays]
    nextRelays = safePatch.relays ?? originalRelays
    validateRemoteCandidateSerializedSize(
      { ...before.active, relays: originalRelays },
      safePatch,
    )
    // This transport is an internal recovery union, not a firmware candidate;
    // each side was already validated at the firmware limit of eight.
    candidateRelays = cleanRelaySet(
      [...nextRelays, ...originalRelays],
      { deduplicate: true, maxRelays: 16 },
    )
  } catch (error) {
    if (device.connected && device.mode === 'relay') startRelayPoll()
    throw error
  }

  // Subscribe to candidate relays before asking the signer to reboot. That
  // closes the race where its first trial-mode response arrives before the
  // phone has re-subscribed on the new route.
  const handoff = new RelayTransport(originalTransport.devicePub, candidateRelays, operator.skHex)
  const candidateProof = new RelayTransport(originalTransport.devicePub, nextRelays, operator.skHex)
  const transactionId = newNetworkTransactionId()
  let acceptedRevision = 0
  let stageAttempted = false
  let journaled = false
  let switched = false
  let committed = false
  try {
    if (before.trial) {
      throw new Error(`The signer already has a ${before.trial.phase} network transaction (${before.trial.transaction_id}). Wait for it to finish or abort it before starting another.`)
    }
    // Switching the primary SSID needs an explicit password decision, except
    // to a network the signer already stores: there `keep` resolves by SSID
    // (a promote never resends its secret).
    if (safePatch.ssid !== undefined
      && safePatch.ssid !== before.active.ssid
      && (safePatch.password?.action ?? 'keep') === 'keep'
      && knownPasswordSet(before.active, safePatch.ssid) === null) {
      throw new Error('Changing the WiFi name remotely needs a new password, or an explicit choice to clear it for an open network. Blank can only keep the password when the SSID is unchanged or already stored on the signer.')
    }
    if (safePatch.networks !== undefined) {
      if (before.active.networks === undefined) {
        throw new Error('This signer firmware predates the fallback-network list. Update it over USB first.')
      }
      for (const entry of safePatch.networks) {
        if (entry.password.action === 'keep' && knownPasswordSet(before.active, entry.ssid) === null) {
          throw new Error(`The signer has no stored password for "${entry.ssid}" — set or clear one for it.`)
        }
      }
    }
    acceptedRevision = before.revision + 1
    if (!Number.isSafeInteger(acceptedRevision)) throw new Error('The signer network revision is too large to update safely.')
    const expectedCandidate = expectedRemoteNetworkConfig(before.active, safePatch)
    await handoff.connect()
    await candidateProof.connect()
    let staged: Record<string, unknown> | null = null
    let stageFailure: unknown = null
    try {
      stageAttempted = true
      staged = await originalTransport.request('stage_network_config', {
        transaction_id: transactionId,
        base_revision: before.revision,
        patch: safePatch,
      }, MGMT_WRITE_TIMEOUT_MS)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/unknown method.*stage_network_config/i.test(message)) {
        throw new Error('This signer firmware is too old for safe remote network changes. Update it over USB first.')
      }
      // Never obtain a fresh challenge and replay an ambiguously acknowledged
      // mutation. A timeout/publish failure is resolved from authenticated
      // state below; explicit firmware errors prove nothing was staged.
      if (!/timeout waiting for device|failed to publish/i.test(message)) throw error
      stageFailure = error
    }

    const stageAckValid = staged?.transaction_id === transactionId
      && staged.staged === true
      && staged.revision === acceptedRevision
    if (!stageAckValid) {
      let resolved = false
      try {
        const state = await getNetworkConfigFrom(originalTransport, NETWORK_PROBE_TIMEOUT_MS)
        resolved = state.revision === acceptedRevision
          && state.trial?.transaction_id === transactionId
          && state.trial.phase === 'staged'
          && sameRedactedNetworkConfig(state.trial, expectedCandidate)
      } catch { /* preserve the original ambiguous stage failure below */ }
      if (!resolved) {
        if (stageFailure) throw stageFailure
        throw new Error('The signer did not confirm the staged network transaction; nothing was activated.')
      }
    }

    // This is the mobile page-kill boundary. Do not activate B until A+B and
    // the exact tx/revision have been durably read back from password-free
    // browser storage; a reload can then reconnect and resolve either outcome.
    journaled = savePendingNetworkHandoff({
      devicePubHex: originalTransport.devicePub,
      transactionId,
      revision: acceptedRevision,
      oldRelays: originalRelays,
      candidateRelays: nextRelays,
    })
    if (!journaled) {
      throw new Error('Sapwood could not save a recovery route in this browser, so the staged network change was not activated.')
    }

    // Stage is inert and power-loss safe. Only this second authenticated call
    // asks firmware to try the candidate and schedule a reboot after replying.
    // From this point either route may become current, so phone pairing stays
    // locked until commit/rollback proves one exact terminal relay set.
    invalidateRelayAuthorityReads()
    device.relayConfiguredRelays = null
    try {
      const activation = await originalTransport.request(
        'activate_network_config',
        { transaction_id: transactionId, revision: acceptedRevision },
        MGMT_WRITE_TIMEOUT_MS,
      )
      if (activation.transaction_id !== transactionId
        || activation.revision !== acceptedRevision
        || (activation.phase !== undefined && activation.phase !== 'trying')
        || activation.rebooting !== true) {
        throw new Error('The signer did not confirm activation of the staged network transaction.')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/unknown method.*activate_network_config/i.test(message)) {
        throw new Error('This signer firmware is too old for safe remote network changes. Update it over USB first.')
      }
      // A lost activation ACK is ambiguous: because the signer replies before
      // scheduling reboot, try the candidate route and commit only if the exact
      // transaction appears there. Explicit firmware errors still stop here.
      if (!/timeout waiting for device|failed to publish/i.test(message)) throw error
    }

    relayTransport = handoff
    switched = true
    resetRelayRefreshGuard()
    // Keep the original old-relays-only transport subscribed but idle until
    // commit. It is the clean rollback route if the candidate cannot prove
    // itself; the union handoff is used only to issue the abort.

    const deadline = Date.now() + NETWORK_RECONNECT_WINDOW_MS
    let observed: RemoteNetworkState | null = null
    while (Date.now() < deadline) {
      try {
        // Proof comes from a transport scoped to candidate relays only. Firmware
        // enters TRYING before reboot, so a union transport could otherwise see
        // that phase on the old live route and mistake it for a successful boot.
        const state = await getNetworkConfigFrom(candidateProof, NETWORK_PROBE_TIMEOUT_MS)
        if (state.trial?.transaction_id === transactionId) {
          if (state.revision !== acceptedRevision) {
            throw new Error('The signer reported the right transaction under the wrong network revision; refusing to commit it.')
          }
          if (!sameRedactedNetworkConfig(state.trial, expectedCandidate)) {
            throw new Error('The signer reconnected with a different network candidate than Sapwood staged; refusing to commit it.')
          }
          if (state.trial.phase === 'trying' && state.trial.attempted >= 1) {
            observed = state
            break
          }
        }
        if (state.trial && state.trial.transaction_id !== transactionId) {
          throw new Error('The signer reported a different staged network transaction; refusing to commit it.')
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/timeout waiting for device|failed to publish|transport closed/i.test(message)) throw error
      }
      await pause(NETWORK_PROBE_PAUSE_MS)
    }
    if (!observed) {
      throw new Error('The signer did not reconnect on the staged network in time. It will roll back to the previous settings.')
    }

    const expectedActive = expectedCandidate
    let terminalState: RemoteNetworkState | null = null
    try {
      const commit = await candidateProof.request(
        'commit_network_config',
        { transaction_id: transactionId, revision: acceptedRevision },
        MGMT_WRITE_TIMEOUT_MS,
      )
      if (commit.transaction_id !== transactionId
        || commit.committed !== true) {
        throw new Error('The signer did not confirm that the network transaction was committed.')
      }
      if (commit.revision !== acceptedRevision) {
        throw new Error('The signer confirmed the network transaction under the wrong revision.')
      }
      committed = true
      // Exact tx/revision/committed fields are an authoritative terminal ACK.
      // Return terminal B even though the only pre-commit state we observed was
      // active A + trial B; no stale trial leaks back into the UI.
      terminalState = {
        revision: acceptedRevision,
        active: expectedActive,
        trial: null,
        last_result: {
          transaction_id: transactionId,
          revision: acceptedRevision,
          outcome: 'committed',
        },
      }
    } catch (error) {
      // Once the commit request has been published, *every* error is ambiguous:
      // the reply may be lost, malformed, or report a cleanup failure after the
      // firmware's durable commit marker was already written. Always resolve
      // that ambiguity from terminal state before attempting rollback.
      try {
        const confirmed = await getNetworkConfigFrom(candidateProof, NETWORK_PROBE_TIMEOUT_MS)
        committed = isCommittedNetworkState(
          confirmed,
          transactionId,
          acceptedRevision,
          expectedActive,
        )
        if (committed) terminalState = confirmed
      } catch { /* keep the original ambiguous commit error */ }
      if (!committed) throw error
    }

    // A lost ACK has no constructed state, so require the durable terminal
    // record read back from the candidate route before updating local routing.
    if (!terminalState) {
      const confirmed = await getNetworkConfigFrom(candidateProof, NETWORK_PROBE_TIMEOUT_MS)
      if (!isCommittedNetworkState(confirmed, transactionId, acceptedRevision, expectedActive)) {
        throw new Error('The signer acknowledged commit but did not report the matching terminal network state.')
      }
      terminalState = confirmed
    }

    // The commit reply is the boundary: before this point candidate relays must
    // never overwrite the last known-good route in local storage.
    const routeRemembered = replaceDeviceRelays(originalTransport.devicePub, nextRelays) !== null
    if (routeRemembered) clearPendingNetworkHandoff(originalTransport.devicePub)

    // Candidate proof was scoped to the new relays from the start; promote it
    // as the final live transport and drop the temporary old+new union.
    relayTransport = candidateProof
    handoff.close()
    originalTransport.close()
    device.relays = [...nextRelays]
    device.relayConfiguredRelays = [...nextRelays]
    device.portInfo = `${npubShort(originalTransport.devicePub)} · ${relaySummary(nextRelays)}`
    clearErrors()
    addLog(`Network transaction ${transactionId} committed after reconnecting on the staged route.`)
    if (!routeRemembered) {
      // Storage can be unavailable (private mode/quota). The candidate-only
      // transport is already live, so never tear it down after a real commit;
      // warn that a reload may need the address entered again instead.
      addLog('The new relay route is live but could not be saved in this browser. Keep this page open or copy the signer address before reloading.')
    }
    return terminalState
  } catch (error) {
    if (committed) {
      // The signer has promoted the candidate, so abort/rollback is no longer
      // valid. If the final relay subscription itself failed, disconnect cleanly
      // and leave the newly committed relay set remembered for a manual retry.
      handoff.close()
      candidateProof.close()
      originalTransport.close()
      relayTransport = null
      device.connected = false
      device.mode = 'none'
      device.relayDevicePub = ''
      device.portInfo = ''
      device.relays = []
      device.relayConfiguredRelays = null
      throw new Error(`The network change was committed, but Sapwood could not reopen its final relay connection: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (stageAttempted) {
      try {
        const abort = await handoff.request('abort_network_config', {
          transaction_id: transactionId,
          revision: acceptedRevision,
        }, NETWORK_PROBE_TIMEOUT_MS)
        const abortConfirmed = abort.transaction_id === transactionId
          && abort.revision === acceptedRevision
          && abort.aborted === true
        if (journaled && abortConfirmed
          && replaceDeviceRelays(originalTransport.devicePub, originalRelays)) {
          clearPendingNetworkHandoff(originalTransport.devicePub)
        }
      } catch { /* firmware's own trial deadline remains the final rollback */ }
    }
    const unresolvedHandoff = journaled
      && pendingNetworkHandoff(originalTransport.devicePub) !== null
    if (unresolvedHandoff) {
      // Commit-vs-rollback is still unknown. Keep the durable A+B route live so
      // the poller can resolve terminal state without requiring a manual reload.
      candidateProof.close()
      originalTransport.close()
      relayTransport = handoff
      const recoveryRelays = networkRecoveryRelays(originalTransport.devicePub, originalRelays)
      device.relays = recoveryRelays
      device.relayConfiguredRelays = null
      device.portInfo = `${npubShort(originalTransport.devicePub)} · ${relaySummary(recoveryRelays)}`
    } else if (!switched) {
      handoff.close()
      candidateProof.close()
      relayTransport = originalTransport
      device.relayConfiguredRelays = before.trial ? null : [...originalRelays]
    } else {
      // Return management to the old-relays-only subscription while firmware
      // rolls back. Do not keep publishing subsequent commands to candidate B.
      handoff.close()
      candidateProof.close()
      relayTransport = originalTransport
      device.relays = [...originalRelays]
      device.relayConfiguredRelays = null
      device.portInfo = `${npubShort(originalTransport.devicePub)} · ${relaySummary(originalRelays)}`
    }
    throw error
  } finally {
    if (device.connected && device.mode === 'relay') startRelayPoll()
  }
}

/**
 * What to tell the owner when the signer refuses GENERATE_IDENTITY. The
 * firmware names its reason in the NACK payload: its RNG self-test (after a
 * fresh install's full erase it must restart once before it makes keys) or
 * at-rest encryption being on. Only an empty payload is a storage or frame
 * failure.
 */
export function generateRefusalMessage(payload: Uint8Array): string {
  const reason = new TextDecoder().decode(payload).trim()
  if (!reason) return 'The device could not generate an identity (storage write failed). Try again.'
  return `The signer refused to generate an identity: ${reason}.`
}

/**
 * Ask a USB-connected device to generate its OWN identity: it creates the seed
 * from its hardware RNG, shows the 12-word recovery phrase on its OWN screen,
 * and stores it. No phrase or secret crosses the cable — the ACK carries only
 * the public npub (returned here) so we can address it over the relay later.
 */
export async function generateIdentity(label = 'default', words: 12 | 24 = 12): Promise<string> {
  if (device.mode !== 'serial') throw new Error('Generating an identity needs a USB connection')
  const resp = await serialTransport.sendAndReceive(
    buildGenerateIdentity(label, words),
    [FrameType.ACK, FrameType.NACK],
    // The device first offers its entropy game (owner's button timing is
    // stacked with the hardware RNG): up to 30 s on the intro screen plus a
    // 90 s game cap, then PBKDF2 + derivation. 200 s covers the slowest path.
    200_000,
  )
  if (resp.type !== FrameType.ACK) throw new Error(generateRefusalMessage(resp.payload))
  const npub = new TextDecoder().decode(resp.payload).trim()
  // Best-effort: the device reboots into WiFi right after a first provision, so
  // a follow-up read may fail — the npub from the ACK is what we rely on.
  try { await refreshMasters() } catch { /* USB may have dropped on the WiFi reboot */ }
  return npub
}

/**
 * Ask a USB-connected device to REMOVE an identity. Destructive: without a
 * backup the key is gone for good. The device shows the slot and npub on its
 * OLED and waits for a physical hold before touching anything — a cable-only
 * request can never delete a key. The device reboots right after the ACK to
 * reload its slot-indexed state.
 */
export async function removeIdentity(slot: number): Promise<void> {
  if (device.mode !== 'serial') throw new Error('Removing an identity needs a USB connection')
  const resp = await whileAwaitingHold(holdPrompt('REMOVE IDENTITY'), () => serialTransport.sendAndReceive(
    buildProvisionRemove(slot),
    [FrameType.ACK, FrameType.NACK],
    90_000, // the owner needs time to read the OLED and hold the button
  ))
  if (resp.type !== FrameType.ACK) {
    throw new Error('Removal was cancelled on the device (or that slot is empty).')
  }
  await readAfterRestart()
}

/**
 * The signer has restarted with its port still open. That ended the USB session,
 * and the identities it has left are numbered afresh, so drop everything read
 * before. Anything still waiting to be sent goes by the old numbers: the new
 * generation stops it.
 */
async function readAfterRestart(): Promise<void> {
  device.connectionGeneration += 1
  forgetCable()
  device.masters = []
  device.slots = []
  device.selectedSlot = 0
  await probeSerial()
}

/**
 * Ask a USB-connected device to RESTORE an existing identity: the owner re-keys
 * their typed recovery words (or explicitly selected legacy BIP-39 words) on
 * the device's own screen, the device validates the type, checksum, and public
 * fingerprint, then stores it. The words are entered on the
 * device and never travels over the cable — we only learn the resulting npub
 * (from the ACK). The timeout is deliberately long: a careful one-button entry
 * of a long sequence can take several minutes, and the device never times out.
 */
export async function restoreIdentity(
  label = 'default',
  words: 12 | 15 | 18 | 19 | 21 | 22 | 24 | 25 | 28 | 31 = 19,
): Promise<string> {
  if (device.mode !== 'serial') throw new Error('Restoring an identity needs a USB connection')
  const resp = await serialTransport.sendAndReceive(
    buildRestoreIdentity(label, words),
    [FrameType.ACK, FrameType.NACK],
    1_800_000, // up to 30 min — the owner may be hand-entering 31 words
  )
  if (resp.type !== FrameType.ACK) {
    throw new Error('Restore was cancelled on the device, or the phrase did not check out. You can try again.')
  }
  const npub = new TextDecoder().decode(resp.payload).trim()
  // Best-effort: a WiFi signer reboots straight after a first provision, so a
  // follow-up read may fail — the npub from the ACK is what we rely on.
  try { await refreshMasters() } catch { /* USB may have dropped on the WiFi reboot */ }
  return npub
}

/**
 * Send a browser-derived 32-byte secret to a USB device as a PROVISION frame.
 * Unlike generateIdentity / restoreIdentity (where the secret is made or entered
 * on the device and never crosses the cable), this carries a key the owner typed
 * here — the guided restore-from-nsec / ncryptsec / pasted-phrase paths, and the
 * same thing Advanced › Provision does. The npub is already known client-side
 * from derivation, so this only confirms the write. The caller zeroizes `secret`.
 */
export async function provisionSecret(secret: Uint8Array, label: string, mode: ProvisionMode): Promise<void> {
  if (device.mode !== 'serial') throw new Error('Adding a key to the signer needs a USB connection')
  const resp = await whileAwaitingHold(holdPrompt('Add identity?'), () => serialTransport.sendAndReceive(
    buildProvisionFrame(secret, label, mode),
    [FrameType.ACK, FrameType.NACK],
    HOLD_TIMEOUT_MS,
  ))
  if (resp.type !== FrameType.ACK) {
    if (/^denied$/i.test(new TextDecoder().decode(resp.payload).trim())) throw new Error(HOLD_MISSED)
    throw new Error('The device rejected the key (CRC error or storage write failure). Try again.')
  }
  // Best-effort: a WiFi signer reboots straight after a first provision, so this
  // follow-up read may fail — the caller already holds the npub from derivation.
  try { await refreshMasters() } catch { /* USB may have dropped on the WiFi reboot */ }
}

export interface FirmwareInfo {
  version: string
  board: string
  /** Seconds since the signer booted (absent on older firmware). */
  uptime_s?: number
  /** Why the chip last reset (absent on older firmware). */
  last_reset?: string
  /** What the signer was doing when it last crashed, if known. */
  crashed_during?: string
  /**
   * Largest event content this signer will sign, in bytes (absent on older
   * firmware). Structural, per-board. A request over this is refused, so a
   * client can say so up front rather than let it time out.
   */
  max_sign_bytes?: number
  max_sign_bytes_object?: number
  /** Free heap in bytes (absent on older firmware). */
  free_heap?: number
  /**
   * Largest contiguous free block in bytes (absent on older firmware). The
   * binding number for a large signature: the response needs one block a
   * little over its base64-expanded size, so a fragmented heap can refuse a
   * request that is comfortably inside max_sign_bytes.
   */
  largest_block?: number
  /**
   * NVS entry-table stats (absent on older firmware). Identities, app
   * pairings, policy and network config all share this pool; the storage
   * gauge is used/total. The firmware refuses persona writes before the pool
   * is truly full, reserving headroom for policy writes.
   */
  nvs_used_entries?: number
  nvs_free_entries?: number
  nvs_total_entries?: number
  /** Persona registry ceiling for this board (absent on older firmware). */
  max_personas?: number
  /** Pairings one identity can hold (absent means 16, all that older firmware
   *  supports). Above 16 the board also pages its slot list over USB. */
  max_client_slots?: number
  /** How the signer's seeds are protected at rest (plan G2; absent on
   *  firmware before #192, released beta.17 does not send it). `"encrypted"`
   *  means sealed, but which secret (PIN or vault) is unknown. Answered even
   *  while locked, before any PIN or vault key is entered. */
  at_rest?: string
  /** How many phones can unlock this board (plan G2; absent alongside
   *  `at_rest` on older firmware). `null` means a present phone record is
   *  damaged, not that there are none; always `0` once `at_rest` is
   *  `"none"`. */
  unlock_phone_count?: number | null
}

/** Parse a FIRMWARE_INFO_RESPONSE payload; null when it is not the expected JSON. */
function parseFirmwareInfo(payload: Uint8Array): FirmwareInfo | null {
  try {
    const info = JSON.parse(new TextDecoder().decode(payload))
    if (typeof info?.version !== 'string') return null
    return {
      version: info.version,
      board: typeof info.board === 'string' ? info.board : '',
      ...(typeof info.uptime_s === 'number' ? { uptime_s: info.uptime_s } : {}),
      ...(typeof info.last_reset === 'string' ? { last_reset: info.last_reset } : {}),
      ...(typeof info.crashed_during === 'string' ? { crashed_during: info.crashed_during } : {}),
      ...(typeof info.max_sign_bytes === 'number' ? { max_sign_bytes: info.max_sign_bytes } : {}),
      ...(typeof info.free_heap === 'number' ? { free_heap: info.free_heap } : {}),
      ...(typeof info.largest_block === 'number' ? { largest_block: info.largest_block } : {}),
      ...(typeof info.nvs_used_entries === 'number' ? { nvs_used_entries: info.nvs_used_entries } : {}),
      ...(typeof info.nvs_free_entries === 'number' ? { nvs_free_entries: info.nvs_free_entries } : {}),
      ...(typeof info.nvs_total_entries === 'number' ? { nvs_total_entries: info.nvs_total_entries } : {}),
      ...(typeof info.max_personas === 'number' ? { max_personas: info.max_personas } : {}),
      ...(parseMaxClientSlots(info.max_client_slots) !== undefined
        ? { max_client_slots: parseMaxClientSlots(info.max_client_slots) }
        : {}),
      ...(typeof info.at_rest === 'string' ? { at_rest: info.at_rest } : {}),
      ...('unlock_phone_count' in info
        ? { unlock_phone_count: typeof info.unlock_phone_count === 'number' ? info.unlock_phone_count : null }
        : {}),
    }
  } catch {
    return null
  }
}

/**
 * Ask a USB-connected device which firmware version it is running. Read-only
 * and quick. Returns null if the device doesn't answer (older firmware without
 * the query, or we're not on USB) so callers can degrade gracefully.
 */
export async function getFirmwareVersion(): Promise<FirmwareInfo | null> {
  if (device.mode !== 'serial') return null
  try {
    const resp = await serialTransport.sendAndReceive(
      buildFirmwareInfo(),
      [FrameType.FIRMWARE_INFO_RESPONSE, FrameType.NACK],
      USB_READ_DEADLINE_MS,
      USB_READ_RETRY,
    )
    if (resp.type !== FrameType.FIRMWARE_INFO_RESPONSE) return null
    const info = parseFirmwareInfo(resp.payload)
    // A read that succeeded settles the cap: no `max_client_slots` is 16.
    if (info) device.maxClientSlots = info.max_client_slots ?? DEFAULT_MAX_CLIENT_SLOTS
    return info
  } catch {
    return null // older firmware, or no response — treat as unknown
  }
}

function containsPasswordField(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(containsPasswordField)
  const record = value as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(record, 'password')) return true
  return Object.values(record).some(containsPasswordField)
}

function firstMasterHex(): string {
  const value = device.masters[0]?.npub ?? ''
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase()
  try {
    const decoded = nip19.decode(value)
    return decoded.type === 'npub' ? String(decoded.data).toLowerCase() : ''
  } catch { return '' }
}

/** `wifi_index` from the object holding it (GET_NET_CONFIG's `runtime`, or
 * the relay reply itself), or `undefined`. Lenient on purpose, unlike the
 * rest of the parser: it only labels the screen, so a missing or odd value
 * means "unknown" and never discards the state. */
function parseJoinedIndex(holder: unknown): number | undefined {
  const index = record(holder)?.wifi_index
  return Number.isInteger(index) && Number(index) >= 0 && Number(index) <= 8
    ? Number(index)
    : undefined
}

function parseUsbNetworkState(payload: Uint8Array): UsbNetworkState | null {
  let raw: unknown
  try { raw = JSON.parse(new TextDecoder().decode(payload)) } catch { return null }
  if (!raw || typeof raw !== 'object' || containsPasswordField(raw)) return null
  const value = raw as Record<string, unknown>
  if (value.version !== 1 || typeof value.configured !== 'boolean'
    || !Number.isInteger(value.revision) || Number(value.revision) < 0
    || Number(value.revision) > 0xffffffff || typeof value.recovery_ok !== 'boolean') return null

  let trial: UsbNetworkState['trial'] = null
  if (value.trial !== null && value.trial !== undefined) {
    const candidate = record(value.trial)
    if (!candidate
      || typeof candidate.transaction_id !== 'string'
      || !/^[0-9a-f]{32}$/i.test(candidate.transaction_id)
      || !Number.isInteger(candidate.revision)
      || Number(candidate.revision) !== Number(value.revision)
      || (candidate.phase !== 'staged' && candidate.phase !== 'trying' && candidate.phase !== 'committed')
      || (candidate.mode !== 'usb' && candidate.mode !== 'wifi')
      || typeof candidate.ssid !== 'string' || candidate.ssid.length > 32
      || !Array.isArray(candidate.relays) || candidate.relays.length > 8
      || !candidate.relays.every((relay) => typeof relay === 'string' && relay.startsWith('wss://'))
      || typeof candidate.password_set !== 'boolean'
      || (typeof candidate.attempted !== 'boolean'
        && (!Number.isInteger(candidate.attempted) || Number(candidate.attempted) < 0))) return null
    trial = {
      transaction_id: candidate.transaction_id.toLowerCase(),
      revision: Number(candidate.revision),
      phase: candidate.phase,
      mode: candidate.mode,
      ssid: candidate.ssid,
      relays: [...candidate.relays] as string[],
      password_set: candidate.password_set,
      attempted: typeof candidate.attempted === 'boolean'
        ? candidate.attempted
        : Number(candidate.attempted) > 0,
    }
  }

  const base: UsbNetworkState = {
    version: 1,
    configured: value.configured,
    revision: Number(value.revision),
    recovery_ok: value.recovery_ok,
    trial,
  }
  if (!value.configured) return trial === null ? base : null
  if (value.mode !== 'usb' && value.mode !== 'wifi') return null
  if (typeof value.ssid !== 'string' || value.ssid.length > 32) return null
  if (!Array.isArray(value.relays) || value.relays.length > 8
    || !value.relays.every((relay) => typeof relay === 'string' && relay.startsWith('wss://'))) return null
  if (typeof value.password_set !== 'boolean') return null
  if (typeof value.op_mgmt !== 'string'
    || (value.op_mgmt !== '' && !/^[0-9a-f]{64}$/.test(value.op_mgmt))) return null
  let networks: UsbNetworkState['networks']
  if (value.networks !== undefined) {
    if (!Array.isArray(value.networks) || value.networks.length > 8) return null
    const parsed: Array<{ ssid: string; password_set: boolean }> = []
    for (const entry of value.networks) {
      const item = record(entry)
      if (!item || typeof item.ssid !== 'string' || item.ssid.length > 32
        || typeof item.password_set !== 'boolean') return null
      parsed.push({ ssid: item.ssid, password_set: item.password_set })
    }
    networks = parsed
  }
  const joinedIndex = parseJoinedIndex(value.runtime)
  return {
    ...base,
    mode: value.mode,
    ssid: value.ssid,
    relays: [...value.relays] as string[],
    password_set: value.password_set,
    ...(networks !== undefined ? { networks } : {}),
    ...(joinedIndex !== undefined ? { joined_index: joinedIndex } : {}),
    op_mgmt: value.op_mgmt,
  }
}

let usbAuthorityMutationToken: symbol | null = null

interface UsbNetworkReadOptions {
  /** The one in-flight mutation allowed to read while public refreshes are
   * suppressed, preventing an unrelated probe from resurrecting old proof. */
  mutationToken?: symbol
  /** Preflight reads obtain a revision without making phone handoff ready. */
  publishAuthority?: boolean
}

function usbNetworkReadAllowed(mutationToken?: symbol): boolean {
  return mutationToken === undefined
    ? usbAuthorityMutationToken === null
    : usbAuthorityMutationToken === mutationToken
}

/** Read this exact signer's redacted USB state. A NACK proves old firmware,
 * unless the signer is locked; a timeout remains unknown because the board may
 * merely be rebooting. */
async function readUsbNetworkState(
  { mutationToken, publishAuthority = true }: UsbNetworkReadOptions = {},
): Promise<UsbNetworkState | null> {
  if (device.mode !== 'serial') return null
  if (!usbNetworkReadAllowed(mutationToken)) return null
  const generation = device.connectionGeneration
  try {
    const resp = await serialTransport.sendAndReceive(
      buildGetNetConfig(),
      [FrameType.GET_NET_CONFIG_RESPONSE, FrameType.NACK],
      USB_READ_DEADLINE_MS,
      USB_READ_RETRY,
    )
    if (generation !== device.connectionGeneration || device.mode !== 'serial'
      || !usbNetworkReadAllowed(mutationToken)) return null
    if (resp.type === FrameType.NACK) {
      const locked = await isLockedNow()
      if (generation !== device.connectionGeneration || device.mode !== 'serial') return null
      device.usbNetworkSupport = locked ? 'unknown' : 'unsupported'
      device.usbNetworkState = null
      return null
    }
    const state = parseUsbNetworkState(resp.payload)
    if (!state) throw new Error('The signer returned malformed network state.')
    device.usbNetworkSupport = 'supported'
    if (publishAuthority) {
      device.usbNetworkState = state
      const masterHex = firstMasterHex()
      if (state.configured && state.mode === 'wifi' && state.trial === null
        && state.relays?.length && masterHex) {
        replaceDeviceRelays(masterHex, state.relays)
      }
    }
    return state
  } catch (error) {
    if (generation === device.connectionGeneration && device.mode === 'serial'
      && usbNetworkReadAllowed(mutationToken)
      && error instanceof Error && /malformed network state/.test(error.message)) {
      // A stale previously-terminal route must not remain usable when the
      // signer now reports an unparseable trial/state shape. Lose proof rather
      // than letting phone pairing export old A.
      device.usbNetworkState = null
      device.usbNetworkSupport = 'unknown'
      device.error = error.message
    }
    return null
  }
}

export async function refreshUsbNetworkState(): Promise<UsbNetworkState | null> {
  return readUsbNetworkState()
}

async function readUsbStateAfterReboot(
  generation: number,
  mutationToken: symbol,
): Promise<UsbNetworkState | null> {
  // Never resend an ambiguous mutation. Resolve only by read-back after the
  // board has had time to reset into its startup USB service window.
  await new Promise((resolve) => setTimeout(resolve, 750))
  if (generation !== device.connectionGeneration || device.mode !== 'serial') return null
  return readUsbNetworkState({ mutationToken })
}

export async function patchNetworkOverUsb(patch: LocalNetConfigPatch): Promise<UsbNetworkState> {
  if (device.mode !== 'serial') throw new Error('Connect the signer by USB first.')
  if (usbAuthorityMutationToken) throw new Error('Another USB authority change is already in progress.')
  const mutationToken = Symbol('patch-network-over-usb')
  usbAuthorityMutationToken = mutationToken
  const cached = device.usbNetworkState
  // Capture then invalidate synchronously. From here until a token-authorised
  // fresh readback, PhoneHandoff has no operator/relay authority to export.
  device.usbNetworkState = null
  try {
    const current = cached ?? await readUsbNetworkState({
      mutationToken,
      publishAuthority: false,
    })
    if (!current?.configured) throw new Error('This firmware cannot safely patch its network settings. Update it over USB first.')
    const frame = buildPatchNetConfig(current.revision, patch)
    const generation = device.connectionGeneration
    device.awaitingButton = 'Check the signer screen, then hold its confirmation button to change the network.'
    let acknowledged = false
    let explicitFailure: unknown
    let hasExplicitFailure = false
    try {
      const resp = await serialTransport.sendAndReceive(
        frame,
        [FrameType.ACK, FrameType.NACK],
        60_000,
      )
      if (resp.type === FrameType.NACK) {
        explicitFailure = new Error(new TextDecoder().decode(resp.payload) || 'The device rejected the network change.')
        hasExplicitFailure = true
      } else {
        acknowledged = true
      }
    } catch (error) {
      // A reset can race the ACK. Read-back below is the only ambiguity resolver.
      if (!(error instanceof Error) || !/timeout|disconnect|closed|response/i.test(error.message)) {
        explicitFailure = error
        hasExplicitFailure = true
      }
    } finally {
      device.awaitingButton = null
    }
    if (hasExplicitFailure) {
      // A rejection/cancel is safe to read immediately, but the captured object
      // is never restored. Only this fresh device response can re-enable QR.
      await readUsbNetworkState({ mutationToken })
      throw explicitFailure
    }
    const state = await readUsbStateAfterReboot(generation, mutationToken)
    if (!state?.configured || state.revision <= current.revision) {
      if (acknowledged && signerLocked(device)) {
        throw new Error('The signer acknowledged the network change, then restarted locked. Unlock it to see its network.')
      }
      throw new Error(acknowledged
        ? 'The signer acknowledged the network change but did not confirm it after reboot.'
        : 'The network change outcome is unknown. Reconnect by USB and read the signer state; it was not retried.')
    }
    return state
  } finally {
    if (usbAuthorityMutationToken === mutationToken) usbAuthorityMutationToken = null
  }
}

export async function setOperatorOverUsb(operatorPubHex: string): Promise<UsbNetworkState> {
  if (device.mode !== 'serial') throw new Error('Connect the signer by USB first.')
  const operator = operatorPubHex.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(operator)) throw new Error('Operator pubkey must be 64 hexadecimal characters.')
  if (usbAuthorityMutationToken) throw new Error('Another USB authority change is already in progress.')
  const mutationToken = Symbol('set-operator-over-usb')
  usbAuthorityMutationToken = mutationToken
  const cached = device.usbNetworkState
  device.usbNetworkState = null
  try {
    const current = cached ?? await readUsbNetworkState({
      mutationToken,
      publishAuthority: false,
    })
    if (!current?.configured) throw new Error('This firmware does not support safe operator recovery. Update it over USB first.')
    const frame = buildSetOperator(current.revision, operator)
    const generation = device.connectionGeneration
    device.awaitingButton = 'Verify the new operator fingerprint on the signer, then hold its confirmation button.'
    let acknowledged = false
    let explicitFailure: unknown
    let hasExplicitFailure = false
    try {
      const resp = await serialTransport.sendAndReceive(
        frame,
        [FrameType.ACK, FrameType.NACK],
        60_000,
      )
      if (resp.type === FrameType.NACK) {
        explicitFailure = new Error(new TextDecoder().decode(resp.payload) || 'The device rejected the operator change.')
        hasExplicitFailure = true
      } else {
        acknowledged = true
      }
    } catch (error) {
      if (!(error instanceof Error) || !/timeout|disconnect|closed|response/i.test(error.message)) {
        explicitFailure = error
        hasExplicitFailure = true
      }
    } finally {
      device.awaitingButton = null
    }
    if (hasExplicitFailure) {
      await readUsbNetworkState({ mutationToken })
      throw explicitFailure
    }
    const state = await readUsbStateAfterReboot(generation, mutationToken)
    if (!state?.configured || state.op_mgmt !== operator || state.revision <= current.revision) {
      if (acknowledged && signerLocked(device)) {
        throw new Error('The signer acknowledged the operator change, then restarted locked. Unlock it to see its operator.')
      }
      throw new Error(acknowledged
        ? 'The signer acknowledged the operator change but did not confirm it after reboot.'
        : 'The operator-change outcome is unknown. Reconnect by USB and read the signer state; it was not retried.')
    }
    return state
  } finally {
    if (usbAuthorityMutationToken === mutationToken) usbAuthorityMutationToken = null
  }
}

/** One access point the signer's own radio can see. */
export interface WifiNetwork {
  ssid: string
  /** Signal strength in dBm (closer to 0 is stronger; roughly -50 great, -80 weak). */
  rssi: number
  channel: number
  /** Short auth label: open | wep | wpa | wpa2 | wpa3 | wpa2/wpa3 | … | unknown. */
  auth: string
  /** True when the AP is on the 2.4 GHz band the ESP32 can join (always true today). */
  band24: boolean
}

/**
 * Ask a USB-connected signer to scan for nearby WiFi networks. This proves what
 * the signer's own radio can actually see — the surest way to pick a 2.4 GHz
 * SSID it can reach (5 GHz-only, out-of-range or WPA3-only networks simply do
 * not appear, or appear flagged). Returns:
 *   - an array (possibly empty) on a successful scan,
 *   - `null` when the signer can't scan: not on USB, older firmware (NACK), or
 *     it's busy serving a live relay connection (also NACK) — callers keep the
 *     manual SSID field in that case.
 * The device brings its radio up only for the scan and powers it down again; it
 * never connects. Allow generous time: bringing the radio up plus a full-band
 * scan is a few seconds, more on a slow laptop.
 */
export async function scanWifi(): Promise<WifiNetwork[] | null> {
  if (device.mode !== 'serial') return null
  try {
    const resp = await serialTransport.sendAndReceive(
      buildWifiScan(),
      [FrameType.WIFI_SCAN_RESPONSE, FrameType.NACK],
      20_000,
    )
    if (resp.type !== FrameType.WIFI_SCAN_RESPONSE) return null // NACK: can't scan now
    const raw = JSON.parse(new TextDecoder().decode(resp.payload))
    if (!Array.isArray(raw)) return null
    const nets: WifiNetwork[] = raw
      .filter((n): n is Record<string, unknown> => !!n && typeof n === 'object' && typeof n.ssid === 'string' && !!n.ssid)
      .map((n) => ({
        ssid: n.ssid as string,
        rssi: typeof n.rssi === 'number' ? n.rssi : -100,
        channel: typeof n.channel === 'number' ? n.channel : 0,
        auth: typeof n.auth === 'string' ? n.auth : 'unknown',
        band24: n.band24 !== false,
      }))
    // Strongest first (the device already sorts, but don't rely on it).
    nets.sort((a, b) => b.rssi - a.rssi)
    // One entry per SSID. A mesh, a repeater or a dual-band AP broadcasts the
    // same name from several radios, and the picker only fills in the SSID —
    // the signer chooses the radio — so the extra rows are noise, and a
    // repeated SSID would break the keyed list that renders them. Sorted
    // strongest-first above, so the survivor is the best signal for that name.
    return dedupeBy(nets, (n) => n.ssid)
  } catch {
    return null // no response — treat as "scan unavailable", keep manual entry
  }
}

/**
 * On a fresh USB connection, work out whether the device actually answers
 * frames. A USB-reachable signer replies to PROVISION_LIST with either the
 * master list (provisioned) or a NACK (brand-new, still in the first-provision
 * loop). Firmware v0.9.10+ answers the cable in every mode (including WiFi);
 * older WiFi firmware booted straight into its relay loop and stayed silent.
 * Detecting silence lets Home offer retry / WiFi management / the old-firmware
 * PRG hatch instead of a "create an identity" flow that can only time out.
 *
 * Patience matters here: a WiFi signer on current firmware only starts polling
 * the cable once its relay session is up — measured at ~20-35s after reset on a
 * T-Display (v0.9.10), on top of the ~6s boot animation. The old 3x5s probe
 * gave up inside that window and wrongly declared provisioned WiFi signers
 * silent, which is why we now keep trying for a full minute. Queued probes are
 * all answered in a burst the moment the device starts draining USB; if a
 * PROVISION_LIST_RESPONSE lands, handleFrame populates device.masters as a
 * side effect.
 */
async function probeSerial() {
  device.usbProbing = true
  device.usbSilent = false
  try {
    // Resent, not a single short wait: a WiFi signer that cannot find its
    // network reads the cable only between join attempts, each of which can
    // block for several seconds (up to 15). A plain 5 s wait timed out inside
    // one, and a timed-out request closes the session, so the board looked
    // dead over USB exactly when the cable was the way to fix its WiFi.
    try {
      await serialTransport.sendAndReceive(
        buildProvisionList(),
        [FrameType.PROVISION_LIST_RESPONSE, FrameType.NACK],
        60_000,
        USB_READ_RETRY,
      )
      void refreshUsbNetworkState()
      return // answered → reachable
    } catch { /* a minute with no answer, or the port went */ }
    if (device.mode === 'serial') device.usbSilent = true
  } finally {
    device.usbProbing = false
  }
}

/** A locked signer refuses with no reason, and so does older firmware. Asking
 *  for its identities tells them apart, and tells the screens that it is locked. */
async function isLockedNow(): Promise<boolean> {
  return !!await serialVaultLockedSlots(serialTransport).catch(() => null)
}

export async function refreshMasters() {
  if (!device.connected) return
  const generation = device.connectionGeneration
  if (device.mode === 'serial') {
    try { await serialTransport.write(buildProvisionList()) } catch (e) {
      if (device.connectionGeneration !== generation) return
      device.error = e instanceof Error ? e.message : 'Failed to fetch masters'
    }
  } else if (device.mode === 'http') {
    await httpTransport.fetchStatus()
  } else if (device.mode === 'relay') {
    await relayRefresh()
  }
}

/** Drop the app list and waiting apps when another identity is chosen. Slots are numbered per
 *  identity, so a row or cached link left over from the last one would act on
 *  a different app. Call before changing `selectedSlot`. */
export function forgetSlotsUnless(slot: number): void {
  if (device.selectedSlot === slot) return
  device.slots = []
  device.slotUris = {}
  device.pendingClients = []
  bridgeRead(device.selectedSlot, null)
}

export async function refreshSlots(slot?: number) {
  if (!device.connected) return
  if (device.mode === 'relay') {
    await relayRefresh()
    return
  }
  const s = slot ?? device.selectedSlot
  if (device.mode === 'serial') {
    // CONNSLOT_LIST needs no bridge auth (secrets redacted). The whole list is
    // awaited, paged or not, so device.slots never holds part of one, nor a
    // slow answer for an identity that is no longer selected.
    const generation = device.connectionGeneration
    try {
      const entries = await serialListSlots(s)
      if (device.connectionGeneration === generation && device.mode === 'serial') {
        if (device.selectedSlot === s) device.slots = entries as ConnectSlot[]
        // Only an unlocked signer answers this, so a phone, say, has unlocked it.
        if (signerLocked(device)) void refreshMasters()
      }
    } catch (e) {
      if (device.connectionGeneration !== generation) return
      // A locked signer refuses this way. It has no fault to report, and asking
      // for its identities is what tells the screen that it is locked.
      if (e instanceof UnexplainedRefusal && await isLockedNow()) return
      if (device.connectionGeneration !== generation) return
      device.error = e instanceof Error ? e.message : 'Failed to fetch slots'
    }
  } else if (device.mode === 'http' && !bridgeSignerLocked(device)) {
    await httpTransport.fetchSlots(s)
  }
}

// --- USB-direct client management (CONNSLOT_* frames, behind bridge auth) ---

const BRIDGE_SECRET_KEY = 'heartwood.bridgeSecret'

function bridgeSecret(): string {
  let s = localStorage.getItem(BRIDGE_SECRET_KEY) ?? ''
  if (!/^[0-9a-f]{64}$/.test(s)) {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    s = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    localStorage.setItem(BRIDGE_SECRET_KEY, s)
  }
  return s
}

/** Whether `secretHex` (a backup's bridge secret) is this browser's own USB
 *  pairing. Compares without handing the secret out. */
export function isThisBrowsersUsbPairing(secretHex: string): boolean {
  const ours = localStorage.getItem(BRIDGE_SECRET_KEY) ?? ''
  return /^[0-9a-f]{64}$/.test(ours) && secretHex.toLowerCase() === ours
}

/** Goes with `usbPairingRefused`, which puts UsbHandover at the top of every page. */
const WRONG_USB_PAIRING = 'This signer is managed over USB from another browser or bridge, so it refused this one. Do not factory-reset it. Use that browser, or make this computer the USB manager at the top of this page: the signer asks for its button.'

/** Make `secretHex` this browser's USB pairing, after it was written to the
 *  signer some other way (the Advanced bridge-secret box). Without this the
 *  browser kept presenting its old secret and locked itself out. */
export function adoptUsbPairing(secretHex: string): void {
  if (!/^[0-9a-f]{64}$/i.test(secretHex)) throw new Error('The secret must be 64 hex characters (32 bytes).')
  localStorage.setItem(BRIDGE_SECRET_KEY, secretHex.toLowerCase())
  device.bridgeAuthed = false
  device.usbPairingRefused = false
}

/** Whether this browser holds a USB pairing at all (without creating one). */
function hasUsbPairing(): boolean {
  return /^[0-9a-f]{64}$/.test(localStorage.getItem(BRIDGE_SECRET_KEY) ?? '')
}

/**
 * Open the USB session with this browser's existing pairing, and never start
 * one: unlike ensureBridgeAuth this cannot raise the button-hold pairing, so it
 * is safe on paths that run unprompted. `unpaired` means there is nothing to
 * present (no pairing here, or none on the signer, which then takes management
 * frames from the cable alone). `wrong` is final: the signer answers a failed
 * attempt with a cooldown, so callers must not present again on their own.
 */
async function presentUsbPairing(): Promise<'ok' | 'unpaired' | 'wrong'> {
  if (device.mode !== 'serial') return 'unpaired'
  if (device.bridgeAuthed) return 'ok'
  if (!hasUsbPairing()) return 'unpaired'
  const ack = await serialTransport.sendAndReceive(
    buildSessionAuth(bridgeSecret()), [FrameType.SESSION_ACK], USB_READ_DEADLINE_MS, USB_READ_RETRY,
  )
  const code = ack.payload[0]
  if (code === 0x00) { device.bridgeAuthed = true; device.usbPairingRefused = false; return 'ok' }
  if (code === 0x02) return 'unpaired'
  device.usbPairingRefused = true
  return 'wrong'
}

/** Forget the cached bridge authentication, so the next ensureBridgeAuth asks
 *  the signer again: after a restore that may have replaced its secret, and
 *  after a restart or an unlock, which end the session without a word. */
export function forgetBridgeAuth(): void {
  if (device.bridgeAuthed) sessionMayBeOpen = true
  device.bridgeAuthed = false
}

/** A forgotten session may be one the signer still holds: a change can open it
 *  after a phone has unlocked the signer, before any list says so. Ending one
 *  that is already over does no harm. */
let sessionMayBeOpen = false

/**
 * Authenticate the bridge session so CONNSLOT create/update/revoke/uri are
 * accepted. SESSION_ACK payload: 0x00 ok, 0x01 wrong secret, 0x02 no secret set.
 * On 0x02 we set our secret (button-confirmed) then re-auth — so a fresh device
 * pairs to this browser on first management action.
 */
export async function ensureBridgeAuth(): Promise<void> {
  if (device.mode !== 'serial') return
  if (device.bridgeAuthed) return
  const secret = bridgeSecret()
  const ack = await serialTransport.sendAndReceive(buildSessionAuth(secret), [FrameType.SESSION_ACK], SERIAL_RTT_MS)
  const code = ack.payload[0]
  if (code === 0x00) { device.bridgeAuthed = true; device.usbPairingRefused = false; return }
  if (code === 0x02) {
    // No secret on the device yet: this browser pairs itself so only it can
    // manage the signer over USB. Gated by a physical button hold (Web Serial
    // access alone must not be enough), so tell the operator to hold it — this
    // is the one-time pairing they otherwise meet as a silent, mystifying wait.
    device.awaitingButton = 'First time on this browser: hold the button on your signer for 2 seconds to pair it. The signer shows “Set bridge secret?” with a countdown.'
    try {
      const resp = await serialTransport.sendAndReceive(buildSetBridgeSecret(secret), [FrameType.ACK, FrameType.NACK], 35_000)
      if (resp.type !== FrameType.ACK) {
        throw new Error('Pairing was not approved on the signer. Hold its button for a full 2 seconds when it shows “Set bridge secret?”, then try again.')
      }
      const ack2 = await serialTransport.sendAndReceive(buildSessionAuth(secret), [FrameType.SESSION_ACK], SERIAL_RTT_MS)
      if (ack2.payload[0] !== 0x00) throw new Error('Pairing did not complete. Try the action again.')
      device.bridgeAuthed = true
    } catch (e) {
      // The generic serial timeout tells people to press RESET — wrong here: the
      // signer is waiting for the pairing hold, not a reboot. Rewrite it.
      if (e instanceof Error && /No response from the device/i.test(e.message)) {
        throw new Error('The signer is waiting for you to pair. Hold its button for 2 seconds when it shows “Set bridge secret?”, then try again.')
      }
      throw e
    } finally {
      device.awaitingButton = null
    }
    return
  }
  device.usbPairingRefused = true
  throw new Error(WRONG_USB_PAIRING)
}

/** How long the signer refuses SESSION_AUTH after a wrong one (firmware
 *  `AUTH_FAILURE_COOLDOWN_SECS` is 5), plus slack. */
const AUTH_COOLDOWN_MS = 5_500

/** A NACK this soon after sending means the signer refused without showing
 *  its card: it is locked, or a bridge is authenticated on it. */
const IMMEDIATE_REFUSAL_MS = 3_000

/**
 * Make this browser the signer's USB manager, replacing whatever browser or
 * bridge it was paired with. The signer shows "Set bridge secret?" and needs a
 * 2-second button hold, so the cable alone is not enough. A signer that is
 * locked after a power cut refuses until it is unlocked, which is what makes
 * the PIN and phone-unlock modes protect a stolen board.
 */
export async function replaceUsbPairing(): Promise<void> {
  if (device.mode !== 'serial') throw new Error('Connect the signer by USB cable first.')
  if (signerLocked(device)) throw new Error(USB_HANDOVER_LOCKED)
  const secret = bridgeSecret()
  // An owner who requires the operator key for this has said so on the
  // signer; ask first rather than spend a refused button card.
  const move = await refreshUsbMoveState()
  if (move?.required) {
    await operatorUsbMove(secret)
    await openSessionAfterMove(secret)
    return
  }
  device.awaitingButton = 'Hold the button on your signer for 2 seconds when it shows “Set bridge secret?”. This computer then manages it over USB, and the browser or bridge it was paired with no longer can.'
  try {
    const started = Date.now()
    let resp
    try {
      resp = await serialTransport.sendAndReceive(buildSetBridgeSecret(secret), [FrameType.ACK, FrameType.NACK], 35_000)
    } catch (e) {
      if (e instanceof Error && /No response from the device/i.test(e.message)) throw new Error(USB_HANDOVER_NOT_HELD)
      throw e
    }
    if (resp.type !== FrameType.ACK && new TextDecoder().decode(resp.payload) === OPERATOR_REQUIRED_REASON) {
      // Turned on since we asked: take the operator path instead.
      device.awaitingButton = null
      await operatorUsbMove(secret)
      await openSessionAfterMove(secret)
      return
    }
    if (resp.type !== FrameType.ACK) {
      throw new Error(Date.now() - started < IMMEDIATE_REFUSAL_MS ? USB_HANDOVER_REFUSED_AT_ONCE : USB_HANDOVER_NOT_HELD)
    }
    await openSessionAfterMove(secret)
  } finally {
    device.awaitingButton = null
  }
}

/** After the signer took `secret` as its USB pairing: open the session. A
 *  wrong SESSION_AUTH just before (the refusal that brought the owner here)
 *  starts a short cooldown during which even the right secret is answered
 *  0x01, so wait it out once before calling the hand-over failed. */
async function openSessionAfterMove(secret: string): Promise<void> {
  let ack = await serialTransport.sendAndReceive(buildSessionAuth(secret), [FrameType.SESSION_ACK], SERIAL_RTT_MS)
  if (ack.payload[0] === 0x01) {
    await new Promise(r => setTimeout(r, AUTH_COOLDOWN_MS))
    ack = await serialTransport.sendAndReceive(buildSessionAuth(secret), [FrameType.SESSION_ACK], SERIAL_RTT_MS)
  }
  if (ack.payload[0] !== 0x00) {
    throw new Error('The signer took the new pairing but did not accept it yet. Disconnect, reconnect and try the action again.')
  }
  device.bridgeAuthed = true
  device.usbPairingRefused = false
  device.error = null
  notePairingBackupStale()
}

/** Read the signer's usb_move_v1 state over USB (no session needed). Firmware
 *  without it NACKs, recorded as unsupported. */
export async function refreshUsbMoveState(): Promise<UsbMoveChallenge | null> {
  if (device.mode !== 'serial') return null
  const resp = await serialTransport.sendAndReceive(buildUsbMoveChallenge(), [FrameType.USB_MOVE_CHALLENGE_RESP, FrameType.NACK], SERIAL_RTT_MS)
  if (resp.type !== FrameType.USB_MOVE_CHALLENGE_RESP) {
    device.usbMove = { supported: false, required: false, operatorPubHex: null }
    return null
  }
  const state = parseUsbMoveChallenge(resp.payload)
  device.usbMove = { supported: true, required: state.required, operatorPubHex: state.operatorPubHex }
  return state
}

/** The operator this browser holds for the signer's `op_mgmt`, or why not. */
function operatorForSigner(state: UsbMoveChallenge) {
  if (!state.operatorPubHex) throw new Error(USB_MOVE_NO_OPERATOR)
  const operator = findStoredOperatorByPubHex(state.operatorPubHex)
  if (!operator) throw new Error(USB_MOVE_WRONG_OPERATOR)
  return operator
}

function usbMoveRefusal(reason: string): Error {
  if (reason === 'denied') return new Error(USB_HANDOVER_NOT_HELD)
  if (reason === 'operator signature invalid') return new Error(USB_MOVE_WRONG_OPERATOR)
  if (reason === 'no operator configured') return new Error(USB_MOVE_NO_OPERATOR)
  return new Error(`The signer refused${reason ? `: ${reason}` : ''}. If it is locked after a power cut, unlock it first, then try again.`)
}

/** Send a signed usb_move_v1 request and wait out the button card. */
async function sendSignedUsbMove(frame: Uint8Array, prompt: string): Promise<void> {
  device.awaitingButton = prompt
  try {
    let resp
    try {
      // 60 s: above the signer's 45 s card.
      resp = await serialTransport.sendAndReceive(frame, [FrameType.ACK, FrameType.NACK], 60_000)
    } catch (e) {
      if (e instanceof Error && /No response from the device/i.test(e.message)) throw new Error(USB_HANDOVER_NOT_HELD)
      throw e
    }
    if (resp.type !== FrameType.ACK) throw usbMoveRefusal(new TextDecoder().decode(resp.payload))
  } finally {
    device.awaitingButton = null
  }
}

/** Move USB management to `secret` with the operator key and a button hold. */
async function operatorUsbMove(secret: string): Promise<void> {
  const state = await refreshUsbMoveState()
  if (!state) throw new Error('This signer\'s firmware cannot move USB management with the operator key. Update it over USB first.')
  const operator = operatorForSigner(state)
  const signature = signWithOperator(operator.skHex, usbMoveDigest(state.challenge, hexBytes32(secret)))
  await sendSignedUsbMove(
    buildUsbMove(secret, signature),
    'Hold the button on your signer for 2 seconds when it shows “Move USB manager?”. Your operator key approved the move.',
  )
}

/**
 * Turn "require the operator key to move USB management" on or off. The
 * signer checks the operator's signature, then asks for its button, in both
 * directions, so neither a thief nor anyone without the operator phrase can
 * change it.
 */
export async function setUsbMoveRequiresOperator(on: boolean): Promise<void> {
  if (device.mode !== 'serial') throw new Error('Connect the signer by USB cable first.')
  const state = await refreshUsbMoveState()
  if (!state) throw new Error('This signer\'s firmware does not have this setting. Update it over USB first.')
  const operator = operatorForSigner(state)
  const signature = signWithOperator(operator.skHex, usbMoveSettingDigest(state.challenge, on))
  await sendSignedUsbMove(
    buildUsbMoveSetting(on, signature),
    on
      ? 'Hold the button on your signer for 2 seconds when it shows “Require operator to move USB?”.'
      : 'Hold the button on your signer for 2 seconds when it shows “Allow button-only USB move?”.',
  )
  await refreshUsbMoveState()
}

function hexBytes32(hex: string): Uint8Array {
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

export const USB_MOVE_NO_OPERATOR = 'This signer has no operator key set, so the operator key cannot approve this. Set one under Identity › Operator key first.'
export const USB_MOVE_WRONG_OPERATOR = 'This signer requires its operator key to move USB management, and this browser does not hold it. Restore the operator recovery phrase under Identity › Operator key, then try again.'

export const USB_HANDOVER_LOCKED = 'The signer is locked after a power cut, and a locked signer refuses a new USB manager. Unlock it first with its PIN or a phone, then try again.'
export const USB_HANDOVER_NOT_HELD = 'The signer did not get a 2-second hold, so nothing changed. Try again and hold its button when it shows “Set bridge secret?”. A short press refuses.'
export const USB_HANDOVER_REFUSED_AT_ONCE = 'The signer refused straight away, without asking for its button. Either it is locked after a power cut (unlock it first), or a bridge program is connected to it right now (stop the bridge first).'

// Which relays to embed in a bunker link built over USB. The firmware puts in
// exactly what the host hands it (there is no read-back of the signer's own
// config), so an empty list yields a relayless link a remote app can't use.
// Current firmware proves its own exact relays over USB. Browser-global
// fallbacks exist only for old firmware that cannot answer GET_NET_CONFIG.
// USB round-trip budget for a management request that expects a reply. Set
// generously: on a slow or busy laptop the signer answers promptly but the
// browser is late to read the serial reply and run reactivity, so a tight
// timeout fires on a device that in fact replied. Physical-button operations
// (provisioning, net config, PIN, bridge secret) keep their own longer,
// human-paced timeouts — those wait on a person, not the cable.
const SERIAL_RTT_MS = 30_000

// Read-only USB queries are resent rather than waited on once. A WiFi signer
// that cannot join reads the cable only between join attempts, each blocking
// for up to 15 s, so a single wait can land wholly inside one; resending every
// 2 s lands a copy in the next window, and the deadline covers one full block
// plus slack without closing the session (see SerialTransport.sendAndReceive).
const USB_READ_RETRY: ReadRetryOptions = { resendMs: 2_000 }
const USB_READ_DEADLINE_MS = 20_000

function lastRelays(): string[] {
  // During a staged/trying boot the redacted `relays` field is committed A,
  // not proof of the route currently serving candidate B. Never fall through
  // to browser-global guesses and embed either stale route in a client URI.
  if (device.mode === 'serial' && device.usbNetworkState?.trial) return []
  const exact = device.mode === 'serial' && device.usbNetworkState?.configured
    && device.usbNetworkState.mode === 'wifi' && device.usbNetworkState.trial === null
    ? device.usbNetworkState.relays
    : null
  if (exact?.length) return [...exact]
  const list = storedLastRelays()
  if (list.length) return list
  return [...DEFAULT_SIGNER_RELAYS]
}

/**
 * Derive a named child identity on the signer itself (USB, frame 0x60). The
 * device already holds the tree root, so no secret enters or leaves the
 * browser. Returns the new (or pre-existing, when re-derived) identity.
 */
export async function serialDeriveIdentity(
  parentSlot: number,
  name: string,
): Promise<{ slot: number; label: string; npub: string; existing: boolean }> {
  const resp = await whileAwaitingHold(holdPrompt('Derive identity?'), () => serialTransport.sendAndReceive(
    buildDeriveIdentity(parentSlot, name),
    [FrameType.DERIVE_IDENTITY_RESPONSE, FrameType.NACK],
    HOLD_TIMEOUT_MS,
  ))
  if (resp.type !== FrameType.DERIVE_IDENTITY_RESPONSE) {
    const reason = new TextDecoder().decode(resp.payload)
    // An older firmware replies NACK to any unknown frame type with no reason.
    if (/^denied$/i.test(reason.trim())) throw new Error(HOLD_MISSED)
    throw new Error(reason || 'This firmware cannot derive identities on-device. Update the signer, or enter the phrase or nsec instead.')
  }
  const info = JSON.parse(new TextDecoder().decode(resp.payload)) as {
    slot: number; label: string; npub: string; existing: boolean
  }
  // Best-effort: a wifi-standalone signer reboots shortly after replying (to
  // re-subscribe with the new master set), so the list refresh may not land.
  try { await refreshMasters() } catch { /* device rebooting */ }
  return info
}

/**
 * Provision a new identity over the relay (mgmt `provision_identity`). The
 * secret travels NIP-44 encrypted end-to-end under the operator⇄signer
 * conversation key — relays and every network hop carry only ciphertext. The
 * signer restarts about two seconds after replying to serve the new identity.
 */
export async function relayProvisionIdentity(
  secret: Uint8Array,
  label: string,
  mode: 'tree-mnemonic' | 'tree-nsec' | 'bunker' | 'named-child',
): Promise<{ slot: number; label: string; npub: string; existing: boolean }> {
  if (!relayTransport) throw new Error('Not connected over the relay')
  const modeByte = mode === 'bunker' || mode === 'named-child' ? 0 : mode === 'tree-mnemonic' ? 1 : 2
  const secretHex = Array.from(secret, (b) => b.toString(16).padStart(2, '0')).join('')
  const res = await relayTransport.request(
    'provision_identity',
    { mode: modeByte, label, secret_hex: secretHex },
    MGMT_WRITE_TIMEOUT_MS,
  )
  const hex = String(res.npub_hex ?? '')
  let npub = hex
  try { npub = nip19.npubEncode(hex) } catch { /* keep hex */ }
  const info = {
    slot: Number(res.slot ?? -1),
    label: String(res.label ?? label),
    npub,
    existing: res.existing === true,
  }
  if (!info.existing) {
    rememberDevice(hex, device.relays.length ? device.relays : defaultSignerRelays(), info.label)
  }
  return info
}

/**
 * Derive a named child identity over the relay (mgmt `derive_identity`). Safe
 * over WiFi: no key material crosses the wire, only the name — the signer
 * already holds the tree root. The parent is the ADDRESSED identity, so
 * `parentHex` selects which master derives; omitted, the session's primary.
 * The signer restarts about two seconds after replying to serve the new one.
 */
export async function relayDeriveIdentity(
  name: string,
  parentHex?: string,
): Promise<{ slot: number; label: string; npub: string; existing: boolean }> {
  if (!relayTransport) throw new Error('Not connected over the relay')
  const res = await relayTransport.request('derive_identity', { name }, MGMT_WRITE_TIMEOUT_MS, parentHex)
  const hex = String(res.npub_hex ?? '')
  let npub = hex
  try { npub = nip19.npubEncode(hex) } catch { /* keep hex */ }
  const info = {
    slot: Number(res.slot ?? -1),
    label: String(res.label ?? name),
    npub,
    existing: res.existing === true,
  }
  if (!info.existing) {
    // Make the new identity one-tap connectable once the signer is back.
    rememberDevice(hex, device.relays.length ? device.relays : defaultSignerRelays(), info.label)
  }
  return info
}

export { SlotCreateError }

/** Tell the owner the signer is waiting for its button for as long as `run`
 *  takes. The banner shows on every screen, so no caller needs its own. */
export async function whileAwaitingHold<T>(prompt: string, run: () => Promise<T>): Promise<T> {
  device.awaitingButton = prompt
  try { return await run() } finally { device.awaitingButton = null }
}

/** Longer than the signer keeps a card up (30 s), so a late hold still counts. */
const HOLD_TIMEOUT_MS = 45_000

/** Read the connection slots for a master and WAIT for the answer.
 *  `refreshSlots` fires CONNSLOT_LIST and lets the frame handler catch up
 *  later, which is fine for repainting a list but not for a decision taken on
 *  the result. Secrets are redacted in the response, so no session is needed. */
async function serialFetchSlots(masterSlot: number): Promise<ConnectSlot[]> {
  const slots = await serialListSlots(masterSlot) as ConnectSlot[]
  if (device.selectedSlot === masterSlot) device.slots = slots
  return slots
}

/** The USB pairing limit, reading FIRMWARE_INFO once per connection when it has
 *  not been read. Null when the board did not answer: treated as older firmware
 *  (the whole-list request), never as a reason to fail the list. */
let usbCapTried = false
async function usbClientSlotLimit(): Promise<number | null> {
  if (device.maxClientSlots !== null || usbCapTried || device.mode !== 'serial') {
    return device.maxClientSlots
  }
  usbCapTried = true
  await getFirmwareVersion()
  return device.maxClientSlots
}

/** The app list refused without a reason, as a locked signer and older firmware do. */
class UnexplainedRefusal extends Error {}

/** Every slot of one identity over USB, raw. A board whose `max_client_slots`
 *  is above 16 is walked with `[master, from]`; any other board gets the
 *  `[master]` request it always did and must answer a bare array. Throws, and
 *  returns nothing, if any page fails. */
async function serialListSlots(masterSlot: number): Promise<unknown[]> {
  const limit = await usbClientSlotLimit()
  const ask = async (from?: number) => {
    const resp = await serialTransport.sendAndReceive(
      buildConnSlotList(masterSlot, from),
      [FrameType.CONNSLOT_LIST_RESP, FrameType.NACK],
      SERIAL_RTT_MS,
    )
    if (resp.type !== FrameType.CONNSLOT_LIST_RESP) {
      const why = slotListRefusal(resp.payload)
      throw resp.payload.length ? new Error(why) : new UnexplainedRefusal(why)
    }
    return usbPage(resp.payload)
  }
  if (usbPagingApplies(limit)) return walkSlotPages((from) => ask(from), limit ?? undefined)
  const page = await ask()
  if (!Array.isArray(page.clients) || 'next' in page) throw new SlotPageError('Malformed USB slot list payload')
  return page.clients
}

// The same slot numbers can name unrelated apps after a reconnect. Check
// again after waiting for authentication, a reply or a button hold.
function assertSameConnection(generation: number): void {
  if (device.connectionGeneration !== generation) {
    throw new Error('The signer connection changed. Check the app list before trying again.')
  }
}

/** Send a change to an app, or a request for its link, and return the answer.
 *  Throws if the signer turns out to have restarted and locked. */
async function sendSlotChange(
  generation: number, frame: Uint8Array, expected: FrameTypeValue, timeoutMs = SERIAL_RTT_MS,
): Promise<Frame> {
  const resp = await serialTransport.sendAndReceive(frame, [expected, FrameType.NACK], timeoutMs)
  assertSameConnection(generation)
  if (resp.type === FrameType.NACK && !resp.payload.length) {
    const locked = await isLockedNow()
    assertSameConnection(generation)
    if (locked) throw new Error('The signer is locked. Unlock it, then try again.')
  }
  return resp
}

/** Create a client slot over USB. Returns the bunker URI + secret (shown once). */
export async function serialCreateClient(
  label: string,
  ms = device.selectedSlot,
): Promise<{ bunker_uri: string; secret: string; signing_approved: boolean; slot_index: number }> {
  const generation = device.connectionGeneration
  await ensureBridgeAuth()
  assertSameConnection(generation)
  const resp = await sendSlotChange(generation, buildConnSlotCreate(ms, label), FrameType.CONNSLOT_CREATE_RESP)
  if (resp.type !== FrameType.CONNSLOT_CREATE_RESP) throw new SlotCreateError(new TextDecoder().decode(resp.payload).trim())
  const info = JSON.parse(new TextDecoder().decode(resp.payload)) as { slot_index: number; secret: string }
  const bunker_uri = await serialGetUri(info.slot_index, ms).catch(() => '')
  assertSameConnection(generation)
  await refreshSlots()
  assertSameConnection(generation)
  notePairingBackupStale()
  return { bunker_uri, secret: info.secret, signing_approved: false, slot_index: info.slot_index }
}

/** The signer's answer about a slot it does not hold comes in the success
 *  frame, but it wrote nothing, so it settles no earlier change. */
const NOT_FOUND = 'not found'

// `master` is fixed when each of these is called: slots are numbered per
// identity, so one chosen while the signer is busy has a different app there.

/** Revoke a client slot over USB. False when the app is off but the signer
 *  could not fully save that: `storageNotice` says what a restart means. */
export async function serialRevokeClient(
  slotIndex: number, master = device.selectedSlot, app = listedApp(slotIndex, master),
): Promise<boolean> {
  const generation = device.connectionGeneration
  await ensureBridgeAuth()
  assertSameConnection(generation)
  const resp = await sendSlotChange(generation, buildConnSlotRevoke(master, slotIndex), FrameType.CONNSLOT_REVOKE_RESP)
  const reply = new TextDecoder().decode(resp.payload).trim()
  const saved = resp.type === FrameType.CONNSLOT_REVOKE_RESP
  if (!saved && !noteUnsaved(reply, app.npub, `${app.label} is disconnected`, app)) throw disconnectRefused(reply)
  if (saved && reply !== NOT_FOUND) noteSaved(app.npub)
  await refreshSlots()
  assertSameConnection(generation)
  notePairingBackupStale()
  return saved
}

/** Revoke a client slot over a bridge. False as for `serialRevokeClient`. */
async function httpRevokeClient(slotIndex: number, master: number, app: ListedApp): Promise<boolean> {
  const generation = device.connectionGeneration
  /** Null while the list on screen is not this identity's. */
  const listed = () => (device.connectionGeneration === generation && device.selectedSlot === master
    ? device.slots.some((s) => s.slot_index === slotIndex) : null)
  const wasListed = listed()
  const resp = await sendOverBridge(() => httpTransport.revokeSlot(master, slotIndex, app.pubkey))
  assertSameConnection(generation)
  const reason = new TextDecoder().decode(resp.payload).trim()
  const saved = resp.type === FrameType.ACK
  const noted = !saved && noteUnsaved(reason, app.npub, `${app.label} is disconnected`, app)
  if (saved) noteSaved(app.npub)
  await refreshSlots()
  if (!saved && !noted) {
    // An app that has left the list is off all the same.
    if (reason || !wasListed || listed() !== false) throw disconnectRefused(reason)
    noteUnexplained(app.npub, `${app.label} is disconnected`, app)
  }
  return saved
}

/** Update a client slot over a bridge. False as for `serialUpdateClient`. */
async function httpUpdateClient(slotIndex: number, changes: ClientUpdate): Promise<boolean> {
  const generation = device.connectionGeneration
  const master = device.selectedSlot
  const app = listedApp(slotIndex)
  const listed = () => device.slots.find((s) => s.slot_index === slotIndex)
  const asAsked = (slot?: ConnectSlot) => !!slot && Object.entries(changes)
    .every(([field, value]) => JSON.stringify(slot[field as keyof ClientUpdate]) === JSON.stringify(value))
  const before = listed()
  const resp = await sendOverBridge(() => whileAwaitingHold(holdPrompt(updateCard(before?.label ?? `slot ${slotIndex}`)), () =>
    httpTransport.updateSlot(master, slotIndex, changes, before?.current_pubkey)))
  assertSameConnection(generation)
  const reason = new TextDecoder().decode(resp.payload).trim()
  const saved = resp.type === FrameType.ACK
  const change = `${app.label} has its new ${changes.label === undefined ? 'permissions' : 'name'}`
  const noted = !saved && noteUnsaved(reason, app.npub, change)
  if (saved) noteSaved(app.npub)
  await refreshSlots()
  if (!saved && !noted) {
    // An app now listed as asked was changed all the same.
    const sameList = device.connectionGeneration === generation && device.selectedSlot === master
    const tookHold = sameList && !asAsked(before) && asAsked(listed())
    if (reason || !tookHold) throw new Error(holdRefusal(resp.payload))
    noteUnexplained(app.npub, change)
  }
  return saved
}

/** A change that fails without the signer's answer may still have been made, so
 *  read what it holds now. */
async function sendOverBridge(send: () => Promise<Frame>): Promise<Frame> {
  try {
    return await send()
  } catch (error) {
    await refreshSlots()
    throw error
  }
}

/** Older bridges keep the signer's reason to themselves, so only the app list
 *  shows that a change took hold, and nothing says whether it was saved. */
function noteUnexplained(npub: string, change: string, repeat: ListedApp | null = null): void {
  device.storageNotice = {
    npub,
    message: `${change}, but the bridge did not say whether the signer saved that. Check the app list after the next restart.`,
    repeat,
  }
}

function disconnectRefused(reason: string): Error {
  return new Error(reason
    ? `The signer did not disconnect the app: ${plainReason(reason)}.`
    : 'The signer did not disconnect the app.')
}

/** Update a client slot (label / kinds / auto-approve) over USB. Button-confirmed on device.
 *  False when it took hold but the signer could not fully save it. */
export async function serialUpdateClient(slotIndex: number, changes: ClientUpdate, label?: string, master = device.selectedSlot): Promise<boolean> {
  const name = label ?? device.slots.find((s) => s.slot_index === slotIndex)?.label ?? `slot ${slotIndex}`
  const generation = device.connectionGeneration
  await ensureBridgeAuth()
  assertSameConnection(generation)
  const resp = await whileAwaitingHold(holdPrompt(updateCard(name)), () =>
    sendSlotChange(generation, buildConnSlotUpdate(master, { slot_index: slotIndex, ...changes }), FrameType.CONNSLOT_UPDATE_RESP, HOLD_TIMEOUT_MS))
  const npub = identityNpub(master)
  const reply = new TextDecoder().decode(resp.payload).trim()
  const saved = resp.type === FrameType.CONNSLOT_UPDATE_RESP
  if (!saved && !noteUnsaved(reply, npub, `${name} has its new permissions`)) throw new Error(holdRefusal(resp.payload))
  if (saved && reply !== NOT_FOUND) noteSaved(npub)
  await refreshSlots()
  assertSameConnection(generation)
  notePairingBackupStale()
  return saved
}

/** Fetch the bunker URI for a slot over USB (relays from the last wifi flash). */
export async function serialGetUri(slotIndex: number, master = device.selectedSlot): Promise<string> {
  const generation = device.connectionGeneration
  await ensureBridgeAuth()
  assertSameConnection(generation)
  const resp = await sendSlotChange(generation, buildConnSlotUri(master, slotIndex, lastRelays()), FrameType.CONNSLOT_URI_RESP)
  if (resp.type !== FrameType.CONNSLOT_URI_RESP) throw new Error('URI fetch failed')
  return new TextDecoder().decode(resp.payload)
}

// --- Sapwood's own NIP-46 pairing (persona management over the cable) ---
//
// Registry personas are created/removed/renamed through the signer's NIP-46
// extensions, carried over the same ENCRYPTED_REQUEST path the bridge pumps.
// Sapwood pairs once per master as a normal client slot: create (bridge
// auth), install the manager ceiling (button-confirmed on the device), then
// NIP-46 connect with the slot secret. The pairing record lives in
// localStorage next to the client key; a signer that has forgotten the slot
// (factory reset, revoke) surfaces as a NACK and the pairing self-repairs.

const NIP46_PAIRING_STORAGE = 'heartwood_nip46_usb_pairing'

function pairingKey(masterHex: string): string {
  return `${NIP46_PAIRING_STORAGE}:${masterHex}`
}

/** Hex pubkey of the selected master (persona rows share the owner's slot,
 *  so persona management always addresses the owning master). */
function selectedMasterHex(): string {
  const master = device.masters.find((m) => m.slot === device.selectedSlot && !m.persona)
  if (!master) throw new Error('No identity selected')
  const decoded = nip19.decode(master.npub)
  if (decoded.type !== 'npub') throw new Error('Unexpected identity encoding')
  return decoded.data
}

/** Mint the manager slot, reclaiming Sapwood's own abandoned pairings when the
 *  identity's connection slots (16, or the board's own `max_client_slots`) are full.
 *
 *  A manager slot bound to a client key this browser no longer holds (storage
 *  cleared, another machine, another profile) can never be used from here
 *  again: the slot secret is shown once at creation and redacted in every
 *  listing thereafter. Left alone they accumulate, and once the table fills,
 *  every persona action fails at the pairing step — including removing a
 *  persona to make room, which is the one action that should still work. */
async function createManagerSlot(client: string, masterSlot: number): Promise<{ secret: string; slot_index: number }> {
  try {
    return await serialCreateClient(MANAGER_SLOT_LABEL, masterSlot)
  } catch (error) {
    if (!(error instanceof SlotCreateError) || !error.full) throw error
    // Confirm the table really is full before revoking anything: a bare NACK
    // is ambiguous on older firmware, and a sweep is not the answer to some
    // other refusal.
    const slots = await serialFetchSlots(masterSlot)
    // The signer's own `slots full` is final. A bare NACK is ambiguous, so the
    // count settles it against the board's cap (16 unless it says otherwise).
    const cap = device.maxClientSlots ?? DEFAULT_MAX_CLIENT_SLOTS
    if (!/\bslots full\b/i.test(error.reason) && slots.length < cap) throw error
    const stale = slots.filter(
      (slot) => slot.label === MANAGER_SLOT_LABEL && slot.current_pubkey !== client,
    )
    if (stale.length === 0) {
      throw new Error(
        `This identity has no free connection slot (${slotsFullText(device.maxClientSlots)}), and Sapwood needs one to manage personas. Revoke an app under Apps and try again.`,
      )
    }
    for (const slot of stale) {
      try { await serialRevokeClient(slot.slot_index, masterSlot) } catch { /* best effort */ }
    }
    return await serialCreateClient(MANAGER_SLOT_LABEL, masterSlot)
  }
}

/** Ensure the Sapwood manager pairing exists for the selected master; returns
 *  the master's hex pubkey. One button press on the device the first time. */
export async function ensureSapwoodPairing(): Promise<string> {
  const masterHex = selectedMasterHex()
  const master = device.selectedSlot
  // The encrypted request path (0x10) needs the per-boot bridge session even
  // when the pairing itself already exists — without this, the first persona
  // action after reopening Sapwood (or rebooting the signer) is refused.
  await ensureBridgeAuth()
  const client = nip46UsbClientPubkeyHex()
  const stored = localStorage.getItem(pairingKey(masterHex))
  if (stored) {
    try {
      const record = JSON.parse(stored) as { client?: string }
      if (record.client === client) return masterHex
    } catch { /* fall through to adoption, then a fresh pairing */ }
  }
  // A lost localStorage record does not un-pair the device: the signer still
  // holds a slot bound to this browser's client key, and the binding is by
  // pubkey, not by the (once-only) secret. Adopt it rather than minting a
  // second slot — an identity holds a limited number, and a full table is exactly
  // what turns "remove this persona" into a create failure.
  const existing = (await serialFetchSlots(master)).find(
    (slot) => slot.current_pubkey === client,
  )
  if (existing) {
    if (!MANAGER_METHODS.every((method) => existing.allowed_methods.includes(method))) {
      await serialUpdateClient(existing.slot_index, managerClientPolicy(), existing.label, master)
    }
    localStorage.setItem(
      pairingKey(masterHex),
      JSON.stringify({ slotIndex: existing.slot_index, client }),
    )
    return masterHex
  }
  const created = await createManagerSlot(client, master)
  try {
    const saved = await serialUpdateClient(created.slot_index, managerClientPolicy(), MANAGER_SLOT_LABEL, master)
    if (!saved) throw new Error('The signer could not save the permissions of Sapwood’s own connection, so it was not kept.')
    await nip46UsbConnect(masterHex, created.secret)
  } catch (error) {
    // Leave no half pairing behind: a slot without its ceiling (or without a
    // bound client) is dead weight the operator would have to clean up.
    try { await serialRevokeClient(created.slot_index, master) } catch { /* best effort */ }
    throw error
  }
  localStorage.setItem(
    pairingKey(masterHex),
    JSON.stringify({ slotIndex: created.slot_index, client }),
  )
  return masterHex
}

/** Run a persona-management call under the manager pairing, rebuilding the
 *  pairing once if the signer no longer honours it.
 *
 *  The localStorage record is a cache of what the DEVICE holds, and the device
 *  can drop its side without telling us: a revoked slot, a factory reset, a
 *  restored backup, or another browser reclaiming the slot out of a full table.
 *  All of those surface as one NACK, and without this the operator is stuck
 *  with "Sapwood is not paired" and no way back short of clearing site data. */
async function withSapwoodPairing<T>(run: (masterHex: string) => Promise<T>): Promise<T> {
  const masterHex = await ensureSapwoodPairing()
  try {
    return await run(masterHex)
  } catch (error) {
    if (!isUnpairedError(error)) throw error
    localStorage.removeItem(pairingKey(masterHex))
    await ensureSapwoodPairing()
    return run(masterHex)
  }
}

/** Decode a persona npub to hex, rejecting anything that is not an npub. */
function personaHex(personaNpub: string): string {
  const decoded = nip19.decode(personaNpub)
  if (decoded.type !== 'npub') throw new Error('Unexpected persona encoding')
  return decoded.data
}

/** Create a registry persona on the signer (derive-by-name, reserved
 *  `nostr:persona:` namespace, C2). Refreshes the identity list so the new
 *  persona row appears with its own bunker addressability. */
export async function serialDerivePersona(name: string, index = 0): Promise<DerivedPersona> {
  const persona = await withSapwoodPairing((masterHex) =>
    nip46UsbDerivePersona(masterHex, name, index),
  )
  await refreshMasters()
  return persona
}

/** Remove a registry persona. Registry-only: the derivation tree is
 *  untouched, so re-deriving the same name reproduces the identity. */
export async function serialRemovePersona(personaNpub: string): Promise<void> {
  const hex = personaHex(personaNpub)
  await withSapwoodPairing((masterHex) => nip46UsbRemovePersona(masterHex, hex))
  await refreshMasters()
}

/** Rename a registry persona's display label (empty clears it). */
export async function serialRenamePersona(personaNpub: string, name: string): Promise<void> {
  const hex = personaHex(personaNpub)
  await withSapwoodPairing((masterHex) => nip46UsbRenamePersona(masterHex, hex, name))
  await refreshMasters()
}

/** Widen a pre-recovery manager pairing to the current ceiling in place.
 *  Pairings created before the recovery wizard lack nip44_decrypt; the update
 *  is one button-confirmed CONNSLOT_UPDATE rather than a re-pair. A missing
 *  slot is left to the NACK self-repair path in the request itself. */
async function ensureManagerCeiling(masterHex: string): Promise<void> {
  const stored = localStorage.getItem(pairingKey(masterHex))
  if (!stored) return
  let slotIndex: number | undefined
  try { slotIndex = (JSON.parse(stored) as { slotIndex?: number }).slotIndex } catch { return }
  if (typeof slotIndex !== 'number') return
  const master = device.selectedSlot
  await refreshSlots()
  if (device.selectedSlot !== master) return // the list is another identity's
  const slot = device.slots.find((s) => s.slot_index === slotIndex)
  if (!slot) return
  if (MANAGER_METHODS.every((method) => slot.allowed_methods.includes(method))) return
  await serialUpdateClient(slotIndex, managerClientPolicy())
}

/** Decrypt a NIP-44 ciphertext on the signer as `targetHex`, an identity it
 *  serves, with `peerHex` as the conversation partner. The recovery wizard
 *  uses this on the enrolment manifest (target = peer = the natural-person
 *  key); the plaintext crosses the cable, the key never does. */
export async function serialDeviceDecrypt(
  targetHex: string,
  peerHex: string,
  ciphertext: string,
): Promise<string> {
  return withSapwoodPairing(async (masterHex) => {
    await ensureManagerCeiling(masterHex)
    return nip46UsbDecrypt(targetHex, peerHex, ciphertext)
  })
}

// --- Mode-dispatching client management (serial OR relay) ---
// One Clients view drives both transports; the ESP32 supports the same set over
// USB (CONNSLOT_*) and over relays (kind 24134). The one asymmetry: signing
// approval is a software op over relays (operator authority) but a physical
// button press over USB — so `mgmtCanApproveSigning` is relay-only.

export function mgmtCanApproveSigning(): boolean {
  return device.mode === 'relay'
}

export async function mgmtCreateClient(
  label: string,
  policy: ExactClientPolicy,
  identityHex?: string,
): Promise<{ bunker_uri: string; secret: string; signing_approved: boolean; slot_index: number; secret_fingerprint?: string }> {
  let res: { bunker_uri: string; secret: string; signing_approved: boolean; slot_index: number; secret_fingerprint?: string }
  assertLabelFits(label)
  const generation = device.connectionGeneration
  const master = device.selectedSlot
  if (device.mode === 'relay') {
    res = await relayCreateClient(label, policy, identityHex)
  } else if (device.mode === 'serial') {
    res = await serialCreateClient(label, master)
    assertSameConnection(generation)
    try {
      // USB remains legacy TOFU: install the non-signing ceiling and kinds now;
      // the first sign_event still needs the device button.
      // A persona is recorded on the slot under the same hold, as the relay
      // path does, or nothing could later say which one the app uses.
      const saved = await serialUpdateClient(res.slot_index, { ...policy, ...(identityHex ? { bound_identity: identityHex } : {}) }, label, master)
      // After a restart the app would be back on the signer's wider defaults.
      if (!saved) throw new Error('The signer could not save this app’s permissions, so the app was not connected.')
    } catch (error) {
      // A refused hold can only be rolled back on the original signer.
      assertSameConnection(generation)
      try { await serialRevokeClient(res.slot_index, master) } catch { /* leave no visible credential */ }
      throw error
    }
    // Persona-addressed pairing over the cable (D2): the slot is
    // endpoint-agnostic, so re-address the link locally — works on any
    // firmware, exactly the hand-built URI the CP2 bench proved.
    if (identityHex && res.bunker_uri) {
      res = { ...res, bunker_uri: bunkerUriWithEndpoint(res.bunker_uri, identityHex) }
    }
  }
  else throw new Error('not connected')
  assertSameConnection(generation)
  if (device.selectedSlot !== master) {
    throw new Error('The identity changed while the connection was being created. Check the original identity’s app list.')
  }
  // USB can use its same-session cache as a compatibility fallback. Relay URI
  // reissue must always round-trip with a current credential fingerprint; never
  // cache a bearer URI under a compactable numeric slot index.
  if (device.mode === 'serial' && res.bunker_uri && res.slot_index >= 0) {
    device.slotUris[res.slot_index] = res.bunker_uri
  }
  return res
}

/**
 * Pair a nostrconnect app: bind a slot to the app's pubkey and have the signer
 * publish the connect ACK on the relay the app listens on. Relay-only — the
 * signer must be online to publish. When the app's relay is not one the signer
 * already serves, pass it as `relay` and the signer dials and keeps it as a
 * pinned session (capacity permitting; it answers `relay_capacity` when full).
 * The device has no clock, so we hand it our current time for the ACK's created_at.
 */
export async function mgmtNostrconnect(params: {
  clientPubkey: string
  secret: string
  label: string
  policy: ExactClientPolicy
  /** The app's relay, when it is not already in the signer's relay set. */
  relay?: string
  /** Persona endpoint (D2). Device-side only: the connect ACK must be
   *  AUTHORED by the persona, which no local rewrite can do — so this
   *  requires `pairing_identity_v1` firmware. */
  identityHex?: string
}): Promise<{ slot_index: number; joined_relay: boolean }> {
  if (device.mode !== 'relay' || !relayTransport) {
    throw new Error('Pairing a nostrconnect app needs the signer connected over WiFi, so it can publish the connect reply. Connect over WiFi and try again.')
  }
  if (params.identityHex && !(await relayCapabilities()).includes('pairing_identity_v1')) {
    throw new Error('This signer firmware cannot pair an app to a persona yet. Update the signer, or pair without choosing a persona.')
  }
  let res: Record<string, unknown>
  try {
    res = await relayTransport.request('nostrconnect_v2', {
      client_pubkey: params.clientPubkey,
      secret: params.secret,
      created_at: Math.floor(Date.now() / 1000),
      // The app names itself; the signer refuses a label over 64 bytes.
      label: clampLabel(params.label),
      policy: params.policy,
      ...(params.relay ? { relay: params.relay } : {}),
      ...(params.identityHex ? { identity: params.identityHex } : {}),
    }, MGMT_DIAL_TIMEOUT_MS, relayMgmtTarget())
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/unknown method.*nostrconnect_v2/i.test(message)) {
      throw new Error('This signer firmware is too old to pair this app with exact permissions. Update the signer over USB, then try again.')
    }
    return rethrowAfterManagementConflict(error)
  }
  const slotIndex = Number(res.slot_index ?? -1)
  const fingerprint = typeof res.secret_fingerprint === 'string'
    ? res.secret_fingerprint.toLowerCase()
    : ''
  const validSlot = Number.isSafeInteger(slotIndex) && slotIndex >= 0 && slotIndex <= 255
  const validFingerprint = SLOT_FINGERPRINT_RE.test(fingerprint)
  // A persona pairing must be confirmed as addressed to that persona — the
  // firmware echoes the endpoint as `identity`. Fail closed like the policy.
  const identityConfirmed = !params.identityHex
    || String(res.identity ?? '').toLowerCase() === params.identityHex
  if (Number(res.policy_version) !== 2 || !policiesEqual(params.policy, res) || !validSlot || !validFingerprint || !identityConfirmed) {
    if (validSlot && validFingerprint) {
      try {
        await relayTransport.request('revoke_client', {
          slot_index: slotIndex,
          expected_secret_fingerprint: fingerprint,
        }, MGMT_WRITE_TIMEOUT_MS)
      }
      catch { /* fail closed in the UI even if cleanup cannot be confirmed */ }
    }
    await relayRefreshAfterChange()
    throw new Error('The signer did not confirm the app’s exact requested permissions and slot credential, so pairing was revoked.')
  }
  await relayRefreshAfterChange()
  notePairingBackupStale()
  return {
    slot_index: slotIndex,
    joined_relay: Boolean(res.joined_relay ?? false),
  }
}

/**
 * Re-fetch a slot's bunker link. Over USB/HTTP the signer or bridge re-issues it
 * directly. Over WiFi, always ask firmware with a current credential
 * fingerprint; a numeric slot index can be compacted/reused by another phone.
 * A slot URI is reusable and the signer remembers multiple client keys for it.
 */
export async function mgmtClientUri(slotIndex: number, expectedFingerprint?: string): Promise<string> {
  const slot = device.slots.find((s) => s.slot_index === slotIndex)
  const generation = device.connectionGeneration
  const master = device.selectedSlot
  const uri = await reissueClientUri(slotIndex, expectedFingerprint)
  // The link carries the old identity's app secret. Naming the identity now
  // selected would pair the two, so a link overtaken by a switch is discarded.
  if (device.connectionGeneration !== generation || device.selectedSlot !== master) {
    throw new Error('The identity changed while the link was being fetched, so the link was discarded. Try again.')
  }
  // The signer reissues every link addressed to the main identity. Name the
  // app's own identity instead, or it would reconnect as the wrong one.
  const identity = slot && linkIdentity(appIdentity(slot, device.masters, device.selectedSlot))
  return identity && /^bunker:\/\/[0-9a-f]{64}\?/i.test(uri) ? bunkerUriWithEndpoint(uri, identity.hex) : uri
}

async function reissueClientUri(slotIndex: number, expectedFingerprint?: string): Promise<string> {
  // The signer's refusal is kept so that, with no cached copy to fall back on,
  // the owner sees why (a different USB pairing, say) instead of a generic
  // "could not fetch" that sends them off to create a connection that would
  // be refused the same way.
  let refusal: unknown = null
  try {
    if (device.mode === 'serial') return await serialGetUri(slotIndex)
    if (device.mode === 'http') return await httpTransport.getSlotUri(device.selectedSlot, slotIndex)
  } catch (error) { refusal = error }
  if (device.mode === 'relay' && relayTransport) {
    const fingerprint = requireExpectedSlotFingerprint(slotIndex, expectedFingerprint)
    let res: Record<string, unknown>
    try {
      res = await relayTransport.request('client_uri', {
        slot_index: slotIndex,
        expected_secret_fingerprint: fingerprint,
      }, MGMT_WRITE_TIMEOUT_MS, relayMgmtTarget())
    } catch (error) {
      return rethrowAfterManagementConflict(error)
    }
    if (Number(res.slot_index) !== slotIndex
      || typeof res.secret_fingerprint !== 'string'
      || res.secret_fingerprint.toLowerCase() !== fingerprint) {
      await relayRefreshAfterChange()
      throw new Error('The signer did not reissue the expected app credential; the link was not shown.')
    }
    const uri = String(res.bunker_uri ?? '')
    if (uri) {
      return uri
    }
  }
  const cached = device.slotUris[slotIndex]
  if (cached) return cached
  if (refusal instanceof Error && refusal.message) throw refusal
  throw new Error('Could not fetch this connection link from the signer. Refresh the signer or create a fresh connection.')
}

/** Disconnect an app: the one in that slot of the identity on screen, unless
 *  told which. False when it is off but the signer could not fully save that;
 *  `device.storageNotice` then says what a restart means. */
export async function mgmtRevokeClient(
  slotIndex: number, expectedFingerprint?: string, master = device.selectedSlot, app = listedApp(slotIndex, master),
): Promise<boolean> {
  if (device.mode === 'relay') return relayRevokeClient(slotIndex, expectedFingerprint, master, app)
  if (device.mode === 'serial') return serialRevokeClient(slotIndex, master, app)
  if (device.mode === 'http') return httpRevokeClient(slotIndex, master, app)
  throw new Error('not connected')
}

/** The identities whose apps are all being disconnected, by npub. */
let revokingAll = $state<string[]>([])

/** Whether the identity on screen is one of them. */
export function isRevokingAll(): boolean {
  return revokingAll.includes(identityNpub(device.selectedSlot))
}

/** Disconnect every app of the identity on screen, and say how that went. The
 *  owner may close the page or choose another identity before it is done, so
 *  every disconnect names the identity and app it began with, and a run that
 *  has to stop is also kept in `device.revokeAllStopped`. */
export async function mgmtRevokeAll(): Promise<string> {
  const generation = device.connectionGeneration
  const master = device.selectedSlot
  const npub = identityNpub(master)
  const identities = device.masters.filter((m) => !m.persona)
  const identity = identities.length > 1 ? identities.find((m) => m.slot === master) : undefined
  const from = identity ? ` from ${identityName(identity) || `slot ${master}`}` : ''
  // Highest slot first, so indices stay stable as the list shrinks.
  const apps = device.slots.map((s) => listedApp(s.slot_index)).sort((a, b) => b.slotIndex - a.slotIndex)
  if (apps.length === 0) return 'No apps are connected.'
  let done = 0
  let saved = true
  let stopped = ''
  if (device.revokeAllStopped?.npub === npub) device.revokeAllStopped = null
  revokingAll = [...revokingAll, npub]
  try {
    // Only the Pi's bridge has a bulk clear; the others refuse it unsent.
    if (device.mode === 'http' && (await httpTransport.clearClients(master)).type === FrameType.ACK) {
      done = apps.length
    } else {
      for (const app of apps) {
        assertSameConnection(generation)
        if (identityNpub(master) !== npub) throw new Error('The signer’s identities changed. Check the app list before trying again.')
        saved = await mgmtRevokeClient(app.slotIndex, app.fingerprint, master, app)
        done++
        // The signer may need a restart, or some room, before another change.
        if (!saved) { stopped = 'The signer could not save everything.'; break }
      }
    }
  } catch (e) {
    stopped = e instanceof Error ? e.message : 'failed'
  } finally {
    revokingAll = revokingAll.filter((n) => n !== npub)
  }
  const count = (n: number) => `${n} app${n === 1 ? '' : 's'}`
  if (done === apps.length) return `Disconnected ${count(done)}${saved ? '' : ', but the signer could not save everything'}.`
  const message = `Disconnected ${done} of ${count(apps.length)}${from}, then stopped: ${stopped}`
  device.revokeAllStopped = { npub, message }
  return message
}

export async function mgmtUpdateClient(slotIndex: number, changes: ClientUpdate, expectedFingerprint?: string): Promise<boolean> {
  if (typeof changes.label === 'string') assertLabelFits(changes.label)
  if (device.mode === 'relay') return relayUpdateClient(slotIndex, changes, expectedFingerprint)
  if (device.mode === 'serial') return serialUpdateClient(slotIndex, changes)
  if (device.mode === 'http') return httpUpdateClient(slotIndex, changes)
  throw new Error('not connected')
}

/**
 * Turn away approval on or off for one app, then read the signer back and
 * fail unless the flag really moved. Over USB the change is a button-confirmed
 * CONNSLOT_UPDATE; over WiFi it is the operator's update_client. Firmware
 * before the away-approval switch ignores `escalate` on an older pairing over
 * WiFi, so the read-back is what tells the owner the truth.
 */
export async function mgmtSetAwayApproval(slotIndex: number, on: boolean, expectedFingerprint?: string): Promise<void> {
  // Slots are numbered per identity, and the owner may choose another meanwhile.
  const generation = device.connectionGeneration
  const master = device.selectedSlot
  const transport = relayTransport
  const target = relayMgmtTarget()
  await mgmtUpdateClient(slotIndex, { escalate: on }, expectedFingerprint)
  assertSameConnection(generation)
  const slots = device.mode === 'serial' ? await serialFetchSlots(master)
    : device.selectedSlot === master || !transport ? device.slots
    : await listRelayClients(transport, target, () => device.connectionGeneration === generation)
  const slot = slots.find((s) => s.slot_index === slotIndex)
  if (!slot || Boolean(slot.escalate) !== on) throw new Error(awayApprovalNotApplied(on, device.mode))
}

/** Withdraw consent without changing the pairing's capabilities or credential. */
export async function mgmtWithdrawConsent(snapshot: ConnectSlot, client?: string, identity?: string): Promise<void> {
  const generation = device.connectionGeneration
  const master = device.selectedSlot
  const mode = device.mode
  const current = relayTransport
  const fingerprint = snapshot.secret_fingerprint
  const npub = identityNpub(master)
  const contextCurrent = () => device.connected && device.connectionGeneration === generation
    && device.selectedSlot === master && device.mode === mode && relayTransport === current
  if (!contextCurrent() || (mode !== 'serial' && mode !== 'relay')) throw new Error('Connect with management access')
  if (!fingerprint || !/^[0-9a-f]{64}$/.test(fingerprint) || !Array.isArray(snapshot.client_approvals)) {
    throw new Error('Refresh the signer to read per-device consent')
  }
  if (client !== undefined && (!/^[0-9a-f]{64}$/.test(client) || !snapshot.client_approvals.some(c => c.client_pubkey === client))) {
    throw new Error('Device credential changed; refresh the signer')
  }
  if (identity !== undefined && !/^(?:[0-9a-f]{16}|[0-9a-f]{64})$/.test(identity)) throw new Error('Invalid persona')
  const params = {
    slot_index: snapshot.slot_index, expected_secret_fingerprint: fingerprint,
    ...(client === undefined ? {} : { client_pubkey: client }),
    ...(identity === undefined ? {} : { identity }),
  }
  if (mode === 'relay') {
    if (!current || !(await relayCapabilities()).includes('per_client_identity_consent_v1')) {
      throw new Error('This signer does not support per-device consent management')
    }
    if (!contextCurrent()) throw new Error('Connection changed before withdrawal')
    try {
      await current.request(identity === undefined ? 'clear_client_identities' : 'revoke_client_identity', params, MGMT_WRITE_TIMEOUT_MS, relayMgmtTarget())
      noteSaved(npub)
    } catch (error) {
      if (!noteUnsaved(error, npub, 'The consent is withdrawn')) throw error
    }
  } else {
    await ensureBridgeAuth()
    if (!contextCurrent()) throw new Error('Connection changed before withdrawal')
    const response = await serialTransport.sendAndReceive(buildConnSlotUpdate(master, {
      slot_index: snapshot.slot_index, expected_secret_fingerprint: fingerprint,
      withdraw_consent_v1: { ...(client === undefined ? {} : { client_pubkey: client }), ...(identity === undefined ? {} : { identity }) },
    }), [FrameType.CONNSLOT_UPDATE_RESP, FrameType.NACK], SERIAL_RTT_MS)
    const reply = new TextDecoder().decode(response.payload)
    if (response.type === FrameType.CONNSLOT_UPDATE_RESP && reply === 'consent_withdrawn_v1') noteSaved(npub)
    else if (response.type !== FrameType.NACK || !noteUnsaved(reply, npub, 'The consent is withdrawn')) {
      throw new Error('The signer did not confirm consent withdrawal; refresh before retrying')
    }
  }
  if (!contextCurrent()) throw new Error('Withdrawal sent; connection changed before verification. Refresh the signer.')
  if (mode === 'serial') await serialFetchSlots(master)
  else await relayRefreshAfterChange()
  if (!contextCurrent()) throw new Error('Withdrawal sent; reconnect to check the signer')
  notePairingBackupStale()
}

// --- Additive preset permission upgrade adapter --------------------------
let mgmtPresetWriteInFlight = false

export async function mgmtApplyPresetPermissions(review: PresetPermissionReview): Promise<void> {
  const preset = review.preset
  const what = `${preset.label} permission update`
  if (mgmtPresetWriteInFlight) throw new Error(`${what} already in flight`)
  mgmtPresetWriteInFlight = true
  try {
    if (!device.connected || device.mode !== review.mode || device.selectedSlot !== review.masterSlot || device.connectionGeneration !== review.connectionGeneration) {
      throw new Error('Connection context changed since review was opened')
    }
    permissionChanges(review.slot, preset) // Reject malformed review arrays before snapshot normalisation.
    const source = review.slot
    const snapshot: ConnectSlot = {
      slot_index: source.slot_index,
      label: source.label,
      secret: '',
      current_pubkey: source.current_pubkey,
      authorized_pubkeys: Array.isArray(source.authorized_pubkeys) ? [...source.authorized_pubkeys] : [],
      allowed_methods: Array.isArray(source.allowed_methods) ? [...source.allowed_methods] : [],
      allowed_kinds: Array.isArray(source.allowed_kinds) ? [...source.allowed_kinds] : [],
      auto_approve: source.auto_approve,
      signing_approved: source.signing_approved,
      strict_permissions: source.strict_permissions ?? false,
      secret_fingerprint: source.secret_fingerprint,
      ids: source.ids ?? '',
      wb: source.wb ?? false,
      client_approvals: parseClientApprovals(source.client_approvals),
      approved_identities: Array.isArray(source.approved_identities) ? [...source.approved_identities] : [],
      bound_identity: source.bound_identity ?? null,
      escalate: Boolean(source.escalate),
      petition_on_deny: Boolean(source.petition_on_deny),
      audit_child_wrap: Boolean(source.audit_child_wrap),
      guardian_notice_wrap: Boolean(source.guardian_notice_wrap),
    }

    const blocked = upgradeBlockedReason(snapshot, preset)
    if (blocked !== null) throw new Error(blocked)

    const ctx = {
      connected: device.connected,
      mode: device.mode,
      selectedSlot: device.selectedSlot,
      generation: device.connectionGeneration,
      transport: relayTransport,
      target: relayMgmtTarget(),
    }

    const assertContext = () => {
      if (
        device.connected !== ctx.connected ||
        device.mode !== ctx.mode ||
        device.selectedSlot !== ctx.selectedSlot ||
        device.connectionGeneration !== ctx.generation ||
        relayTransport !== ctx.transport ||
        relayMgmtTarget() !== ctx.target
      ) {
        throw new Error(`Connection context changed during ${what}`)
      }
    }

    const is64Hex = (value: string): boolean => /^[0-9a-f]{64}$/i.test(value)

    const requireExpectedSlotFingerprint = (slotIndex: number, fingerprint: string | undefined): string => {
      if (typeof fingerprint !== 'string' || !is64Hex(fingerprint)) {
        throw new Error(`Slot ${slotIndex} secret_fingerprint is required and must be 64 hex for relay update`)
      }
      return fingerprint
    }

    const parseSlotEntry = (entry: unknown, mode: 'serial' | 'relay'): ConnectSlot => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new Error('Malformed slot entry')
      }
      const rec = entry as Record<string, unknown>

      const slot_index = rec.slot_index
      if (typeof slot_index !== 'number' || !Number.isInteger(slot_index) || slot_index < 0) {
        throw new Error('Malformed slot_index')
      }

      const label = rec.label
      if (typeof label !== 'string') throw new Error('Malformed slot label')

      const rawMethods = rec.allowed_methods
      if (!Array.isArray(rawMethods)) throw new Error('Malformed allowed_methods')
      const allowed_methods: string[] = []
      for (const m of rawMethods) {
        if (typeof m !== 'string') throw new Error('Malformed allowed_methods')
        allowed_methods.push(m)
      }

      const rawKinds = rec.allowed_kinds
      if (!Array.isArray(rawKinds)) throw new Error('Malformed allowed_kinds')
      const allowed_kinds: number[] = []
      for (const k of rawKinds) {
        if (typeof k !== 'number' || !Number.isSafeInteger(k) || k < 0) {
          throw new Error('Malformed allowed_kinds')
        }
        allowed_kinds.push(k)
      }

      const auto_approve = rec.auto_approve
      if (typeof auto_approve !== 'boolean') throw new Error('Malformed auto_approve')
      const signing_approved = rec.signing_approved
      if (typeof signing_approved !== 'boolean') throw new Error('Malformed signing_approved')

      const current_pubkey = rec.current_pubkey === undefined ? null : rec.current_pubkey
      if (current_pubkey !== null && typeof current_pubkey !== 'string') throw new Error('Malformed current_pubkey')

      const rawPubkeys = rec.authorized_pubkeys === undefined ? [] : rec.authorized_pubkeys
      if (!Array.isArray(rawPubkeys)) throw new Error('Malformed authorized_pubkeys')
      const authorized_pubkeys: string[] = []
      for (const k of rawPubkeys) {
        if (typeof k !== 'string') throw new Error('Malformed authorized_pubkeys')
        authorized_pubkeys.push(k)
      }

      const rawIdentities = rec.approved_identities === undefined ? [] : rec.approved_identities
      if (!Array.isArray(rawIdentities)) throw new Error('Malformed approved_identities')
      const approved_identities: string[] = []
      for (const i of rawIdentities) {
        if (typeof i !== 'string') throw new Error('Malformed approved_identities')
        approved_identities.push(i)
      }

      const strict_permissions = rec.strict_permissions === undefined ? false : rec.strict_permissions
      if (typeof strict_permissions !== 'boolean') throw new Error('Malformed strict_permissions')

      const bound_identity = rec.bound_identity === undefined || rec.bound_identity === null ? null : rec.bound_identity
      if (bound_identity !== null && (typeof bound_identity !== 'string' || !is64Hex(bound_identity))) {
        throw new Error('Malformed bound_identity')
      }

      const escalate = rec.escalate === undefined ? false : rec.escalate
      if (typeof escalate !== 'boolean') throw new Error('Malformed escalate')
      const petition_on_deny = rec.petition_on_deny === undefined ? false : rec.petition_on_deny
      if (typeof petition_on_deny !== 'boolean') throw new Error('Malformed petition_on_deny')
      const audit_child_wrap = rec.audit_child_wrap === undefined ? false : rec.audit_child_wrap
      if (typeof audit_child_wrap !== 'boolean') throw new Error('Malformed audit_child_wrap')
      const guardian_notice_wrap = rec.guardian_notice_wrap === undefined ? false : rec.guardian_notice_wrap
      if (typeof guardian_notice_wrap !== 'boolean') throw new Error('Malformed guardian_notice_wrap')

      const ids = rec.ids === undefined ? '' : rec.ids
      if (typeof ids !== 'string') throw new Error('Malformed ids')
      const wb = rec.wb === undefined ? false : rec.wb
      if (typeof wb !== 'boolean') throw new Error('Malformed wb')

      let secret_fingerprint: string | undefined
      const rawFingerprint = rec.secret_fingerprint
      if (mode === 'relay') {
        if (typeof rawFingerprint !== 'string' || !is64Hex(rawFingerprint)) {
          throw new Error('Relay slot missing valid secret_fingerprint')
        }
        secret_fingerprint = rawFingerprint
      } else if (rawFingerprint !== undefined) {
        if (typeof rawFingerprint !== 'string' || !is64Hex(rawFingerprint)) {
          throw new Error('Malformed secret_fingerprint')
        }
        secret_fingerprint = rawFingerprint
      } else {
        secret_fingerprint = snapshot.secret_fingerprint
      }

      return {
        slot_index,
        label,
        secret: typeof rec.secret === 'string' ? rec.secret : '',
        current_pubkey,
        authorized_pubkeys,
        allowed_methods,
        allowed_kinds,
        auto_approve,
        signing_approved,
        strict_permissions,
        secret_fingerprint,
        ids,
        wb,
        approved_identities,
        client_approvals: parseClientApprovals(rec.client_approvals),
        bound_identity,
        escalate,
        petition_on_deny,
        audit_child_wrap,
        guardian_notice_wrap,
      }
    }

    const parseSlotList = (value: unknown, mode: 'serial' | 'relay'): ConnectSlot[] => {
      if (!Array.isArray(value)) throw new Error('Slot list must be an array')
      return value.map((entry) => parseSlotEntry(entry, mode))
    }

    const readSlots = async (): Promise<ConnectSlot[]> => {
      assertContext()
      if (ctx.mode === 'serial') {
        await ensureBridgeAuth()
        assertContext()
        const root = await serialListSlots(ctx.selectedSlot)
        assertContext()
        return parseSlotList(root, 'serial')
      } else if (ctx.mode === 'relay') {
        const transport = ctx.transport
        if (!transport) throw new Error('Relay transport missing')
        if ((await relayCapabilities()).includes(LIST_CLIENTS_PAGED_CAPABILITY)) {
          assertContext()
          const clients = await walkSlotPages(async (from) => {
            const page = await transport.request('list_clients', { from }, RELAY_STATUS_TIMEOUT_MS, ctx.target).catch(failRelayList)
            assertContext()
            return relayPage(page)
          }, relayLimitForWalk())
          return parseSlotList(clients, 'relay')
        }
        const raw = await transport.request('list_clients', {}, RELAY_STATUS_TIMEOUT_MS, ctx.target).catch(failRelayList)
        assertContext()
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          throw new Error('Malformed list_clients response')
        }
        const clients = (raw as Record<string, unknown>).clients
        return parseSlotList(clients, 'relay')
      } else {
        throw new Error(`${what} requires serial or relay connection`)
      }
    }

    const freshBefore = await readSlots()
    assertContext()
    const index = freshBefore.findIndex((s) => s.slot_index === snapshot.slot_index)
    if (index === -1) throw new Error('Reviewed slot no longer exists')
    const before = freshBefore[index]
    if (!permissionSlotUnchanged(snapshot, before)) {
      throw new Error('Slot changed since review was opened')
    }

    const changes = permissionChanges(snapshot, preset)

    const relayUpdateParams =
      ctx.mode === 'relay'
        ? {
            slot_index: snapshot.slot_index,
            expected_secret_fingerprint: requireExpectedSlotFingerprint(snapshot.slot_index, snapshot.secret_fingerprint),
            ...changes,
          }
        : undefined

    let refused: Error | null = null
    try {
      if (ctx.mode === 'serial') {
        const resp = await whileAwaitingHold(holdPrompt(updateCard(snapshot.label)), () => serialTransport.sendAndReceive(
          buildConnSlotUpdate(ctx.selectedSlot, { slot_index: snapshot.slot_index, ...changes }),
          [FrameType.CONNSLOT_UPDATE_RESP, FrameType.NACK],
          HOLD_TIMEOUT_MS,
        ))
        assertContext()
        if (resp.type === FrameType.NACK) {
          refused = new Error(`${what}: ${holdRefusal(resp.payload)}`)
          throw refused
        }
      } else if (ctx.mode === 'relay') {
        const transport = ctx.transport
        if (!transport) throw new Error('Relay transport missing')
        if (!relayUpdateParams) throw new Error('Missing relay update params')
        await transport.request('update_client', relayUpdateParams, MGMT_WRITE_TIMEOUT_MS, ctx.target)
        assertContext()
      } else {
        throw new Error(`${what} requires serial or relay connection`)
      }
    } catch (err) {
      if (refused) throw refused
      throw new Error(`${what} may have applied; refresh review before retrying`)
    }

    try {
      notePairingBackupStale()
      // Fresh read guard is NOT atomic remote policy CAS; a concurrent remote change between read and write may remain undetected.
      const freshAfter = await readSlots()
      const afterIndex = freshAfter.findIndex((s) => s.slot_index === snapshot.slot_index)
      if (afterIndex === -1) throw new Error('Slot missing after update')
      const after = freshAfter[afterIndex]
      const expectedAfter: ConnectSlot = { ...snapshot, ...changes }
      if (!permissionSlotUnchanged(expectedAfter, after)) {
        throw new Error('Slot mismatch after update')
      }
      assertContext()
      device.slots = freshAfter
    } catch (err) {
      throw new Error(`${what} may have applied; refresh review before retrying`)
    }
  } finally {
    mgmtPresetWriteInFlight = false
  }
}

export async function mgmtApproveSigning(slotIndex: number, expectedFingerprint?: string): Promise<void> {
  if (device.mode === 'relay') return relayApproveSigning(slotIndex, expectedFingerprint)
  throw new Error('Over USB, approve signing with a physical PRG press on the next sign.')
}

export async function bridgeRestart() {
  if (device.mode !== 'http') return
  await httpTransport.bridgeRestart()
}

export async function configureNetwork(cfg: NetConfig): Promise<boolean> {
  // SET_NET_CONFIG is a USB-only frame (button-confirmed on the device) — over
  // http/relay there is no serial port open, so fail with guidance, not a hang.
  if (device.mode !== 'serial') {
    throw new Error('Network settings are changed over USB. Connect the signer by cable first.')
  }
  const frame = buildSetNetConfig(cfg)
  // 60s: must exceed the device's 30s button-approval window so a late confirm isn't lost.
  const resp = await whileAwaitingHold(
    'Look at your signer. Check the change on its screen, then hold its button for 2 seconds to approve. A short press refuses.',
    () => serialTransport.sendAndReceive(frame, [FrameType.ACK, FrameType.NACK], 60_000),
  )
  return resp.type === FrameType.ACK
}

export { serialTransport, httpTransport, HttpTransport }

// --- E2E test seam -------------------------------------------------------
// Lets Playwright put the UI in a "connected" state without a real device or
// relay, so the connected admin surfaces (Home, Advanced) can be regression
// tested. Inert in normal use: the hook is only installed when the harness sets
// `window.__sapwoodE2E` before load — it is never set in production, makes no
// network calls, and touches no secrets. Mirrors `__sapwoodFlashBackend`.
if (typeof window !== 'undefined' && (window as unknown as { __sapwoodE2E?: boolean }).__sapwoodE2E) {
  ;(window as unknown as { __sapwoodConnect?: unknown }).__sapwoodConnect = (
    opts: {
      masters?: MasterInfo[]
      slots?: ConnectSlot[]
      mode?: TransportMode
      portInfo?: string
      operatorPub?: string
      relayDevicePub?: string
      relays?: string[]
      relayConfiguredRelays?: string[] | null
      relayStatus?: RelayStatus | null
      error?: string | null
      statusError?: string | null
      usbNetworkSupport?: 'unknown' | 'supported' | 'unsupported'
      usbNetworkState?: UsbNetworkState | null
      logs?: string[]
    } = {},
  ) => {
    device.connected = true
    device.connectionGeneration += 1
    device.mode = opts.mode ?? 'relay'
    device.portInfo = opts.portInfo ?? 'test-device'
    device.masters = opts.masters ?? []
    device.slots = opts.slots ?? []
    device.operatorPub = opts.operatorPub ?? device.operatorPub
    device.relays = opts.relays ?? (device.mode === 'relay' ? device.relays : [])
    device.relayConfiguredRelays = device.mode === 'relay'
      ? (opts.relayConfiguredRelays !== undefined
        ? opts.relayConfiguredRelays
        : (opts.relayStatus && opts.relays ? [...opts.relays] : null))
      : null
    device.relayDevicePub = device.mode === 'relay'
      ? (opts.relayDevicePub
        ?? opts.masters?.map((master) => master.npub).find((npub) => /^[0-9a-f]{64}$/i.test(npub))?.toLowerCase()
        ?? '')
      : ''
    device.relayStatus = opts.relayStatus ?? null
    device.error = opts.error ?? null
    device.statusError = opts.statusError ?? null
    // Optional extras, only applied when given: USB network state (drives the
    // Device > Network panel and phone-handoff gating over serial) and canned
    // log lines, fed through addLog so signer activity derives as in real use.
    if (opts.usbNetworkSupport) device.usbNetworkSupport = opts.usbNetworkSupport
    if (opts.usbNetworkState !== undefined) device.usbNetworkState = opts.usbNetworkState
    opts.logs?.forEach(addLog)
  }
  // Panel mounts probe the (absent) transport and surface the failure in
  // device.error; this lets a test dismiss that banner without resetting the
  // rest of the faked state the way a full __sapwoodConnect call would.
  ;(window as unknown as { __sapwoodClearError?: unknown }).__sapwoodClearError = clearErrors
}
