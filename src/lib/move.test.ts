import { beforeEach, describe, expect, it, vi } from 'vitest'
import { encryptBackup, parseBackupEnvelope, decryptBackup, type BackupPayload } from './backup.js'
import { listKnownDevices, rememberDevice, setDeviceLabel } from './known-devices.js'
import {
  addSaved, describeSaved, differences, openSaved, removeSavedHere, savedHere, sealSaved, type Saved,
} from './move.js'
import { getOperatorCandidates, getOrCreateOperator, importOperator, markOperatorBackedUp, regenerateOperator } from './op-mgmt.js'
import { loadVaultKey, storeVaultKey } from './vault.js'
import { recordLastRelays } from './wizard.js'

const LIGHT = { m_cost: 1_024, t_cost: 1, p_cost: 1 }
const PASS = 'a long passphrase'
const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(64)) as [string, string, string, string]
const KEEP = { usbPairing: false, vaultKeys: [] }
const PAIRING = 'heartwood.bridgeSecret'

/** What `fill` leaves behind in a browser of its own. */
function browser(fill: () => void): Saved {
  localStorage.clear()
  fill()
  const saved = savedHere()
  localStorage.clear()
  return saved
}

/** The records read as what they say, whatever order it is in. */
const read = (saved: Saved) => Object.entries(saved).map(([key, value]) => {
  try { return [key, JSON.parse(value)] } catch { return [key, value] }
}).sort()

/** A browser with one vault key and nothing else. */
const browserWith = (signer: string, key: string): Saved => ({ 'heartwood.vaultKeys.v1': JSON.stringify({ [signer]: key }) })

beforeEach(() => localStorage.clear())

