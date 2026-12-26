// Encrypted-at-rest ("vault key") support — the Sapwood side of
// heartwood-esp32's encrypted-at-rest design.
//
// The signer can encrypt its master seeds at rest under a 32-byte random
// "vault key" that lives ONLY with the host (this browser's storage), never
// on the device. Locked, the device shows "Locked — Await unlock" and refuses
// everything except PROVISION_LIST / FIRMWARE_INFO / SESSION_AUTH /
// PIN_UNLOCK / VAULT_UNLOCK.
//
// Two delivery paths:
//   USB:    VAULT_SET (0x62) enables/disables, VAULT_UNLOCK (0x63) unlocks —
//           both behind an authenticated bridge session (SESSION_AUTH).
//   WiFi:   a locked signer publishes an ephemeral kind-24135 announcement
//           (authored by a one-time unlock keypair, p-tagged to the operator);
//           Sapwood answers with a kind-24136 event p-tagged to that one-time
//           pubkey, content = NIP-44 (operator → unlock pubkey) of the
//           64-char lowercase hex vault key.
//
// The vault key is never logged. Storage follows the repo's localStorage
// pattern (see op-mgmt.ts), keyed by the device's master pubkey hex so
// several signers can be managed from one browser.

import { finalizeEvent } from 'nostr-tools/pure'
import { getConversationKey, encrypt } from 'nostr-tools/nip44'
import { hexToBytes } from '@noble/hashes/utils.js'
import { SimplePool } from 'nostr-tools/pool'
import { FrameType, buildPinUnlock, buildProvisionList, buildVaultSet, buildVaultUnlock, type Frame } from './frame.js'
import type { SerialTransport } from './serial.js'

/** Relay kind a locked signer announces on (ephemeral; relays never store it). */
export const VAULT_ANNOUNCE_KIND = 24135
/** Relay kind the operator delivers the vault key on (ephemeral). */
export const VAULT_DELIVER_KIND = 24136

/** localStorage key for the vault-key store: { [devicePubHex]: keyHex }. */
const LS_VAULT_KEYS = 'heartwood.vaultKeys.v1'

const VAULT_KEY_HEX_RE = /^[0-9a-f]{64}$/

/** True when `value` is a well-formed vault key: 64 lowercase-hex characters. */
export function isVaultKeyHex(value: unknown): value is string {
  return typeof value === 'string' && VAULT_KEY_HEX_RE.test(value)
}

/** Normalise operator-pasted input (whitespace/uppercase tolerated) to the
 *  canonical lowercase-hex form, or null when it is not a vault key. */
export function normaliseVaultKeyHex(value: string): string | null {
  const clean = value.trim().toLowerCase()
  return VAULT_KEY_HEX_RE.test(clean) ? clean : null
}

/** Generate a fresh 32-byte vault key as 64 lowercase-hex characters. */
export function generateVaultKeyHex(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function loadStore(): Record<string, string> {
  try {
    return parseVaultKeys(localStorage.getItem(LS_VAULT_KEYS))
  } catch {
    return {}
  }
}

/** The usable vault keys in a stored record, this browser's or another's. */
export function parseVaultKeys(raw: string | null): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw ?? 'null')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    // Fail closed per entry: a corrupt value can never read back as a key.
    const out: Record<string, string> = {}
    for (const [deviceHex, keyHex] of Object.entries(parsed as Record<string, unknown>)) {
      const device = deviceHex.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(device) || !isVaultKeyHex(keyHex)) continue
      out[device] = keyHex
    }
    return out
  } catch {
    return {}
  }
}

function saveStore(store: Record<string, string>): void {
  try {
    localStorage.setItem(LS_VAULT_KEYS, JSON.stringify(store))
  } catch { /* storage unavailable — the key simply isn't remembered */ }
}

/** The stored vault key for a device (by master pubkey hex), or null. */
export function loadVaultKey(devicePubHex: string): string | null {
  const device = devicePubHex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(device)) return null
  return loadStore()[device] ?? null
}

/** Remember a vault key for a device. Throws on malformed input so a typo in
 *  an escrowed key can never be stored and later fail at unlock time. */
