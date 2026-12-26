// The identities a signer holds: make one on the signer, restore or import one,
// derive one from another by name, and remove one.
import { HOLD_MISSED, holdPrompt } from './button-prompt.js'
import { transport as serialTransport } from './serial.js'
import {
  FrameType, buildGenerateIdentity, buildRestoreIdentity, buildDeriveIdentity, buildProvisionRemove,
} from './frame.js'
import { buildProvisionFrame, type ProvisionMode } from './provision.js'
import { rememberDevice } from './known-devices.js'
import { defaultSignerRelays } from './wizard.js'
import { nip19 } from 'nostr-tools'
import { device } from './device-state.svelte.js'
import { whileAwaitingHold, HOLD_TIMEOUT_MS } from './usb-pairing.js'
import { forgetCable, relayTransport, MGMT_WRITE_TIMEOUT_MS, probeSerial, refreshMasters } from './device.svelte.js'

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
