// Phones enrolled with Cambium can unlock the signer after a restart
// (src/lib/phone-unlock.ts). Listing, revoking and the operator-announcement
// switch work over the cable (frame 0x64, authenticated bridge session) and
// over the relay. Adding a phone always needs a press on the board; over the
// relay it also needs firmware advertising RELAY_ENROL_CAPABILITY (older
// firmware has no route to it and refuses the method outright), so that
// firmware keeps the cable-only flow.
import { transport as serialTransport } from './serial.js'
import { FrameType, buildPhoneUnlockCmd } from './frame.js'
import {
  PHONE_UNLOCK_CAPABILITY, RELAY_ENROL_CAPABILITY, parsePhoneList, type UnlockPhoneList,
} from './phone-unlock.js'
import { device } from './device-state.svelte.js'
import { ensureBridgeAuth, SERIAL_RTT_MS } from './usb-pairing.js'
import { relayTransport, MGMT_WRITE_TIMEOUT_MS, relayCapabilities } from './device.svelte.js'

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
