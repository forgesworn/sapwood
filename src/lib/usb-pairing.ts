// Who may manage a signer over the cable. This browser and the signer share a
// secret, which opens a session; without one the signer refuses changes. Also how
// long to wait for an answer over the cable, and for a hold of its button.
import { transport as serialTransport, type ReadRetryOptions } from './serial.js'
import {
  FrameType, buildSessionAuth, buildSetBridgeSecret, buildUsbMoveChallenge, buildUsbMove, buildUsbMoveSetting,
  parseUsbMoveChallenge, type UsbMoveChallenge,
} from './frame.js'
import { usbMoveDigest, usbMoveSettingDigest, signWithOperator, OPERATOR_REQUIRED_REASON } from './usb-move.js'
import { signerLocked } from './locked.js'
import { findStoredOperatorByPubHex } from './op-mgmt.js'
import { device, notePairingBackupStale } from './device-state.svelte.js'

const BRIDGE_SECRET_KEY = 'heartwood.bridgeSecret'

export function bridgeSecret(): string {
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
export const WRONG_USB_PAIRING = 'This signer is managed over USB from another browser or bridge, so it refused this one. Do not factory-reset it. Use that browser, or make this computer the USB manager at the top of this page: the signer asks for its button.'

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
export function hasUsbPairing(): boolean {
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
export async function presentUsbPairing(): Promise<'ok' | 'unpaired' | 'wrong'> {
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

// USB round-trip budget for a management request that expects a reply. Set
// generously: on a slow or busy laptop the signer answers promptly but the
// browser is late to read the serial reply and run reactivity, so a tight
// timeout fires on a device that in fact replied. Physical-button operations
// (provisioning, net config, PIN, bridge secret) keep their own longer,
// human-paced timeouts — those wait on a person, not the cable.
export const SERIAL_RTT_MS = 30_000

// Read-only USB queries are resent rather than waited on once. A WiFi signer
// that cannot join reads the cable only between join attempts, each blocking
// for up to 15 s, so a single wait can land wholly inside one; resending every
// 2 s lands a copy in the next window, and the deadline covers one full block
// plus slack without closing the session (see SerialTransport.sendAndReceive).
export const USB_READ_RETRY: ReadRetryOptions = { resendMs: 2_000 }
export const USB_READ_DEADLINE_MS = 20_000

/** Tell the owner the signer is waiting for its button for as long as `run`
 *  takes. The banner shows on every screen, so no caller needs its own. */
export async function whileAwaitingHold<T>(prompt: string, run: () => Promise<T>): Promise<T> {
  device.awaitingButton = prompt
  try { return await run() } finally { device.awaitingButton = null }
}

/** Longer than the signer keeps a card up (30 s), so a late hold still counts. */
export const HOLD_TIMEOUT_MS = 45_000