export function storeVaultKey(devicePubHex: string, keyHex: string): void {
  const device = devicePubHex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(device)) throw new Error('device pubkey must be 64 hex characters')
  const key = normaliseVaultKeyHex(keyHex)
  if (!key) throw new Error('The vault key must be 64 hexadecimal characters (32 bytes).')
  const store = loadStore()
  store[device] = key
  saveStore(store)
}

/** Forget the vault key held for a device (e.g. after disabling encryption). */
export function removeVaultKey(devicePubHex: string): void {
  const device = devicePubHex.trim().toLowerCase()
  const store = loadStore()
  if (!(device in store)) return
  delete store[device]
  saveStore(store)
}

// --- USB (Web Serial) paths ---

/** Read a NACK payload's reason text (empty payload → generic fallback). */
export function nackReason(payload: Uint8Array, fallback: string): string {
  const text = new TextDecoder().decode(payload).trim()
  return text || fallback
}

// The signer gives the operator 30 seconds to confirm on the OLED; the frame
// round trip must outlast a person reading and reaching for the button.
const VAULT_SET_TIMEOUT_MS = 90_000

// The signer only ACKs VAULT_UNLOCK once every sealed identity is unsealed,
// and the unseal is a deliberately slow PBKDF2 per identity: measured at
// 73.8 s for three masters on a Heltec V4 (heartwood-esp32 #118), so ~25 s
// each. The old 35 s budget expired on the first attempt for anything beyond
// one identity, the serial session was torn down on that timeout, and the
// operator had to reconnect and unlock a second time just to hear "already
// unlocked". Budget per identity, with headroom for a slower board.
const VAULT_UNLOCK_BASE_MS = 60_000
const VAULT_UNLOCK_PER_SLOT_MS = 40_000
// The locked USB loop answers PROVISION_LIST straight away (public rows only),
// but a locked WiFi board reads the cable only between WiFi join attempts, so
// the query is resent rather than waited on once (see sendAndReceive).
const LOCKED_SLOTS_TIMEOUT_MS = 20_000
const LOCKED_SLOTS_RESEND_MS = 2_000

/** How long to wait for VAULT_UNLOCK's ACK given how many identities are sealed. */
export function vaultUnlockTimeoutMs(lockedSlots: number | null): number {
  const slots = Math.max(1, Math.min(16, lockedSlots ?? 3))
  return VAULT_UNLOCK_BASE_MS + VAULT_UNLOCK_PER_SLOT_MS * slots
}

/**
 * Ask the signer which identities are still sealed. The locked USB loop serves
 * PROVISION_LIST with a `locked` flag per master, so this tells us whether an
 * unlock is needed at all before spending a minute of KDF finding out. Returns
 * the count, or null when the signer does not say (NACK, older firmware, an
 * unparseable list) — callers then unlock blind as before.
 */
export async function serialVaultLockedSlots(transport: SerialTransport): Promise<number | null> {
  const resp = await transport.sendAndReceive(
    buildProvisionList(),
    [FrameType.PROVISION_LIST_RESPONSE, FrameType.NACK],
    LOCKED_SLOTS_TIMEOUT_MS,
    { resendMs: LOCKED_SLOTS_RESEND_MS },
  )
  if (resp.type !== FrameType.PROVISION_LIST_RESPONSE) return null
  try {
    const rows: unknown = JSON.parse(new TextDecoder().decode(resp.payload))
    if (!Array.isArray(rows)) return null
    return rows.filter((row) => !!row && typeof row === 'object' && (row as { locked?: unknown }).locked === true).length
  } catch {
    return null
  }
}

/**
 * Enable encrypted-at-rest (`keyHex`) or return to plaintext storage (`null`).
 * The caller must have authenticated the bridge session first. The device asks
 * for physical confirmation on its OLED; on ACK the change is active.
 * Throws with the device's reason on NACK.
 */
export async function serialVaultSet(
  transport: SerialTransport,
  keyHex: string | null,
): Promise<void> {
  let key: Uint8Array | null = null
  if (keyHex !== null) {
    const normalised = normaliseVaultKeyHex(keyHex)
    if (!normalised) throw new Error('The vault key must be 64 hexadecimal characters (32 bytes).')
    key = hexToBytes(normalised)
  }
  const resp = await transport.sendAndReceive(
    buildVaultSet(key),
    [FrameType.ACK, FrameType.NACK],
    VAULT_SET_TIMEOUT_MS,
  )
  if (resp.type !== FrameType.ACK) {
    throw new Error(nackReason(resp.payload, 'The signer rejected the vault-key change.'))
  }
}

