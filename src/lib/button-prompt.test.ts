import { describe, it, expect } from 'vitest'
import { HOLD_MISSED, holdPrompt, holdRefusal, signerPrompt, updateCard } from './button-prompt.js'

const bytes = (text: string) => new TextEncoder().encode(text)

describe('button prompts', () => {
  it('names the card and the hold', () => {
    expect(holdPrompt('Set PIN?')).toMatch(/“Set PIN\?”, hold its button for 2 seconds/)
  })
  it('names an app as the signer does: its first 12 characters', () => {
    expect(updateCard('Damus on my phone')).toBe('Update Damus on my ?')
    expect(updateCard('Damus')).toBe('Update Damus?')
  })
  it('names the card for a change even while the signer is busy: a short press on it refuses', () => {
    const hold = holdPrompt(updateCard('Damus'))
    expect(signerPrompt(null, false)).toBeNull()
    expect(signerPrompt(hold, false)).toBe(hold)
    expect(signerPrompt(null, true)).toMatch(/^Your signer is busy\. If it shows “Export backup\?”.*briefly to skip\.$/)
    expect(signerPrompt(hold, true)).toMatch(/“Update Damus\?”, hold.*A short press refuses\. If it shows “Export backup\?”/)
  })
  it('reads an empty or denied reply as a missed hold, and passes on a real reason', () => {
    expect(holdRefusal(bytes(''))).toBe(HOLD_MISSED)
    expect(holdRefusal(bytes('denied'))).toBe(HOLD_MISSED)
    expect(holdRefusal(bytes('label too long'))).toBe('The signer refused the change: label too long.')
  })
})
