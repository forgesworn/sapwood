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

/**
 * Whether the signer on the cable has yet to say which identities it holds: it
 * has just been connected or has restarted, or it does not answer. None on
 * screen does not mean that it has none.
 */
export function unreadOverUsb(d: {
  mode: string; masters: readonly MasterInfo[]; usbProbing: boolean; usbSilent: boolean
}): boolean {
  return d.mode === 'serial' && !d.masters.length && (d.usbProbing || d.usbSilent)
}
