// Taking what a browser has saved for Sapwood from the old address to the new one
// (address.ts), in a file with the envelope of a signer's backup.
//
// The owner carries the file. The old address shares its storage, and its place in
// messages and links, with every other page on forgesworn.github.io, so the new one
// takes nothing from it directly.
//
// The names below are what is in people's browsers, not something to tidy up. All of
// this can go once the old address has.

import {
  BROWSER_FILE, BackupError, openSealed, parseBackupEnvelope, sealJson, type KdfParams,
} from './backup.js'
import { migrateLegacyToken } from './http.js'
import { addKnownDevices, npubShort, parseKnownDevices } from './known-devices.js'
import { addOperators, operatorsIn } from './op-mgmt.js'
import { parseVaultKeys } from './vault.js'

/** What is in storage, by its key. */
export type Saved = Record<string, string>

const OPERATORS = 'heartwood.opMgmt.'
const WRITTEN_DOWN = 'heartwood.opBackup.'
const VAULT_KEYS = 'heartwood.vaultKeys.v1'
const SIGNERS = 'heartwood.knownDevices'
const USB_PAIRING = 'heartwood.bridgeSecret'
const TOKENS = 'heartwood-api-tokens'
const NAMES = 'heartwood.identityNames'
const NETWORK_MOVES = 'heartwood.pendingNetworkHandoffs.v1'
/** The relays of the last signer whose network was set up from this browser. */
const LAST_RELAYS = 'heartwood.lastRelays'
/** The key Sapwood uses as an app of the signer, and who it is connected to. */
const APP_KEY = 'heartwood_nip46_usb_client_key'
const APP_PAIRINGS = 'heartwood_nip46_usb_pairing:'
/** Taken as they are, where this browser has none. */
const SETTINGS = [
  WRITTEN_DOWN, LAST_RELAYS, 'heartwood.defaultSignerRelays', 'heartwood.profileRelays',
  'sapwood-bridge-address', 'sapwood.pairing-backup.v1:',
]
const ALL = [
  OPERATORS, VAULT_KEYS, SIGNERS, USB_PAIRING, TOKENS, NAMES, NETWORK_MOVES, APP_KEY, APP_PAIRINGS,
  ...SETTINGS,
]

/** Names that end in a dot or a colon stand for all that start with them. */
const isOne = (names: string[], key: string) =>
  names.some((name) => (/[.:]$/.test(name) ? key.startsWith(name) : key === name))

const isKey = (value: string | undefined): value is string => /^[0-9a-f]{64}$/.test(value ?? '')

/** The entries of a stored JSON object that pass `fits`. */
function entries<T>(raw: string | undefined, fits: (value: unknown) => value is T): Record<string, T> {
  let parsed: unknown = null
  try { parsed = JSON.parse(raw ?? 'null') } catch { /* nothing usable */ }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, T] => fits(e[1])))
}

const texts = (raw: string | undefined) => entries(raw, (value): value is string => typeof value === 'string')
const things = (raw: string | undefined) => entries(raw, (value): value is object => !!value && typeof value === 'object')
const vaultKeys = (raw: string | undefined) => parseVaultKeys(raw ?? null)
const operators = (saved: Saved) => operatorsIn((key) => saved[key] ?? null)
const signers = (saved: Saved) => parseKnownDevices(saved[SIGNERS] ?? null)

/** Everything Sapwood has saved at this address. */
export function savedHere(): Saved {
  try {
    migrateLegacyToken()
    return Object.fromEntries(Object.keys(localStorage)
      .filter((key) => isOne(ALL, key))
      .map((key) => [key, localStorage.getItem(key) ?? '']))
  } catch {
    return {} // This browser keeps nothing for the page.
  }
}

/** "1 operator key, 2 signers and your settings", or nothing if there is nothing. */
export function describeSaved(saved: Saved): string {
  const count = (n: number, one: string) => (n ? [`${n} ${one}${n === 1 ? '' : 's'}`] : [])
  const parts = [
    ...count(operators(saved).length, 'operator key'),
    ...count(Object.keys(vaultKeys(saved[VAULT_KEYS])).length, 'vault key'),
    ...count(signers(saved).length, 'signer'),
  ]
  const rest = [USB_PAIRING, TOKENS, NAMES, NETWORK_MOVES, APP_KEY, ...SETTINGS]
  if (Object.keys(saved).some((key) => isOne(rest, key))) parts.push('your settings')
  return parts.join(', ').replace(/, ([^,]*)$/, ' and $1')
}

export function sealSaved(saved: Saved, passphrase: string, params?: KdfParams): string {
  return JSON.stringify(sealJson({ kind: BROWSER_FILE, version: 1, saved }, passphrase, params), null, 2)
}