/**
 * Unlock a locked signer over USB with its vault key. The caller must have
 * authenticated the bridge session first. Resolves on ACK; throws with a
 * friendly message on NACK ("wrong vault key" / "already unlocked" /
 * "bridge auth required"). `lockedSlots` (from serialVaultLockedSlots) sizes
 * the wait; null waits long enough for a typical three-identity signer.
 */
export async function serialVaultUnlock(
  transport: SerialTransport,
  keyHex: string,
  lockedSlots: number | null = null,
): Promise<void> {
  const normalised = normaliseVaultKeyHex(keyHex)
  if (!normalised) throw new Error('The vault key must be 64 hexadecimal characters (32 bytes).')
  const resp = await transport.sendAndReceive(
    buildVaultUnlock(hexToBytes(normalised)),
    [FrameType.ACK, FrameType.NACK],
    vaultUnlockTimeoutMs(lockedSlots),
  )
  if (resp.type === FrameType.ACK) return
  const reason = nackReason(resp.payload, 'The signer refused the vault key.')
  if (/wrong vault key/i.test(reason)) {
    throw new Error('That vault key did not unlock the signer. Check it against your escrowed copy.')
  }
  if (/already unlocked/i.test(reason)) {
    return // the state we wanted anyway — treat as success
  }
  if (/bridge auth required/i.test(reason)) {
    throw new Error('The signer needs the bridge session authenticated first. Try again.')
  }
  throw new Error(reason)
}

/**
 * Unlock a locked signer over USB with its boot PIN. Sends it once: each PIN
 * uses a try, and the fifth wrong one erases the signer without a reply. Needs
 * no bridge session. Resolves once the signer is unlocked, and otherwise
 * throws words that say whether a try was used, as far as anyone can tell.
 */
export async function serialPinUnlock(
  transport: SerialTransport,
  pin: string,
  lockedSlots: number,
): Promise<void> {
  const request = buildPinUnlock(pin)
  let resp: Frame
  try {
    resp = await transport.sendAndReceive(request, [FrameType.ACK, FrameType.NACK], vaultUnlockTimeoutMs(lockedSlots))
  } catch {
    throw new Error('The signer did not answer, so Sapwood cannot tell whether that PIN was right. Connect it again. If it comes back as a new signer, that was the fifth wrong PIN and it has been erased. If it is still locked, count that PIN as a wrong try.')
  }
  if (resp.type === FrameType.ACK) return
  const reason = nackReason(resp.payload, '')
  if (reason.startsWith('storage_full')) {
    throw new Error("The signer's storage is full, so it could not record the try and did not check the PIN. That used no try.")
  }
  if (reason.startsWith('erase_failed')) {
    throw new Error('That was the fifth wrong PIN, so the signer is erasing itself. It could not finish the first time and is trying again.')
  }
  // A signer that a phone has just unlocked refuses a PIN too, so ask it.
  const sealed = await serialVaultLockedSlots(transport).catch(() => null)
  if (sealed === 0) return
  if (sealed === null) {
    throw new Error('The signer gave no clear answer, so that PIN may have used a try. Read its screen before you try another.')
  }
  if (reason) throw new Error(`The signer refused the PIN: ${reason}.`)
  throw new Error("That PIN is wrong. The signer's screen shows how many tries are left. At “1 left”, the next wrong PIN erases it: do not guess unless you have its recovery words.")
}

// --- WiFi-standalone (relay) paths ---

/**
 * Validate a locked-boot announcement. Returns the one-time unlock pubkey
 * (the event author) when the event asks for its vault key, else null.
 * The caller has already matched kind and #p tag via the subscription filter.
 */
export function parseVaultAnnouncement(event: { pubkey: string; content: string }): string | null {
  if (!/^[0-9a-f]{64}$/.test(event.pubkey)) return null
  try {
    const parsed: unknown = JSON.parse(event.content)
    if (!parsed || typeof parsed !== 'object') return null
    if ((parsed as Record<string, unknown>).status !== 'locked') return null
    return event.pubkey
  } catch {
    return null
  }
}

/**
 * Build the signed kind-24136 delivery event: NIP-44 encryption (operator →
 * one-time unlock pubkey) of the 64-char lowercase-hex vault key, p-tagged to
 * the announced unlock pubkey.
 */
