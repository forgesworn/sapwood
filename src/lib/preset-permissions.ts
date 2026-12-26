// Give an app that is already paired the permissions its preset has gained since,
// after the owner has reviewed them. What to add is worked out in
// client-permission-upgrade.ts; this sends it, and checks what the signer kept.
import { holdPrompt, holdRefusal, updateCard } from './button-prompt.js'
import { parseClientApprovals } from './client-consent.js'
import { transport as serialTransport } from './serial.js'
import { FrameType, buildConnSlotUpdate } from './frame.js'
import type { ConnectSlot } from './types.js'
import { LIST_CLIENTS_PAGED_CAPABILITY, relayPage, walkSlotPages } from './slot-pages.js'
import {
  permissionChanges, permissionSlotUnchanged, upgradeBlockedReason, type PresetPermissionReview,
} from './client-permission-upgrade.js'
import { device, notePairingBackupStale } from './device-state.svelte.js'
import { ensureBridgeAuth, whileAwaitingHold, HOLD_TIMEOUT_MS } from './usb-pairing.js'
import {
  relayTransport, MGMT_WRITE_TIMEOUT_MS, RELAY_STATUS_TIMEOUT_MS, failRelayList, relayLimitForWalk, relayMgmtTarget,
  relayCapabilities, serialListSlots,
} from './device.svelte.js'

let mgmtPresetWriteInFlight = false

