import { findStoredOperatorByPubHex, getOrCreateOperator, type Operator } from './op-mgmt.js'

type Signer = {
  mode: string
  operatorPub: string
  relayStatus: object | null
  usbNetworkSupport: 'unknown' | 'supported' | 'unsupported'
  usbNetworkState: { op_mgmt?: string } | null
}

/**
 * The key this browser manages the connected signer with. A browser can hold several:
 * a signer trusts the one it was set up with, and that need not be the current one,
 * which only a new signer is given.
 *
 * Null when the signer trusts a key that is not here or has yet to say which, and for
 * a bridge, which uses none. A signer that cannot say is taken to trust the current one.
 */
export function operatorFor(d: Signer): Operator | null {
  if (d.mode === 'relay') {
    return d.relayStatus && d.operatorPub ? findStoredOperatorByPubHex(d.operatorPub) : getOrCreateOperator()
  }
  if (d.mode !== 'serial') return null
  if (d.usbNetworkSupport === 'unsupported') return getOrCreateOperator()
  return findStoredOperatorByPubHex(d.usbNetworkState?.op_mgmt ?? '')
}
