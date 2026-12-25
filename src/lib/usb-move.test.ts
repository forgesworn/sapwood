import { describe, it, expect } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { usbMoveDigest, usbMoveSettingDigest, signWithOperator } from './usb-move.js'
import { buildUsbMove, buildUsbMoveSetting, parseUsbMoveChallenge, parseFrame, FrameType } from './frame.js'

const CHALLENGE = new Uint8Array(32).fill(7)
const SECRET = new Uint8Array(32).fill(9)

describe('usb move digests', () => {
  // The same vectors pin heartwood-common/src/usb_move.rs.
  it('match the firmware', () => {
    expect(bytesToHex(usbMoveDigest(CHALLENGE, SECRET))).toBe('8dfb3cddd895a9e82e42da1b9a5a647173f532e6741716e0c32f07c838f52c45')
    expect(bytesToHex(usbMoveSettingDigest(CHALLENGE, true))).toBe('93ce8d9915210e1034a374518f7ede44d36eed8b4e49b613136f427d59e0ba68')
  })

  it('differ by direction of the setting', () => {
    expect(bytesToHex(usbMoveSettingDigest(CHALLENGE, false))).not.toBe(bytesToHex(usbMoveSettingDigest(CHALLENGE, true)))
  })

  it('sign so that the operator pubkey verifies', () => {
    const sk = 'ab'.repeat(32)
    const digest = usbMoveDigest(CHALLENGE, SECRET)
    const sig = signWithOperator(sk, digest)
    expect(schnorr.verify(sig, digest, schnorr.getPublicKey(hexToBytes(sk)))).toBe(true)
  })
})

describe('usb move frames', () => {
  it('lay out a move as secret then signature', () => {
    const sig = new Uint8Array(64).fill(5)
    const f = parseFrame(buildUsbMove('09'.repeat(32), sig))!
    expect(f.type).toBe(FrameType.USB_MOVE)
    expect(f.payload.length).toBe(96)
    expect(Array.from(f.payload.slice(0, 32))).toEqual(Array.from(SECRET))
    expect(Array.from(f.payload.slice(32))).toEqual(Array.from(sig))
  })

  it('lay out a setting as one byte then signature', () => {
    const f = parseFrame(buildUsbMoveSetting(true, new Uint8Array(64)))!
    expect(f.type).toBe(FrameType.USB_MOVE_SETTING)
    expect(f.payload[0]).toBe(1)
    expect(f.payload.length).toBe(65)
  })

  it('parse the challenge reply flags and operator', () => {
    const reply = new Uint8Array(65)
    reply[0] = 0x03
    reply.set(CHALLENGE, 1)
    reply.set(new Uint8Array(32).fill(0xaa), 33)
    const parsed = parseUsbMoveChallenge(reply)
    expect(parsed.required).toBe(true)
    expect(Array.from(parsed.challenge)).toEqual(Array.from(CHALLENGE))
    expect(parsed.operatorPubHex).toBe('aa'.repeat(32))
    reply[0] = 0
    expect(parseUsbMoveChallenge(reply)).toMatchObject({ required: false, operatorPubHex: null })
    expect(() => parseUsbMoveChallenge(new Uint8Array(64))).toThrow()
  })
})