/** What is in a file that `sealSaved` made. The errors are fit to show. */
export function openSaved(text: string, passphrase: string): Saved {
  const bytes = openSealed(parseBackupEnvelope(text), passphrase)
  let file: Record<string, unknown> = {}
  try { file = Object(JSON.parse(new TextDecoder().decode(bytes))) as Record<string, unknown> } catch { /* not one */ }
  if (Array.isArray(file.masters)) {
    throw new BackupError('That file is a signer’s backup. Connect the signer, then restore it on the Device page under Backup and restore.')
  }
  if (file.kind !== BROWSER_FILE || file.version !== 1) {
    throw new BackupError('This copy of Sapwood cannot read that file.')
  }
  const saved = texts(JSON.stringify(file.saved))
  return Object.fromEntries(Object.entries(saved).filter(([key]) => isOne(ALL, key)))
}

export interface Differences {
  usbPairing: boolean
  /** The signers, with a name to show. */
  vaultKeys: { signer: string; name: string }[]
}

/** What the file and this browser both have, but not the same, of the things that a
 *  signer accepts only one of. */
export function differences(saved: Saved): Differences {
  const here = savedHere()
  const ours = vaultKeys(here[VAULT_KEYS])
  const known = [...signers(here), ...signers(saved)]
  return {
    usbPairing: isKey(here[USB_PAIRING]) && isKey(saved[USB_PAIRING]) && here[USB_PAIRING] !== saved[USB_PAIRING],
    vaultKeys: Object.entries(vaultKeys(saved[VAULT_KEYS]))
      .filter(([signer, key]) => ours[signer] && ours[signer] !== key)
      .map(([signer]) => ({
        signer,
        name: known.find((d) => d.pubHex.toLowerCase() === signer)?.label ?? npubShort(signer),
      })),
  }
}

/** Whether the current operator key in these records has probably reached a signer.
 *  Sapwood makes one as soon as it wants one, so many never do. */
function operatorInUse(saved: Saved, itsSigners: unknown[]): boolean {
  const current = operators(saved)[0]
  return !!current
    && (itsSigners.length > 0 || LAST_RELAYS in saved || WRITTEN_DOWN + current.pubHex in saved)
}

/**
 * Add what is in the file to this browser. What is here stays, except for the USB
 * pairing, or the vault keys of these signers, if the owner says the signer refused
 * it: replacing one that works would lose it.
 */
export function addSaved(saved: Saved, instead: { usbPairing: boolean; vaultKeys: string[] }): void {
  const here = savedHere()
  const join = (key: string, read: (raw: string | undefined) => Record<string, unknown>, takeFromFile: string[] = []) => {
    const theirs = read(saved[key])
    const all = { ...theirs, ...read(here[key]) }
    for (const name of takeFromFile) if (name in theirs) all[name] = theirs[name]
    if (Object.keys(all).length) localStorage.setItem(key, JSON.stringify(all))
  }
  join(VAULT_KEYS, vaultKeys, instead.vaultKeys)
  join(TOKENS, texts)
  join(NAMES, texts)
  join(NETWORK_MOVES, things)

  // The current operator key is the one that a new signer is given.
  const theirSigners = signers(saved)
  const ownSigners = signers(here)
    .filter((own) => !theirSigners.some((d) => d.pubHex.toLowerCase() === own.pubHex.toLowerCase()))
  addOperators(operators(saved), operatorInUse(saved, theirSigners) && !operatorInUse(here, ownSigners))
  addKnownDevices(theirSigners)

  if (isKey(saved[USB_PAIRING]) && (instead.usbPairing || !isKey(here[USB_PAIRING]))) {
    localStorage.setItem(USB_PAIRING, saved[USB_PAIRING])
  }

  // Connections made with another app key are no use without it.
  const asTheyAre = isKey(here[APP_KEY]) ? SETTINGS : [...SETTINGS, APP_KEY, APP_PAIRINGS]
  for (const [key, value] of Object.entries(saved)) {
    if (isOne(asTheyAre, key) && !(key in here)) localStorage.setItem(key, value)
  }
}

/** Remove what Sapwood has saved at this address, if the file has all of it as it is
 *  now. Anything else at this address belongs to another page. */
export function removeSavedHere(file: Saved): void {
  const here = savedHere()
  if (Object.entries(here).some(([key, value]) => file[key] !== value)) {
    throw new BackupError('What is saved here has changed since that file was made, so nothing was removed. Save a new file, open it at the new address, then use it here.')
  }
  for (const key of Object.keys(here)) localStorage.removeItem(key)
}