describe('the file', () => {
  it('takes everything to a browser that has nothing', () => {
    let everything: Saved = {}
    const old = browser(() => {
      markOperatorBackedUp(getOrCreateOperator().pubHex)
      regenerateOperator()
      rememberDevice(A, ['wss://relay.example'], 'Kitchen')
      storeVaultKey(A, B)
      recordLastRelays(['wss://relay.example'])
      for (const [key, value] of Object.entries({
        [PAIRING]: C,
        'heartwood-api-tokens': JSON.stringify({ 'http://bridge.lan:3100': 'token' }),
        'heartwood.identityNames': JSON.stringify({ [A]: 'Alice' }),
        'heartwood.profileRelays': JSON.stringify([{ url: 'wss://p.example', write: true }]),
        'heartwood.defaultSignerRelays': JSON.stringify(['wss://d.example']),
        'sapwood-bridge-address': 'http://bridge.lan:3100',
        'sapwood.pairing-backup.v1:x': '{}',
        heartwood_nip46_usb_client_key: D,
        [`heartwood_nip46_usb_pairing:${A}`]: '{"slotIndex":1}',
      })) localStorage.setItem(key, value)
      everything = { ...localStorage }
    })
    expect(old).toEqual(everything)

    const file = sealSaved(old, PASS, LIGHT)
    for (const secret of [B, C, D, 'token', 'Kitchen', 'relay.example']) expect(file).not.toContain(secret)
    addSaved(openSaved(file, PASS), KEEP)
    expect(read({ ...localStorage })).toEqual(read(old))
  })

  it('says what it holds', () => {
    expect(describeSaved({})).toBe('')
    expect(describeSaved(browser(() => { getOrCreateOperator() }))).toBe('1 operator key')
    expect(describeSaved(browser(() => { localStorage.setItem(PAIRING, C) }))).toBe('your settings')
    expect(describeSaved(browser(() => {
      getOrCreateOperator()
      regenerateOperator()
      storeVaultKey(A, B)
      rememberDevice(A, ['wss://relay.example'])
      rememberDevice(B, ['wss://relay.example'])
      localStorage.setItem(PAIRING, C)
    }))).toBe('2 operator keys, 1 vault key, 2 signers and your settings')
  })

  it('is empty where the browser stores nothing for the page', () => {
    const blocked = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    try { expect(describeSaved(savedHere())).toBe('') } finally { blocked.mockRestore() }
  })

  it('leaves out what belongs to another page at the same address', () => {
    localStorage.setItem('other-app.seed', 'not ours')
    localStorage.setItem('heartwood.somethingElse', 'not ours')
    getOrCreateOperator()
    const file = openSaved(sealSaved(savedHere(), PASS, LIGHT), PASS)
    expect(JSON.stringify(file)).not.toContain('not ours')

    // Nor does a made-up file write under another page's name.
    expect(openSaved(sealSaved({ 'other-app.seed': 'x' }, PASS, LIGHT), PASS)).toEqual({})
  })

  it('takes an old bridge token only to the bridge it was for', () => {
    localStorage.setItem('heartwood-api-token', 'legacy')
    localStorage.setItem('sapwood-bridge-address', 'http://old.lan:3100')
    const file = openSaved(sealSaved(savedHere(), PASS, LIGHT), PASS)
    localStorage.clear()
    localStorage.setItem('sapwood-bridge-address', 'http://new.lan:3100')
    addSaved(file, KEEP)
    expect(JSON.parse(localStorage.getItem('heartwood-api-tokens')!)).toEqual({ 'http://old.lan:3100': 'legacy' })
    expect(localStorage.getItem('sapwood-bridge-address')).toBe('http://new.lan:3100')
  })

  it('needs its passphrase, and is not mistaken for a signer’s backup', () => {
    const file = sealSaved({}, PASS, LIGHT)
    expect(() => openSaved(file, 'another')).toThrow(/Wrong passphrase/)
    expect(() => openSaved('{}', PASS)).toThrow()
    expect(() => decryptBackup(parseBackupEnvelope(file), PASS)).toThrow(/browser’s keys and settings.*#\/move/)

    const payload = { version: 1, created_at: 1, device_id: 'x', masters: [] } as unknown as BackupPayload
    expect(() => openSaved(JSON.stringify(encryptBackup(payload, PASS, LIGHT)), PASS)).toThrow(/signer’s backup/)
  })
})

describe('adding it to a browser that has its own', () => {
  it('loses nothing that is there', () => {
    const file = browser(() => {
      rememberDevice(A, ['wss://old.example'], 'Kitchen')
      rememberDevice(B, ['wss://old.example'], 'Office')
      storeVaultKey(A, B)
      localStorage.setItem('heartwood.identityNames', JSON.stringify({ [A]: 'Old name', [C]: 'Carol' }))
      localStorage.setItem('heartwood.profileRelays', '["old"]')
      localStorage.setItem('heartwood-api-tokens', JSON.stringify({ 'http://a.lan': 'old', 'http://b.lan': 'b' }))
    })
    rememberDevice(A, ['wss://new.example'], 'Hall')
    storeVaultKey(B, C)
    localStorage.setItem('heartwood.identityNames', JSON.stringify({ [A]: 'New name' }))
    localStorage.setItem('heartwood.profileRelays', '["new"]')
    localStorage.setItem('heartwood-api-tokens', JSON.stringify({ 'http://a.lan': 'new' }))
    addSaved(file, KEEP)

    const signers = Object.fromEntries(listKnownDevices().map((d) => [d.pubHex, [d.label, ...d.relays]]))
    expect(signers).toEqual({ [A]: ['Hall', 'wss://new.example', 'wss://old.example'], [B]: ['Office', 'wss://old.example'] })
    expect([loadVaultKey(A), loadVaultKey(B)]).toEqual([B, C])
    expect(JSON.parse(localStorage.getItem('heartwood.identityNames')!)).toEqual({ [A]: 'New name', [C]: 'Carol' })
    expect(localStorage.getItem('heartwood.profileRelays')).toBe('["new"]')
    expect(JSON.parse(localStorage.getItem('heartwood-api-tokens')!)).toEqual({ 'http://a.lan': 'new', 'http://b.lan': 'b' })
  })

  it('keeps a vault key here, however its signer was written down', () => {
    localStorage.setItem('heartwood.vaultKeys.v1', JSON.stringify({ [A.toUpperCase()]: B }))
    addSaved(browserWith(B, C), KEEP)
    expect([loadVaultKey(A), loadVaultKey(B)]).toEqual([B, C])
  })

  it('takes a name from the file for a signer nobody named here', () => {
    const file = browser(() => { rememberDevice(A, ['wss://r.example'], 'Kitchen') })
    rememberDevice(A, ['wss://r.example'])
    addSaved(file, KEEP)
    expect(listKnownDevices()[0]!.label).toBe('Kitchen')
  })

  it('takes Sapwood’s app key and its connections together, or neither', () => {
    const pairing = `heartwood_nip46_usb_pairing:${A}`
    const file = { heartwood_nip46_usb_client_key: B, [pairing]: '{"slotIndex":1}' }
    localStorage.setItem('heartwood_nip46_usb_client_key', C)
    addSaved(file, KEEP)
    expect(localStorage.getItem('heartwood_nip46_usb_client_key')).toBe(C)
    expect(localStorage.getItem(pairing)).toBeNull()

    localStorage.clear()
    addSaved(file, KEEP)
    expect(localStorage.getItem('heartwood_nip46_usb_client_key')).toBe(B)
    expect(localStorage.getItem(pairing)).toBe('{"slotIndex":1}')
  })
})

describe('the current operator key', () => {
  const [OURS, THEIRS] = ['1', '2'].map((c) => c.repeat(64)) as [string, string]
  const current = () => getOrCreateOperator().skHex
  const used = browser(() => { importOperator(THEIRS); rememberDevice(A, ['wss://r.example']) })
  const unused = browser(() => { importOperator(THEIRS) })

  it.each<[string, () => void]>([
    ['one that no signer was given', () => {}],
    ['one that was only tried on a signer in the file', () => { rememberDevice(A, ['wss://r.example']) }],
  ])('comes from the file, over %s', (_, here) => {
    importOperator(OURS)
    here()
    addSaved(used, KEEP)
    expect(current()).toBe(THEIRS)
    expect(getOperatorCandidates().map((o) => o.skHex)).toEqual([THEIRS, OURS])
  })

  it.each<[string, () => void]>([
    ['has a signer that the file does not', () => { rememberDevice(B, ['wss://r.example']) }],
    ['set up a signer’s network', () => { recordLastRelays(['wss://r.example']) }],
    ['was told that its phrase is written down', () => { markOperatorBackedUp(getOrCreateOperator().pubHex) }],
  ])('stays, where the browser %s', (_, here) => {
    importOperator(OURS)
    here()
    addSaved(used, KEEP)
    expect(current()).toBe(OURS)
    expect(getOperatorCandidates().map((o) => o.skHex)).toEqual([OURS, THEIRS])
  })

  it('stays, where the file’s was never used either', () => {
    importOperator(OURS)
    addSaved(unused, KEEP)
    expect(current()).toBe(OURS)
  })

  it('comes from the file where there is none', () => {
    addSaved(unused, KEEP)
    expect(current()).toBe(THEIRS)
  })
})

describe('what a signer accepts only one of', () => {
  const file = browser(() => {
    localStorage.setItem(PAIRING, C)
    storeVaultKey(A, C)
    storeVaultKey(B, C)
    rememberDevice(A, ['wss://r.example'], 'Kitchen')
  })

  it('is no choice while they agree, or only one has it', () => {
    expect(differences(file)).toEqual({ usbPairing: false, vaultKeys: [] })
    addSaved(file, KEEP)
    expect(differences(file)).toEqual({ usbPairing: false, vaultKeys: [] })
    expect(differences({})).toEqual({ usbPairing: false, vaultKeys: [] })
  })

  it('stays as it is here, unless the owner says the signer refused it', () => {
    localStorage.setItem(PAIRING, D)
    storeVaultKey(A, D)
    storeVaultKey(B, D)
    setDeviceLabel(B, 'Office')
    expect(differences(file)).toEqual({
      usbPairing: true,
      vaultKeys: [{ signer: A, name: 'Kitchen' }, { signer: B, name: 'Office' }],
    })
    addSaved(file, KEEP)
    expect([localStorage.getItem(PAIRING), loadVaultKey(A), loadVaultKey(B)]).toEqual([D, D, D])

    addSaved(file, { usbPairing: true, vaultKeys: [B] })
    expect([localStorage.getItem(PAIRING), loadVaultKey(A), loadVaultKey(B)]).toEqual([C, D, C])
  })
})

describe('removing it from the old address', () => {
  it('takes only what the file holds, and leaves other pages alone', () => {
    getOrCreateOperator()
    storeVaultKey(A, B)
    localStorage.setItem('other-app.seed', 'not ours')
    removeSavedHere(openSaved(sealSaved(savedHere(), PASS, LIGHT), PASS))
    expect({ ...localStorage }).toEqual({ 'other-app.seed': 'not ours' })
  })

  it.each<[string, () => void]>([
    ['a vault key was replaced', () => { storeVaultKey(A, C) }],
    ['a setting was added', () => { localStorage.setItem(PAIRING, C) }],
  ])('refuses if %s since', (_, change) => {
    getOrCreateOperator()
    storeVaultKey(A, B)
    const file = savedHere()
    change()
    const before = { ...localStorage }
    expect(() => removeSavedHere(file)).toThrow(/has changed since that file was made, so nothing was removed/)
    expect({ ...localStorage }).toEqual(before)
  })
})