export async function mgmtApplyPresetPermissions(review: PresetPermissionReview): Promise<void> {
  const preset = review.preset
  const what = `${preset.label} permission update`
  if (mgmtPresetWriteInFlight) throw new Error(`${what} already in flight`)
  mgmtPresetWriteInFlight = true
  try {
    if (!device.connected || device.mode !== review.mode || device.selectedSlot !== review.masterSlot || device.connectionGeneration !== review.connectionGeneration) {
      throw new Error('Connection context changed since review was opened')
    }
    permissionChanges(review.slot, preset) // Reject malformed review arrays before snapshot normalisation.
    const source = review.slot
    const snapshot: ConnectSlot = {
      slot_index: source.slot_index,
      label: source.label,
      secret: '',
      current_pubkey: source.current_pubkey,
      authorized_pubkeys: Array.isArray(source.authorized_pubkeys) ? [...source.authorized_pubkeys] : [],
      allowed_methods: Array.isArray(source.allowed_methods) ? [...source.allowed_methods] : [],
      allowed_kinds: Array.isArray(source.allowed_kinds) ? [...source.allowed_kinds] : [],
      auto_approve: source.auto_approve,
      signing_approved: source.signing_approved,
      strict_permissions: source.strict_permissions ?? false,
      secret_fingerprint: source.secret_fingerprint,
      ids: source.ids ?? '',
      wb: source.wb ?? false,
      client_approvals: parseClientApprovals(source.client_approvals),
      approved_identities: Array.isArray(source.approved_identities) ? [...source.approved_identities] : [],
      bound_identity: source.bound_identity ?? null,
      escalate: Boolean(source.escalate),
      petition_on_deny: Boolean(source.petition_on_deny),
      audit_child_wrap: Boolean(source.audit_child_wrap),
      guardian_notice_wrap: Boolean(source.guardian_notice_wrap),
    }

    const blocked = upgradeBlockedReason(snapshot, preset)
    if (blocked !== null) throw new Error(blocked)

    const ctx = {
      connected: device.connected,
      mode: device.mode,
      selectedSlot: device.selectedSlot,
      generation: device.connectionGeneration,
      transport: relayTransport,
      target: relayMgmtTarget(),
    }

    const assertContext = () => {
      if (
        device.connected !== ctx.connected ||
        device.mode !== ctx.mode ||
        device.selectedSlot !== ctx.selectedSlot ||
        device.connectionGeneration !== ctx.generation ||
        relayTransport !== ctx.transport ||
        relayMgmtTarget() !== ctx.target
      ) {
        throw new Error(`Connection context changed during ${what}`)
      }
    }

    const is64Hex = (value: string): boolean => /^[0-9a-f]{64}$/i.test(value)

    const requireExpectedSlotFingerprint = (slotIndex: number, fingerprint: string | undefined): string => {
      if (typeof fingerprint !== 'string' || !is64Hex(fingerprint)) {
        throw new Error(`Slot ${slotIndex} secret_fingerprint is required and must be 64 hex for relay update`)
      }
      return fingerprint
    }

    const parseSlotEntry = (entry: unknown, mode: 'serial' | 'relay'): ConnectSlot => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new Error('Malformed slot entry')
      }
      const rec = entry as Record<string, unknown>

      const slot_index = rec.slot_index
      if (typeof slot_index !== 'number' || !Number.isInteger(slot_index) || slot_index < 0) {
        throw new Error('Malformed slot_index')
      }

      const label = rec.label
      if (typeof label !== 'string') throw new Error('Malformed slot label')

      const rawMethods = rec.allowed_methods
      if (!Array.isArray(rawMethods)) throw new Error('Malformed allowed_methods')
      const allowed_methods: string[] = []
      for (const m of rawMethods) {
        if (typeof m !== 'string') throw new Error('Malformed allowed_methods')
        allowed_methods.push(m)
      }

      const rawKinds = rec.allowed_kinds
      if (!Array.isArray(rawKinds)) throw new Error('Malformed allowed_kinds')
      const allowed_kinds: number[] = []
      for (const k of rawKinds) {
        if (typeof k !== 'number' || !Number.isSafeInteger(k) || k < 0) {
          throw new Error('Malformed allowed_kinds')
        }
        allowed_kinds.push(k)
      }

      const auto_approve = rec.auto_approve
      if (typeof auto_approve !== 'boolean') throw new Error('Malformed auto_approve')
      const signing_approved = rec.signing_approved
      if (typeof signing_approved !== 'boolean') throw new Error('Malformed signing_approved')

      const current_pubkey = rec.current_pubkey === undefined ? null : rec.current_pubkey
      if (current_pubkey !== null && typeof current_pubkey !== 'string') throw new Error('Malformed current_pubkey')

      const rawPubkeys = rec.authorized_pubkeys === undefined ? [] : rec.authorized_pubkeys
      if (!Array.isArray(rawPubkeys)) throw new Error('Malformed authorized_pubkeys')
      const authorized_pubkeys: string[] = []
      for (const k of rawPubkeys) {
        if (typeof k !== 'string') throw new Error('Malformed authorized_pubkeys')
        authorized_pubkeys.push(k)
      }

      const rawIdentities = rec.approved_identities === undefined ? [] : rec.approved_identities
      if (!Array.isArray(rawIdentities)) throw new Error('Malformed approved_identities')
      const approved_identities: string[] = []
      for (const i of rawIdentities) {
        if (typeof i !== 'string') throw new Error('Malformed approved_identities')
        approved_identities.push(i)
      }

      const strict_permissions = rec.strict_permissions === undefined ? false : rec.strict_permissions
      if (typeof strict_permissions !== 'boolean') throw new Error('Malformed strict_permissions')

      const bound_identity = rec.bound_identity === undefined || rec.bound_identity === null ? null : rec.bound_identity
      if (bound_identity !== null && (typeof bound_identity !== 'string' || !is64Hex(bound_identity))) {
        throw new Error('Malformed bound_identity')
      }

      const escalate = rec.escalate === undefined ? false : rec.escalate
      if (typeof escalate !== 'boolean') throw new Error('Malformed escalate')
      const petition_on_deny = rec.petition_on_deny === undefined ? false : rec.petition_on_deny
      if (typeof petition_on_deny !== 'boolean') throw new Error('Malformed petition_on_deny')
      const audit_child_wrap = rec.audit_child_wrap === undefined ? false : rec.audit_child_wrap
      if (typeof audit_child_wrap !== 'boolean') throw new Error('Malformed audit_child_wrap')
      const guardian_notice_wrap = rec.guardian_notice_wrap === undefined ? false : rec.guardian_notice_wrap
      if (typeof guardian_notice_wrap !== 'boolean') throw new Error('Malformed guardian_notice_wrap')

      const ids = rec.ids === undefined ? '' : rec.ids
      if (typeof ids !== 'string') throw new Error('Malformed ids')
      const wb = rec.wb === undefined ? false : rec.wb
      if (typeof wb !== 'boolean') throw new Error('Malformed wb')

      let secret_fingerprint: string | undefined
      const rawFingerprint = rec.secret_fingerprint
      if (mode === 'relay') {
        if (typeof rawFingerprint !== 'string' || !is64Hex(rawFingerprint)) {
          throw new Error('Relay slot missing valid secret_fingerprint')
        }
        secret_fingerprint = rawFingerprint
      } else if (rawFingerprint !== undefined) {
        if (typeof rawFingerprint !== 'string' || !is64Hex(rawFingerprint)) {
          throw new Error('Malformed secret_fingerprint')
        }
        secret_fingerprint = rawFingerprint
      } else {
        secret_fingerprint = snapshot.secret_fingerprint
      }

      return {
        slot_index,
        label,
        secret: typeof rec.secret === 'string' ? rec.secret : '',
        current_pubkey,
        authorized_pubkeys,
        allowed_methods,
        allowed_kinds,
        auto_approve,
        signing_approved,
        strict_permissions,
        secret_fingerprint,
        ids,
        wb,
        approved_identities,
        client_approvals: parseClientApprovals(rec.client_approvals),
        bound_identity,
        escalate,
        petition_on_deny,
        audit_child_wrap,
        guardian_notice_wrap,
      }
    }

    const parseSlotList = (value: unknown, mode: 'serial' | 'relay'): ConnectSlot[] => {
      if (!Array.isArray(value)) throw new Error('Slot list must be an array')
      return value.map((entry) => parseSlotEntry(entry, mode))
    }

    const readSlots = async (): Promise<ConnectSlot[]> => {
      assertContext()
      if (ctx.mode === 'serial') {
        await ensureBridgeAuth()
        assertContext()
        const root = await serialListSlots(ctx.selectedSlot)
        assertContext()
        return parseSlotList(root, 'serial')
      } else if (ctx.mode === 'relay') {
        const transport = ctx.transport
        if (!transport) throw new Error('Relay transport missing')
        if ((await relayCapabilities()).includes(LIST_CLIENTS_PAGED_CAPABILITY)) {
          assertContext()
          const clients = await walkSlotPages(async (from) => {
            const page = await transport.request('list_clients', { from }, RELAY_STATUS_TIMEOUT_MS, ctx.target).catch(failRelayList)
            assertContext()
            return relayPage(page)
          }, relayLimitForWalk())
          return parseSlotList(clients, 'relay')
        }
        const raw = await transport.request('list_clients', {}, RELAY_STATUS_TIMEOUT_MS, ctx.target).catch(failRelayList)
        assertContext()
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          throw new Error('Malformed list_clients response')
        }
        const clients = (raw as Record<string, unknown>).clients
        return parseSlotList(clients, 'relay')
      } else {
        throw new Error(`${what} requires serial or relay connection`)
      }
    }

    const freshBefore = await readSlots()
    assertContext()
    const index = freshBefore.findIndex((s) => s.slot_index === snapshot.slot_index)
    if (index === -1) throw new Error('Reviewed slot no longer exists')
    const before = freshBefore[index]
    if (!permissionSlotUnchanged(snapshot, before)) {
      throw new Error('Slot changed since review was opened')
    }

    const changes = permissionChanges(snapshot, preset)

    const relayUpdateParams =
      ctx.mode === 'relay'
        ? {
            slot_index: snapshot.slot_index,
            expected_secret_fingerprint: requireExpectedSlotFingerprint(snapshot.slot_index, snapshot.secret_fingerprint),
            ...changes,
          }
        : undefined

    let refused: Error | null = null
    try {
      if (ctx.mode === 'serial') {
        const resp = await whileAwaitingHold(holdPrompt(updateCard(snapshot.label)), () => serialTransport.sendAndReceive(
          buildConnSlotUpdate(ctx.selectedSlot, { slot_index: snapshot.slot_index, ...changes }),
          [FrameType.CONNSLOT_UPDATE_RESP, FrameType.NACK],
          HOLD_TIMEOUT_MS,
        ))
        assertContext()
        if (resp.type === FrameType.NACK) {
          refused = new Error(`${what}: ${holdRefusal(resp.payload)}`)
          throw refused
        }
      } else if (ctx.mode === 'relay') {
        const transport = ctx.transport
        if (!transport) throw new Error('Relay transport missing')
        if (!relayUpdateParams) throw new Error('Missing relay update params')
        await transport.request('update_client', relayUpdateParams, MGMT_WRITE_TIMEOUT_MS, ctx.target)
        assertContext()
      } else {
        throw new Error(`${what} requires serial or relay connection`)
      }
    } catch (err) {
      if (refused) throw refused
      throw new Error(`${what} may have applied; refresh review before retrying`)
    }

    try {
      notePairingBackupStale()
      // Fresh read guard is NOT atomic remote policy CAS; a concurrent remote change between read and write may remain undetected.
      const freshAfter = await readSlots()
      const afterIndex = freshAfter.findIndex((s) => s.slot_index === snapshot.slot_index)
      if (afterIndex === -1) throw new Error('Slot missing after update')
      const after = freshAfter[afterIndex]
      const expectedAfter: ConnectSlot = { ...snapshot, ...changes }
      if (!permissionSlotUnchanged(expectedAfter, after)) {
        throw new Error('Slot mismatch after update')
      }
      assertContext()
      device.slots = freshAfter
    } catch (err) {
      throw new Error(`${what} may have applied; refresh review before retrying`)
    }
  } finally {
    mgmtPresetWriteInFlight = false
  }
}