export function buildVaultDeliveryEvent(
  operatorSkHex: string,
  unlockPubHex: string,
  vaultKeyHex: string,
): { kind: number; pubkey: string; id: string; created_at: number; tags: string[][]; content: string; sig: string } {
  if (!/^[0-9a-f]{64}$/i.test(operatorSkHex)) throw new Error('operator secret must be 64 hex chars')
  if (!/^[0-9a-f]{64}$/.test(unlockPubHex)) throw new Error('unlock pubkey must be 64 hex chars')
  const key = normaliseVaultKeyHex(vaultKeyHex)
  if (!key) throw new Error('The vault key must be 64 hexadecimal characters (32 bytes).')
  const sk = hexToBytes(operatorSkHex)
  const ck = getConversationKey(sk, unlockPubHex)
  return finalizeEvent(
    {
      kind: VAULT_DELIVER_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', unlockPubHex]],
      content: encrypt(key, ck),
    },
    sk,
  )
}

type Pool = Pick<SimplePool, 'subscribe' | 'publish' | 'destroy'>

/**
 * Watch a signer's relays for locked-boot announcements (kind 24135 p-tagged
 * to the operator). Deliberately separate from the management transport: a
 * locked signer cannot serve authenticated management replies, so this runs
 * on its own lightweight pool.
 */
export class VaultAnnouncementWatcher {
  private readonly pool: Pool
  private sub: { close(): void } | null = null

  constructor(
    private readonly relays: string[],
    operatorPubHex: string | string[],
    /** Told which operator the signer asks: it heeds no other. */
    private readonly onAnnouncement: (unlockPubHex: string, operatorPubHex: string) => void,
    pool: Pool = new SimplePool(),
  ) {
    if (!relays.length) throw new Error('at least one relay is required')
    const pubs = Array.isArray(operatorPubHex) ? operatorPubHex : [operatorPubHex]
    if (!pubs.length) throw new Error('at least one operator pubkey is required')
    for (const pub of pubs) {
      if (!/^[0-9a-f]{64}$/.test(pub)) throw new Error('operator pubkey must be 64 hex chars')
    }
    this.operatorPubsHex = pubs
    this.pool = pool
  }

  private readonly operatorPubsHex: string[]

  /** Open the announcement subscription. Idempotent. */
  start(): void {
    if (this.sub) return
    this.sub = this.pool.subscribe(
      this.relays,
      { kinds: [VAULT_ANNOUNCE_KIND], '#p': this.operatorPubsHex },
      {
        onevent: (ev) => {
          const unlockPub = parseVaultAnnouncement(ev)
          const asked = this.operatorPubsHex.find((pub) => ev.tags.some(([name, value]) => name === 'p' && value === pub))
          if (unlockPub && asked) this.onAnnouncement(unlockPub, asked)
        },
      },
    )
  }

  /** Publish a kind-24136 delivery on this watcher's relays and pool. */
  async publishDelivery(operatorSkHex: string, unlockPubHex: string, vaultKeyHex: string): Promise<void> {
    await publishVaultDelivery(this.pool, this.relays, operatorSkHex, unlockPubHex, vaultKeyHex)
  }

  close(): void {
    try { this.sub?.close() } catch { /* ignore */ }
    this.sub = null
    try { this.pool.destroy() } catch { /* ignore */ }
  }
}

/**
 * Publish a kind-24136 vault-key delivery to the given relays. Resolves once
 * at least one relay has accepted the event; rejects when none does.
 */
export async function publishVaultDelivery(
  pool: Pick<SimplePool, 'publish'>,
  relays: string[],
  operatorSkHex: string,
  unlockPubHex: string,
  vaultKeyHex: string,
): Promise<void> {
  const event = buildVaultDeliveryEvent(operatorSkHex, unlockPubHex, vaultKeyHex)
  const publishes = pool.publish(relays, event as Parameters<SimplePool['publish']>[1])
  if (publishes.length === 0) throw new Error('failed to publish to any relay')
  const results = await Promise.allSettled(publishes)
  if (results.some((r) => r.status === 'fulfilled' && !/^connection failure:/i.test(String(r.value)))) return
  throw new Error('failed to publish to any relay')
}
