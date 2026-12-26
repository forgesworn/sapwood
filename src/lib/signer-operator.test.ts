import { beforeEach, describe, expect, it } from 'vitest'
import { importOperator } from './op-mgmt.js'
import { operatorFor } from './signer-operator.js'

const signer = {
  mode: 'none', operatorPub: '', relayStatus: null, usbNetworkSupport: 'unknown' as const, usbNetworkState: null,
}

describe('operatorFor', () => {
  let [older, main] = ['', '']
  beforeEach(() => {
    localStorage.clear()
    older = importOperator('1'.repeat(64)).pubHex
    main = importOperator('2'.repeat(64)).pubHex
  })

  it.each<[string, object, () => string | undefined]>([
    ['the one that a signer on WiFi answered', { mode: 'relay', relayStatus: {}, operatorPub: 'older' }, () => older],
    ['the main one, before it has answered', { mode: 'relay', operatorPub: 'older' }, () => main],
    ['the one that a signer on USB names', { mode: 'serial', usbNetworkSupport: 'supported', usbNetworkState: { op_mgmt: 'older' } }, () => older],
    ['the main one, for firmware that cannot say', { mode: 'serial', usbNetworkSupport: 'unsupported' }, () => main],
    ['none, while the signer on USB has yet to say', { mode: 'serial' }, () => undefined],
    ['none, for a signer without an operator', { mode: 'serial', usbNetworkSupport: 'supported', usbNetworkState: {} }, () => undefined],
    ['none, for a signer that trusts another browser\'s', { mode: 'relay', relayStatus: {}, operatorPub: 'f'.repeat(64) }, () => undefined],
    ['none, for a bridge', { mode: 'http' }, () => undefined],
  ])('is %s', (_, connection, expected) => {
    const named = JSON.parse(JSON.stringify(connection).replaceAll('"older"', JSON.stringify(older)))
    expect(operatorFor({ ...signer, ...named })?.pubHex).toBe(expected())
  })
})
