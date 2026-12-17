import { describe, expect, it } from 'vitest'
import { encode } from '@forgesworn/qr'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { qrSvg, readQr, scanSize, SCAN_MAX_SIDE } from './qr.js'
import { parseEnrolmentCode } from './phone-unlock.js'

const BUNKER = 'bunker://' + 'a'.repeat(64) + '?relay=wss%3A%2F%2Frelay.example&secret=' + 'b'.repeat(32)
// As Cambium shows it (see phone-unlock.test.ts).
const ENROL = `heartwood-unlock:enrol?v=1&p=${'a1'.repeat(32)}&r=${'b2'.repeat(16)}&label=Pixel+8+Pro`
  + '&relay=wss%3A%2F%2Frelay.example&relay=wss%3A%2F%2Ftwo.example'

/**
 * An RGBA frame of `width` by `height` in flat `background` grey, with the code
 * for `text` drawn at its centre, `scale` pixels a module, inside a four-module
 * quiet zone. `dark` and `light` set the module shades, as a screen held up to
 * a camera gives them.
 */
function frameWith(text: string | null, width: number, height: number, opts: {
  scale?: number; background?: number; dark?: number; light?: number
} = {}): { data: Uint8ClampedArray; width: number; height: number } {
  const { scale = 4, background = 255, dark = 0, light = 255 } = opts
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = data[i + 1] = data[i + 2] = background
    data[i + 3] = 255
  }
  if (text === null) return { data, width, height }
  const qr = encode(text, { ecc: 'M' })
  const side = (qr.size + 8) * scale
  const left = Math.floor((width - side) / 2)
  const top = Math.floor((height - side) / 2)
  for (let y = -4; y < qr.size + 4; y++) {
    for (let x = -4; x < qr.size + 4; x++) {
      const isDark = x >= 0 && y >= 0 && x < qr.size && y < qr.size && qr.modules[y * qr.size + x] === 1
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const i = ((top + (y + 4) * scale + dy) * width + left + (x + 4) * scale + dx) * 4
          data[i] = data[i + 1] = data[i + 2] = isDark ? dark : light
        }
      }
    }
  }
  return { data, width, height }
}

describe('qrSvg', () => {
  it('draws a transparent SVG with a two-module quiet zone', () => {
    const svg = qrSvg(BUNKER)
    const side = encode(BUNKER, { ecc: 'M' }).size + 4
    expect(svg).toContain(`viewBox="0 0 ${side} ${side}"`)
    expect(svg).not.toContain('<rect')
  })

  // Frozen from @forgesworn/qr 0.2.0 after checking it module for module
  // against the previous encoder (@paulmillr/qr 0.3). A change here means a
  // pairing code looks different: scan the new one with a phone before
  // updating the hash.
  it('keeps the module matrix the pairing codes were checked with', () => {
    const qr = encode(BUNKER, { ecc: 'M' })
    expect(qr.size).toBe(49)
    expect(bytesToHex(sha256(Uint8Array.from(qr.modules))))
      .toBe('6427c714f7f86d39dfef6deed82fb99a4bd38b957bf2e12b03dee3c2995dbcd4')
  })
})

describe('readQr', () => {
  it('reads back a pairing code', () => {
    expect(readQr(frameWith(BUNKER, 240, 240))).toBe(BUNKER)
  })

  it('reads a phone enrolment code from a camera-sized frame, low contrast and off white', () => {
    const frame = frameWith(ENROL, SCAN_MAX_SIDE, 450, { scale: 3, background: 120, dark: 60, light: 200 })
    const text = readQr(frame)
    expect(text).toBe(ENROL)
    expect(parseEnrolmentCode(text!)?.label).toBe('Pixel 8 Pro')
  })

  it('finds nothing in a frame with no code', () => {
    expect(readQr(frameWith(null, SCAN_MAX_SIDE, 450, { background: 128 }))).toBeUndefined()
  })
})

describe('scanSize', () => {
  it('shrinks a large frame so its longer side fits', () => {
    expect(scanSize(1280, 720)).toEqual({ width: 800, height: 450 })
    expect(scanSize(1080, 1920)).toEqual({ width: 450, height: 800 })
  })

  it('leaves a frame that already fits as it is', () => {
    expect(scanSize(640, 480)).toEqual({ width: 640, height: 480 })
    expect(scanSize(800, 600)).toEqual({ width: 800, height: 600 })
  })

  it('never returns an empty side', () => {
    expect(scanSize(10_000, 1)).toEqual({ width: 800, height: 1 })
  })
})
