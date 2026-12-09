// Operator-approved moves of USB management (usb_move_v1). The signer replaces
// its USB pairing (bridge secret) on a BIP-340 signature by its operator key
// over a one-time challenge, plus a button hold; and an owner can require that
// path instead of the button alone. Byte-for-byte mirror of
// heartwood-common/src/usb_move.rs: the digests are pinned by shared vectors.
import { sha256 } from '@noble/hashes/sha2.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hexToBytes } from '@noble/hashes/utils.js'

const MOVE_DOMAIN = new TextEncoder().encode('heartwood/usb-move/v1\0')
const SETTING_DOMAIN = new TextEncoder().encode('heartwood/usb-move-setting/v1\0')

/** NACK reason the signer gives when the button-only path is refused. */
export const OPERATOR_REQUIRED_REASON = 'operator approval required'

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

/** sha256(MOVE_DOMAIN || challenge || sha256(secret)) */
export function usbMoveDigest(challenge: Uint8Array, secret: Uint8Array): Uint8Array {
  if (challenge.length !== 32 || secret.length !== 32) throw new Error('expected 32-byte challenge and secret')
  return sha256(concat(MOVE_DOMAIN, challenge, sha256(secret)))
}

/** sha256(SETTING_DOMAIN || challenge || [on]) */
export function usbMoveSettingDigest(challenge: Uint8Array, on: boolean): Uint8Array {
  if (challenge.length !== 32) throw new Error('expected a 32-byte challenge')
  return sha256(concat(SETTING_DOMAIN, challenge, new Uint8Array([on ? 1 : 0])))
}

/** BIP-340 signature by the operator secret (hex) over a 32-byte digest. */
export function signWithOperator(operatorSkHex: string, digest: Uint8Array): Uint8Array {
  return schnorr.sign(digest, hexToBytes(operatorSkHex))
}
