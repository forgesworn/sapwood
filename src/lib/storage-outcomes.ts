// What a signer's storage reply means for the owner.
//
// A change that only takes access away (a disconnect, narrower permissions,
// withdrawn consent) is never undone when the signer cannot save it: it holds
// in memory, and the reply says what a restart would find. The replies come
// from `RevocationSave::describe` in heartwood-esp32 firmware/src/policy.rs.
// They are matched on the few words that carry the meaning, so a reworded
// reply still warns the owner.

export interface StorageOutcome {
  /** Asking the signer again may save the change. */
  repeatable: boolean
  /** What changed, what a restart means for it, and what to do. */
  message: string
}

/** Read the reply to `change` ("gossip is disconnected"). Null when the reply
 *  is not one of these: the signer refused, and nothing changed. */
export function storageOutcome(reason: string, change: string): StorageOutcome | null {
  const says = (words: string) => reason.includes(words)
  if (says('holds until the next restart')) {
    const held = `${change} for now, but the signer could not save that, so a restart may undo it.`
    if (says('free some room')) {
      return { repeatable: true, message: `${held} It has no room left: remove an app, persona or picture you do not need.` }
    }
    if (says('cannot be read or written again')) {
      return { repeatable: false, message: `${held} It can save nothing more for this identity until it restarts. Restart it, then check the app list.` }
    }
    if (says('either as it was or gone')) {
      return { repeatable: false, message: `${held} This identity's app list may also be empty after that. Restart the signer before changing anything else, then check the list.` }
    }
    return { repeatable: true, message: `${held} Check the app list after the next restart.` }
  }
  if (says('is saved, but')) {
    const saved = `${change}, and that is saved.`
    if (says('every pairing of this identity is gone')) {
      return { repeatable: false, message: `${saved} But a restart loses every app of this identity. Restart the signer before changing anything else, then connect the apps again or restore a backup.` }
    }
    return { repeatable: false, message: `${saved} But the signer could not save this identity's other apps again, and a restart loses them unless a later change saves them.` }
  }
  return null
}

/** A refusal without the code the signer puts in front of storage faults. */
export function plainReason(reason: string): string {
  return reason.trim().replace(/^storage_[a-z]+: /, '')
}
