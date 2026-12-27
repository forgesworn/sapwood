// The apps paired with a signer: create one, change what it may do, fetch its link
// again, disconnect it. The relay*, serial* and http* functions each do it over one
// transport; the mgmt* ones pick the transport of the session.
import { appIdentity, linkIdentity } from './app-identity.js'
import { holdPrompt, holdRefusal, updateCard } from './button-prompt.js'
import { awayApprovalNotApplied } from './away-approval.js'
import { transport as serialTransport } from './serial.js'
import { httpTransport } from './http.js'
import {
  FrameType, buildConnSlotCreate, buildConnSlotRevoke, buildConnSlotUpdate, buildConnSlotUri, type Frame,
  type FrameTypeValue,
} from './frame.js'
import type { ConnectSlot, ExactClientPolicy } from './types.js'
import { policiesEqual } from './client-policy.js'
import { bunkerUriWithEndpoint } from './bunker.js'
import { DEFAULT_SIGNER_RELAYS, storedLastRelays } from './wizard.js'
import { DEFAULT_MAX_CLIENT_SLOTS } from './slot-pages.js'
import { assertLabelFits, clampLabel } from './slot-label.js'
import { identityName } from './identity-names.svelte.js'
import { SlotCreateError } from './slot-create-error.js'
import { plainReason, storageOutcome } from './storage-outcomes.js'
import { type ListedApp, device, notePairingBackupStale } from './device-state.svelte.js'
import { ensureBridgeAuth, SERIAL_RTT_MS, whileAwaitingHold, HOLD_TIMEOUT_MS } from './usb-pairing.js'
import {
  relayTransport, MGMT_WRITE_TIMEOUT_MS, SLOT_FINGERPRINT_RE, listRelayClients, relayRefreshAfterChange,
  relayMgmtTarget, relayCapabilities, isLockedNow, refreshSlots, serialListSlots,
} from './device.svelte.js'

/** Pairing that may dial a new relay: TLS + WS handshake on the signer adds
 * up to ~10s of connect timeout on top of the normal management round trip. */
const MGMT_DIAL_TIMEOUT_MS = 50_000

/** The pairings one identity can hold, as far as Sapwood knows: the board's own
 *  `max_client_slots` (16 when it answered without one), or null while the
 *  board has not been read. */
