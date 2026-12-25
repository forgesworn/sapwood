import { describe, it, expect } from 'vitest'
import {
  LABEL_TOO_LONG, SLOT_LABEL_MAX_BYTES, assertLabelFits, clampLabel, isLabelTooLongReason, labelByteLength, labelCounter, labelFits,
} from './slot-label.js'

describe('slot label bytes', () => {
  it('counts UTF-8 bytes, not characters', () => {
    expect(labelByteLength('abc')).toBe(3)
    expect(labelByteLength('é')).toBe(2)
    expect(labelByteLength('名前')).toBe(6)
    expect(labelByteLength('🙂')).toBe(4)
    expect(labelByteLength('')).toBe(0)
  })

  it('fits at exactly 64 bytes and not at 65', () => {
    expect(SLOT_LABEL_MAX_BYTES).toBe(64)
    expect(labelFits('a'.repeat(64))).toBe(true)
    expect(labelFits('a'.repeat(65))).toBe(false)
    expect(labelFits('é'.repeat(32))).toBe(true)
    expect(labelFits('é'.repeat(33))).toBe(false)
  })

  it('clamps on a whole character, never mid-sequence', () => {
    expect(clampLabel('short')).toBe('short')
    expect(clampLabel('a'.repeat(70))).toBe('a'.repeat(64))
    // 21 emoji = 84 bytes; 16 fit in 64 and a 17th would need byte 65 to 68.
    expect(clampLabel('🙂'.repeat(21))).toBe('🙂'.repeat(16))
    // 63 ASCII bytes then a 2-byte character: the character does not fit.
    expect(clampLabel(`${'a'.repeat(63)}é`)).toBe('a'.repeat(63))
    for (const input of ['é'.repeat(50), '名'.repeat(30), `x${'🙂'.repeat(30)}`]) {
      const out = clampLabel(input)
      expect(labelByteLength(out)).toBeLessThanOrEqual(64)
      expect(input.startsWith(out)).toBe(true)
      expect(out).not.toContain('�')
    }
  })

  it('shows the count and refuses an over-long label with a clear message', () => {
    expect(labelCounter('é')).toBe('2 of 64 bytes')
    expect(() => assertLabelFits('a'.repeat(64))).not.toThrow()
    expect(() => assertLabelFits('a'.repeat(65))).toThrow(LABEL_TOO_LONG)
    expect(LABEL_TOO_LONG).toMatch(/64 bytes/)
  })
})

describe('signer label refusals', () => {
  it('recognises the firmware and older heartwoodd wording', () => {
    expect(isLabelTooLongReason('label too long: at most 64 bytes')).toBe(true)
    expect(isLabelTooLongReason('label too long (max 255 bytes)')).toBe(true)
  })
  it('does not mistake other refusals for a long label', () => {
    expect(isLabelTooLongReason('slots full')).toBe(false)
    expect(isLabelTooLongReason('storage_full: not enough storage left for another pairing')).toBe(false)
    expect(isLabelTooLongReason('bad label')).toBe(false)
  })
})
