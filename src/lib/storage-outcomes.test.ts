import { describe, expect, it } from 'vitest'
import { plainReason, storageOutcome } from './storage-outcomes.js'

// `RevocationSave::describe` in heartwood-esp32 firmware/src/policy.rs, the
// same text in v0.18.0-beta.39 and v0.18.0-beta.52.
const UNTIL_RESTART = 'storage_unavailable: pairing revocation holds until the next restart only; it could not be saved; repeat the request to try the save again'
const RESTART_FIRST = "storage_unavailable: pairing revocation holds until the next restart only; it could not be saved, and this identity's pairing table cannot be read or written again before a restart; restart the device, then repeat the request if the pairing is still listed"
const NO_ROOM = 'storage_full: pairing revocation holds until the next restart only; there was no room to save it; free some room (remove an unused pairing, persona or avatar), then repeat the request'
const UNCERTAIN = 'storage_failed: pairing revocation holds until the next restart; the pairing table could not be written and after a restart it is either as it was or gone; restart the device before making any other change, then check and revoke again'
const OTHERS_LOST = "storage_full: pairing revocation is saved, but this identity's other pairings could not be rewritten and are lost at the next restart unless a later change saves them"
const ALL_GONE = 'storage_full: pairing revocation is saved, but every pairing of this identity is gone after a restart; restart the device before making any other change, then re-pair or restore a backup'

describe('storageOutcome', () => {
  const of = (reason: string) => storageOutcome(reason, 'gossip is disconnected')

  it.each([
    ['only until a restart', UNTIL_RESTART, true, /Check the app list after the next restart/],
    ['no room', NO_ROOM, true, /no room left: remove an app/],
    ['restart needed first', RESTART_FIRST, false, /Restart it, then check the app list/],
    ['list part-written', UNCERTAIN, false, /list may also be empty/],
  ])('%s: the app may come back', (_, reason, repeatable, advice) => {
    const outcome = of(reason)!
    expect(outcome.message).toMatch(/^gossip is disconnected for now, but the signer could not save that, so a restart may undo it\. /)
    expect(outcome.message).toMatch(advice)
    expect(outcome.repeatable).toBe(repeatable)
  })

  it.each([
    ['the other apps are lost', OTHERS_LOST, /unless a later change saves them/],
    ['every app is lost', ALL_GONE, /connect the apps again or restore a backup/],
  ])('%s: the disconnect itself is saved', (_, reason, advice) => {
    const outcome = of(reason)!
    expect(outcome.message).toMatch(/^gossip is disconnected, and that is saved\. But /)
    expect(outcome.message).toMatch(advice)
    expect(outcome.repeatable).toBe(false)
  })

  it('still warns about a reworded reply', () => {
    // The wording before beta.39.
    expect(of('storage_unavailable: pairing revocation holds until the next restart only; it could not be saved, try again')?.message)
      .toMatch(/a restart may undo it/)
  })

  it.each([
    '', 'not found', 'connection-slot management requires an authenticated bridge session',
    'storage_unavailable: permissions were not saved',
    'storage_full: not enough storage left for another pairing; remove an unused pairing, persona or avatar first',
  ])('is null when nothing was changed: %j', (reason) => {
    expect(of(reason)).toBeNull()
  })
})

describe('plainReason', () => {
  it('drops the storage code and keeps every other reason as sent', () => {
    expect(plainReason('storage_unavailable: permissions were not saved')).toBe('permissions were not saved')
    expect(plainReason(' label too long ')).toBe('label too long')
  })
})