export function clientSlotLimit(): number | null {
  if (device.mode === 'relay') {
    return device.relayStatus ? device.relayStatus.max_client_slots ?? DEFAULT_MAX_CLIENT_SLOTS : null
  }
  return device.maxClientSlots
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

// Which relays to embed in a bunker link built over USB. The firmware puts in
// exactly what the host hands it (there is no read-back of the signer's own
// config), so an empty list yields a relayless link a remote app can't use.
// Current firmware proves its own exact relays over USB. Browser-global
// fallbacks exist only for old firmware that cannot answer GET_NET_CONFIG.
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

/** Read the connection slots for a master and WAIT for the answer.
 *  `refreshSlots` fires CONNSLOT_LIST and lets the frame handler catch up
 *  later, which is fine for repainting a list but not for a decision taken on
 *  the result. Secrets are redacted in the response, so no session is needed. */
export async function serialFetchSlots(masterSlot: number): Promise<ConnectSlot[]> {
  const slots = await serialListSlots(masterSlot) as ConnectSlot[]
  if (device.selectedSlot === masterSlot) device.slots = slots
  return slots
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
  if (saved) {
    noteSaved(app.npub)
    // A board that now asks for a backup gives no new list until that is answered.
    if (listed()) device.slots = device.slots.filter((s) => s.slot_index !== slotIndex)
  }
  await refreshSlots()
  if (!saved && !noted) {
    // An app that has left the list is off all the same.
    if (reason || !wasListed || listed() !== false) throw disconnectRefused(reason)
    noteUnexplained(app.npub, `${app.label} is disconnected`, app)
  }
  return saved
}

/** Update a client slot over a bridge. False as for `serialUpdateClient`. */
async function httpUpdateClient(slotIndex: number, changes: ClientUpdate, label?: string, master = device.selectedSlot): Promise<boolean> {
  const generation = device.connectionGeneration
  const app = listedApp(slotIndex, master)
  if (label) app.label = label
  /** Undefined while the list on screen is not this identity's. */
  const listed = () => (device.connectionGeneration === generation && device.selectedSlot === master
    ? device.slots.find((s) => s.slot_index === slotIndex) : undefined)
  const asAsked = (slot?: ConnectSlot) => !!slot && Object.entries(changes)
    .every(([field, value]) => JSON.stringify(slot[field as keyof ClientUpdate]) === JSON.stringify(value))
  const before = listed()
  const send = () => httpTransport.updateSlot(master, slotIndex, changes, before?.current_pubkey)
  const resp = await sendOverBridge(device.softwareSigner ? send
    : () => whileAwaitingHold(holdPrompt(updateCard(label ?? before?.label ?? `slot ${slotIndex}`)), send))
  assertSameConnection(generation)
  const reason = new TextDecoder().decode(resp.payload).trim()
  const saved = resp.type === FrameType.ACK
  const change = `${app.label} has its new ${changes.label === undefined ? 'permissions' : 'name'}`
  const noted = !saved && noteUnsaved(reason, app.npub, change)
  if (saved) noteSaved(app.npub)
  await refreshSlots()
  if (!saved && !noted) {
    // An app now listed as asked was changed all the same.
    const tookHold = !asAsked(before) && asAsked(listed())
    if (reason || !tookHold) throw new Error(holdRefusal(resp.payload))
    noteUnexplained(app.npub, change)
  }
  return saved
}

/** After a restart the app would be back on the signer's wider defaults. */
const LIMITS_NOT_SAVED = 'The signer could not save this app’s permissions, so the app was not connected.'

/** Pair an app over a bridge: make the connection, limit it, and only then give
 *  out its link. It is taken back if the limits are refused.
 *
 *  heartwoodd has a board ask for a backup after each change to an app. Until
 *  that card goes the board takes nothing else, and an app that calls then gets
 *  no answer. So each step waits its turn, and so does the link at the end. */
async function httpCreateClient(
  label: string, policy: ExactClientPolicy, identityHex: string | undefined, master: number,
): Promise<{ bunker_uri: string; secret: string; signing_approved: boolean; slot_index: number }> {
  // Until it is approved again with limits, a Pi lets an app do everything.
  if (device.masters.some((m) => m.instanceName)) {
    throw new Error('This bridge cannot limit an app before it connects. Create the connection under Advanced › Apps, and limit it there once the app has connected.')
  }
  const generation = device.connectionGeneration
  const { slot_index: slotIndex } = await httpTransport.createSlot(master, label)
  assertSameConnection(generation)
  if (typeof slotIndex !== 'number') throw new Error('The bridge did not say which connection it made. Check the app list before trying again.')
  let uri: string
  try {
    uri = await httpTransport.getSlotUri(master, slotIndex)
    assertSameConnection(generation)
    const limits = { ...policy, ...(identityHex ? { bound_identity: identityHex } : {}) }
    if (!await httpUpdateClient(slotIndex, limits, label, master)) throw new Error(LIMITS_NOT_SAVED)
  } catch (error) {
    // Slot numbers name other apps on another signer.
    assertSameConnection(generation)
    try { await httpRevokeClient(slotIndex, master, { ...listedApp(slotIndex, master), label }) }
    catch {
      throw new Error(`${error instanceof Error ? error.message : 'The connection could not be finished.'} “${label}” may still be in the app list. If it is, disconnect it.`)
    }
    throw error
  }
  await httpTransport.fetchSlots(master, true)
  return {
    bunker_uri: uri,
    secret: new URLSearchParams(uri.split('?')[1]).get('secret') ?? '',
    signing_approved: device.softwareSigner && policy.allowed_methods.includes('sign_event'),
    slot_index: slotIndex,
  }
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
      if (!saved) throw new Error(LIMITS_NOT_SAVED)
    } catch (error) {
      // A refused hold can only be rolled back on the original signer.
      assertSameConnection(generation)
      try { await serialRevokeClient(res.slot_index, master) } catch { /* leave no visible credential */ }
      throw error
    }
  } else if (device.mode === 'http') {
    res = await httpCreateClient(label, policy, identityHex, master)
  }
  else throw new Error('not connected')
  assertSameConnection(generation)
  // Persona-addressed pairing over the cable or a bridge (D2): the slot is
  // endpoint-agnostic, so re-address the link locally — works on any
  // firmware, exactly the hand-built URI the CP2 bench proved.
  if (device.mode !== 'relay' && identityHex && res.bunker_uri) {
    res = { ...res, bunker_uri: bunkerUriWithEndpoint(res.bunker_uri, identityHex) }
  }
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

export async function mgmtApproveSigning(slotIndex: number, expectedFingerprint?: string): Promise<void> {
  if (device.mode === 'relay') return relayApproveSigning(slotIndex, expectedFingerprint)
  throw new Error('Over USB, approve signing with a physical PRG press on the next sign.')
}
