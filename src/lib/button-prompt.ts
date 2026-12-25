import { plainReason } from './storage-outcomes.js'

// Wording for the moments the signer waits for its button. Every card that
// changes something is approved by the same gesture, a two-second hold, and a
// short press refuses, so the owner is told the same way everywhere.

/** What to do now. `card` is the text the signer shows. */
export function holdPrompt(card: string): string {
  return `Look at your signer. When it shows “${card}”, hold its button for 2 seconds to approve. A short press refuses.`
}

/** The title of the signer's card for a change to an app. The firmware keeps
 *  the first 12 characters of the name. */
export function updateCard(label: string): string {
  return `Update ${Array.from(label).slice(0, 12).join('')}?`
}

export const HOLD_MISSED = 'Not approved on the signer, so nothing was changed. Try again, and hold its button for a full 2 seconds when it asks. A short press refuses.'

/** Why a card's request was refused. The firmware answers a declined or
 *  expired card with no reason or `denied`; any other text is a real refusal. */
export function holdRefusal(payload: Uint8Array): string {
  const reason = new TextDecoder().decode(payload).trim()
  return !reason || /^denied$/i.test(reason) ? HOLD_MISSED : `The signer refused the change: ${plainReason(reason)}.`
}
