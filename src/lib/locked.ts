import type { MasterInfo } from './types.js'

type Lockable = { mode: string; masters: readonly MasterInfo[] }

/**
 * Whether the signer on the cable is locked. Until it is unlocked it lists its
 * identities, and refuses almost everything else without saying why.
 */
export function signerLocked(d: Lockable): boolean {
  return d.mode === 'serial' && d.masters.some((m) => m.locked === true)
}

/**
 * The same for the signer behind heartwoodd, which Sapwood cannot unlock.
 *
 * The identities of a Pi can each have a lock of their own, and over WiFi a
 * locked signer does not answer at all, so neither counts here.
 */
export function bridgeSignerLocked(d: Lockable): boolean {
  return d.mode === 'http' && d.masters.some((m) => m.locked === true && !m.instanceName)
}

/** Whether the signer is locked, over the cable or a bridge. */
export function isLocked(d: Lockable): boolean {
  return signerLocked(d) || bridgeSignerLocked(d)
}

/**
 * Whether the signer on the cable has yet to say which identities it holds: it
 * has just been connected or has restarted, or it does not answer. None on
 * screen does not mean that it has none.
 */
export function unreadOverUsb(d: Lockable & { usbProbing: boolean; usbSilent: boolean }): boolean {
  return d.mode === 'serial' && !d.masters.length && (d.usbProbing || d.usbSilent)
}
