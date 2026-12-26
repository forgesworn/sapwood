import type { MasterInfo } from './types.js'

/**
 * Whether the signer on the cable is locked. Until it is unlocked it lists its
 * identities, and refuses almost everything else without saying why.
 *
 * Over a bridge each identity can have a lock of its own, and over WiFi a
 * locked signer does not answer at all, so neither counts here.
 */
export function signerLocked(d: { mode: string; masters: readonly MasterInfo[] }): boolean {
  return d.mode === 'serial' && d.masters.some((m) => m.locked === true)
}
