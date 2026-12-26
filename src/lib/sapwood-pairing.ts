// Sapwood's own NIP-46 pairing with a signer, for what it does only for a paired
// app: derive, rename and remove personas, and decrypt with an identity's key.
//
// Registry personas are created/removed/renamed through the signer's NIP-46
// extensions, carried over the same ENCRYPTED_REQUEST path the bridge pumps.
// Sapwood pairs once per master as a normal client slot: create (bridge
// auth), install the manager ceiling (button-confirmed on the device), then
// NIP-46 connect with the slot secret. The pairing record lives in
// localStorage next to the client key; a signer that has forgotten the slot
// (factory reset, revoke) surfaces as a NACK and the pairing self-repairs.
import { managerClientPolicy, MANAGER_METHODS, MANAGER_SLOT_LABEL } from './client-policy.js'
import {
  clientPubkeyHex as nip46UsbClientPubkeyHex, connectWithSecret as nip46UsbConnect,
  derivePersona as nip46UsbDerivePersona, removePersona as nip46UsbRemovePersona,
  renamePersona as nip46UsbRenamePersona, decryptAsIdentity as nip46UsbDecrypt, isUnpairedError, type DerivedPersona,
} from './nip46-usb.js'
import { nip19 } from 'nostr-tools'
import { DEFAULT_MAX_CLIENT_SLOTS, slotsFullText } from './slot-pages.js'
import { SlotCreateError } from './slot-create-error.js'
import { device } from './device-state.svelte.js'
import { ensureBridgeAuth } from './usb-pairing.js'
import { refreshMasters, refreshSlots } from './device.svelte.js'
import {
  serialFetchSlots, serialCreateClient, serialRevokeClient, serialUpdateClient,
} from './app-management.svelte.js'

const NIP46_PAIRING_STORAGE = 'heartwood_nip46_usb_pairing'

function pairingKey(masterHex: string): string {
  return `${NIP46_PAIRING_STORAGE}:${masterHex}`
}

/** Hex pubkey of the selected master (persona rows share the owner's slot,
 *  so persona management always addresses the owning master). */
function selectedMasterHex(): string {
  const master = device.masters.find((m) => m.slot === device.selectedSlot && !m.persona)
  if (!master) throw new Error('No identity selected')
  const decoded = nip19.decode(master.npub)
  if (decoded.type !== 'npub') throw new Error('Unexpected identity encoding')
  return decoded.data
}

/** Mint the manager slot, reclaiming Sapwood's own abandoned pairings when the
 *  identity's connection slots (16, or the board's own `max_client_slots`) are full.
 *
 *  A manager slot bound to a client key this browser no longer holds (storage
 *  cleared, another machine, another profile) can never be used from here
 *  again: the slot secret is shown once at creation and redacted in every
 *  listing thereafter. Left alone they accumulate, and once the table fills,
 *  every persona action fails at the pairing step — including removing a
 *  persona to make room, which is the one action that should still work. */
async function createManagerSlot(client: string, masterSlot: number): Promise<{ secret: string; slot_index: number }> {
  try {
    return await serialCreateClient(MANAGER_SLOT_LABEL, masterSlot)
  } catch (error) {
    if (!(error instanceof SlotCreateError) || !error.full) throw error
    // Confirm the table really is full before revoking anything: a bare NACK
    // is ambiguous on older firmware, and a sweep is not the answer to some
    // other refusal.
    const slots = await serialFetchSlots(masterSlot)
    // The signer's own `slots full` is final. A bare NACK is ambiguous, so the
    // count settles it against the board's cap (16 unless it says otherwise).
    const cap = device.maxClientSlots ?? DEFAULT_MAX_CLIENT_SLOTS
    if (!/\bslots full\b/i.test(error.reason) && slots.length < cap) throw error
    const stale = slots.filter(
      (slot) => slot.label === MANAGER_SLOT_LABEL && slot.current_pubkey !== client,
    )
    if (stale.length === 0) {
      throw new Error(
        `This identity has no free connection slot (${slotsFullText(device.maxClientSlots)}), and Sapwood needs one to manage personas. Revoke an app under Apps and try again.`,
      )
    }
    for (const slot of stale) {
      try { await serialRevokeClient(slot.slot_index, masterSlot) } catch { /* best effort */ }
    }
    return await serialCreateClient(MANAGER_SLOT_LABEL, masterSlot)
  }
}

/** Ensure the Sapwood manager pairing exists for the selected master; returns
 *  the master's hex pubkey. One button press on the device the first time. */
