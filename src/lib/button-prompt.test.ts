import { describe, it, expect } from 'vitest'
import { HOLD_MISSED, holdPrompt, holdRefusal, updateCard } from './button-prompt.js'

const bytes = (text: string) => new TextEncoder().encode(text)

describe('button prompts', () => {
  it('names the card and the hold', () => {
    expect(holdPrompt('Set PIN?')).toMatch(/“Set PIN\?”, hold its button for 2 seconds/)
  })
  it('names an app as the signer does: its first 12 characters', () => {
    expect(updateCard('Damus on my phone')).toBe('Update Damus on my ?')
    expect(updateCard('Damus')).toBe('Update Damus?')
  })
  it('reads an empty or denied reply as a missed hold, and passes on a real reason', () => {
    expect(holdRefusal(bytes(''))).toBe(HOLD_MISSED)
    expect(holdRefusal(bytes('denied'))).toBe(HOLD_MISSED)
    expect(holdRefusal(bytes('label too long'))).toBe('The signer refused the change: label too long.')
  })
})