export async function ensureSapwoodPairing(): Promise<string> {
  const masterHex = selectedMasterHex()
  const master = device.selectedSlot
  // The encrypted request path (0x10) needs the per-boot bridge session even
  // when the pairing itself already exists — without this, the first persona
  // action after reopening Sapwood (or rebooting the signer) is refused.
  await ensureBridgeAuth()
  const client = nip46UsbClientPubkeyHex()
  const stored = localStorage.getItem(pairingKey(masterHex))
  if (stored) {
    try {
      const record = JSON.parse(stored) as { client?: string }
      if (record.client === client) return masterHex
    } catch { /* fall through to adoption, then a fresh pairing */ }
  }
  // A lost localStorage record does not un-pair the device: the signer still
  // holds a slot bound to this browser's client key, and the binding is by
  // pubkey, not by the (once-only) secret. Adopt it rather than minting a
  // second slot — an identity holds a limited number, and a full table is exactly
  // what turns "remove this persona" into a create failure.
  const existing = (await serialFetchSlots(master)).find(
    (slot) => slot.current_pubkey === client,
  )
  if (existing) {
    if (!MANAGER_METHODS.every((method) => existing.allowed_methods.includes(method))) {
      await serialUpdateClient(existing.slot_index, managerClientPolicy(), existing.label, master)
    }
    localStorage.setItem(
      pairingKey(masterHex),
      JSON.stringify({ slotIndex: existing.slot_index, client }),
    )
    return masterHex
  }
  const created = await createManagerSlot(client, master)
  try {
    const saved = await serialUpdateClient(created.slot_index, managerClientPolicy(), MANAGER_SLOT_LABEL, master)
    if (!saved) throw new Error('The signer could not save the permissions of Sapwood’s own connection, so it was not kept.')
    await nip46UsbConnect(masterHex, created.secret)
  } catch (error) {
    // Leave no half pairing behind: a slot without its ceiling (or without a
    // bound client) is dead weight the operator would have to clean up.
    try { await serialRevokeClient(created.slot_index, master) } catch { /* best effort */ }
    throw error
  }
  localStorage.setItem(
    pairingKey(masterHex),
    JSON.stringify({ slotIndex: created.slot_index, client }),
  )
  return masterHex
}

/** Run a persona-management call under the manager pairing, rebuilding the
 *  pairing once if the signer no longer honours it.
 *
 *  The localStorage record is a cache of what the DEVICE holds, and the device
 *  can drop its side without telling us: a revoked slot, a factory reset, a
 *  restored backup, or another browser reclaiming the slot out of a full table.
 *  All of those surface as one NACK, and without this the operator is stuck
 *  with "Sapwood is not paired" and no way back short of clearing site data. */
async function withSapwoodPairing<T>(run: (masterHex: string) => Promise<T>): Promise<T> {
  const masterHex = await ensureSapwoodPairing()
  try {
    return await run(masterHex)
  } catch (error) {
    if (!isUnpairedError(error)) throw error
    localStorage.removeItem(pairingKey(masterHex))
    await ensureSapwoodPairing()
    return run(masterHex)
  }
}

/** Decode a persona npub to hex, rejecting anything that is not an npub. */
function personaHex(personaNpub: string): string {
  const decoded = nip19.decode(personaNpub)
  if (decoded.type !== 'npub') throw new Error('Unexpected persona encoding')
  return decoded.data
}

/** Create a registry persona on the signer (derive-by-name, reserved
 *  `nostr:persona:` namespace, C2). Refreshes the identity list so the new
 *  persona row appears with its own bunker addressability. */
export async function serialDerivePersona(name: string, index = 0): Promise<DerivedPersona> {
  const persona = await withSapwoodPairing((masterHex) =>
    nip46UsbDerivePersona(masterHex, name, index),
  )
  await refreshMasters()
  return persona
}

/** Remove a registry persona. Registry-only: the derivation tree is
 *  untouched, so re-deriving the same name reproduces the identity. */
export async function serialRemovePersona(personaNpub: string): Promise<void> {
  const hex = personaHex(personaNpub)
  await withSapwoodPairing((masterHex) => nip46UsbRemovePersona(masterHex, hex))
  await refreshMasters()
}

/** Rename a registry persona's display label (empty clears it). */
export async function serialRenamePersona(personaNpub: string, name: string): Promise<void> {
  const hex = personaHex(personaNpub)
  await withSapwoodPairing((masterHex) => nip46UsbRenamePersona(masterHex, hex, name))
  await refreshMasters()
}

/** Widen a pre-recovery manager pairing to the current ceiling in place.
 *  Pairings created before the recovery wizard lack nip44_decrypt; the update
 *  is one button-confirmed CONNSLOT_UPDATE rather than a re-pair. A missing
 *  slot is left to the NACK self-repair path in the request itself. */
async function ensureManagerCeiling(masterHex: string): Promise<void> {
  const stored = localStorage.getItem(pairingKey(masterHex))
  if (!stored) return
  let slotIndex: number | undefined
  try { slotIndex = (JSON.parse(stored) as { slotIndex?: number }).slotIndex } catch { return }
  if (typeof slotIndex !== 'number') return
  const master = device.selectedSlot
  await refreshSlots()
  if (device.selectedSlot !== master) return // the list is another identity's
  const slot = device.slots.find((s) => s.slot_index === slotIndex)
  if (!slot) return
  if (MANAGER_METHODS.every((method) => slot.allowed_methods.includes(method))) return
  await serialUpdateClient(slotIndex, managerClientPolicy())
}

/** Decrypt a NIP-44 ciphertext on the signer as `targetHex`, an identity it
 *  serves, with `peerHex` as the conversation partner. The recovery wizard
 *  uses this on the enrolment manifest (target = peer = the natural-person
 *  key); the plaintext crosses the cable, the key never does. */
export async function serialDeviceDecrypt(
  targetHex: string,
  peerHex: string,
  ciphertext: string,
): Promise<string> {
  return withSapwoodPairing(async (masterHex) => {
    await ensureManagerCeiling(masterHex)
    return nip46UsbDecrypt(targetHex, peerHex, ciphertext)
  })
}
