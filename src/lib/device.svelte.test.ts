import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { nip19 } from 'nostr-tools'

// Mock the transports so device state logic runs without hardware, and the
// avatar/profile modules so no canvas or relay is needed. The serial mock
// captures the listener device.svelte.ts registers at import, which is the
// only way to feed frames into its (unexported) handleFrame.
const { serialMock, httpListeners, resolveMock, loadAvatarMock, placeholderMock, buildMetaMock, relayRequestMock, relayRepublishRequestMock, relayInstances, nip46Mock } = vi.hoisted(() => ({
  nip46Mock: {
    clientPubkeyHex: vi.fn(() => 'c'.repeat(64)),
    connectWithSecret: vi.fn(async () => {}),
    derivePersona: vi.fn(),
    removePersona: vi.fn(async () => {}),
    renamePersona: vi.fn(),
    decryptAsIdentity: vi.fn(),
  },
  relayRequestMock: vi.fn(),
  relayRepublishRequestMock: vi.fn(),
  relayInstances: [] as Array<{ devicePub: string; relays: string[]; closed: boolean }>,
  serialMock: {
    listeners: [] as Array<(e: unknown) => void>,
    on(fn: (e: unknown) => void) { serialMock.listeners.push(fn); return () => {} },
    connect: vi.fn(),
    disconnect: vi.fn(),
    write: vi.fn(),
    sendAndReceive: vi.fn(),
  },
  httpListeners: [] as ((event: unknown) => void)[],
  resolveMock: vi.fn(),
  loadAvatarMock: vi.fn(),
  placeholderMock: vi.fn(),
  buildMetaMock: vi.fn(),
}))
vi.mock('./serial.js', () => ({ transport: serialMock }))
// Persona management rides NIP-46 over the cable; the pairing logic under test
// only cares about the client key it presents and whether `connect` succeeded.
vi.mock('./nip46-usb.js', () => ({
  clientPubkeyHex: nip46Mock.clientPubkeyHex,
  connectWithSecret: nip46Mock.connectWithSecret,
  derivePersona: nip46Mock.derivePersona,
  removePersona: nip46Mock.removePersona,
  renamePersona: nip46Mock.renamePersona,
  decryptAsIdentity: nip46Mock.decryptAsIdentity,
  isUnpairedError: (error: unknown) =>
    error instanceof Error && (error as { unpaired?: unknown }).unpaired === true,
}))
vi.mock('./http.js', () => ({
  httpTransport: {
    on: (fn: (event: unknown) => void) => { httpListeners.push(fn) }, connect: vi.fn(), disconnect: vi.fn(),
    revokeSlot: vi.fn(), updateSlot: vi.fn(), fetchStatus: vi.fn(), fetchSlots: vi.fn(), clearClients: vi.fn(),
    createSlot: vi.fn(), getSlotUri: vi.fn(), fetchBackup: vi.fn().mockResolvedValue(null),
  },
  HttpTransport: class {},
}))
vi.mock('./profiles.js', async (orig) => {
  const actual = await orig<typeof import('./profiles.js')>()
  return { ...actual, resolveProfiles: resolveMock }
})
vi.mock('./avatar.js', () => ({
  loadAvatar: loadAvatarMock,
  // The real one fetches once for all rungs; here each rung goes through loadAvatarMock.
  loadAvatarRungs: (url: string, rungs: { side: number; format: string }[]) =>
    Promise.all(rungs.map((r) => loadAvatarMock(url, r.side, r.format))),
  placeholderAvatar: placeholderMock,
  buildSetIdentityMeta: buildMetaMock,
}))
vi.mock('./relay-transport.js', () => {
  class MockFirstFulfilledError extends Error {
    errors: unknown[]
    constructor(errors: unknown[]) {
      super('every promise was rejected')
      this.errors = errors
    }
  }
  return {
    FirstFulfilledError: MockFirstFulfilledError,
    firstFulfilled: <T>(values: Iterable<PromiseLike<T> | T>) => {
      const entries = Array.from(values)
      return new Promise<T>((resolve, reject) => {
        const errors = new Array<unknown>(entries.length)
        let rejected = 0
        for (const [index, entry] of entries.entries()) {
          Promise.resolve(entry).then(resolve, (error) => {
            errors[index] = error
            rejected += 1
            if (rejected === entries.length) reject(new MockFirstFulfilledError(errors))
          })
        }
      })
    },
    throwIfSignalAborted: (signal?: AbortSignal) => {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException('relay connection aborted', 'AbortError')
      }
    },
    RelayTransport: class {
    operatorPub = 'op'
    devicePub: string
    relays: string[]
    closed = false
    constructor(devicePubHex: string, relays: string[], opSkHex: string) {
      this.devicePub = devicePubHex
      this.relays = [...relays]
      this.operatorPub = opSkHex === 'b'.repeat(64) ? 'legacy-op' : 'op'
      relayInstances.push(this)
    }
    async connect() { /* no relay in tests */ }
    request(...args: unknown[]) { return relayRequestMock.apply(this, args) }
    requestReadWithRepublish(...args: unknown[]) { return relayRepublishRequestMock.apply(this, args) }
    close() { this.closed = true }
    },
  }
})

import {
  abortNetworkConfig, device, syncIdentityMeta, IdentityCardSkipped, configureNetwork, configureNetworkRemotely, getNetworkConfig,
  mgmtCreateClient, mgmtRevokeClient, mgmtRevokeAll, isRevokingAll, mgmtUpdateClient, mgmtApproveSigning, canRepeatDisconnect, repeatDisconnect,
  mgmtClientUri, connectRelay, disconnect, refreshRelayAudit,
  patchNetworkOverUsb, refreshUsbNetworkState, setOperatorOverUsb, scanWifi,
  ensureSapwoodPairing, serialRemovePersona, vaultReconnectShouldAbort,
  mgmtApplyPresetPermissions, mgmtWithdrawConsent, releaseIdleSerial, isThisBrowsersUsbPairing,
  usbDisplayFlip, setDisplayFlip, mgmtSetAwayApproval, generateRefusalMessage,
  refreshMasters, refreshSlots, forgetSlotsUnless, getFirmwareVersion, clientSlotLimit,
  ensureBridgeAuth, forgetBridgeAuth, serialCreateClient, serialGetUri, serialRevokeClient, serialUpdateClient,
  replaceUsbPairing, adoptUsbPairing, USB_HANDOVER_LOCKED, USB_HANDOVER_NOT_HELD, USB_HANDOVER_REFUSED_AT_ONCE,
  setUsbMoveRequiresOperator, USB_MOVE_WRONG_OPERATOR, askQuietSigner, connectHttp, connectSerial, refreshBridgeBackup, removeIdentity,
  sendVaultKeyOverRelay, cancelVaultReconnect, relaySetLogQuiet, forgetCable,
} from './device.svelte.js'
import { importOperator } from './op-mgmt.js'
import { httpTransport, type BridgeBackup } from './http.js'
import { RelayTransport } from './relay-transport.js'
import { storeVaultKey, VaultAnnouncementWatcher } from './vault.js'
import { SimplePool } from 'nostr-tools/pool'
import { decrypt, getConversationKey } from 'nostr-tools/nip44'
import { hexToBytes } from '@noble/hashes/utils.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { usbMoveDigest, usbMoveSettingDigest } from './usb-move.js'
import { joinedSsid } from './joined-network.js'
import { kithmootPermissionChanges, KITHMOOT_PRIVATE_PRESET } from './client-permission-upgrade.js'
import type { KithmootPermissionReview } from './client-permission-upgrade.js'
import type { ConnectSlot } from './types.js'
import { FrameType, parseFrame, buildConnSlotList } from './frame.js'
import { generateOperatorMnemonic, getOrCreateOperator, pubHexFromSecret } from './op-mgmt.js'
import type { MasterInfo } from './types.js'
import { fullClientPolicy, MANAGER_METHODS } from './client-policy.js'
import {
  listKnownDevices, pendingNetworkHandoff, rememberDevice, savePendingNetworkHandoff,
} from './known-devices.js'

const FAKE_AVATAR = { w: 2, h: 2, format: 'rgb565', bytes: new Uint8Array(8) }
const FAKE_FRAME = new Uint8Array([0xaa])
const ACK = { type: FrameType.ACK, payload: new Uint8Array() }
const LS_MNEMONIC = 'heartwood.opMgmt.mnemonic'
const LS_SK = 'heartwood.opMgmt.skHex'
const SLOT_FP = 'f'.repeat(64)
const FW_RESP = {
  type: FrameType.FIRMWARE_INFO_RESPONSE,
  payload: new TextEncoder().encode('{"version":"0.9.10","board":"tdisplay"}'),
}

function remoteNetworkResponse(
  relays: string[] = ['wss://r.example'],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    revision: 7,
    active: {
      mode: 'wifi',
      ssid: 'redacted-by-test',
      relays,
      password_set: true,
    },
    trial: null,
    last_result: null,
    ...overrides,
  }
}

/** Answer the pre-push FIRMWARE_INFO ping and ACK everything else. */
function mockResponsiveDevice() {
  serialMock.sendAndReceive.mockImplementation(async (_frame: Uint8Array, expect: number[]) => {
    if (expect.includes(FrameType.FIRMWARE_INFO_RESPONSE)) return FW_RESP
    return ACK
  })
}

/** How many times the identity-meta frame itself was pushed (ignores pings). */
function metaPushes(): number {
  return serialMock.sendAndReceive.mock.calls.filter((c) => c[0] === FAKE_FRAME).length
}

// Distinct pubkey per test: the auto-sync dedupe set is per npub and survives
// across tests in this module (it is module state, deliberately unexported).
let pkCounter = 0
function freshMaster(): { pubHex: string; master: MasterInfo } {
  const pubHex = (++pkCounter).toString(16).padStart(2, '0').repeat(32)
  return {
    pubHex,
    master: { slot: 0, label: 'master', mode: 0, modeLabel: 'USB', npub: nip19.npubEncode(pubHex) },
  }
}

/** Feed a PROVISION_LIST_RESPONSE through the captured serial listener. */
function emitMasterList(masters: MasterInfo[]) {
  const payload = new TextEncoder().encode(JSON.stringify(masters))
  for (const fn of serialMock.listeners) {
    fn({ kind: 'frame', frame: { type: FrameType.PROVISION_LIST_RESPONSE, payload } })
  }
}

beforeEach(() => {
  localStorage.clear()
  forgetCable()
  device.mode = 'none'
  device.connected = false
  device.masters = []
  device.logs = []
  device.signerActivity = []
  device.relays = []
  device.relayConfiguredRelays = null
  device.relayStatus = null
  device.slots = []
  device.error = null
  device.awaitingButton = null
  device.connectionGeneration = 1
  resolveMock.mockReset()
  loadAvatarMock.mockReset()
  placeholderMock.mockReset()
  buildMetaMock.mockReset()
  serialMock.sendAndReceive.mockReset()
  relayRequestMock.mockReset()
  relayRepublishRequestMock.mockReset()
  relayRepublishRequestMock.mockImplementation(function (this: unknown, ...args: unknown[]) {
    const progress = args[4] as {
      onPublishSubmitted?: () => void
      onPublishAccepted?: () => void
    } | undefined
    progress?.onPublishSubmitted?.()
    progress?.onPublishAccepted?.()
    return relayRequestMock.apply(this, args)
  })
  relayInstances.length = 0
  nip46Mock.clientPubkeyHex.mockReset()
  nip46Mock.clientPubkeyHex.mockReturnValue('c'.repeat(64))
  nip46Mock.connectWithSecret.mockReset()
  nip46Mock.connectWithSecret.mockResolvedValue(undefined)
  nip46Mock.removePersona.mockReset()
  nip46Mock.removePersona.mockResolvedValue(undefined)
})

describe('signer hold prompts over USB', () => {
  const policy = fullClientPolicy(false)
  const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

  // A signer that is paired, creates slot 3, and answers its card with `card`.
  function signer(card: () => { type: number; payload: Uint8Array }) {
    const seen: { type: number; prompt: string | null }[] = []
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array) => {
      seen.push({ type: frame[2]!, prompt: device.awaitingButton })
      switch (frame[2]) {
        case FrameType.CONNSLOT_CREATE:
          return { type: FrameType.CONNSLOT_CREATE_RESP, payload: enc({ slot_index: 3, secret: 's' }) }
        case FrameType.CONNSLOT_URI:
          return { type: FrameType.CONNSLOT_URI_RESP, payload: new TextEncoder().encode('bunker://x?relay=wss://r') }
        case FrameType.CONNSLOT_REVOKE:
          return { type: FrameType.CONNSLOT_REVOKE_RESP, payload: new Uint8Array() }
        case FrameType.CONNSLOT_UPDATE: return card()
        default: return { type: FrameType.NACK, payload: new Uint8Array() }
      }
    })
    return seen
  }

  it('asks for the hold while a new connection waits on the signer, and only then', async () => {
    const seen = signer(() => ({ type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }))
    await mgmtCreateClient('Damus on my phone', policy)
    expect(seen.find((s) => s.type === FrameType.CONNSLOT_CREATE)!.prompt).toBeNull()
    expect(seen.find((s) => s.type === FrameType.CONNSLOT_UPDATE)!.prompt).toContain('“Update Damus on my ?”')
    expect(device.awaitingButton).toBeNull()
  })

  it('keeps a successful hold under the original identity without returning its link after a switch', async () => {
    const original = device.selectedSlot
    const seen = signer(() => {
      device.selectedSlot = original + 1
      return { type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }
    })
    try {
      await expect(mgmtCreateClient('Fixture', policy)).rejects.toThrow(/identity changed/i)
      expect(device.slotUris[3]).toBeUndefined()
      expect(seen.some((s) => s.type === FrameType.CONNSLOT_REVOKE)).toBe(false)
    } finally {
      device.selectedSlot = original
    }
  })

  it('forgets a cached link when the USB cable is pulled without pressing Disconnect', async () => {
    signer(() => ({ type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }))
    const result = await mgmtCreateClient('Fixture', policy)
    expect(device.slotUris[3]).toBe(result.bunker_uri)
    for (const fn of serialMock.listeners) fn({ kind: 'disconnected' })
    expect(device.slotUris).toEqual({})
  })

  it('discards a successful hold from the previous USB connection without caching its link', async () => {
    signer(() => {
      device.connectionGeneration++
      return { type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }
    })
    await expect(mgmtCreateClient('Fixture', policy)).rejects.toThrow(/connection changed/i)
    expect(device.slotUris[3]).toBeUndefined()
  })

  it('never rolls a failed hold back on a newly connected signer', async () => {
    const seen = signer(() => {
      device.connectionGeneration++
      return { type: FrameType.NACK, payload: new Uint8Array() }
    })
    await expect(mgmtCreateClient('Fixture', policy)).rejects.toThrow()
    expect(seen.some((s) => s.type === FrameType.CONNSLOT_REVOKE)).toBe(false)
  })

  it('stops before requesting a link or a hold if USB reconnects during creation', async () => {
    const seen = signer(() => ({ type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }))
    serialMock.sendAndReceive.mockImplementationOnce(async () => {
      device.connectionGeneration++
      return { type: FrameType.CONNSLOT_CREATE_RESP, payload: enc({ slot_index: 3, secret: 's' }) }
    })
    await expect(mgmtCreateClient('Fixture', policy)).rejects.toThrow(/connection changed/i)
    expect(seen).toEqual([])
  })

  it('says the hold was missed, removes the half-made connection and clears the prompt', async () => {
    const seen = signer(() => ({ type: FrameType.NACK, payload: new Uint8Array() }))
    await expect(mgmtCreateClient('Damus', policy)).rejects.toThrow(/Not approved on the signer/)
    expect(seen.some((s) => s.type === FrameType.CONNSLOT_REVOKE)).toBe(true)
    expect(device.awaitingButton).toBeNull()
  })

  it('records the persona on the signer, and reissues its link for that persona', async () => {
    const persona = 'b'.repeat(64)
    const updates: Record<string, unknown>[] = []
    signer(() => ({ type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }))
    const answer = serialMock.sendAndReceive.getMockImplementation()!
    serialMock.sendAndReceive.mockImplementation(async (...args: unknown[]) => {
      const frame = args[0] as Uint8Array
      if (frame[2] === FrameType.CONNSLOT_UPDATE) updates.push(JSON.parse(new TextDecoder().decode(parseFrame(frame).payload.slice(1))))
      if (frame[2] === FrameType.CONNSLOT_URI) {
        return { type: FrameType.CONNSLOT_URI_RESP, payload: new TextEncoder().encode(`bunker://${'a'.repeat(64)}?relay=wss://r&secret=s`) }
      }
      return answer(...args)
    })
    const created = await mgmtCreateClient('Damus', policy, persona)
    expect(updates).toEqual([expect.objectContaining({ slot_index: 3, bound_identity: persona })])

    device.selectedSlot = 0
    const main = { slot: 0, label: 'main', mode: 1, npub: 'a'.repeat(64) } as MasterInfo
    device.masters = [main, { ...main, label: 'work', npub: persona, persona: true }]
    device.slots = [{ slot_index: 3, label: 'Damus', bound_identity: persona } as ConnectSlot]
    expect(await mgmtClientUri(3)).toBe(created.bunker_uri)
    expect(created.bunker_uri).toContain(`bunker://${persona}?`)

    // Once the persona is removed nothing answers for it, so never name it.
    device.masters = [main]
    expect(await mgmtClientUri(3)).toContain(`bunker://${'a'.repeat(64)}?`)
  })

  it('clears the prompt when the cable goes mid-hold', async () => {
    signer(() => { throw new Error('Disconnected') })
    await expect(mgmtUpdateClient(3, { auto_approve: true })).rejects.toThrow('Disconnected')
    expect(device.awaitingButton).toBeNull()
  })
})

describe('transport guards', () => {
  it('configureNetwork refuses off-serial with guidance instead of touching the serial port', async () => {
    for (const mode of ['none', 'http', 'relay'] as const) {
      device.mode = mode
      device.connected = mode !== 'none'
      await expect(configureNetwork({ ssid: '', password: '', relays: [], mode: 'usb' }))
        .rejects.toThrow(/over USB/)
    }
    expect(serialMock.sendAndReceive).not.toHaveBeenCalled()
  })

  it('syncIdentityMeta is a quiet no-op on unsupported transports', async () => {
    device.mode = 'http'
    device.connected = true
    device.masters = [freshMaster().master]
    expect(await syncIdentityMeta()).toBeNull()
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('mgmt actions throw when not connected', async () => {
    await expect(mgmtCreateClient('x', fullClientPolicy(false))).rejects.toThrow('not connected')
    await expect(mgmtRevokeClient(0)).rejects.toThrow('not connected')
    await expect(mgmtUpdateClient(0, {})).rejects.toThrow('not connected')
  })

  it('mgmtApproveSigning over USB points at the physical button', async () => {
    device.mode = 'serial'
    device.connected = true
    await expect(mgmtApproveSigning(0)).rejects.toThrow(/PRG press/)
  })
})

describe('USB redacted network and operator recovery', () => {
  const stateResponse = (overrides: Record<string, unknown> = {}) => ({
    type: FrameType.GET_NET_CONFIG_RESPONSE,
    payload: new TextEncoder().encode(JSON.stringify({
      version: 1,
      configured: true,
      revision: 7,
      mode: 'wifi',
      ssid: 'Home',
      relays: ['wss://relay.example'],
      password_set: true,
      op_mgmt: '11'.repeat(32),
      recovery_ok: true,
      trial: null,
      last_result: null,
      ...overrides,
    })),
  })

  const cachedUsbState = (overrides: Record<string, unknown> = {}) => ({
    version: 1 as const,
    configured: true,
    revision: 7,
    mode: 'wifi' as const,
    ssid: 'Home',
    relays: ['wss://relay.example'],
    password_set: true,
    op_mgmt: '11'.repeat(32),
    recovery_ok: true,
    trial: null,
    ...overrides,
  })

  it('loads exact state without ever accepting a password field', async () => {
    device.mode = 'serial'
    device.connected = true
    serialMock.sendAndReceive.mockResolvedValueOnce(stateResponse())
    const state = await refreshUsbNetworkState()
    expect(state).toMatchObject({ ssid: 'Home', password_set: true, revision: 7 })
    expect(device.usbNetworkSupport).toBe('supported')
    expect(JSON.stringify(state)).not.toContain('"password"')

    device.usbNetworkState = state
    serialMock.sendAndReceive.mockResolvedValueOnce(stateResponse({ password: 'injected' }))
    expect(await refreshUsbNetworkState()).toBeNull()
    expect(device.usbNetworkState).toBeNull()
    expect(device.usbNetworkSupport).toBe('unknown')
    expect(device.error).toMatch(/malformed network state/)
  })

  it('parses the fallback-network list and rejects a malformed one', async () => {
    device.mode = 'serial'
    device.connected = true
    serialMock.sendAndReceive.mockResolvedValueOnce(stateResponse({
      networks: [
        { ssid: 'hotspot', password_set: true },
        { ssid: 'starlink', password_set: false },
      ],
    }))
    const state = await refreshUsbNetworkState()
    expect(state?.networks).toEqual([
      { ssid: 'hotspot', password_set: true },
      { ssid: 'starlink', password_set: false },
    ])

    serialMock.sendAndReceive.mockResolvedValueOnce(stateResponse({
      networks: [{ ssid: 'x'.repeat(33), password_set: true }],
    }))
    expect(await refreshUsbNetworkState()).toBeNull()

    // Absent list (older firmware) stays absent, so the UI can gate the editor.
    serialMock.sendAndReceive.mockResolvedValueOnce(stateResponse())
    const legacy = await refreshUsbNetworkState()
    expect(legacy?.networks).toBeUndefined()
  })

  it('names the joined network and treats an odd index as unknown, never as bad state', async () => {
    device.mode = 'serial'
    device.connected = true
    const networks = [
      { ssid: 'hotspot', password_set: true },
      { ssid: 'starlink', password_set: false },
    ]
    const read = async (runtime: unknown) => {
      serialMock.sendAndReceive.mockResolvedValueOnce(stateResponse({ networks, runtime }))
      return refreshUsbNetworkState()
    }

    // 0 is the primary ssid, n is networks[n - 1].
    const primary = await read({ stage: 'online', wifi_connected: true, wifi_index: 0 })
    expect(primary?.joined_index).toBe(0)
    expect(joinedSsid(primary!)).toBe('Home')
    const fallback = await read({ stage: 'online', wifi_connected: true, wifi_index: 2 })
    expect(joinedSsid(fallback!)).toBe('starlink')

    // WiFi down, older firmware, garbage, or a place past the list: the state
    // still parses in full and the joined network is simply unknown.
    for (const runtime of [
      { stage: 'wifi_connecting', wifi_connected: false, wifi_index: null },
      { stage: 'online', wifi_connected: true },
      undefined,
      { wifi_index: '1' },
      { wifi_index: -1 },
      { wifi_index: 1.5 },
    ]) {
      const state = await read(runtime)
      expect(state).toMatchObject({ ssid: 'Home', networks })
      expect(state?.joined_index).toBeUndefined()
      expect(joinedSsid(state!)).toBeUndefined()
    }
    const past = await read({ wifi_index: 5 })
    expect(past?.joined_index).toBe(5)
    expect(joinedSsid(past!)).toBeUndefined()
  })

  it('preserves a USB network trial and never persists its stale active route', async () => {
    const { pubHex, master } = freshMaster()
    device.mode = 'serial'
    device.connected = true
    device.masters = [master]
    rememberDevice(pubHex, ['wss://remembered-candidate.example'])
    serialMock.sendAndReceive.mockResolvedValueOnce(stateResponse({
      relays: ['wss://stale-active.example'],
      trial: {
        transaction_id: 'ab'.repeat(16),
        revision: 7,
        phase: 'trying',
        mode: 'wifi',
        ssid: 'Candidate',
        relays: ['wss://remembered-candidate.example'],
        password_set: true,
        attempted: true,
      },
    }))

    const state = await refreshUsbNetworkState()
    expect(state?.trial).toMatchObject({
      transaction_id: 'ab'.repeat(16),
      phase: 'trying',
      relays: ['wss://remembered-candidate.example'],
    })
    expect(listKnownDevices().find((known) => known.pubHex === pubHex)?.relays)
      .toEqual(['wss://remembered-candidate.example'])
  })

  describe('from a locked signer', () => {
    const refusal = { type: FrameType.NACK, payload: new Uint8Array() }
    let signer = { locked: true, changed: false }
    let generation = 0
    const rows = () => [{ slot: 0, label: 'master', npub: nip19.npubEncode('cd'.repeat(32)), ...(signer.locked ? { locked: true } : {}) }]

    beforeEach(() => {
      signer = { locked: true, changed: false }
      device.mode = 'serial'
      device.connected = true
      device.usbNetworkSupport = 'unknown'
      resolveMock.mockResolvedValue(new Map())
      generation = device.connectionGeneration
      emitMasterList(rows())
      serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array) => {
        const { type } = parseFrame(bytes)
        if (type === FrameType.PROVISION_LIST) {
          emitMasterList(rows())
          return { type: FrameType.PROVISION_LIST_RESPONSE, payload: new TextEncoder().encode(JSON.stringify(rows())) }
        }
        if (type === FrameType.PATCH_NET_CONFIG || type === FrameType.SET_OPERATOR) {
          signer = { locked: true, changed: true }
          return ACK
        }
        return type === FrameType.GET_NET_CONFIG && !signer.locked ? stateResponse() : refusal
      })
    })
    afterEach(() => {
      for (const fn of serialMock.listeners) fn({ kind: 'disconnected' })
      device.connectionGeneration = generation
    })

    it('a refusal does not stand for old firmware', async () => {
      expect(await refreshUsbNetworkState()).toBeNull()
      expect(device.usbNetworkSupport).toBe('unknown')
    })

    it('is asked for again once it has unlocked', async () => {
      await refreshUsbNetworkState()
      device.usbMove = { required: false } as typeof device.usbMove
      signer.locked = false
      emitMasterList(rows())
      await vi.waitFor(() => expect(device.usbNetworkSupport).toBe('supported'))
      expect(device.usbNetworkState).toMatchObject({ ssid: 'Home' })
      expect(device.usbMove).toBeNull()
    })

    it.each([
      ['network', () => patchNetworkOverUsb({ relays: ['wss://new.example'] }), /network change, then restarted locked\. Unlock it to see its network\./],
      ['operator', () => setOperatorOverUsb('22'.repeat(32)), /operator change, then restarted locked\. Unlock it to see its operator\./],
    ])('a restart after a new %s is not called a change that did not take', async (_what, change, message) => {
      signer.locked = false
      emitMasterList(rows())
      await vi.waitFor(() => expect(device.usbNetworkState).not.toBeNull())
      await expect(change()).rejects.toThrow(message)
      expect(signer.changed).toBe(true)
    })
  })

  it('distinguishes an old-firmware NACK from a temporary timeout', async () => {
    device.mode = 'serial'
    device.connected = true
    serialMock.sendAndReceive.mockResolvedValueOnce({ type: FrameType.NACK, payload: new Uint8Array() })
    expect(await refreshUsbNetworkState()).toBeNull()
    expect(device.usbNetworkSupport).toBe('unsupported')

    device.usbNetworkSupport = 'unknown'
    serialMock.sendAndReceive.mockRejectedValueOnce(new Error('Timed out'))
    expect(await refreshUsbNetworkState()).toBeNull()
    expect(device.usbNetworkSupport).toBe('unknown')
  })

  it('resolves a lost operator ACK by read-back and never resends the mutation', async () => {
    vi.useFakeTimers()
    try {
      const operator = getOrCreateOperator()
      device.mode = 'serial'
      device.connected = true
      device.usbNetworkState = {
        version: 1, configured: true, revision: 7, mode: 'wifi', ssid: 'Home',
        relays: ['wss://relay.example'], password_set: true, op_mgmt: '11'.repeat(32), recovery_ok: true,
        trial: null,
      }
      serialMock.sendAndReceive
        .mockRejectedValueOnce(new Error('Timed out waiting for response'))
        .mockResolvedValueOnce(stateResponse({ revision: 8, op_mgmt: operator.pubHex }))

      const pending = setOperatorOverUsb(operator.pubHex)
      expect(device.usbNetworkState).toBeNull()
      await vi.runAllTimersAsync()
      const state = await pending
      expect(state.op_mgmt).toBe(operator.pubHex)
      expect(state.revision).toBe(8)
      expect(serialMock.sendAndReceive.mock.calls.filter((call) => call[0][2] === FrameType.SET_OPERATOR)).toHaveLength(1)
      expect(device.awaitingButton).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops USB network authority before confirmation and restores it only from terminal readback', async () => {
    vi.useFakeTimers()
    try {
      device.mode = 'serial'
      device.connected = true
      device.usbNetworkSupport = 'supported'
      device.usbNetworkState = cachedUsbState()
      let finishMutation!: (response: typeof ACK) => void
      let finishRead!: (response: ReturnType<typeof stateResponse>) => void
      serialMock.sendAndReceive.mockImplementation((frame: Uint8Array) => {
        if (frame[2] === FrameType.PATCH_NET_CONFIG) {
          return new Promise((resolve) => { finishMutation = resolve })
        }
        if (frame[2] === FrameType.GET_NET_CONFIG) {
          return new Promise((resolve) => { finishRead = resolve })
        }
        throw new Error(`unexpected frame ${frame[2]}`)
      })

      const pending = patchNetworkOverUsb({ relays: ['wss://new.example'] })
      expect(device.usbNetworkState).toBeNull()
      expect(device.awaitingButton).toMatch(/confirmation button/)
      expect(await refreshUsbNetworkState()).toBeNull()
      expect(serialMock.sendAndReceive).toHaveBeenCalledTimes(1)

      finishMutation(ACK)
      await Promise.resolve()
      expect(device.usbNetworkState).toBeNull()
      expect(device.awaitingButton).toBeNull()
      await vi.advanceTimersByTimeAsync(749)
      expect(device.usbNetworkState).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(finishRead).toBeTypeOf('function')
      expect(device.usbNetworkState).toBeNull()

      finishRead(stateResponse({ revision: 8, relays: ['wss://new.example'] }))
      const result = await pending
      expect(result).toMatchObject({ revision: 8, relays: ['wss://new.example'], trial: null })
      expect(device.usbNetworkState).toEqual(result)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never restores cached operator proof after rejection without a fresh device read', async () => {
    const operator = getOrCreateOperator()
    device.mode = 'serial'
    device.connected = true
    device.usbNetworkSupport = 'supported'
    device.usbNetworkState = cachedUsbState()
    let finishMutation!: (response: { type: number; payload: Uint8Array }) => void
    let finishRead!: (response: ReturnType<typeof stateResponse>) => void
    serialMock.sendAndReceive.mockImplementation((frame: Uint8Array) => {
      if (frame[2] === FrameType.SET_OPERATOR) {
        return new Promise((resolve) => { finishMutation = resolve })
      }
      if (frame[2] === FrameType.GET_NET_CONFIG) {
        return new Promise((resolve) => { finishRead = resolve })
      }
      throw new Error(`unexpected frame ${frame[2]}`)
    })

    const pending = setOperatorOverUsb(operator.pubHex)
    expect(device.usbNetworkState).toBeNull()
    finishMutation({
      type: FrameType.NACK,
      payload: new TextEncoder().encode('operator change cancelled'),
    })
    await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'))
    expect(device.usbNetworkState).toBeNull()

    finishRead(stateResponse())
    await expect(pending).rejects.toThrow('operator change cancelled')
    expect(device.usbNetworkState).toMatchObject({
      revision: 7,
      op_mgmt: '11'.repeat(32),
      trial: null,
    })
    expect(serialMock.sendAndReceive.mock.calls.filter((call) => call[0][2] === FrameType.SET_OPERATOR)).toHaveLength(1)
    expect(serialMock.sendAndReceive.mock.calls.filter((call) => call[0][2] === FrameType.GET_NET_CONFIG)).toHaveLength(1)
  })
})

describe('staged remote network management', () => {
  it('rejects insecure relay URLs before staging a remote change', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://old.example' }
      }
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://old.example'])
    try {
      await expect(configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Home',
        relays: ['ws://insecure.example'],
        password: { action: 'keep' },
      })).rejects.toThrow(/must start with wss:\/\//)
      await expect(configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'x'.repeat(33),
        relays: ['wss://safe.example'],
        password: { action: 'keep' },
      })).rejects.toThrow(/SSID must be 1–32 bytes/)
      await expect(configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Home',
        relays: ['wss://safe.example'],
        password: { action: 'set', value: 'short' },
      })).rejects.toThrow(/password must be 8–63 bytes/)
      await expect(configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Home',
        relays: Array.from({ length: 9 }, (_, index) => `wss://relay-${index}.example`),
        password: { action: 'keep' },
      })).rejects.toThrow(/at most eight relays/)
      for (const [relay, error] of [
        ['wss://relay.example/path', /paths, queries, and fragments are not supported/],
        ['wss://relay.example?search=x', /paths, queries, and fragments are not supported/],
        ['wss://relay.example#fragment', /paths, queries, and fragments are not supported/],
        ['wss://user@relay.example', /cannot contain credentials/],
        ['wss://relay.example:444', /ports must be 443/],
        ['wss://relay_example', /require an ASCII hostname/],
        ['wss://---', /require an ASCII hostname/],
      ] as const) {
        await expect(configureNetworkRemotely({
          mode: 'wifi',
          ssid: 'Home',
          relays: [relay],
          password: { action: 'keep' },
        })).rejects.toThrow(error)
      }
      await expect(configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Home',
        relays: ['wss://RELAY.example', 'wss://relay.EXAMPLE/'],
        password: { action: 'keep' },
      })).rejects.toThrow(/must not be duplicated/)
      expect(relayRequestMock.mock.calls.some((call) => call[0] === 'stage_network_config')).toBe(false)
    } finally {
      await disconnect()
    }
  })

  it('rejects a candidate whose serialized NVS config can exceed 512 bytes', async () => {
    const { pubHex } = freshMaster()
    const activeRelays = ['wss://old.example']
    const largeRelaySet = Array.from(
      { length: 8 },
      (_, index) => `wss://${'a'.repeat(45)}${index}.example`,
    )
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: activeRelays[0] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'get_network_config') {
        return {
          revision: 2,
          active: { mode: 'wifi', ssid: 'Home', relays: activeRelays, password_set: true },
          trial: null,
          last_result: null,
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, activeRelays)
    try {
      await expect(configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Home',
        relays: largeRelaySet,
        password: { action: 'keep' },
      })).rejects.toThrow(/exceeding the signer's 512-byte limit/)
      expect(relayRequestMock.mock.calls.some((call) => call[0] === 'stage_network_config')).toBe(false)
      expect(relayInstances.filter((instance) => !instance.closed)).toHaveLength(1)
    } finally {
      await disconnect()
    }
  })

  it('refuses activation when a mobile recovery route cannot be persisted', async () => {
    const { pubHex } = freshMaster()
    const relays = ['wss://old.example']
    let transactionId = ''
    let activated = false
    let aborted = false
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: relays[0] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'get_network_config') {
        return {
          revision: 4,
          active: { mode: 'wifi', ssid: 'Home', relays, password_set: true },
          trial: null,
          last_result: null,
        }
      }
      if (method === 'stage_network_config') {
        transactionId = (params as { transaction_id: string }).transaction_id
        return { transaction_id: transactionId, staged: true, revision: 5 }
      }
      if (method === 'activate_network_config') {
        activated = true
        return { transaction_id: transactionId, revision: 5, rebooting: true }
      }
      if (method === 'abort_network_config') {
        aborted = true
        return { transaction_id: transactionId, revision: 5, aborted: true }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, relays)
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError')
    })
    try {
      await expect(configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Home',
        relays: ['wss://new.example'],
        password: { action: 'keep' },
      })).rejects.toThrow(/could not save a recovery route/i)
      expect(activated).toBe(false)
      expect(aborted).toBe(true)
    } finally {
      write.mockRestore()
      await disconnect()
    }
  })

  it('reads only redacted active and trial state over the authenticated relay', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://old.example' }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'get_network_config') {
        return {
          revision: 7,
          active: {
            mode: 'wifi', ssid: 'Home', relays: ['wss://old.example'],
            password_set: true, password: 'must-not-escape',
          },
          trial: null,
          wifi_index: 0,
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://old.example'])
    try {
      await expect(getNetworkConfig()).resolves.toEqual({
        revision: 7,
        active: { mode: 'wifi', ssid: 'Home', relays: ['wss://old.example'], password_set: true },
        joined_index: 0,
        trial: null,
        last_result: null,
      })
      expect(JSON.stringify(await getNetworkConfig())).not.toContain('must-not-escape')
    } finally {
      await disconnect()
    }
  })

  it('stages with a revision, activates, observes the same trial, commits, then replaces relays', async () => {
    const { pubHex } = freshMaster()
    const oldRelays = ['wss://old.example', 'wss://fallback.example']
    const nextRelays = ['wss://new.example:443/']
    let transactionId = ''
    let stageAttempts = 0
    let activated = false
    let committed = false
    let deferAuditConfig = false
    let resolveStaleAuditConfig!: (state: Record<string, unknown>) => void
    let staleAudit: Promise<void> | null = null
    let preStageGeneration = 0
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: oldRelays[0] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'stage_network_config') {
        stageAttempts++
        const request = params as { transaction_id: string; base_revision: number; patch: Record<string, unknown> }
        expect(request.base_revision).toBe(12)
        expect(request.patch).toEqual({
          mode: 'wifi',
          ssid: 'Away',
          relays: nextRelays,
          password: { action: 'set', value: 'new-network-secret' },
        })
        expect(request.patch).not.toHaveProperty('op_mgmt')
        if (!transactionId) transactionId = request.transaction_id
        expect(request.transaction_id).toBe(transactionId)
        throw new Error('timeout waiting for device (stage_network_config)')
      }
      if (method === 'activate_network_config') {
        expect(params).toEqual({ transaction_id: transactionId, revision: 13 })
        expect(pendingNetworkHandoff(pubHex)).toEqual(expect.objectContaining({
          transactionId,
          revision: 13,
          oldRelays,
          candidateRelays: nextRelays,
        }))
        expect(device.connectionGeneration).toBe(preStageGeneration)
        expect(device.relayConfiguredRelays).toBeNull()
        resolveStaleAuditConfig({
          revision: 12,
          active: { mode: 'wifi', ssid: 'Home', relays: oldRelays, password_set: true },
          trial: null,
          last_result: null,
        })
        await staleAudit
        // This audit read began before staging on the same transport and same
        // connection generation. The activation authority epoch must still
        // prevent its late A response from reopening phone pairing.
        expect(device.relayConfiguredRelays).toBeNull()
        activated = true
        return { transaction_id: transactionId, revision: 13, rebooting: true }
      }
      if (method === 'get_network_config') {
        if (deferAuditConfig) {
          deferAuditConfig = false
          return await new Promise<Record<string, unknown>>((resolve) => {
            resolveStaleAuditConfig = resolve
          })
        }
        if (!transactionId) {
          return {
            revision: 12,
            active: { mode: 'wifi', ssid: 'Home', relays: oldRelays, password_set: true },
            trial: null,
          }
        }
        if (committed) {
          return {
            revision: 13,
            active: { mode: 'wifi', ssid: 'Away', relays: nextRelays, password_set: true },
            trial: null,
            last_result: { transaction_id: transactionId, revision: 13, outcome: 'committed' },
          }
        }
        if (!activated) {
          return {
            revision: 13,
            active: { mode: 'wifi', ssid: 'Home', relays: oldRelays, password_set: true },
            trial: {
              transaction_id: transactionId,
              phase: 'staged',
              attempted: 0,
              mode: 'wifi',
              ssid: 'Away',
              relays: nextRelays,
              password_set: true,
            },
          }
        }
        return {
          revision: 13,
          active: { mode: 'wifi', ssid: 'Home', relays: oldRelays, password_set: true },
          trial: {
            transaction_id: transactionId,
            phase: 'trying',
            attempted: 1,
            mode: 'wifi',
            ssid: 'Away',
            relays: nextRelays,
            password_set: true,
          },
        }
      }
      if (method === 'commit_network_config') {
        expect(params).toEqual({ transaction_id: transactionId, revision: 13 })
        committed = true
        return { transaction_id: transactionId, committed: true, revision: 13 }
      }
      if (method === 'abort_network_config') throw new Error('abort should not run')
      return { ok: true }
    })

    // The live transport may be wider than firmware's committed A route after
    // an earlier crash recovery. The new journal must still record exact A.
    await connectRelay(pubHex, [...oldRelays, 'wss://stale-recovery.example'], 'remote signer')
    try {
      preStageGeneration = device.connectionGeneration
      deferAuditConfig = true
      staleAudit = refreshRelayAudit()
      await vi.waitFor(() => expect(resolveStaleAuditConfig).toBeTypeOf('function'))
      const observed = await configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Away',
        relays: nextRelays,
        password: { action: 'set', value: 'new-network-secret' },
      })
      expect(observed).toEqual(expect.objectContaining({
        revision: 13,
        active: { mode: 'wifi', ssid: 'Away', relays: nextRelays, password_set: true },
        trial: null,
        last_result: { transaction_id: transactionId, revision: 13, outcome: 'committed' },
      }))

      expect(stageAttempts).toBe(1)
      expect(device.relays).toEqual(nextRelays)
      expect(listKnownDevices().find((known) => known.pubHex === pubHex)?.relays).toEqual(nextRelays)
      expect(pendingNetworkHandoff(pubHex)).toBeNull()
      expect(relayInstances.filter((instance) => !instance.closed)).toHaveLength(1)
      expect(relayInstances.find((instance) => !instance.closed)?.relays).toEqual(nextRelays)
    } finally {
      await disconnect()
    }
  })

  it('stages a reorder-only relay change in the new order and remembers that order', async () => {
    // Same relays, new order: a real change on the signer, which keeps its
    // first relay open as its home relay. Nothing may treat it as a set.
    const { pubHex } = freshMaster()
    const oldRelays = ['wss://home.example', 'wss://second.example']
    const nextRelays = ['wss://second.example', 'wss://home.example']
    let transactionId = ''
    let activated = false
    let committed = false
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: oldRelays[0] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'stage_network_config') {
        const request = params as { transaction_id: string; base_revision: number; patch: Record<string, unknown> }
        expect(request.patch).toEqual({
          mode: 'wifi',
          ssid: 'Home',
          relays: nextRelays,
          password: { action: 'keep' },
        })
        if (!transactionId) transactionId = request.transaction_id
        throw new Error('timeout waiting for device (stage_network_config)')
      }
      if (method === 'activate_network_config') {
        expect(pendingNetworkHandoff(pubHex)).toEqual(expect.objectContaining({
          transactionId,
          revision: 13,
          oldRelays,
          candidateRelays: nextRelays,
        }))
        activated = true
        return { transaction_id: transactionId, revision: 13, rebooting: true }
      }
      if (method === 'get_network_config') {
        if (!transactionId) {
          return {
            revision: 12,
            active: { mode: 'wifi', ssid: 'Home', relays: oldRelays, password_set: true },
            trial: null,
          }
        }
        if (committed) {
          return {
            revision: 13,
            active: { mode: 'wifi', ssid: 'Home', relays: nextRelays, password_set: true },
            trial: null,
            last_result: { transaction_id: transactionId, revision: 13, outcome: 'committed' },
          }
        }
        return {
          revision: 13,
          active: { mode: 'wifi', ssid: 'Home', relays: oldRelays, password_set: true },
          trial: {
            transaction_id: transactionId,
            phase: activated ? 'trying' : 'staged',
            attempted: activated ? 1 : 0,
            mode: 'wifi',
            ssid: 'Home',
            relays: nextRelays,
            password_set: true,
          },
        }
      }
      if (method === 'commit_network_config') {
        committed = true
        return { transaction_id: transactionId, committed: true, revision: 13 }
      }
      if (method === 'abort_network_config') throw new Error('abort should not run')
      return { ok: true }
    })

    await connectRelay(pubHex, oldRelays, 'remote signer')
    try {
      const observed = await configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Home',
        relays: nextRelays,
        password: { action: 'keep' },
      })
      expect(observed.active.relays).toEqual(nextRelays)
      expect(device.relays).toEqual(nextRelays)
      expect(device.relayConfiguredRelays).toEqual(nextRelays)
      expect(listKnownDevices().find((known) => known.pubHex === pubHex)?.relays).toEqual(nextRelays)
      expect(relayInstances.find((instance) => !instance.closed)?.relays).toEqual(nextRelays)
    } finally {
      await disconnect()
    }
  })

  it('recovers a committed candidate route after a mobile page kill', async () => {
    const { pubHex } = freshMaster()
    const oldRelays = ['wss://old.example']
    const nextRelays = ['wss://new.example']
    const transactionId = '03'.repeat(16)
    rememberDevice(pubHex, oldRelays, 'remote signer')
    expect(savePendingNetworkHandoff({
      devicePubHex: pubHex,
      transactionId,
      revision: 52,
      oldRelays,
      candidateRelays: nextRelays,
    })).toBe(true)
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: nextRelays[0] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'get_network_config') {
        return {
          revision: 52,
          active: { mode: 'wifi', ssid: 'Away', relays: nextRelays, password_set: true },
          trial: null,
          last_result: { transaction_id: transactionId, revision: 52, outcome: 'committed' },
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, oldRelays, 'remote signer')
    try {
      expect(pendingNetworkHandoff(pubHex)).toBeNull()
      expect(listKnownDevices().find((known) => known.pubHex === pubHex)?.relays).toEqual(nextRelays)
      expect(device.relays).toEqual(nextRelays)
      expect(relayInstances.filter((instance) => !instance.closed)).toHaveLength(1)
      expect(relayInstances.find((instance) => !instance.closed)?.relays).toEqual(nextRelays)
    } finally {
      await disconnect()
    }
  })

  it('cannot let an old signer recovery completion overwrite a newly connected signer', async () => {
    const { pubHex: oldPubHex } = freshMaster()
    const { pubHex: newPubHex } = freshMaster()
    const oldRelays = ['wss://old-country.example']
    const candidateRelays = ['wss://candidate-country.example']
    const newRelays = ['wss://current-country.example']
    const transactionId = '04'.repeat(16)
    rememberDevice(oldPubHex, oldRelays, 'old signer')
    expect(savePendingNetworkHandoff({
      devicePubHex: oldPubHex,
      transactionId,
      revision: 52,
      oldRelays,
      candidateRelays,
    })).toBe(true)
    let oldConfigReads = 0
    let resolveOldRecovery!: (state: Record<string, unknown>) => void
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(function (
      this: { devicePub: string },
      method: unknown,
    ) {
      const isOldSigner = this.devicePub === oldPubHex
      if (method === 'get_status') {
        const pubHex = isOldSigner ? oldPubHex : newPubHex
        const relays = isOldSigner ? oldRelays : newRelays
        return Promise.resolve({
          master_count: 1,
          master_npub_hex: pubHex,
          mode: 'wifi-standalone',
          relay: relays[0],
        })
      }
      if (method === 'get_network_config') {
        if (!isOldSigner) return Promise.resolve(remoteNetworkResponse(newRelays))
        oldConfigReads += 1
        if (oldConfigReads === 1) {
          return Promise.resolve({
            revision: 51,
            active: { mode: 'wifi', ssid: 'Old', relays: oldRelays, password_set: true },
            trial: null,
            last_result: null,
          })
        }
        return new Promise<Record<string, unknown>>((resolve) => {
          resolveOldRecovery = resolve
        })
      }
      if (method === 'list_clients') return Promise.resolve({ clients: [] })
      return Promise.resolve({ ok: true })
    })

    const staleConnect = connectRelay(oldPubHex, oldRelays, 'old signer')
    await vi.waitFor(() => expect(resolveOldRecovery).toBeTypeOf('function'))
    await disconnect()
    await connectRelay(newPubHex, newRelays, 'current signer')
    try {
      const currentGeneration = device.connectionGeneration
      resolveOldRecovery({
        revision: 52,
        active: { mode: 'wifi', ssid: 'Candidate', relays: candidateRelays, password_set: true },
        trial: null,
        last_result: { transaction_id: transactionId, revision: 52, outcome: 'committed' },
      })
      await staleConnect

      expect(device.connectionGeneration).toBe(currentGeneration)
      expect(device.relayDevicePub).toBe(newPubHex)
      expect(device.relays).toEqual(newRelays)
      expect(device.relayConfiguredRelays).toEqual(newRelays)
      expect(device.relayStatus?.relay).toBe(newRelays[0])
      expect(device.masters[0]?.npub).toBe(nip19.npubEncode(newPubHex))
      expect(pendingNetworkHandoff(oldPubHex)).toEqual(expect.objectContaining({ transactionId }))
      expect(listKnownDevices().find((known) => known.pubHex === oldPubHex)?.relays)
        .toEqual([...candidateRelays, ...oldRelays])
      expect(relayInstances.filter((instance) => !instance.closed)).toHaveLength(1)
      expect(relayInstances.find((instance) => !instance.closed)?.devicePub).toBe(newPubHex)
    } finally {
      await disconnect()
    }
  })

  describe('a move that outlasts its session', () => {
    const oldRelays = ['wss://home.example'], nextRelays = ['wss://away.example'], otherRelays = ['wss://other.example']
    let moving: string, other: string
    /** What the owner does while the signer is on its new network and the move is not committed. */
    let meanwhile: () => Promise<void>
    let commits: boolean
    let asked: { devicePub: string; method: string }[]

    beforeEach(() => {
      moving = freshMaster().pubHex
      other = freshMaster().pubHex
      asked = []
      let transactionId = '', activated = false, committed = false
      resolveMock.mockResolvedValue(new Map())
      relayRequestMock.mockImplementation(async function (
        this: { devicePub: string; closed: boolean }, method: string, params: { transaction_id: string },
      ) {
        if (this.closed) throw new Error('transport closed')
        asked.push({ devicePub: this.devicePub, method })
        const moves = this.devicePub === moving
        const relays = moves ? oldRelays : otherRelays
        const done = { transaction_id: transactionId, revision: 13 }
        switch (method) {
          case 'get_status':
            return { master_count: 1, master_npub_hex: this.devicePub, mode: 'wifi-standalone', relay: relays[0] }
          case 'list_clients': return { clients: [] }
          case 'get_network_config': {
            if (!moves) return remoteNetworkResponse(otherRelays)
            const active = { mode: 'wifi', ssid: 'Home', relays: oldRelays, password_set: true }
            const next = { ...active, relays: nextRelays }
            if (committed) return { revision: 13, active: next, trial: null, last_result: { ...done, outcome: 'committed' } }
            if (!transactionId) return { revision: 12, active, trial: null }
            const phase = activated ? { phase: 'trying', attempted: 1 } : { phase: 'staged', attempted: 0 }
            return { revision: 13, active, trial: { ...next, transaction_id: transactionId, ...phase } }
          }
          case 'stage_network_config':
            transactionId = params.transaction_id
            return { transaction_id: transactionId, staged: true, revision: 13 }
          case 'activate_network_config':
            activated = true
            return { ...done, rebooting: true }
          case 'commit_network_config':
            await meanwhile()
            if (!commits) throw new Error('storage_full')
            committed = true
            return { ...done, committed: true }
          case 'abort_network_config': return { ...done, aborted: true }
          default: return { ok: true }
        }
      })
    })
    afterEach(disconnect)

    async function move(): Promise<void> {
      await connectRelay(moving, oldRelays, 'moving')
      const moved = configureNetworkRemotely({ mode: 'wifi', ssid: 'Home', relays: nextRelays, password: { action: 'keep' } })
      if (commits) await moved
      else await expect(moved).rejects.toThrow('storage_full')
      // A move that was given up on is settled by the next connection, which tries both.
      const kept = listKnownDevices().find((known) => known.pubHex === moving)
      expect(kept?.relays).toEqual(commits ? nextRelays : [...nextRelays, ...oldRelays])
      expect(pendingNetworkHandoff(moving) !== null).toBe(!commits)
    }
    const open = () => relayInstances.filter((instance) => !instance.closed).map((instance) => instance.devicePub)

    it('asks only the signer that holds a staged change to discard it', async () => {
      await connectRelay(moving, oldRelays, 'moving')
      relayRequestMock.mockImplementationOnce(async () => {
        await connectRelay(other, otherRelays, 'other')
        const trial = { mode: 'wifi', ssid: 'Home', relays: nextRelays, password_set: true }
        return remoteNetworkResponse(oldRelays, {
          trial: { ...trial, transaction_id: 'left-behind', phase: 'staged', attempted: 0 },
        })
      })
      await expect(abortNetworkConfig('left-behind')).rejects.toThrow()
      expect(asked).not.toContainEqual({ devicePub: other, method: 'abort_network_config' })
    })

    describe.each([['and is committed', true], ['and is refused', false]] as const)('%s', (_end, committed) => {
      beforeEach(() => { commits = committed })

      it('leaves alone a signer connected over WiFi since', async () => {
        meanwhile = () => connectRelay(other, otherRelays, 'other')
        await move()
        expect(device.relayDevicePub).toBe(other)
        asked = []
        await relaySetLogQuiet(true)
        expect(asked[0]).toEqual({ devicePub: other, method: 'set_log_level' })
        expect(device.relays).toEqual(otherRelays)
        expect(device.relayConfiguredRelays).toEqual(otherRelays)
        expect(device.portInfo).toContain('other.example')
        expect(open()).toEqual([other])
      })

      it('leaves alone a signer plugged in since', async () => {
        meanwhile = async () => { for (const tell of serialMock.listeners) tell({ kind: 'connected', port: 'USB' }) }
        await move()
        expect([device.mode, device.connected, device.portInfo, device.relays]).toEqual(['serial', true, 'USB', []])
        expect(open()).toEqual([])
      })

      it('does not connect again after the owner has disconnected', async () => {
        meanwhile = disconnect
        await move()
        expect([device.mode, device.connected, device.portInfo, device.relays]).toEqual(['none', false, '', []])
        expect(open()).toEqual([])
      })
    })
  })

  it.each([
    ['a lost commit ACK', 'timeout'],
    ['a malformed commit ACK', 'malformed'],
    ['an error returned after commit', 'error'],
  ] as const)('uses durable terminal state to recover %s for a password-only change', async (_case, failure) => {
    const { pubHex } = freshMaster()
    const relays = ['wss://same.example']
    let transactionId = ''
    let commitAttempted = false
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: relays[0] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'stage_network_config') {
        transactionId = (params as { transaction_id: string }).transaction_id
        return { transaction_id: transactionId, staged: true, revision: 31 }
      }
      if (method === 'activate_network_config') {
        return { transaction_id: transactionId, revision: 31, rebooting: true }
      }
      if (method === 'commit_network_config') {
        commitAttempted = true
        if (failure === 'timeout') throw new Error('timeout waiting for device (commit_network_config)')
        if (failure === 'error') throw new Error('network outcome cleanup failed')
        return { transaction_id: transactionId, committed: false, revision: 30 }
      }
      if (method === 'get_network_config') {
        if (!transactionId) {
          return {
            revision: 30,
            active: { mode: 'wifi', ssid: 'Home', relays, password_set: true },
            trial: null,
            last_result: null,
          }
        }
        if (!commitAttempted) {
          return {
            revision: 31,
            active: { mode: 'wifi', ssid: 'Home', relays, password_set: true },
            trial: {
              transaction_id: transactionId, phase: 'trying', attempted: 1,
              mode: 'wifi', ssid: 'Home', relays, password_set: true,
            },
            last_result: null,
          }
        }
        return {
          revision: 31,
          active: { mode: 'wifi', ssid: 'Home', relays, password_set: true },
          trial: null,
          last_result: { transaction_id: transactionId, revision: 31, outcome: 'committed' },
        }
      }
      if (method === 'abort_network_config') throw new Error('a committed transaction must not be aborted')
      return { ok: true }
    })

    await connectRelay(pubHex, relays)
    try {
      await expect(configureNetworkRemotely({
        mode: 'wifi',
        ssid: 'Home',
        relays,
        password: { action: 'set', value: 'rotated-secret' },
      })).resolves.toEqual(expect.objectContaining({ revision: 31 }))
      expect(relayRequestMock.mock.calls.some((call) => call[0] === 'abort_network_config')).toBe(false)
      expect(device.relays).toEqual(relays)
    } finally {
      await disconnect()
    }
  })

  it('discards an inert staged transaction using its accepted revision', async () => {
    const { pubHex } = freshMaster()
    const relays = ['wss://old.example']
    let aborted = false
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: relays[0] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'get_network_config') {
        return {
          revision: 41,
          active: { mode: 'wifi', ssid: 'Home', relays, password_set: true },
          trial: aborted ? null : {
            transaction_id: 'recover-me', phase: 'staged', attempted: 0,
            mode: 'wifi', ssid: 'Future', relays: ['wss://future.example'], password_set: true,
          },
          last_result: aborted
            ? { transaction_id: 'recover-me', revision: 41, outcome: 'aborted' }
            : null,
        }
      }
      if (method === 'abort_network_config') {
        expect(params).toEqual({ transaction_id: 'recover-me', revision: 41 })
        aborted = true
        return { transaction_id: 'recover-me', revision: 41, aborted: true }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, relays)
    try {
      await expect(abortNetworkConfig('recover-me')).resolves.toEqual(expect.objectContaining({
        revision: 41,
        trial: null,
        last_result: expect.objectContaining({ outcome: 'aborted' }),
      }))
      expect(aborted).toBe(true)
    } finally {
      await disconnect()
    }
  })

  it('aborts a failed commit and keeps the last committed relays remembered', async () => {
    const { pubHex } = freshMaster()
    const oldRelays = ['wss://old.example']
    const nextRelays = ['wss://bad.example']
    let transactionId = ''
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: oldRelays[0] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'get_network_config') {
        if (!transactionId) {
          return {
            revision: 20,
            active: { mode: 'wifi', ssid: 'Good', relays: oldRelays, password_set: true },
            trial: null,
          }
        }
        return {
          revision: 21,
          active: { mode: 'wifi', ssid: 'Good', relays: oldRelays, password_set: true },
          trial: {
            transaction_id: transactionId, phase: 'trying', attempted: 1,
            mode: 'wifi', ssid: 'Bad', relays: nextRelays, password_set: false,
          },
        }
      }
      if (method === 'stage_network_config') {
        transactionId = (params as { transaction_id: string }).transaction_id
        return { transaction_id: transactionId, staged: true, revision: 21 }
      }
      if (method === 'activate_network_config') return { transaction_id: transactionId, revision: 21, rebooting: true }
      if (method === 'commit_network_config') throw new Error('commit denied')
      if (method === 'abort_network_config') return { transaction_id: transactionId, revision: 21, aborted: true }
      return { ok: true }
    })

    await connectRelay(pubHex, oldRelays, 'remote signer')
    try {
      await expect(configureNetworkRemotely({
        mode: 'wifi', ssid: 'Bad', relays: nextRelays, password: { action: 'clear' },
      })).rejects.toThrow('commit denied')
      expect(relayRequestMock).toHaveBeenCalledWith(
        'abort_network_config',
        { transaction_id: transactionId, revision: 21 },
        8_000,
      )
      expect(device.relays).toEqual(oldRelays)
      expect(listKnownDevices().find((known) => known.pubHex === pubHex)?.relays).toEqual(oldRelays)
      expect(relayInstances.filter((instance) => !instance.closed)).toHaveLength(1)
      expect(relayInstances.find((instance) => !instance.closed)?.relays).toEqual(oldRelays)
    } finally {
      await disconnect()
    }
  })
})

describe('syncIdentityMeta over USB', () => {
  const NACK_EMPTY = { type: FrameType.NACK, payload: new Uint8Array() }
  const nackWith = (text: string) => ({ type: FrameType.NACK, payload: new TextEncoder().encode(text) })
  const fwWith = (stats: Record<string, number>) => ({
    type: FrameType.FIRMWARE_INFO_RESPONSE,
    payload: new TextEncoder().encode(JSON.stringify({ version: '0.18.0', board: 'lilygo', ...stats })),
  })
  const avatarOf = (size: number, format: string) => ({ w: size, h: size, format, bytes: new Uint8Array(1) })

  /** Reply to the version ping with `fw`, and to each meta frame from `metaReplies` in turn. */
  function setup(fw: unknown, metaReplies: unknown[]) {
    const { pubHex, master } = freshMaster()
    device.mode = 'serial'
    device.connected = true
    device.masters = [master]
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'zed', picture: 'https://x/z.jpg' }]]))
    loadAvatarMock.mockImplementation(async (_u: string, size: number, format: string) => avatarOf(size, format))
    placeholderMock.mockImplementation((_n: string, size: number, format: string) => avatarOf(size, format))
    buildMetaMock.mockReturnValue(FAKE_FRAME)
    const queue = [...metaReplies]
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array, expect: number[]) => {
      if (expect.includes(FrameType.FIRMWARE_INFO_RESPONSE)) return fw
      if (frame !== FAKE_FRAME) throw new Error('unexpected frame')
      const next = queue.shift()
      if (next instanceof Error) throw next
      return next ?? ACK
    })
  }
  const sizesSent = () => buildMetaMock.mock.calls.map((c) => {
    const a = c[2] as { w: number; format: string }
    return `${a.w}/${a.format}`
  })

  it('sends 64x64 Rgb565 first try when the stats say it fits, and nothing else', async () => {
    setup(fwWith({ nvs_free_entries: 500, nvs_total_entries: 756 }), [])
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'full' })
    expect(sizesSent()).toEqual(['64/rgb565'])
    expect(metaPushes()).toBe(1)
  })

  it('tight storage: new firmware takes 64x64 RGB332 first and nothing else is sent', async () => {
    setup(fwWith({ nvs_free_entries: 340, nvs_total_entries: 756 }), [])
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'full-fewer-colours' })
    expect(sizesSent()).toEqual(['64/rgb332'])
    expect(metaPushes()).toBe(1)
  })

  it('tight storage: old firmware NACKs 64x64 RGB332, then takes 48x48 Rgb565', async () => {
    setup(fwWith({ nvs_free_entries: 200, nvs_total_entries: 756 }), [NACK_EMPTY, ACK])
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'small' })
    expect(sizesSent()).toEqual(['64/rgb332', '48/rgb565'])
  })

  it('never starts below 64x64 RGB332, however full the storage', async () => {
    setup(fwWith({ nvs_free_entries: 0, nvs_total_entries: 756 }), [])
    await syncIdentityMeta()
    expect(sizesSent()).toEqual(['64/rgb332'])
  })

  it('tries 64x64 when the firmware sends no stats', async () => {
    setup(FW_RESP, [])
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'full' })
    expect(sizesSent()).toEqual(['64/rgb565'])
  })

  it('new firmware: takes 64x64 RGB332 after refusing 64x64 Rgb565', async () => {
    setup(FW_RESP, [NACK_EMPTY, ACK])
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'full-fewer-colours' })
    expect(sizesSent()).toEqual(['64/rgb565', '64/rgb332'])
  })

  it('old firmware: NACKs both RGB332 rungs and ends on 48x48 Rgb565', async () => {
    setup(FW_RESP, [NACK_EMPTY, NACK_EMPTY, ACK])
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'small' })
    expect(sizesSent()).toEqual(['64/rgb565', '64/rgb332', '48/rgb565'])
  })

  it('falls to 48x48 RGB332 as the last rung', async () => {
    setup(FW_RESP, [NACK_EMPTY, NACK_EMPTY, NACK_EMPTY, ACK])
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'small' })
    expect(sizesSent()).toEqual(['64/rgb565', '64/rgb332', '48/rgb565', '48/rgb332'])
  })

  it('loads no picture between the version ping and the frame', async () => {
    setup(FW_RESP, [NACK_EMPTY, NACK_EMPTY, ACK])
    const order: string[] = []
    const inner = serialMock.sendAndReceive.getMockImplementation()!
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array, expect: number[]) => {
      order.push(expect.includes(FrameType.FIRMWARE_INFO_RESPONSE) ? 'ping' : 'frame')
      return inner(frame, expect)
    })
    loadAvatarMock.mockImplementation(async (_u: string, size: number, format: string) => {
      order.push('load')
      return avatarOf(size, format)
    })
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'small' })
    expect(order).toEqual(['load', 'load', 'load', 'load', 'ping', 'frame', 'frame', 'frame'])
  })

  it('says the signer has no room when every rung is refused, once each', async () => {
    setup(fwWith({ nvs_free_entries: 200, nvs_total_entries: 756 }), [NACK_EMPTY, NACK_EMPTY, NACK_EMPTY])
    await expect(syncIdentityMeta()).rejects.toThrow(/no room for the picture \(its storage is 74% full\)/)
    expect(sizesSent()).toEqual(['64/rgb332', '48/rgb565', '48/rgb332'])
    expect(metaPushes()).toBe(3)
  })

  it('ends on a plain storage-full line when the last rung is refused with storage_full', async () => {
    const full = nackWith('storage_full: not enough storage left for the avatar; the pairings need the room')
    setup(FW_RESP, [full, full, full, full])
    await expect(syncIdentityMeta()).rejects.toThrow(
      "The picture was not stored because the signer's storage is full. Removing a pairing frees room.",
    )
    expect(sizesSent()).toEqual(['64/rgb565', '64/rgb332', '48/rgb565', '48/rgb332'])
  })

  it('steps down on storage_full and stores the smaller picture', async () => {
    const full = nackWith('storage_full: not enough storage left for the avatar; the pairings need the room')
    setup(fwWith({ nvs_free_entries: 200, nvs_total_entries: 756 }), [full, full, ACK])
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'small' })
    expect(sizesSent()).toEqual(['64/rgb332', '48/rgb565', '48/rgb332'])
  })

  it('keeps the stats-based start no lower than 64x64 RGB332', async () => {
    setup(fwWith({ nvs_free_entries: 130, nvs_total_entries: 756 }), [])
    await syncIdentityMeta()
    expect(sizesSent()).toEqual(['64/rgb332'])
  })

  it('omits the percentage when the signer did not report its storage', async () => {
    setup(FW_RESP, [NACK_EMPTY, NACK_EMPTY, NACK_EMPTY, NACK_EMPTY])
    await expect(syncIdentityMeta()).rejects.toThrow(/^The signer has no room for the picture\./)
    expect(sizesSent()).toEqual(['64/rgb565', '64/rgb332', '48/rgb565', '48/rgb332'])
  })

  describe('USB session', () => {
    const PAIRING = 'ab'.repeat(32)
    const sessionAck = (code: number) => ({ type: FrameType.SESSION_ACK, payload: new Uint8Array([code]) })
    /** Frame types sent, in order: `auth`, `ping` or `card`. */
    let sent: string[] = []

    /** As `setup`, with a signer that answers the session frame from `authReplies`. */
    function paired(authReplies: unknown[], metaReplies: unknown[], { stored = true } = {}) {
      setup(FW_RESP, [])
      if (stored) localStorage.setItem('heartwood.bridgeSecret', PAIRING)
      device.bridgeAuthed = false
      sent = []
      const auths = [...authReplies]
      const metas = [...metaReplies]
      serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array, expect: number[]) => {
        if (expect.includes(FrameType.SESSION_ACK)) { sent.push('auth'); return auths.shift() ?? sessionAck(0x00) }
        if (expect.includes(FrameType.FIRMWARE_INFO_RESPONSE)) { sent.push('ping'); return FW_RESP }
        if (frame !== FAKE_FRAME) throw new Error('unexpected frame')
        sent.push('card')
        return metas.shift() ?? ACK
      })
    }

    it('opens the session with this browser\'s pairing before the ping', async () => {
      paired([sessionAck(0x00)], [ACK])
      expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'full' })
      expect(sent).toEqual(['auth', 'ping', 'card'])
      expect(device.bridgeAuthed).toBe(true)
    })

    it('does not present the pairing again once the session is open', async () => {
      paired([], [ACK])
      device.bridgeAuthed = true
      expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'full' })
      expect(sent).toEqual(['ping', 'card'])
    })

    it('reopens a session the signer dropped, once, and goes back through the ping', async () => {
      paired([sessionAck(0x00)], [nackWith('bridge auth required'), ACK])
      device.bridgeAuthed = true // stale: the signer restarted under the page
      expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'full' })
      expect(sent).toEqual(['ping', 'card', 'auth', 'ping', 'card'])
    })

    it('stops when the signer still refuses after accepting the pairing', async () => {
      paired([sessionAck(0x00), sessionAck(0x00)], [nackWith('bridge auth required'), nackWith('bridge auth required')])
      await expect(syncIdentityMeta()).rejects.toThrow(/although it accepted this browser's USB pairing/)
      expect(sent).toEqual(['auth', 'ping', 'card', 'auth', 'ping', 'card'])
    })

    it('reports a different pairing after one attempt and sends nothing more', async () => {
      paired([sessionAck(0x01)], [])
      await expect(syncIdentityMeta()).rejects.toThrow(/managed over USB from another browser or bridge/)
      expect(sent).toEqual(['auth'])
    })

    it('never starts a pairing when the signer has none', async () => {
      paired([sessionAck(0x02)], [ACK])
      expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'full' })
      expect(sent).toEqual(['auth', 'ping', 'card'])
      expect(device.awaitingButton).toBeNull()
    })

    it('makes no pairing in a browser that has none, and names the other pairing on refusal', async () => {
      paired([], [nackWith('bridge auth required')], { stored: false })
      device.usbPairingRefused = false
      await expect(syncIdentityMeta()).rejects.toThrow(/managed over USB from another browser or bridge/)
      expect(sent).toEqual(['ping', 'card'])
      expect(localStorage.getItem('heartwood.bridgeSecret')).toBeNull()
      // Which offers to make this computer the USB manager, as the message says.
      expect(device.usbPairingRefused).toBe(true)
      device.usbPairingRefused = false
    })

    it('never tells the owner to sign in', async () => {
      paired([sessionAck(0x00), sessionAck(0x00)], [nackWith('bridge auth required'), nackWith('bridge auth required')])
      await expect(syncIdentityMeta()).rejects.not.toThrow(/sign in/i)
    })
  })

  it('still retries a timeout, then succeeds', async () => {
    vi.useFakeTimers()
    try {
      setup(FW_RESP, [new Error('timeout'), ACK])
      const p = syncIdentityMeta()
      await vi.advanceTimersByTimeAsync(2_500)
      expect(await p).toEqual({ name: 'zed', picture: 'full' })
      expect(metaPushes()).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the placeholder when the picture fetch fails', async () => {
    setup(FW_RESP, [])
    loadAvatarMock.mockRejectedValue(new Error('tainted canvas'))
    expect(await syncIdentityMeta()).toEqual({ name: 'zed', picture: 'placeholder' })
  })
})

describe('identity card auto-sync on serial master list', () => {
  it('pushes name + avatar once the master npub is known, and dedupes repeats', async () => {
    const { pubHex, master } = freshMaster()
    device.mode = 'serial'
    device.connected = true
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'alice', picture: 'https://x/a.jpg' }]]))
    loadAvatarMock.mockResolvedValue(FAKE_AVATAR)
    buildMetaMock.mockReturnValue(FAKE_FRAME)
    mockResponsiveDevice()

    emitMasterList([master])
    await vi.waitFor(() => expect(serialMock.sendAndReceive).toHaveBeenCalledWith(FAKE_FRAME, [FrameType.ACK, FrameType.NACK], 20_000))
    expect(device.masters).toEqual([master])
    expect(device.logs.join('\n')).toContain('identity card synced to signer: alice (full picture)')

    // A second list refresh must not rewrite the signer's NVS.
    emitMasterList([master])
    await new Promise((r) => setTimeout(r, 0))
    expect(metaPushes()).toBe(1)
  })

  it('does not present a refused pairing again on later refreshes', async () => {
    const { pubHex, master } = freshMaster()
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = false
    localStorage.setItem('heartwood.bridgeSecret', 'cd'.repeat(32))
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'alice', picture: 'https://x/a.jpg' }]]))
    loadAvatarMock.mockResolvedValue(FAKE_AVATAR)
    buildMetaMock.mockReturnValue(FAKE_FRAME)
    let auths = 0
    serialMock.sendAndReceive.mockImplementation(async (_frame: Uint8Array, expect: number[]) => {
      if (expect.includes(FrameType.SESSION_ACK)) { auths++; return { type: FrameType.SESSION_ACK, payload: new Uint8Array([0x01]) } }
      if (expect.includes(FrameType.FIRMWARE_INFO_RESPONSE)) return FW_RESP
      return ACK
    })

    emitMasterList([master])
    await vi.waitFor(() => expect(device.logs.join('\n')).toContain('identity card sync failed: This signer is managed over USB from another browser or bridge'))
    for (let i = 0; i < 4; i++) {
      emitMasterList([master])
      await new Promise((r) => setTimeout(r, 0))
    }
    expect(auths).toBe(1)
    expect(metaPushes()).toBe(0)
  })

  it('falls back to the placeholder disc when the profile has no picture', async () => {
    const { pubHex, master } = freshMaster()
    device.mode = 'serial'
    device.connected = true
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'bob' }]]))
    placeholderMock.mockReturnValue(FAKE_AVATAR)
    buildMetaMock.mockReturnValue(FAKE_FRAME)
    mockResponsiveDevice()

    emitMasterList([master])
    await vi.waitFor(() => expect(metaPushes()).toBe(1))
    expect(placeholderMock).toHaveBeenCalledWith('bob', 64, 'rgb565')
    expect(loadAvatarMock).not.toHaveBeenCalled()
  })

  it('falls back to the placeholder disc when the picture host refuses (CORS)', async () => {
    const { pubHex, master } = freshMaster()
    device.mode = 'serial'
    device.connected = true
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'carol', picture: 'https://x/c.jpg' }]]))
    loadAvatarMock.mockRejectedValue(new Error('tainted canvas'))
    placeholderMock.mockReturnValue(FAKE_AVATAR)
    buildMetaMock.mockReturnValue(FAKE_FRAME)
    mockResponsiveDevice()

    emitMasterList([master])
    await vi.waitFor(() => expect(metaPushes()).toBe(1))
    expect(placeholderMock).toHaveBeenCalledWith('carol', 64, 'rgb565')
  })

  it('releases the dedupe guard when no profile exists yet, so a later refresh retries', async () => {
    const { pubHex, master } = freshMaster()
    device.mode = 'serial'
    device.connected = true
    resolveMock.mockResolvedValue(new Map()) // nothing on the relays yet

    emitMasterList([master])
    await vi.waitFor(() => expect(resolveMock).toHaveBeenCalledTimes(1))
    // Let the first (fruitless) run finish and release the dedupe guard before
    // the next list refresh arrives.
    await new Promise((r) => setTimeout(r, 10))
    expect(serialMock.sendAndReceive).not.toHaveBeenCalled()

    // Profile appears later — the next master list refresh must push it.
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'dave', picture: 'https://x/d.jpg' }]]))
    loadAvatarMock.mockResolvedValue(FAKE_AVATAR)
    buildMetaMock.mockReturnValue(FAKE_FRAME)
    mockResponsiveDevice()
    emitMasterList([master])
    await vi.waitFor(() => expect(metaPushes()).toBe(1))
  })

  it('auto-syncs over the relay once get_status resolves the master', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'erin', picture: 'https://x/e.jpg' }]]))
    loadAvatarMock.mockResolvedValue(FAKE_AVATAR)
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await vi.waitFor(() => {
        expect(relayRequestMock).toHaveBeenCalledWith(
          'set_identity_meta',
          expect.objectContaining({ name: 'erin', w: 2, h: 2, avatar_b64: expect.any(String) }),
          30_000,
        )
      })
      // Relay pushes shrink to 48x48 — a 64x64 event OOM-rebooted a T-Display.
      expect(loadAvatarMock).toHaveBeenCalledWith('https://x/e.jpg', 48, 'rgb332')
      expect(loadAvatarMock).not.toHaveBeenCalledWith('https://x/e.jpg', 64, expect.anything())
      expect(serialMock.sendAndReceive).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(device.logs.join('\n')).toContain('identity card synced to signer: erin (small picture)'))
    } finally {
      await disconnect() // clears the 4s status poll
    }
  })

  describe('relay picture ladder', () => {
    const relayCalls = () => relayRequestMock.mock.calls.filter((c) => c[0] === 'set_identity_meta')
    async function relaySetup(replies: (string | null)[]) {
      const { pubHex } = freshMaster()
      resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'erin', picture: 'https://x/e.jpg' }]]))
      loadAvatarMock.mockImplementation(async (_u: string, size: number, format: string) => ({
        w: size, h: size, format, bytes: format === 'rgb332' ? new Uint8Array([1]) : new Uint8Array([2, 2]),
      }))
      const queue = [...replies]
      relayRequestMock.mockImplementation(async (method: unknown) => {
        if (method === 'get_status') return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
        if (method === 'list_clients') return { clients: [] }
        if (method === 'set_identity_meta') {
          const err = queue.shift()
          if (err) throw new Error(err)
        }
        return { ok: true }
      })
      await connectRelay(pubHex, ['wss://r.example'])
    }
    const sent = () => relayCalls().map((c) => (c[1] as { avatar_b64: string }).avatar_b64)
    const RGB332 = 'AQ==' // [1]
    const RGB565 = 'AgI=' // [2, 2]

    it('sends 48x48 RGB332 first and stops when it is accepted', async () => {
      await relaySetup([null])
      try {
        await vi.waitFor(() => expect(device.logs.join('\n')).toContain('(small picture)'))
        expect(relayCalls()).toHaveLength(1)
        expect(relayCalls()[0]![1]).toMatchObject({ w: 48, h: 48 })
        expect(sent()).toEqual([RGB332])
      } finally { await disconnect() }
    })

    it('falls back to 48x48 Rgb565 on older firmware\'s length refusal', async () => {
      await relaySetup(['avatar length 2304 != w*h*2'])
      try {
        await vi.waitFor(() => expect(relayCalls()).toHaveLength(2))
        expect(sent()).toEqual([RGB332, RGB565])
        await vi.waitFor(() => expect(device.logs.join('\n')).toContain('(small picture)'))
      } finally { await disconnect() }
    })

    it('never falls back on storage_full, and says the signer is full', async () => {
      await relaySetup(['storage_full: not enough storage left for the avatar; the pairings need the room'])
      try {
        await vi.waitFor(() => expect(device.logs.join('\n')).toContain('Removing a pairing frees room'))
        expect(relayCalls()).toHaveLength(1)
        expect(loadAvatarMock).not.toHaveBeenCalledWith(expect.anything(), 64, expect.anything())
      } finally { await disconnect() }
    })

    it('does not fall back on an unrelated error', async () => {
      await relaySetup(['name must be 1-255 bytes'])
      try {
        await vi.waitFor(() => expect(device.logs.join('\n')).toContain('identity card sync failed: name must be'))
        expect(relayCalls()).toHaveLength(1)
      } finally { await disconnect() }
    })
  })

  it('adds signer audit entries from relay status to the log', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return {
          master_count: 1,
          master_npub_hex: pubHex,
          mode: 'wifi-standalone',
          relay: 'wss://r',
          audit: [
            {
              seq: 1,
              method: 'sign_event',
              label: 'Primal',
              client: 'a'.repeat(64),
              kind: 0,
              preview: '{"name":"alice"}',
              outcome: 'signed',
            },
            {
              seq: 2,
              method: 'nip04_decrypt',
              label: 'Primal',
              client: 'b'.repeat(64),
              kind: null,
              preview: 'peer 12345678 - content redacted',
              outcome: 'ok',
            },
            {
              seq: 3,
              method: 'sign_event',
              label: '',
              client: 'c'.repeat(64),
              kind: 999999,
              preview: '{"custom":true}',
              outcome: 'signed',
            },
          ],
        }
      }
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.logs.join('\n')).toContain('Sign audit: signed Profile (kind 0) for Primal from client aaaaaaaa; preview: {"name":"alice"}')
      expect(device.logs.join('\n')).toContain('Sign audit: nip04_decrypt ok for Primal from client bbbbbbbb; preview: peer 12345678 - content redacted')
      expect(device.logs.join('\n')).toContain('Sign audit: signed unknown Nostr kind 999999 for unknown app from client cccccccc; preview: {"custom":true}')
      expect(device.signerActivity).toEqual(expect.arrayContaining([
        expect.objectContaining({
          source: 'relay-audit',
          action: 'signed',
          app: 'Primal',
          client: 'aaaaaaaa',
          kind: 0,
          kindText: 'Profile (kind 0)',
          preview: '{"name":"alice"}',
        }),
        expect.objectContaining({
          source: 'relay-audit',
          action: 'nip04_decrypt ok',
          app: 'Primal',
          client: 'bbbbbbbb',
          kind: null,
          preview: 'peer 12345678 - content redacted',
        }),
        expect.objectContaining({
          source: 'relay-audit',
          action: 'signed',
          app: 'unknown app',
          client: 'cccccccc',
          kind: 999999,
          kindText: 'unknown Nostr kind 999999',
          preview: '{"custom":true}',
        }),
      ]))
    } finally {
      await disconnect()
    }
  })

  it('records signer activity from structured firmware log lines', () => {
    for (const fn of serialMock.listeners) {
      fn({
        kind: 'log',
        line: 'sign_event signed: App Data (30078) for primal — {"subkey":"user-home-feeds"}',
      })
    }

    expect(device.signerActivity).toHaveLength(1)
    expect(device.signerActivity[0]).toEqual(expect.objectContaining({
      source: 'device-log',
      method: 'sign_event',
      outcome: 'signed',
      action: 'signed',
      app: 'primal',
      client: '',
      kind: 30078,
      kindText: 'App Data (kind 30078)',
      preview: '{"subkey":"user-home-feeds"}',
    }))
  })

  it('maps remembered client pubkeys from relay slot listings', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') {
        return {
          clients: [
            {
              slot_index: 0,
              label: 'Primal',
              current_pubkey: 'a'.repeat(64),
              authorized_pubkeys: ['a'.repeat(64), 'b'.repeat(64)],
              allowed_methods: ['sign_event', 'nip04_decrypt'],
              allowed_kinds: [30078],
              auto_approve: true,
              signing_approved: true,
            },
          ],
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.slots[0]?.authorized_pubkeys).toEqual(['a'.repeat(64), 'b'.repeat(64)])
    } finally {
      await disconnect()
    }
  })

  it('summarizes multi-relay WiFi connections without hiding the full relay set', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    const relays = ['wss://relay.trotters.cc', 'wss://nos.lol', 'wss://relay.primal.net']
    await connectRelay(pubHex, relays)
    try {
      expect(device.portInfo).toContain('3 relays')
      expect(device.relays).toEqual(relays)
      expect(relayRepublishRequestMock).not.toHaveBeenCalled()
    } finally {
      await disconnect()
    }
  })

  it('keeps authenticated active relays separate from a cached recovery route', async () => {
    const { pubHex } = freshMaster()
    const recoveryRelays = ['wss://cached.example', 'wss://stale.example']
    const activeRelays = ['wss://active.example']
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: activeRelays[0] }
      }
      if (method === 'get_network_config') {
        return {
          revision: 7,
          active: {
            mode: 'wifi',
            ssid: 'redacted-by-test',
            relays: activeRelays,
            password_set: true,
          },
          trial: null,
          last_result: null,
        }
      }
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, recoveryRelays)
    try {
      expect(device.relays).toEqual(recoveryRelays)
      expect(device.relayConfiguredRelays).toEqual(activeRelays)
    } finally {
      await disconnect()
    }
  })

  it('invalidates an already-proven relay route while a network trial is live', async () => {
    const { pubHex } = freshMaster()
    const activeRelays = ['wss://old.example']
    let trialActive = false
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: activeRelays[0] }
      }
      if (method === 'get_network_config') {
        return {
          revision: 8,
          active: { mode: 'wifi', ssid: 'old', relays: activeRelays, password_set: true },
          trial: trialActive
            ? {
                transaction_id: 'tx-in-flight',
                mode: 'wifi',
                ssid: 'new',
                relays: ['wss://new.example'],
                password_set: true,
                attempted: 1,
                phase: 'trying',
              }
            : null,
          last_result: null,
        }
      }
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, activeRelays)
    try {
      expect(device.relayConfiguredRelays).toEqual(activeRelays)
      trialActive = true
      await refreshRelayAudit()
      expect(device.relayConfiguredRelays).toBeNull()
      trialActive = false
      await refreshRelayAudit()
      expect(device.relayConfiguredRelays).toEqual(activeRelays)
    } finally {
      await disconnect()
    }
  })

  it('replaces authenticated relay A with a remote manager change to B on the next cycle', async () => {
    const { pubHex } = freshMaster()
    const relayA = ['wss://country-a.example']
    const relayB = ['wss://country-b.example']
    let activeRelays = relayA
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: activeRelays[0] }
      }
      if (method === 'get_network_config') return remoteNetworkResponse(activeRelays)
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, relayA)
    try {
      expect(device.relayConfiguredRelays).toEqual(relayA)
      activeRelays = relayB
      await refreshRelayAudit()
      expect(device.relayConfiguredRelays).toEqual(relayB)
      expect(relayRequestMock.mock.calls.filter((call) => call[0] === 'get_network_config')).toHaveLength(2)
    } finally {
      await disconnect()
    }
  })

  it('clears relay authority on a failed refresh and restores it only after a fresh cycle', async () => {
    const { pubHex } = freshMaster()
    const activeRelays = ['wss://active.example']
    let failStatus = false
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        if (failStatus) throw new Error('timeout waiting for device (get_status)')
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: activeRelays[0] }
      }
      if (method === 'get_network_config') return remoteNetworkResponse(activeRelays)
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, activeRelays)
    try {
      expect(device.relayStatus).not.toBeNull()
      expect(device.relayConfiguredRelays).toEqual(activeRelays)
      failStatus = true
      await refreshRelayAudit()
      expect(device.relayStatus).toBeNull()
      expect(device.relayConfiguredRelays).toBeNull()
      failStatus = false
      await refreshRelayAudit()
      expect(device.relayStatus).not.toBeNull()
      expect(device.relayConfiguredRelays).toEqual(activeRelays)
    } finally {
      await disconnect()
    }
  })

  it('keeps capabilities and slots from the last full poll when a reply is truncated', async () => {
    const { pubHex } = freshMaster()
    const activeRelays = ['wss://active.example']
    let truncated = false
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        if (truncated) {
          // A trimmed low-heap reply (minimal_status_json in relay.rs): no
          // capabilities/slots, but at_rest/unlock_phone_count still ride it.
          return {
            master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: activeRelays[0],
            at_rest: 'vault', unlock_phone_count: 2, truncated: true,
          }
        }
        return {
          master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: activeRelays[0],
          capabilities: ['phone_unlock_v1'], slots: 3, at_rest: 'vault', unlock_phone_count: 2,
        }
      }
      if (method === 'get_network_config') return remoteNetworkResponse(activeRelays)
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, activeRelays)
    try {
      expect(device.relayStatus?.truncated).toBeUndefined()
      expect(device.relayStatus?.capabilities).toEqual(['phone_unlock_v1'])
      expect(device.relayStatus?.slots).toBe(3)

      truncated = true
      await refreshRelayAudit()

      expect(device.relayStatus?.truncated).toBe(true)
      expect(device.relayStatus?.capabilities).toEqual(['phone_unlock_v1'])
      expect(device.relayStatus?.slots).toBe(3)
      expect(device.relayStatus?.at_rest).toBe('vault')
      expect(device.relayStatus?.unlock_phone_count).toBe(2)
    } finally {
      await disconnect()
    }
  })

  it('reports a damaged phone blob as null, not zero, over the relay', async () => {
    const { pubHex } = freshMaster()
    const activeRelays = ['wss://active.example']
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return {
          master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: activeRelays[0],
          at_rest: 'pin', unlock_phone_count: null,
        }
      }
      if (method === 'get_network_config') return remoteNetworkResponse(activeRelays)
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, activeRelays)
    try {
      expect(device.relayStatus?.at_rest).toBe('pin')
      expect(device.relayStatus?.unlock_phone_count).toBeNull()
    } finally {
      await disconnect()
    }
  })

  it('ignores a configured-route completion from an obsolete connection generation', async () => {
    const { pubHex } = freshMaster()
    const relayA = ['wss://country-a.example']
    const relayB = ['wss://stale-country-b.example']
    const relayC = ['wss://current-country-c.example']
    let deferConfig = false
    let finishConfig!: (state: Record<string, unknown>) => void
    relayRequestMock.mockImplementation((method: unknown) => {
      if (method === 'get_status') {
        return Promise.resolve({ master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: relayA[0] })
      }
      if (method === 'get_network_config') {
        if (deferConfig) {
          return new Promise((resolve) => { finishConfig = resolve })
        }
        return Promise.resolve(remoteNetworkResponse(relayA))
      }
      if (method === 'list_clients') return Promise.resolve({ clients: [] })
      return Promise.resolve({ ok: true })
    })

    await connectRelay(pubHex, relayA)
    try {
      deferConfig = true
      const staleRefresh = refreshRelayAudit()
      await vi.waitFor(() => expect(finishConfig).toBeTypeOf('function'))
      device.connectionGeneration += 1
      device.relayStatus = { master_count: 1, slots: 0, mode: 'wifi-standalone', relay: relayC[0]!, capabilities: [] }
      device.relayConfiguredRelays = relayC
      finishConfig(remoteNetworkResponse(relayB))
      await staleRefresh
      expect(device.relayConfiguredRelays).toEqual(relayC)
      expect(device.relayStatus?.relay).toBe(relayC[0])
    } finally {
      await disconnect()
    }
  })

  it('probes an unsupported network-config method only once per relay connection', async () => {
    const { pubHex } = freshMaster()
    let configReads = 0
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://old.example' }
      }
      if (method === 'get_network_config') {
        configReads += 1
        throw new Error('unknown method get_network_config')
      }
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://old.example'])
    try {
      expect(device.relayConfiguredRelays).toEqual([])
      await refreshRelayAudit()
      expect(configReads).toBe(1)
      expect(device.relayConfiguredRelays).toEqual([])
    } finally {
      await disconnect()
    }
  })

  it('falls back to another saved operator key when the signer ignores the first', async () => {
    const { pubHex } = freshMaster()
    localStorage.setItem(LS_SK, 'b'.repeat(64))
    localStorage.setItem(LS_MNEMONIC, generateOperatorMnemonic())
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(function (this: { operatorPub?: string }, method: unknown) {
      if (method === 'get_status') {
        if (this.operatorPub === 'legacy-op') {
          return Promise.reject(new Error('timeout waiting for device (get_status)'))
        }
        return Promise.resolve({ master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' })
      }
      if (method === 'get_network_config') return Promise.resolve(remoteNetworkResponse())
      if (method === 'list_clients') return Promise.resolve({ clients: [] })
      return Promise.resolve({ ok: true })
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.operatorPub).toBe('op')
      const getStatusCalls = relayRequestMock.mock.calls.filter((c) => c[0] === 'get_status')
      expect(getStatusCalls).toHaveLength(2)
      expect(device.masters[0]?.npub).toBe(nip19.npubEncode(pubHex))
      expect(device.error).toBeNull()
    } finally {
      await disconnect()
    }
  })

  it('a phone handoff authenticates with only its exact imported operator', async () => {
    const { pubHex } = freshMaster()
    const importedSecret = 'b'.repeat(64)
    localStorage.setItem(LS_SK, importedSecret)
    localStorage.setItem(LS_MNEMONIC, generateOperatorMnemonic())
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(function (this: { operatorPub?: string }, method: unknown) {
      if (method === 'get_status') {
        if (this.operatorPub !== 'legacy-op') throw new Error('wrong operator was tried')
        return Promise.resolve({ master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' })
      }
      if (method === 'list_clients') return Promise.resolve({ clients: [] })
      return Promise.resolve({ ok: true })
    })

    const progress = vi.fn()
    await connectRelay(
      pubHex,
      ['wss://r.example'],
      undefined,
      pubHexFromSecret(importedSecret)!,
      undefined,
      progress,
    )
    try {
      expect(relayInstances).toHaveLength(1)
      expect(device.operatorPub).toBe('legacy-op')
      expect(relayRepublishRequestMock).toHaveBeenCalledWith(
        'get_status',
        {},
        75_000,
        5_000,
        expect.objectContaining({
          onPublishSubmitted: expect.any(Function),
          onPublishAccepted: expect.any(Function),
        }),
      )
      expect(progress.mock.calls.map((call) => call[0])).toEqual([
        'opening-relays',
        'relay-opened',
        'request-published',
        'waiting-for-signer',
        'response-authenticated',
      ])
      expect(relayRequestMock.mock.calls.filter((call) => call[0] === 'get_status')).toHaveLength(1)
      expect(device.masters[0]?.npub).toBe(nip19.npubEncode(pubHex))
    } finally {
      await disconnect()
    }
  })

  it('does not let an aborted phone handoff mutate global device state', async () => {
    const { pubHex } = freshMaster()
    const importedSecret = 'b'.repeat(64)
    localStorage.setItem(LS_SK, importedSecret)
    let finishStatus!: (status: Record<string, unknown>) => void
    relayRequestMock.mockImplementation((method: unknown) => {
      if (method === 'get_status') {
        return new Promise<Record<string, unknown>>((resolve) => { finishStatus = resolve })
      }
      return Promise.resolve({ clients: [] })
    })
    const controller = new AbortController()

    const connecting = connectRelay(
      pubHex,
      ['wss://r.example'],
      undefined,
      pubHexFromSecret(importedSecret)!,
      controller.signal,
    )
    const rejection = expect(connecting).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(finishStatus).toBeTypeOf('function'))
    controller.abort(new DOMException('superseded', 'AbortError'))
    finishStatus({
      master_count: 1,
      master_npub_hex: pubHex,
      mode: 'wifi-standalone',
      relay: 'wss://r',
    })

    await rejection
    expect(device.connected).toBe(false)
    expect(device.mode).toBe('none')
    expect(relayInstances.at(-1)?.closed).toBe(true)
  })

  it('uses the long relay status timeout when refreshing signing audit', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return {
          master_count: 1,
          master_npub_hex: pubHex,
          mode: 'wifi-standalone',
          relay: 'wss://r',
          audit: [],
        }
      }
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    relayRequestMock.mockClear()
    try {
      await refreshRelayAudit()
      expect(relayRequestMock).toHaveBeenCalledWith('get_status', {}, 75_000)
      expect(relayRequestMock).toHaveBeenCalledWith('list_clients', {}, 75_000, undefined)
    } finally {
      await disconnect()
    }
  })

  it('logs relay status timeouts so a busy signer is visible', async () => {
    const { pubHex } = freshMaster()
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') throw new Error('timeout waiting for device (get_status)')
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.logs.join('\n')).toContain('WiFi status read timed out; signer may be busy signing or reconnecting.')
      expect(device.logs.join('\n')).toContain('timeout waiting for device (get_status)')
    } finally {
      await disconnect()
    }
  })

  it('re-fetches a pending bunker URI over relay management when the session cache is empty', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'list_clients') return { clients: [{
        slot_index: 3,
        label: 'pending',
        allowed_methods: ['get_public_key'],
        allowed_kinds: [],
        secret_fingerprint: SLOT_FP,
      }] }
      if (method === 'client_uri') return {
        slot_index: 3,
        secret_fingerprint: SLOT_FP,
        bunker_uri: 'bunker://abc?relay=wss%3A%2F%2Fr&secret=secret',
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await expect(mgmtClientUri(3, SLOT_FP)).resolves.toBe('bunker://abc?relay=wss%3A%2F%2Fr&secret=secret')
      expect(relayRequestMock).toHaveBeenCalledWith('client_uri', {
        slot_index: 3,
        expected_secret_fingerprint: SLOT_FP,
      }, 35_000, undefined)
    } finally {
      await disconnect()
    }
  })

  it('creates a relay client with one versioned exact-policy request', async () => {
    const { pubHex } = freshMaster()
    const policy = fullClientPolicy()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'create_client_v2') {
        expect(params).toEqual({ label: 'Damus', policy })
        return {
          slot_index: 4,
          bunker_uri: 'bunker://abc?relay=wss%3A%2F%2Fr&secret=sek',
          secret: 'sek',
          signing_approved: true,
          secret_fingerprint: SLOT_FP,
          policy_version: 2,
          ...policy,
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await expect(mgmtCreateClient('Damus', policy)).resolves.toEqual(expect.objectContaining({ slot_index: 4 }))
      expect(relayRequestMock).toHaveBeenCalledWith('create_client_v2', { label: 'Damus', policy }, 35_000, undefined)
      expect(device.slotUris[4]).toBeUndefined()
    } finally {
      await disconnect()
    }
  })

  it('mints a persona-addressed client on pairing_identity_v1 firmware', async () => {
    const { pubHex } = freshMaster()
    const policy = fullClientPolicy()
    const persona = 'c'.repeat(64)
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r', capabilities: ['client_policy_v2', 'pairing_identity_v1'] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'create_client_v2') {
        expect(params).toEqual({ label: 'Ada app', policy, identity: persona })
        return {
          slot_index: 5,
          npub_hex: persona,
          bunker_uri: `bunker://${persona}?relay=wss%3A%2F%2Fr&secret=sek`,
          secret: 'sek',
          signing_approved: true,
          secret_fingerprint: SLOT_FP,
          policy_version: 2,
          ...policy,
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await expect(mgmtCreateClient('Ada app', policy, persona)).resolves.toEqual(
        expect.objectContaining({ bunker_uri: `bunker://${persona}?relay=wss%3A%2F%2Fr&secret=sek` }),
      )
    } finally {
      await disconnect()
    }
  })

  it('re-addresses the link locally when the firmware lacks pairing_identity_v1', async () => {
    const { pubHex } = freshMaster()
    const policy = fullClientPolicy()
    const persona = 'c'.repeat(64)
    const masterEndpoint = 'd'.repeat(64)
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r', capabilities: ['client_policy_v2'] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'create_client_v2') {
        // Old firmware must never be sent the identity param it would ignore.
        expect(params).toEqual({ label: 'Ada app', policy })
        return {
          slot_index: 5,
          npub_hex: masterEndpoint,
          bunker_uri: `bunker://${masterEndpoint}?relay=wss%3A%2F%2Fr&secret=sek`,
          secret: 'sek',
          signing_approved: true,
          secret_fingerprint: SLOT_FP,
          policy_version: 2,
          ...policy,
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await expect(mgmtCreateClient('Ada app', policy, persona)).resolves.toEqual(
        expect.objectContaining({ bunker_uri: `bunker://${persona}?relay=wss%3A%2F%2Fr&secret=sek` }),
      )
    } finally {
      await disconnect()
    }
  })

  it('revokes and fails closed when the signer does not echo the addressed persona', async () => {
    const { pubHex } = freshMaster()
    const policy = fullClientPolicy()
    const persona = 'c'.repeat(64)
    resolveMock.mockResolvedValue(new Map())
    const revoked: unknown[] = []
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r', capabilities: ['pairing_identity_v1'] }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'revoke_client') { revoked.push(params); return { ok: true } }
      if (method === 'create_client_v2') {
        return {
          slot_index: 5,
          npub_hex: 'e'.repeat(64),
          bunker_uri: `bunker://${'e'.repeat(64)}?relay=wss%3A%2F%2Fr&secret=sek`,
          secret: 'sek',
          signing_approved: true,
          secret_fingerprint: SLOT_FP,
          policy_version: 2,
          ...policy,
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await expect(mgmtCreateClient('Ada app', policy, persona)).rejects.toThrow(/did not confirm/)
      expect(revoked).toHaveLength(1)
    } finally {
      await disconnect()
    }
  })

  it('refreshes the slot list before surfacing a cross-manager mutation conflict', async () => {
    const { pubHex } = freshMaster()
    let clientReads = 0
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') {
        clientReads += 1
        return {
          clients: [{
            slot_index: 1,
            label: clientReads === 1 ? 'old occupant' : 'replacement occupant',
            allowed_methods: [],
            allowed_kinds: [],
          }],
        }
      }
      if (method === 'update_client') {
        throw new Error('Another phone or manager changed this signer first. Nothing from this request was applied; refresh the device state and try again.')
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.slots[0]?.label).toBe('old occupant')
      await expect(mgmtUpdateClient(1, { label: 'unsafe stale edit' }, SLOT_FP))
        .rejects.toThrow(/Another phone or manager/)
      expect(clientReads).toBe(2)
      expect(device.slots[0]?.label).toBe('replacement occupant')
    } finally {
      await disconnect()
    }
  })

  // --- mgmtApplyPresetPermissions (real exported backend path) ---
  //
  // These tests exercise the exported adapter directly, without stubbing it.
  // Serial tests feed frames through the captured listener / sendAndReceive
  // mock; relay tests use the real connectRelay path (mock RelayTransport).

  const KM_SLOT_INDEX = 4
  const KM_FP = 'a'.repeat(64)
  const KM_CUR = '1'.repeat(64)
  const KM_PERSONA = '7'.repeat(64)

  function kmSlot(overrides: Partial<ConnectSlot> = {}): ConnectSlot {
    return {
      slot_index: KM_SLOT_INDEX,
      label: 'KithMoot app',
      secret: '',
      current_pubkey: KM_CUR,
      authorized_pubkeys: [],
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: [1, 30023],
      auto_approve: true,
      signing_approved: true,
      strict_permissions: false,
      secret_fingerprint: KM_FP,
      ids: '',
      wb: false,
      approved_identities: [KM_PERSONA],
      ...overrides,
    }
  }

  /** Encode a ConnectSlot list as the on-wire CONNSLOT_LIST JSON payload. */
  function encodeSlotPayload(slots: ConnectSlot[]): Uint8Array {
    const wire = slots.map((s) => ({
      slot_index: s.slot_index,
      label: s.label,
      secret: s.secret,
      current_pubkey: s.current_pubkey,
      authorized_pubkeys: s.authorized_pubkeys ?? [],
      allowed_methods: s.allowed_methods,
      allowed_kinds: s.allowed_kinds,
      auto_approve: s.auto_approve,
      signing_approved: s.signing_approved,
      strict_permissions: s.strict_permissions ?? false,
      secret_fingerprint: s.secret_fingerprint,
      ids: s.ids ?? '',
      wb: s.wb ?? false,
      approved_identities: s.approved_identities ?? [],
    }))
    return new TextEncoder().encode(JSON.stringify(wire))
  }

  function kmReview(slot: ConnectSlot, opts: Partial<KithmootPermissionReview> = {}): KithmootPermissionReview {
    return {
      slot,
      masterSlot: 0,
      connectionGeneration: device.connectionGeneration,
      mode: opts.mode ?? 'relay',
      preset: KITHMOOT_PRIVATE_PRESET,
      ...opts,
    }
  }

  function installRelayStub(opts: {
    pubHex: string
    initial: ConnectSlot
    afterWrite?: ConnectSlot
    onUpdate?: (params: unknown) => void
    updateError?: Error
  }) {
    const { pubHex, initial, afterWrite, onUpdate, updateError } = opts
    let listCalls = 0
    let wrote = false
    const updateCalls: unknown[] = []
    const readCalls: unknown[] = []
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return {
          master_count: 1,
          master_npub_hex: pubHex,
          mode: 'wifi-standalone',
          relay: 'wss://r',
        }
      }
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') {
        readCalls.push(params)
        listCalls += 1
        const slot = wrote && afterWrite ? afterWrite : initial
        return { clients: [slot] }
      }
      if (method === 'update_client') {
        updateCalls.push(params)
        onUpdate?.(params)
        if (updateError) throw updateError
        wrote = true
        return { ok: true }
      }
      return { ok: true }
    })
    return {
      readCalls,
      updateCalls,
      getListCalls: () => listCalls,
      wasWritten: () => wrote,
    }
  }

  it('applies the additive KithMoot upgrade on relay: single mutation, decoded payload, verified read', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({
      allowed_methods: ['get_public_key', 'sign_event', 'make_invoice'],
      allowed_kinds: [1, 20460],
    })
    const expectedChanges = kithmootPermissionChanges(before)
    const after = { ...before, ...expectedChanges }
    const stub = installRelayStub({ pubHex, initial: before, afterWrite: after })

    // connectRelay itself issues a list_clients, so snapshot the count after
    // the connection is established and measure deltas from there.
    await connectRelay(pubHex, ['wss://r.example'])
    const baselineList = stub.getListCalls()
    try {
      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      await mgmtApplyPresetPermissions(review)

      // Pre-read + verify read: two additional list_clients, one update_client.
      expect(stub.getListCalls() - baselineList).toBe(2)
      expect(stub.updateCalls).toHaveLength(1)

      // The exact payload the device received, decoded from raw form.
      const update = stub.updateCalls[0] as Record<string, unknown>
      expect(update.slot_index).toBe(KM_SLOT_INDEX)
      expect(update.expected_secret_fingerprint).toBe(KM_FP)
      expect(update.allowed_methods).toEqual(expectedChanges.allowed_methods)
      expect(update.allowed_kinds).toEqual(expectedChanges.allowed_kinds)
      expect(update.allowed_methods).toEqual([
        'get_public_key', 'sign_event', 'make_invoice',
        'nip44_encrypt', 'nip44_decrypt',
      ])
      expect(update.allowed_kinds).toEqual([1, 20460, 21236, 30078])
      // Manual flags, persona tags and key unchanged in the write payload.
      expect(update).not.toHaveProperty('auto_approve')
      expect(update).not.toHaveProperty('signing_approved')
      expect(update).not.toHaveProperty('approved_identities')
      expect(update).not.toHaveProperty('current_pubkey')
      expect(update).not.toHaveProperty('strict_permissions')
    } finally {
      await disconnect()
    }
  })

  it('applies the KithMoot upgrade over USB: decoded CONNSLOT_UPDATE frame, verified re-read', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: [],
      secret_fingerprint: undefined,
    })
    const expectedChanges = kithmootPermissionChanges(before)
    const after = { ...before, ...expectedChanges, secret_fingerprint: undefined }
    const frames: Uint8Array[] = []
    let listReads = 0
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array, expect: number[]) => {
      frames.push(frame)
      if (expect.includes(FrameType.FIRMWARE_INFO_RESPONSE)) return FW_RESP
      if (expect.includes(FrameType.CONNSLOT_LIST_RESP)) {
        listReads += 1
        const slot = listReads === 1 ? before : after
        return {
          type: FrameType.CONNSLOT_LIST_RESP,
          payload: encodeSlotPayload([slot]),
        }
      }
      if (expect.includes(FrameType.CONNSLOT_UPDATE_RESP)) {
        return { type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }
      }
      return ACK
    })

    await connectRelay(pubHex, ['wss://r.example'])
    // Drive the same USB path the app uses: bridgeAuthed + SESSION_ACK.
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.selectedSlot = 0
    device.connectionGeneration = device.connectionGeneration ?? 1
    device.relays = []
    try {
      const review = kmReview(before, { mode: 'serial', masterSlot: 0 })
      await mgmtApplyPresetPermissions(review)

      expect(listReads).toBe(2)
      // Decode the actual CONNSLOT_UPDATE frame via the real parseFrame.
      const updateFrames = frames.filter((f) => f.length > 0 && f[2] === FrameType.CONNSLOT_UPDATE)
      expect(updateFrames).toHaveLength(1)
      const parsed = parseFrame(updateFrames[0]!)
      expect(parsed.type).toBe(FrameType.CONNSLOT_UPDATE)
      // Payload: [masterSlot byte][JSON body].
      expect(parsed.payload[0]).toBe(0)
      const updateJson = JSON.parse(new TextDecoder().decode(parsed.payload.slice(1)))
      expect(updateJson.slot_index).toBe(KM_SLOT_INDEX)
      expect(updateJson.allowed_methods).toEqual(expectedChanges.allowed_methods)
      expect(updateJson.allowed_kinds).toEqual(expectedChanges.allowed_kinds)
      // Empty allowed_kinds on the source slot stays empty (unrestricted).
      expect(updateJson.allowed_kinds).toEqual([])
    } finally {
      await disconnect()
    }
  })

  it('preserves manual flags and persona tags on the fresh pre-read slot', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: [1],
      auto_approve: false,
      bound_identity: KM_PERSONA,
      escalate: true,
      petition_on_deny: true,
      audit_child_wrap: true,
      guardian_notice_wrap: true,
    })
    const expectedChanges = kithmootPermissionChanges(before)
    const after = { ...before, ...expectedChanges }
    const stub = installRelayStub({ pubHex, initial: before, afterWrite: after })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      const review = kmReview(device.slots.find(s => s.slot_index === KM_SLOT_INDEX)!, { mode: 'relay', masterSlot: 0 })
      await mgmtApplyPresetPermissions(review)
      const update = stub.updateCalls[0] as Record<string, unknown>
      // Manual flags + persona tags are never part of the mutation payload,
      // so the device keeps their existing values untouched.
      expect(update).not.toHaveProperty('auto_approve')
      expect(update).not.toHaveProperty('signing_approved')
      expect(update).not.toHaveProperty('approved_identities')
      expect(update).not.toHaveProperty('current_pubkey')
      expect(update).not.toHaveProperty('label')
      expect(update).not.toHaveProperty('strict_permissions')
      expect(Object.keys(update).sort()).toEqual(['allowed_kinds', 'allowed_methods', 'expected_secret_fingerprint', 'slot_index'])
      expect(device.slots.find(s => s.slot_index === KM_SLOT_INDEX)).toMatchObject(after)
    } finally {
      await disconnect()
    }
  })

  it('rejects the write when the review was opened against a different master slot', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot()
    installRelayStub({ pubHex, initial: before })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      // selectSlot is 0; review claims masterSlot 9.
      const review = kmReview(before, { mode: 'relay', masterSlot: 9 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /Connection context changed since review was opened/,
      )
    } finally {
      await disconnect()
    }
  })

  it('rejects the write when the connection generation changed during async read', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot()
    const stub = installRelayStub({ pubHex, initial: before })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      // Bump generation immediately (a reconnect), before the async pre-read
      // resolves, to simulate a racing connection change.
      const original = relayRequestMock.getMockImplementation()
      relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
        if (method === 'list_clients') {
          device.connectionGeneration = (device.connectionGeneration ?? 1) + 1
        }
        return original?.(method, params)
      })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /Connection context changed during KithMoot private rooms permission update/,
      )
      expect(stub.updateCalls).toHaveLength(0)
    } finally {
      await disconnect()
    }
  })

  it('rejects the write when the selected master slot changed during async read', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot()
    const stub = installRelayStub({ pubHex, initial: before })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      const original = relayRequestMock.getMockImplementation()
      relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
        if (method === 'list_clients') {
          device.selectedSlot = 7
        }
        return original?.(method, params)
      })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /Connection context changed during KithMoot private rooms permission update/,
      )
      expect(stub.updateCalls).toHaveLength(0)
    } finally {
      await disconnect()
    }
  })

  it('rejects a NACK from the device with zero retries and no verifying read', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({ secret_fingerprint: undefined })
    let updateSent = 0
    let listReads = 0
    serialMock.sendAndReceive.mockImplementation(async (_frame: Uint8Array, expect: number[]) => {
      if (expect.includes(FrameType.FIRMWARE_INFO_RESPONSE)) return FW_RESP
      if (expect.includes(FrameType.CONNSLOT_LIST_RESP)) {
        listReads += 1
        return {
          type: FrameType.CONNSLOT_LIST_RESP,
          payload: encodeSlotPayload([before]),
        }
      }
      if (expect.includes(FrameType.CONNSLOT_UPDATE_RESP)) {
        updateSent += 1
        return { type: FrameType.NACK, payload: new Uint8Array() }
      }
      return ACK
    })

    await connectRelay(pubHex, ['wss://r.example'])
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.selectedSlot = 0
    device.connectionGeneration = device.connectionGeneration ?? 1
    try {
      const review = kmReview(before, { mode: 'serial', masterSlot: 0 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /KithMoot private rooms permission update: Not approved on the signer/,
      )
      expect(updateSent).toBe(1)
      // Only the pre-read happened; a denied write must not trigger a verifying read.
      expect(listReads).toBe(1)
    } finally {
      await disconnect()
    }
  })

  it('reports a post-ack mismatch as uncertain when the verifying read disagrees', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot()
    // The device accepts the write but the re-read returns an unchanged slot.
    const stub = installRelayStub({ pubHex, initial: before, afterWrite: before })

    await connectRelay(pubHex, ['wss://r.example'])
    const baselineList = stub.getListCalls()
    try {
      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /KithMoot private rooms permission update may have applied; refresh review before retrying/,
      )
      expect(stub.updateCalls).toHaveLength(1)
      expect(stub.getListCalls() - baselineList).toBe(2)
    } finally {
      await disconnect()
    }
  })

  it.each([
    { allowed_kinds: [1, 30023, 99999] },
    { bound_identity: 'ab'.repeat(32) },
    { escalate: true },
    { petition_on_deny: true },
    { audit_child_wrap: true },
    { guardian_notice_wrap: true },
  ])('aborts before mutation when fresh policy or persona/family metadata changed: %j', async (changed) => {
    const { pubHex } = freshMaster()
    const reviewSlot = kmSlot({ allowed_kinds: [1, 30023] })
    const freshSlot = kmSlot({ ...reviewSlot, ...changed })
    const stub = installRelayStub({
      pubHex,
      initial: reviewSlot,
      afterWrite: reviewSlot,
    })
    // Override list_clients to always return the fresh (changed) slot.
    const original = relayRequestMock.getMockImplementation()
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'list_clients') return { clients: [freshSlot] }
      return original?.(method, params)
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      const review = kmReview(reviewSlot, { mode: 'relay', masterSlot: 0 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /Slot changed since review was opened/,
      )
      expect(stub.updateCalls).toHaveLength(0)
    } finally {
      await disconnect()
    }
  })

  it('aborts without mutation when the slot disappeared before the write', async () => {
    const { pubHex } = freshMaster()
    const reviewSlot = kmSlot()
    // Fresh read returns an empty list: our slot is gone.
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      const review = kmReview(reviewSlot, { mode: 'relay', masterSlot: 0 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /Reviewed slot no longer exists/,
      )
      const updateCalls = relayRequestMock.mock.calls.filter((c) => c[0] === 'update_client')
      expect(updateCalls).toHaveLength(0)
    } finally {
      await disconnect()
    }
  })

  it('rejects an overlapping call while one is already in flight', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot()
    resolveMock.mockResolvedValue(new Map())

    // Start with a plain stub so connectRelay + its list_clients complete
    // without the blocking gate. Install the gate only after connect.
    let listCalls = 0
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'list_clients') {
        listCalls += 1
        return { clients: [before] }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      let releaseRead!: () => void
      const gate = new Promise<void>((resolve) => { releaseRead = resolve })
      let gated = false
      relayRequestMock.mockImplementation(async (method: unknown) => {
        if (method === 'get_status') {
          return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
        }
        if (method === 'list_clients') {
          listCalls += 1
          if (!gated) {
            gated = true
            await gate
          }
          return { clients: [before] }
        }
        return { ok: true }
      })

      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      const first = mgmtApplyPresetPermissions(review)
      // Give the first call a tick to register its in-flight flag.
      await Promise.resolve()
      // Second call must short-circuit while the first is gated on list_clients.
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /already in flight/,
      )
      releaseRead()
      await expect(first).rejects.toThrow(/Slot mismatch|may have applied/)
    } finally {
      await disconnect()
    }
  })

  // --- Transport regression tests (added) ---

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['non-array string', 'restricted'],
    ['non-array number', 7],
    ['non-integer element', [1, 2.5]],
  ])('malformed FRESH relay allowed_kinds (%s) leaves restricted slot unmutated', async (_label, badKinds) => {
    const { pubHex } = freshMaster()
    // Review opened on a restricted source slot with valid kinds.
    const reviewSlot = kmSlot({
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: [1, 30023],
    })
    // Fresh read from the device is missing/malformed allowed_kinds: this
    // MUST NOT be silently normalized into "unrestricted".
    const freshSlot = kmSlot({
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: badKinds as unknown as ConnectSlot['allowed_kinds'],
    })
    resolveMock.mockResolvedValue(new Map())
    const updateCalls: unknown[] = []
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'list_clients') return { clients: [freshSlot] }
      if (method === 'update_client') {
        updateCalls.push(params)
        return { ok: true }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      const review = kmReview(reviewSlot, { mode: 'relay', masterSlot: 0 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /Malformed allowed_kinds/,
      )
      expect(updateCalls).toHaveLength(0)
    } finally {
      await disconnect()
    }
  })

  it('upgrades a strict retained-only slot when current is null but authorized_pubkeys is nonempty', async () => {
    const { pubHex } = freshMaster()
    // Retained-only strict slot: no current signer yet, but an authorized key exists.
    const before = kmSlot({
      current_pubkey: null,
      authorized_pubkeys: [KM_PERSONA],
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: [1],
      strict_permissions: true,
      auto_approve: false,
    })
    const expectedChanges = kithmootPermissionChanges(before)
    const after = { ...before, ...expectedChanges }
    const stub = installRelayStub({ pubHex, initial: before, afterWrite: after })

    await connectRelay(pubHex, ['wss://r.example'])
    const baselineList = stub.getListCalls()
    try {
      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      await mgmtApplyPresetPermissions(review)
      expect(stub.updateCalls).toHaveLength(1)
      expect(stub.getListCalls() - baselineList).toBe(2)
      const update = stub.updateCalls[0] as Record<string, unknown>
      // Only the additive method/kind sets are written; manual flags and ids
      // remain untouched on the device (not present in payload).
      expect(update).not.toHaveProperty('auto_approve')
      expect(update).not.toHaveProperty('signing_approved')
      expect(update).not.toHaveProperty('approved_identities')
      expect(update).not.toHaveProperty('strict_permissions')
      expect(update).not.toHaveProperty('ids')
      expect(update.allowed_methods).toEqual(expectedChanges.allowed_methods)
      expect(update.allowed_kinds).toEqual(expectedChanges.allowed_kinds)
    } finally {
      await disconnect()
    }
  })

  it('uses the ORIGINAL captured master byte even if review.masterSlot mutates during the deferred pre-read', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({
      allowed_methods: ['get_public_key', 'sign_event'],
      allowed_kinds: [1],
      // Synthetic nonempty secret: verifying read must preserve it.
      secret: 'synth-secret-must-survive',
    })
    const expectedChanges = kithmootPermissionChanges(before)
    const after = { ...before, ...expectedChanges, secret: 'synth-secret-must-survive' }

    const frames: Uint8Array[] = []
    let listReads = 0
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array, expect: number[]) => {
      frames.push(frame)
      if (expect.includes(FrameType.FIRMWARE_INFO_RESPONSE)) return FW_RESP
      if (expect.includes(FrameType.CONNSLOT_LIST_RESP)) {
        listReads += 1
        const slot = listReads === 1 ? before : after
        return { type: FrameType.CONNSLOT_LIST_RESP, payload: encodeSlotPayload([slot]) }
      }
      if (expect.includes(FrameType.CONNSLOT_UPDATE_RESP)) {
        return { type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }
      }
      return ACK
    })

    await connectRelay(pubHex, ['wss://r.example'])
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.selectedSlot = 0
    device.connectionGeneration = device.connectionGeneration ?? 1
    try {
      const review = kmReview(before, { mode: 'serial', masterSlot: 0 })
      // Capture the true original value up front (what the transport must use).
      const originalMaster = review.masterSlot
      // Mutate review.masterSlot while the deferred pre-read is in flight.
      // No monkeypatching of production code: mutate from the mock read path.
      const prior = serialMock.sendAndReceive.getMockImplementation()!
      serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array, expect: number[]) => {
        if (expect.includes(FrameType.CONNSLOT_LIST_RESP) && listReads === 0) {
          review.masterSlot = 9
        }
        return prior(frame, expect)
      })

      await mgmtApplyPresetPermissions(review)

      const updateFrames = frames.filter((f) => f.length > 0 && f[2] === FrameType.CONNSLOT_UPDATE)
      expect(updateFrames).toHaveLength(1)
      const parsed = parseFrame(updateFrames[0]!)
      // Must use the ORIGINAL captured master byte, not the mutated 9.
      expect(parsed.payload[0]).toBe(originalMaster)
      expect(originalMaster).toBe(0)
      const updateJson = JSON.parse(new TextDecoder().decode(parsed.payload.slice(1)))
      expect(updateJson.slot_index).toBe(KM_SLOT_INDEX)
      expect(updateJson.allowed_methods).toEqual(expectedChanges.allowed_methods)
      expect(updateJson.allowed_kinds).toEqual(expectedChanges.allowed_kinds)
      // Post-verify ran (2 list reads) and preserved the synthetic secret.
      expect(listReads).toBe(2)
      expect(device.slots.find(s => s.slot_index === KM_SLOT_INDEX)?.secret).toBe(before.secret)
    } finally {
      await disconnect()
    }
  })

  it('returns mayHaveApplied with exactly one write when the verifying re-read differs (wb flipped)', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({ wb: false })
    const expectedChanges = kithmootPermissionChanges(before)
    // Device applied the permission change but also flipped wb, so the
    // verifying read disagrees: outcome must be an uncertain single-write.
    const after = { ...before, ...expectedChanges, wb: true }
    const stub = installRelayStub({ pubHex, initial: before, afterWrite: after })

    await connectRelay(pubHex, ['wss://r.example'])
    const baselineList = stub.getListCalls()
    try {
      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /KithMoot private rooms permission update may have applied; refresh review before retrying/,
      )
      expect(stub.updateCalls).toHaveLength(1)
      expect(stub.getListCalls() - baselineList).toBe(2)
    } finally {
      await disconnect()
    }
  })

  it('returns mayHaveApplied with exactly one write when approved_identities changed after ack', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({ approved_identities: [KM_PERSONA] })
    const expectedChanges = kithmootPermissionChanges(before)
    const otherPersona = '8'.repeat(64)
    const after = { ...before, ...expectedChanges, approved_identities: [otherPersona] }
    const stub = installRelayStub({ pubHex, initial: before, afterWrite: after })

    await connectRelay(pubHex, ['wss://r.example'])
    const baselineList = stub.getListCalls()
    try {
      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /KithMoot private rooms permission update may have applied; refresh review before retrying/,
      )
      expect(stub.updateCalls).toHaveLength(1)
      expect(stub.getListCalls() - baselineList).toBe(2)
    } finally {
      await disconnect()
    }
  })

  it('does not retry when the relay rejects the update write', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({ allowed_methods: ['get_public_key', 'sign_event'], allowed_kinds: [1] })
    const stub = installRelayStub({
      pubHex,
      initial: before,
      updateError: new Error('relay rejected update_client'),
    })

    await connectRelay(pubHex, ['wss://r.example'])
    const baselineList = stub.getListCalls()
    try {
      const review = kmReview(before, { mode: 'relay', masterSlot: 0 })
      await expect(mgmtApplyPresetPermissions(review)).rejects.toThrow(
        /may have applied/,
      )
      // Exactly one attempt, no retry, and no verifying read after failure.
      expect(stub.updateCalls).toHaveLength(1)
      expect(stub.getListCalls() - baselineList).toBe(1)
      expect(stub.wasWritten()).toBe(false)
    } finally {
      await disconnect()
    }
  })


  it('revokes a relay client and hides its link when effective policy mismatches', async () => {
    const { pubHex } = freshMaster()
    const policy = fullClientPolicy()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'list_clients') return { clients: [] }
      if (method === 'create_client_v2') {
        return {
          slot_index: 5,
          bunker_uri: 'bunker://abc?secret=must-not-leak',
          secret: 'must-not-leak',
          secret_fingerprint: SLOT_FP,
          signing_approved: true,
          policy_version: 2,
          allowed_methods: ['get_public_key'],
          allowed_kinds: [],
          auto_approve: true,
        }
      }
      return { ok: true }
    })

    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await expect(mgmtCreateClient('bad echo', policy)).rejects.toThrow(/did not confirm the exact app policy/)
      expect(relayRequestMock).toHaveBeenCalledWith('revoke_client', {
        slot_index: 5,
        expected_secret_fingerprint: SLOT_FP,
      }, 35_000, undefined)
      expect(device.slotUris[5]).toBeUndefined()
    } finally {
      await disconnect()
    }
  })

  it('never auto-syncs from an http master list', async () => {
    const { pubHex, master } = freshMaster()
    device.mode = 'http'
    device.connected = true
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'eve', picture: 'https://x/e.jpg' }]]))

    emitMasterList([master]) // http mode receives the same frame shape
    await new Promise((r) => setTimeout(r, 0))
    expect(resolveMock).not.toHaveBeenCalled()
    expect(serialMock.sendAndReceive).not.toHaveBeenCalled()
  })

  // --- mgmtSetAwayApproval (approve from my phone) ---

  it('turns away approval on over the relay: escalate alone, fingerprint-bound, verified read', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({ escalate: false })
    const stub = installRelayStub({ pubHex, initial: before, afterWrite: { ...before, escalate: true } })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await mgmtSetAwayApproval(KM_SLOT_INDEX, true, KM_FP)
      expect(stub.updateCalls).toHaveLength(1)
      expect(stub.updateCalls[0]).toEqual({ slot_index: KM_SLOT_INDEX, expected_secret_fingerprint: KM_FP, escalate: true })
      expect(device.slots.find((s) => s.slot_index === KM_SLOT_INDEX)?.escalate).toBe(true)
    } finally {
      await disconnect()
    }
  })

  it('reports the truth when older firmware ignores escalate over the relay', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({ escalate: true })
    // The signer answers the write but the flag never moves.
    installRelayStub({ pubHex, initial: before, afterWrite: before })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      await expect(mgmtSetAwayApproval(KM_SLOT_INDEX, false, KM_FP)).rejects.toThrow(/over USB/)
    } finally {
      await disconnect()
    }
  })

  it('reads the app again even if a refresh from before the change is still under way', async () => {
    const { pubHex } = freshMaster()
    const before = kmSlot({ escalate: false })
    installRelayStub({ pubHex, initial: before, afterWrite: { ...before, escalate: true } })
    const answer = relayRequestMock.getMockImplementation()!
    await connectRelay(pubHex, ['wss://r.example'])
    let release = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    relayRequestMock.mockImplementationOnce(async () => { await held; return answer('get_status') })
    try {
      const poll = refreshSlots()
      await mgmtSetAwayApproval(KM_SLOT_INDEX, true, KM_FP)
      expect(device.slots.map((s) => s.escalate)).toEqual([true])
      // The one that was dropped has nothing more to ask, or to say.
      const asked = relayRequestMock.mock.calls.length
      release()
      await poll
      expect(relayRequestMock.mock.calls.length).toBe(asked)
      expect(device.slots.map((s) => s.escalate)).toEqual([true])
    } finally {
      await disconnect()
    }
  })

  describe('when another identity is chosen meanwhile', () => {
    const other = freshMaster().pubHex
    const choose = (slot: number) => { forgetSlotsUnless(slot); device.selectedSlot = slot }

    it('over the relay: is judged by the identity it was for', async () => {
      const { pubHex } = freshMaster()
      let mine = kmSlot({ escalate: false })
      resolveMock.mockResolvedValue(new Map())
      relayRequestMock.mockImplementation(async (method: unknown, params: unknown, _timeout: unknown, target: unknown) => {
        if (method === 'get_status') return { master_count: 2, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
        if (method === 'get_network_config') return remoteNetworkResponse()
        if (method === 'list_identities') {
          return { identities: [
            { kind: 'master', slot: 0, label: 'one', npub_hex: pubHex, addressed: true },
            { kind: 'master', slot: 1, label: 'two', npub_hex: other, addressed: false },
          ] }
        }
        if (method === 'list_clients') return { clients: [target === other ? kmSlot({ escalate: false }) : mine] }
        if (method === 'update_client') {
          mine = { ...mine, ...(params as { escalate: boolean }) }
          choose(1)
        }
        return { ok: true }
      })
      await connectRelay(pubHex, ['wss://r.example'])
      try {
        await mgmtSetAwayApproval(KM_SLOT_INDEX, true, KM_FP)
        expect([device.selectedSlot, device.slots.map((s) => s.escalate)]).toEqual([1, [false]])
      } finally {
        choose(0)
        await disconnect()
      }
    })

    it('over USB: is judged by the identity it was for', async () => {
      const apps = [false, false]
      serialMock.sendAndReceive.mockReset().mockImplementation(async (frame: Uint8Array) => {
        const { type, payload } = parseFrame(frame)!
        if (type === FrameType.FIRMWARE_INFO) return FW_RESP
        if (type === FrameType.CONNSLOT_LIST) {
          return { type: FrameType.CONNSLOT_LIST_RESP, payload: new TextEncoder().encode(JSON.stringify([kmSlot({ escalate: apps[payload[0]!] })])) }
        }
        if (type !== FrameType.CONNSLOT_UPDATE) return ACK
        apps[payload[0]!] = true
        choose(1)
        return { type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }
      })
      Object.assign(device, { mode: 'serial', connected: true, bridgeAuthed: true })
      try {
        await mgmtSetAwayApproval(KM_SLOT_INDEX, true)
        expect([apps, device.selectedSlot, device.slots.map((s) => s.escalate)]).toEqual([[true, false], 1, [false]])
      } finally {
        choose(0)
        serialMock.sendAndReceive.mockReset()
        await disconnect()
      }
    })
  })

  it('turns away approval on over USB with a CONNSLOT_UPDATE carrying escalate, then re-reads', async () => {
    const { pubHex } = freshMaster()
    const slotWire = (escalate: boolean) => new TextEncoder().encode(JSON.stringify([{
      ...kmSlot({ secret_fingerprint: undefined }), escalate,
    }]))
    const frames: Uint8Array[] = []
    let wrote = false
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array, expect: number[]) => {
      frames.push(frame)
      if (expect.includes(FrameType.FIRMWARE_INFO_RESPONSE)) return FW_RESP
      if (expect.includes(FrameType.CONNSLOT_LIST_RESP)) {
        return { type: FrameType.CONNSLOT_LIST_RESP, payload: slotWire(wrote) }
      }
      if (expect.includes(FrameType.CONNSLOT_UPDATE_RESP)) {
        wrote = true
        return { type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }
      }
      return ACK
    })
    await connectRelay(pubHex, ['wss://r.example'])
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.selectedSlot = 0
    try {
      await mgmtSetAwayApproval(KM_SLOT_INDEX, true)
      const updates = frames.filter((f) => f.length > 0 && f[2] === FrameType.CONNSLOT_UPDATE)
      expect(updates).toHaveLength(1)
      const parsed = parseFrame(updates[0]!)
      expect(JSON.parse(new TextDecoder().decode(parsed.payload.slice(1)))).toEqual({ slot_index: KM_SLOT_INDEX, escalate: true })
      expect(device.slots.find((s) => s.slot_index === KM_SLOT_INDEX)?.escalate).toBe(true)
    } finally {
      await disconnect()
    }
  })
})

describe('scanWifi', () => {
  function scanResponse(nets: unknown[]) {
    return {
      type: FrameType.WIFI_SCAN_RESPONSE,
      payload: new TextEncoder().encode(JSON.stringify(nets)),
    }
  }

  beforeEach(() => {
    device.mode = 'serial'
  })

  it('returns one entry per SSID, keeping the strongest radio', async () => {
    // A mesh or dual-band AP broadcasts the same name from several radios. The
    // picker only fills in the SSID, and a repeated SSID broke the keyed list
    // that renders it, blanking Device > Network.
    serialMock.sendAndReceive.mockResolvedValueOnce(scanResponse([
      { ssid: 'home', rssi: -70, channel: 1, auth: 'wpa2' },
      { ssid: 'home', rssi: -45, channel: 11, auth: 'wpa2' },
      { ssid: 'neighbour', rssi: -80, channel: 6, auth: 'wpa3' },
      { ssid: 'home', rssi: -60, channel: 6, auth: 'wpa2' },
    ]))

    const nets = await scanWifi()

    expect(nets?.map((n) => n.ssid)).toEqual(['home', 'neighbour'])
    expect(nets?.[0]).toMatchObject({ ssid: 'home', rssi: -45, channel: 11 })
  })

  it('keeps distinct networks and sorts them strongest first', async () => {
    serialMock.sendAndReceive.mockResolvedValueOnce(scanResponse([
      { ssid: 'far', rssi: -85, channel: 1, auth: 'open' },
      { ssid: 'near', rssi: -40, channel: 6, auth: 'wpa2' },
    ]))

    expect((await scanWifi())?.map((n) => n.ssid)).toEqual(['near', 'far'])
  })

  it('drops entries with no usable SSID', async () => {
    serialMock.sendAndReceive.mockResolvedValueOnce(scanResponse([
      { ssid: '', rssi: -50 },
      { rssi: -50 },
      { ssid: 'real', rssi: -50, channel: 1, auth: 'wpa2' },
    ]))

    expect((await scanWifi())?.map((n) => n.ssid)).toEqual(['real'])
  })

  it('reports "cannot scan" on a NACK rather than an empty result', async () => {
    serialMock.sendAndReceive.mockResolvedValueOnce({ type: FrameType.NACK, payload: new Uint8Array() })
    expect(await scanWifi()).toBeNull()
  })

  it('does not scan off USB', async () => {
    device.mode = 'relay'
    expect(await scanWifi()).toBeNull()
    expect(serialMock.sendAndReceive).not.toHaveBeenCalled()
  })
})

describe('Sapwood manager pairing', () => {
  const CLIENT = 'c'.repeat(64)
  const OTHER_CLIENT = 'd'.repeat(64)
  const MASTER_HEX = 'ab'.repeat(32)
  const MANAGER_LABEL = 'Sapwood manager'
  const enc = (text: string) => new TextEncoder().encode(text)

  type FakeSlot = {
    slot_index: number
    label: string
    secret: string
    current_pubkey: string | null
    allowed_methods: string[]
    allowed_kinds: number[]
    auto_approve: boolean
    signing_approved: boolean
  }

  function fakeSlot(index: number, label: string, pubkey: string | null, methods = [...MANAGER_METHODS]): FakeSlot {
    return {
      slot_index: index,
      label,
      secret: '',
      current_pubkey: pubkey,
      allowed_methods: methods,
      allowed_kinds: [],
      auto_approve: true,
      signing_approved: false,
    }
  }

  /** A signer holding `slots` on the selected master, with a 16-slot table.
   *  Returns the live slot list plus a log of the frame types it answered. */
  function armSigner(slots: FakeSlot[]) {
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.selectedSlot = 3
    device.masters = [{ slot: 3, label: 'me', mode: 0, npub: nip19.npubEncode(MASTER_HEX) }]
    const sent: number[] = []
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array, expected: number[]) => {
      sent.push(bytes[2]!)
      if (expected.includes(FrameType.CONNSLOT_LIST_RESP)) {
        return { type: FrameType.CONNSLOT_LIST_RESP, payload: enc(JSON.stringify(slots)) }
      }
      if (expected.includes(FrameType.CONNSLOT_CREATE_RESP)) {
        if (slots.length >= 16) return { type: FrameType.NACK, payload: enc('slots full') }
        const index = Array.from({ length: 16 }, (_, i) => i).find((i) => !slots.some((s) => s.slot_index === i))!
        slots.push(fakeSlot(index, MANAGER_LABEL, null))
        return {
          type: FrameType.CONNSLOT_CREATE_RESP,
          payload: enc(JSON.stringify({ slot_index: index, secret: 'e'.repeat(64) })),
        }
      }
      if (expected.includes(FrameType.CONNSLOT_REVOKE_RESP)) {
        // payload is [master_slot][slot_index], straight after the 5-byte header
        const index = bytes[6]!
        const at = slots.findIndex((s) => s.slot_index === index)
        if (at >= 0) slots.splice(at, 1)
        return { type: FrameType.CONNSLOT_REVOKE_RESP, payload: new Uint8Array() }
      }
      if (expected.includes(FrameType.CONNSLOT_UPDATE_RESP)) {
        return { type: FrameType.CONNSLOT_UPDATE_RESP, payload: new Uint8Array() }
      }
      if (expected.includes(FrameType.CONNSLOT_URI_RESP)) {
        return { type: FrameType.CONNSLOT_URI_RESP, payload: enc('bunker://x') }
      }
      return ACK
    })
    return { slots, sent }
  }

  it('adopts the pairing the signer already holds instead of minting a second slot', async () => {
    // Cleared browser storage does not un-pair the device: the binding is by
    // client pubkey, and the slot secret is unrecoverable, so a second slot
    // would be pure waste out of a 16-slot table.
    const signer = armSigner([fakeSlot(0, MANAGER_LABEL, CLIENT)])

    expect(await ensureSapwoodPairing()).toBe(MASTER_HEX)

    expect(signer.sent).not.toContain(FrameType.CONNSLOT_CREATE)
    expect(signer.slots).toHaveLength(1)
    expect(JSON.parse(localStorage.getItem(`heartwood_nip46_usb_pairing:${MASTER_HEX}`)!))
      .toEqual({ slotIndex: 0, client: CLIENT })
  })

  it('widens an adopted slot that predates the current manager ceiling', async () => {
    const signer = armSigner([fakeSlot(0, MANAGER_LABEL, CLIENT, ['get_public_key'])])

    await ensureSapwoodPairing()

    expect(signer.sent).toContain(FrameType.CONNSLOT_UPDATE)
    expect(signer.sent).not.toContain(FrameType.CONNSLOT_CREATE)
  })

  it('keeps no manager slot whose permissions a restart would widen', async () => {
    const signer = armSigner([])
    const answer = serialMock.sendAndReceive.getMockImplementation()!
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array, expected: number[]) =>
      expected.includes(FrameType.CONNSLOT_UPDATE_RESP)
        ? { type: FrameType.NACK, payload: enc('storage_full: permission change holds until the next restart only; there was no room to save it; free some room, then repeat the request') }
        : answer(bytes, expected))
    nip46Mock.connectWithSecret.mockClear()

    await expect(ensureSapwoodPairing()).rejects.toThrow(/could not save/)

    expect(signer.slots).toHaveLength(0)
    expect(nip46Mock.connectWithSecret).not.toHaveBeenCalled()
    expect(localStorage.getItem(`heartwood_nip46_usb_pairing:${MASTER_HEX}`)).toBeNull()
  })

  it('reclaims an abandoned Sapwood manager slot when the table is full', async () => {
    // 15 real apps plus a manager slot bound to a client key this browser no
    // longer holds. Without the sweep, removing a persona to free space is
    // itself blocked by the full table.
    const apps = Array.from({ length: 15 }, (_, i) => fakeSlot(i, `App ${i}`, 'a'.repeat(64)))
    const signer = armSigner([...apps, fakeSlot(15, MANAGER_LABEL, OTHER_CLIENT)])

    expect(await ensureSapwoodPairing()).toBe(MASTER_HEX)

    expect(signer.slots.filter((s) => s.label === MANAGER_LABEL)).toHaveLength(1)
    expect(signer.slots.filter((s) => s.label !== MANAGER_LABEL)).toHaveLength(15)
    expect(nip46Mock.connectWithSecret).toHaveBeenCalledWith(MASTER_HEX, 'e'.repeat(64))
  })

  it('explains a genuinely full table rather than reporting a create failure', async () => {
    const signer = armSigner(Array.from({ length: 16 }, (_, i) => fakeSlot(i, `App ${i}`, 'a'.repeat(64))))

    await expect(ensureSapwoodPairing()).rejects.toThrow(/no free connection slot/i)

    expect(signer.sent).not.toContain(FrameType.CONNSLOT_REVOKE)
    expect(signer.slots).toHaveLength(16)
  })

  it('rebuilds a pairing the signer has forgotten, then retries the call once', async () => {
    // The stored record is only a cache of what the DEVICE holds. A revoked
    // slot (or another browser reclaiming it out of a full table) leaves the
    // record intact and every persona action refused, with no way back short
    // of clearing site data.
    const signer = armSigner([])
    const key = `heartwood_nip46_usb_pairing:${MASTER_HEX}`
    localStorage.setItem(key, JSON.stringify({ slotIndex: 9, client: CLIENT }))
    const unpaired = Object.assign(new Error('refused'), { unpaired: true })
    nip46Mock.removePersona.mockRejectedValueOnce(unpaired)

    const persona = 'ba'.repeat(32)
    await serialRemovePersona(nip19.npubEncode(persona))

    expect(nip46Mock.removePersona).toHaveBeenCalledTimes(2)
    expect(signer.sent).toContain(FrameType.CONNSLOT_CREATE)
    expect(JSON.parse(localStorage.getItem(key)!).client).toBe(CLIENT)
  })

  it('lets a real signer error through instead of re-pairing on every failure', async () => {
    armSigner([fakeSlot(0, MANAGER_LABEL, CLIENT)])
    nip46Mock.removePersona.mockRejectedValue(new Error('unknown persona'))

    await expect(serialRemovePersona(nip19.npubEncode('ba'.repeat(32))))
      .rejects.toThrow('unknown persona')
    expect(nip46Mock.removePersona).toHaveBeenCalledTimes(1)
  })
})


describe('vaultReconnectShouldAbort (post-delivery reconnect)', () => {
  const started = 1_000_000
  const grace = 120_000

  it('ignores an announcement within the unseal budget — the board is still working', () => {
    // The regression: a locked board re-announces every 60s and relays forward
    // the ephemeral for seconds more, so one landing just after delivery used
    // to abort the reconnect while the board unsealed. It must not.
    expect(vaultReconnectShouldAbort(started + 1_000, started, grace)).toBe(false)
    expect(vaultReconnectShouldAbort(started + 60_000, started, grace)).toBe(false)
    expect(vaultReconnectShouldAbort(started + grace, started, grace)).toBe(false)
  })

  it('aborts on an announcement stamped past the budget — genuinely still locked', () => {
    expect(vaultReconnectShouldAbort(started + grace + 1, started, grace)).toBe(true)
    expect(vaultReconnectShouldAbort(started + 200_000, started, grace)).toBe(true)
  })

  it('never aborts when no announcement has been seen', () => {
    expect(vaultReconnectShouldAbort(null, started, grace)).toBe(false)
    expect(vaultReconnectShouldAbort(undefined, started, grace)).toBe(false)
  })
})


describe('per-device consent withdrawal over USB', () => {
  const client = 'aa'.repeat(32), identity = 'bb'.repeat(32), fingerprint = 'cc'.repeat(32)
  const consentSlot = (): ConnectSlot => ({ slot_index: 2, label: 'Shared', secret: '',
    current_pubkey: client, allowed_methods: ['sign_event'], allowed_kinds: [30078],
    auto_approve: true, signing_approved: true, secret_fingerprint: fingerprint,
    client_approvals: [{ client_pubkey: client, approved_identities: [identity], legacy_identity_tags: [] }] })
  const reply = (text: string) => ({ type: FrameType.CONNSLOT_UPDATE_RESP, payload: new TextEncoder().encode(text) })
  beforeEach(() => {
    device.mode = 'serial'; device.connected = true; device.bridgeAuthed = true; device.selectedSlot = 0
    device.maxClientSlots = 16 // read already
  })
  it('binds targeted withdrawal to credential and checks versioned acknowledgement', async () => {
    serialMock.sendAndReceive.mockResolvedValueOnce(reply('consent_withdrawn_v1'))
      .mockResolvedValueOnce({ type: FrameType.CONNSLOT_LIST_RESP, payload: new TextEncoder().encode(JSON.stringify([consentSlot()])) })
    await mgmtWithdrawConsent(consentSlot(), client, identity)
    const parsed = parseFrame(serialMock.sendAndReceive.mock.calls[0]![0])!
    const payload = JSON.parse(new TextDecoder().decode(parsed.payload.slice(1)))
    expect(payload).toEqual({ slot_index: 2, expected_secret_fingerprint: fingerprint,
      withdraw_consent_v1: { client_pubkey: client, identity } })
  })
  it('does not treat an old firmware generic ok as consent withdrawal', async () => {
    serialMock.sendAndReceive.mockResolvedValueOnce(reply('ok'))
    await expect(mgmtWithdrawConsent(consentSlot(), client)).rejects.toThrow('did not confirm')
    expect(serialMock.sendAndReceive).toHaveBeenCalledTimes(1)
  })
  it('rejects unknown or malformed client scope before sending', async () => {
    await expect(mgmtWithdrawConsent(consentSlot(), 'dd'.repeat(32))).rejects.toThrow('credential changed')
    await expect(mgmtWithdrawConsent({ ...consentSlot(), client_approvals: undefined })).rejects.toThrow('Refresh')
    expect(serialMock.sendAndReceive).not.toHaveBeenCalled()
  })
  it('does not write after the selected master changes during authentication', async () => {
    device.bridgeAuthed = false
    serialMock.sendAndReceive.mockImplementationOnce(async () => {
      device.selectedSlot = 1
      return { type: FrameType.SESSION_ACK, payload: new Uint8Array([0]) }
    })
    await expect(mgmtWithdrawConsent(consentSlot(), client)).rejects.toThrow('Connection changed')
    expect(serialMock.sendAndReceive).toHaveBeenCalledTimes(1)
  })
})

describe('moving from the cable to WiFi', () => {
  const { pubHex, master } = freshMaster()
  const tell = (event: object) => { for (const listener of serialMock.listeners) listener(event) }
  const list = (type: number, entries: unknown[]) => tell({ kind: 'frame', frame: { type, payload: new TextEncoder().encode(JSON.stringify(entries)) } })
  const sent = () => serialMock.sendAndReceive.mock.calls.map((call) => parseFrame(call[0] as Uint8Array)!.type)
  const app = { slot_index: 1, label: 'Primal', current_pubkey: 'aa'.repeat(32) }
  const go = () => connectRelay(pubHex, ['wss://r.example'], undefined, undefined, undefined, undefined, { surfaceLockedSigner: false })
  let dial: ReturnType<typeof vi.spyOn>
  /** What was connected at the moment the port was closed. */
  let atClose: unknown[]

  beforeEach(() => {
    localStorage.setItem('heartwood.bridgeSecret', 'ab'.repeat(32))
    dial = vi.spyOn(RelayTransport.prototype, 'connect')
    relayInstances.length = 0
    relayRequestMock.mockReset().mockImplementation(async (method: unknown) => {
      if (method === 'get_status') return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      if (method === 'get_network_config') return remoteNetworkResponse()
      return method === 'list_clients' ? { clients: [app] } : { ok: true }
    })
    atClose = []
    serialMock.disconnect.mockReset().mockImplementation(async () => {
      atClose.push(device.mode, device.connected)
      tell({ kind: 'disconnected' })
    })
    serialMock.sendAndReceive.mockReset().mockResolvedValue(ACK)
    Object.assign(device, {
      mode: 'serial', connected: true, masters: [master], bridgeAuthed: true, usbPairingRefused: true,
      usbMove: { supported: true, required: true, operatorPubHex: null }, usbSilent: true, maxClientSlots: 32,
    })
  })
  afterEach(async () => {
    dial.mockRestore()
    serialMock.disconnect.mockReset()
    if (device.mode === 'serial') tell({ kind: 'disconnected' })
    await disconnect()
  })

  it('ends the session on the signer, then closes the port, without dropping the screen', async () => {
    await go()
    expect(sent()).toEqual([FrameType.SESSION_END])
    expect(serialMock.disconnect).toHaveBeenCalledOnce()
    expect(atClose).toEqual(['relay', true])
    expect([device.mode, device.connected]).toEqual(['relay', true])
    expect([device.bridgeAuthed, device.usbPairingRefused, device.usbMove, device.usbSilent, device.maxClientSlots])
      .toEqual([false, false, null, false, null])
  })

  it('can say why it moved, until that is dismissed', async () => {
    device.error = 'an older one'
    await go()
    expect(device.error).toBeNull()
    await connectRelay(pubHex, ['wss://r.example'], undefined, undefined, undefined, undefined, { notice: 'The cable is busy.' })
    expect(device.slots).toHaveLength(1) // past the first status read
    expect(device.error).toBe('The cable is busy.')
  })

  it('keeps the cable when WiFi cannot be reached', async () => {
    dial.mockRejectedValueOnce(new Error('could not connect to any relay'))
    await expect(go()).rejects.toThrow('could not connect to any relay')
    expect(sent()).toEqual([])
    expect(serialMock.disconnect).not.toHaveBeenCalled()
    expect([device.mode, device.connected, device.bridgeAuthed]).toEqual(['serial', true, true])
  })

  it('takes nothing more from the cable', async () => {
    await go()
    const shown = () => [device.masters.length, ...device.slots.map((slot) => slot.label)]
    expect(shown()).toEqual([1, 'Primal'])
    list(0x43, [])
    list(FrameType.PROVISION_LIST_RESPONSE, [])
    expect(shown()).toEqual([1, 'Primal'])
  })

  describe('while WiFi is still dialling', () => {
    let answer: () => void
    beforeEach(() => { dial.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve })) })

    it('gives way to a cable that is opened again', async () => {
      const going = go()
      tell({ kind: 'connected', port: 'USB' })
      answer()
      await expect(going).rejects.toThrow('Another connection was made first.')
      expect(relayInstances.map((relay) => relay.closed)).toEqual([true])
      expect(sent()).not.toContain(FrameType.SESSION_END)
      expect(serialMock.disconnect).not.toHaveBeenCalled()
      expect([device.mode, device.connected]).toEqual(['serial', true])
    })

    it('goes ahead if the cable is pulled', async () => {
      const going = go()
      tell({ kind: 'disconnected' })
      answer()
      await going
      expect([device.mode, device.connected]).toEqual(['relay', true])
    })
  })
})

describe('one connection at a time', () => {
  const { pubHex, master } = freshMaster()
  const tell = (listeners: ((event: unknown) => void)[], event: object) => { for (const listener of listeners) listener(event) }
  const plugIn = () => tell(serialMock.listeners, { kind: 'connected', port: 'USB' })
  const bridgeAnswers = () => tell(httpListeners, { kind: 'connected', port: 'HTTP http://bridge' })
  const go = () => connectRelay(pubHex, ['wss://r.example'])
  const open = () => relayInstances.filter((relay) => !relay.closed).length
  const now = () => [device.mode, device.connected]

  beforeEach(() => {
    relayInstances.length = 0
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockReset().mockImplementation(async (method: unknown) => {
      if (method === 'get_status') return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      if (method === 'get_network_config') return remoteNetworkResponse()
      return method === 'list_clients' ? { clients: [{ slot_index: 1, label: 'Primal' }] } : { ok: true }
    })
    serialMock.disconnect.mockReset().mockImplementation(async () => tell(serialMock.listeners, { kind: 'disconnected' }))
    serialMock.sendAndReceive.mockReset().mockReturnValue(new Promise(() => {}))
    vi.mocked(httpTransport.connect).mockReset().mockImplementation(async () => bridgeAnswers())
    vi.mocked(httpTransport.disconnect).mockReset().mockImplementation(async () => tell(httpListeners, { kind: 'disconnected' }))
  })
  afterEach(async () => {
    await disconnect()
    serialMock.disconnect.mockReset()
    serialMock.sendAndReceive.mockReset()
    vi.mocked(httpTransport.connect).mockReset()
    vi.mocked(httpTransport.disconnect).mockReset()
  })

  it('ends a WiFi session that began while the owner was choosing a port', async () => {
    await go()
    expect([device.masters.length, device.slots.length, open()]).toEqual([1, 1, 1])
    plugIn()
    expect(now()).toEqual(['serial', true])
    expect(open()).toBe(0)
    // Nothing of the WiFi session is left for the cable's to be mistaken for.
    expect([device.masters, device.slots, device.relays, device.relayStatus]).toEqual([[], [], [], null])
  })

  it('ends a bridge session that began while the owner was choosing a port', async () => {
    await connectHttp('http://bridge')
    device.masters = [master]
    plugIn()
    expect(httpTransport.disconnect).toHaveBeenCalledOnce()
    expect([...now(), device.masters]).toEqual(['serial', true, []])
  })

  it('keeps what a bridge says of its backups to the connection it was asked on', async () => {
    const backup = { passphrase: 'set', madeAt: null } as const
    vi.mocked(httpTransport.fetchBackup).mockResolvedValueOnce(backup)
    await connectHttp('http://bridge')
    await vi.waitFor(() => expect(device.bridgeBackup).toEqual(backup))
    vi.mocked(httpTransport.fetchBackup).mockRejectedValueOnce(new Error('HTTP 500'))
    await refreshBridgeBackup()
    expect(device.bridgeBackup).toEqual(backup)

    let answer = (_: BridgeBackup) => {}
    vi.mocked(httpTransport.fetchBackup).mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const late = refreshBridgeBackup()
    plugIn()
    expect(device.bridgeBackup).toBeNull()
    answer(backup)
    await late
    expect(device.bridgeBackup).toBeNull()
  })

  it.each([['the cable', plugIn], ['WiFi', go]])('stops asking for a bridge\'s token once %s has connected', async (_what, connect) => {
    tell(httpListeners, { kind: 'auth-required', rejected: false })
    expect(device.apiTokenRequired).toBe(true)
    await connect()
    expect(device.apiTokenRequired).toBe(false)
  })

  it('ends the last WiFi session when another signer is opened', async () => {
    await go()
    await go()
    expect(relayInstances).toHaveLength(2)
    expect([open(), ...now()]).toEqual([1, 'relay', true])
  })

  it.each([
    ['the cable', plugIn, 'serial'],
    ['WiFi', go, 'relay'],
  ])('drops a bridge that answers after %s has connected', async (_what, connect, mode) => {
    let answer = () => {}
    vi.mocked(httpTransport.connect).mockImplementationOnce(() => new Promise((resolve) => {
      answer = () => { bridgeAnswers(); resolve() }
    }))
    const late = connectHttp('http://bridge')
    await connect()
    answer()
    await expect(late).rejects.toThrow('Another connection was made first.')
    expect(httpTransport.disconnect).toHaveBeenCalledOnce()
    expect(now()).toEqual([mode, true])
  })

  it('keeps watching for a locked signer until another connection is made', async () => {
    const watch = vi.spyOn(VaultAnnouncementWatcher.prototype, 'start').mockImplementation(() => {})
    const stop = vi.spyOn(VaultAnnouncementWatcher.prototype, 'close').mockImplementation(() => {})
    const dial = vi.spyOn(RelayTransport.prototype, 'connect').mockRejectedValueOnce(new Error('timed out'))
    getOrCreateOperator()
    try {
      await expect(go()).rejects.toThrow('timed out')
      expect(watch).toHaveBeenCalledOnce()
      stop.mockClear()
      vi.useFakeTimers() // or the idle watch that this starts would tick during other tests
      await connectSerial() // the owner closes the port chooser
      expect(stop).not.toHaveBeenCalled()
      plugIn()
      expect(stop).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      for (const spy of [watch, stop, dial]) spy.mockRestore()
    }
  })
})

describe('unlocking a signer over WiFi', () => {
  it('answers as the operator that the signer trusts, not as the browser\'s main one', async () => {
    const { pubHex } = freshMaster()
    const [vaultKey, unlockSk] = ['c'.repeat(64), '5'.repeat(64)] as const
    const trusted = importOperator('3'.repeat(64))
    const main = importOperator('4'.repeat(64))
    expect(getOrCreateOperator().pubHex).toBe(main.pubHex)
    storeVaultKey(pubHex, vaultKey)

    // Locked, it answers no key at all. It asks its operator on the relays instead.
    const dial = vi.spyOn(RelayTransport.prototype, 'connect').mockRejectedValue(new Error('timed out'))
    const listen = vi.spyOn(SimplePool.prototype, 'subscribe').mockReturnValue({ close() {} })
    const publish = vi.spyOn(SimplePool.prototype, 'publish').mockReturnValue([Promise.resolve('ok')])
    try {
      await expect(connectRelay(pubHex, ['wss://r.example'])).rejects.toThrow('timed out')
      listen.mock.calls[0]![2].onevent!({
        id: '', sig: '', kind: 24135, created_at: 1, pubkey: pubHexFromSecret(unlockSk)!,
        content: '{"status":"locked"}', tags: [['p', trusted.pubHex]],
      })
      await sendVaultKeyOverRelay()
      const [, sent] = publish.mock.calls[0]!
      expect(sent.pubkey).toBe(trusted.pubHex)
      expect(decrypt(sent.content, getConversationKey(hexToBytes(unlockSk), trusted.pubHex))).toBe(vaultKey)
    } finally {
      cancelVaultReconnect()
      await disconnect()
      for (const spy of [dial, listen, publish]) spy.mockRestore()
    }
  })
})

describe('letting go of an idle cable', () => {
  const secret = 'ab'.repeat(32)
  const mock = serialMock as typeof serialMock & { busy?: boolean; lastActivityAt?: number }

  function serialSession() {
    localStorage.setItem('heartwood.bridgeSecret', secret)
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.awaitingButton = null
    device.idleReleased = false
    mock.busy = false
    mock.lastActivityAt = 0
    serialMock.sendAndReceive.mockReset()
    serialMock.sendAndReceive.mockResolvedValue({ type: FrameType.ACK, payload: new Uint8Array(0) })
    serialMock.disconnect.mockReset()
  }

  function reset() {
    device.mode = 'none'
    device.connected = false
    device.bridgeAuthed = false
    delete mock.busy
    delete mock.lastActivityAt
  }

  it('ends the bridge session, then closes the port, after a minute with nothing happening', async () => {
    serialSession()
    try {
      expect(await releaseIdleSerial(Date.now() + 61_000)).toBe(true)
      const sent = parseFrame(serialMock.sendAndReceive.mock.calls[0]![0] as Uint8Array)
      expect(sent.type).toBe(FrameType.SESSION_END)
      expect(Buffer.from(sent.payload).toString('hex')).toBe(secret)
      expect(serialMock.disconnect).toHaveBeenCalledOnce()
      expect(device.idleReleased).toBe(true)
      expect(device.bridgeAuthed).toBe(false)
    } finally {
      reset()
    }
  })

  it('keeps the port while the cable is in use, a request is pending, or a card is up', async () => {
    serialSession()
    try {
      mock.lastActivityAt = Date.now()
      expect(await releaseIdleSerial(Date.now() + 30_000)).toBe(false)
      mock.lastActivityAt = 0
      mock.busy = true
      expect(await releaseIdleSerial(Date.now() + 61_000)).toBe(false)
      mock.busy = false
      device.awaitingButton = 'hold the button'
      expect(await releaseIdleSerial(Date.now() + 61_000)).toBe(false)
      expect(serialMock.disconnect).not.toHaveBeenCalled()
    } finally {
      device.awaitingButton = null
      reset()
    }
  })

  it('knows a backup carrying this browser\'s own USB pairing', () => {
    localStorage.setItem('heartwood.bridgeSecret', secret)
    expect(isThisBrowsersUsbPairing(secret.toUpperCase())).toBe(true)
    expect(isThisBrowsersUsbPairing('cd'.repeat(32))).toBe(false)
  })
})

describe('a signer on the cable that stops answering', () => {
  const { master } = freshMaster()
  const mock = serialMock as typeof serialMock & { busy?: boolean; lastHeardAt?: number }
  const tell = (event: object) => { for (const listener of serialMock.listeners) listener(event) }
  const hear = () => {
    mock.lastHeardAt = Date.now()
    tell({ kind: 'frame', frame: { type: FrameType.ACK, payload: new Uint8Array() } })
  }
  const act = () => { vi.advanceTimersByTime(1); window.dispatchEvent(new Event('pointerdown')) }
  const asked = () => serialMock.sendAndReceive.mock.calls.map((call) => parseFrame(call[0] as Uint8Array)!.type)

  beforeEach(async () => {
    vi.useFakeTimers() // or the idle watch that this starts would tick during other tests
    serialMock.sendAndReceive.mockReset().mockRejectedValue(new Error('No response from the device.'))
    await connectSerial()
    Object.assign(device, { mode: 'serial', connected: true, masters: [master], statusError: null })
    mock.busy = false
    hear()
  })
  afterEach(() => {
    vi.useRealTimers()
    Object.assign(device, { mode: 'serial', awaitingButton: null })
    tell({ kind: 'disconnected' })
    serialMock.sendAndReceive.mockReset()
    delete mock.busy
    delete mock.lastHeardAt
  })

  it('is said not to be, until it is heard from or the cable goes', () => {
    tell({ kind: 'silent' })
    expect(device.statusError).toContain('is not answering over the cable')
    hear()
    expect(device.statusError).toBeNull()
    tell({ kind: 'silent' })
    tell({ kind: 'disconnected' })
    expect(device.statusError).toBeNull()
  })

  it.each([
    ['one that has shown no identity', { masters: [] }],
    ['the one WiFi has taken over', { mode: 'relay' as const }],
  ])('says nothing of %s', (_what, now) => {
    Object.assign(device, now)
    tell({ kind: 'silent' })
    expect(device.statusError).toBeNull()
  })

  it('is asked for its identities once it has been quiet for a while', async () => {
    act()
    vi.advanceTimersByTime(14_000)
    await askQuietSigner()
    expect(asked()).toEqual([])
    vi.advanceTimersByTime(1_000)
    await askQuietSigner()
    expect(asked()).toEqual([FrameType.PROVISION_LIST])
  })

  it('is not asked again until the owner does something, so that an idle port is let go', async () => {
    vi.advanceTimersByTime(20_000)
    await askQuietSigner()
    expect(asked()).toEqual([])
    act()
    await askQuietSigner()
    vi.advanceTimersByTime(20_000)
    await askQuietSigner()
    expect(asked()).toHaveLength(1)
    act()
    await askQuietSigner()
    expect(asked()).toHaveLength(2)
  })

  it.each([
    ['a request is waiting', () => { mock.busy = true }],
    ['the signer is waiting for its button', () => { device.awaitingButton = 'Hold the button' }],
    ['it is being asked whether it is there', () => { device.usbProbing = true }],
    ['WiFi is in charge', () => { device.mode = 'relay' }],
  ])('is left alone while %s', async (_what, begin) => {
    act()
    begin()
    vi.advanceTimersByTime(20_000)
    await askQuietSigner()
    expect(asked()).toEqual([])
  })
})

describe('removing an identity over USB', () => {
  const daily = freshMaster().master
  const work = { ...freshMaster().master, slot: 1 }
  const app = { slot_index: 3, label: 'Damus' } as ConnectSlot
  const reply = (type: number, body: unknown = '') => ({
    type, payload: new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)),
  })
  let signer: { identities: MasterInfo[]; session: boolean; restarted: Promise<void> }
  let sent: number[]

  beforeEach(() => {
    localStorage.setItem('heartwood.bridgeSecret', 'ab'.repeat(32))
    resolveMock.mockResolvedValue(new Map())
    signer = { identities: [daily, work], session: true, restarted: Promise.resolve() }
    sent = []
    serialMock.sendAndReceive.mockReset().mockImplementation(async (frame: Uint8Array) => {
      const { type, payload } = parseFrame(frame)!
      sent.push(type)
      if (type === FrameType.PROVISION_REMOVE) {
        // As the firmware: it answers, then restarts, which ends the session
        // and numbers the identities it has left afresh.
        signer.identities = signer.identities.filter((m) => m.slot !== payload[0]).map((m, slot) => ({ ...m, slot }))
        signer.session = false
        return reply(FrameType.ACK)
      }
      if (type === FrameType.PROVISION_LIST) {
        await signer.restarted
        emitMasterList(signer.identities)
        return reply(FrameType.PROVISION_LIST_RESPONSE, signer.identities)
      }
      if (type === FrameType.SESSION_AUTH) {
        signer.session = true
        return { type: FrameType.SESSION_ACK, payload: new Uint8Array([0]) }
      }
      if (type === FrameType.CONNSLOT_LIST) return reply(FrameType.CONNSLOT_LIST_RESP, [app])
      return reply(type === FrameType.CONNSLOT_REVOKE && signer.session ? FrameType.CONNSLOT_REVOKE_RESP : FrameType.NACK)
    })
    Object.assign(device, {
      mode: 'serial', connected: true, bridgeAuthed: true, maxClientSlots: 16, masters: signer.identities, selectedSlot: 1, slots: [app],
    })
  })
  afterEach(() => {
    for (const fn of serialMock.listeners) fn({ kind: 'disconnected' })
    serialMock.sendAndReceive.mockReset()
  })

  it('shows what is left as the signer now numbers it, and can make the next change', async () => {
    await removeIdentity(0)
    expect(device.masters.map((m) => [m.slot, m.npub])).toEqual([[0, work.npub]])
    expect(device.selectedSlot).toBe(0)
    expect(await serialRevokeClient(3)).toBe(true)
  })

  it('shows none of the old numbers while it restarts', async () => {
    let restarted = () => {}
    signer.restarted = new Promise((resolve) => { restarted = resolve })
    const removal = removeIdentity(0)
    await vi.waitFor(() => expect(sent).toContain(FrameType.PROVISION_LIST))
    expect([device.masters, device.slots, device.usbProbing]).toEqual([[], [], true])
    restarted()
    await removal
    expect(device.usbProbing).toBe(false)
  })

  it('stops a change that began before it, which goes by the old numbers', async () => {
    device.bridgeAuthed = false
    let opened = () => {}
    serialMock.sendAndReceive.mockImplementationOnce(() => new Promise((resolve) => {
      opened = () => resolve({ type: FrameType.SESSION_ACK, payload: new Uint8Array([0]) })
    }))
    const stopped = expect(serialRevokeClient(3, 1)).rejects.toThrow(/connection changed/)
    await removeIdentity(0)
    opened()
    await stopped
    expect(sent).not.toContain(FrameType.CONNSLOT_REVOKE)
  })
})

describe('screen orientation over USB', () => {
  function serialSession() {
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    serialMock.sendAndReceive.mockReset()
  }
  function reset() {
    device.mode = 'none'
    device.connected = false
    device.bridgeAuthed = false
  }

  it('asks with an empty frame, and reads older firmware\'s NACK as unknown', async () => {
    serialSession()
    try {
      serialMock.sendAndReceive.mockResolvedValueOnce({ type: FrameType.DISPLAY_FLIP_RESP, payload: new Uint8Array([1]) })
      expect(await usbDisplayFlip()).toBe(true)
      const asked = parseFrame(serialMock.sendAndReceive.mock.calls[0]![0] as Uint8Array)
      expect(asked.type).toBe(FrameType.DISPLAY_FLIP)
      expect(asked.payload).toHaveLength(0)
      serialMock.sendAndReceive.mockResolvedValueOnce({ type: FrameType.NACK, payload: new TextEncoder().encode('unknown frame') })
      expect(await usbDisplayFlip()).toBeNull()
    } finally {
      reset()
    }
  })

  it('sets it, and says why when the signer refuses', async () => {
    serialSession()
    try {
      serialMock.sendAndReceive.mockResolvedValueOnce({ type: FrameType.DISPLAY_FLIP_RESP, payload: new Uint8Array([0]) })
      expect(await setDisplayFlip(false)).toBe(false)
      const sent = parseFrame(serialMock.sendAndReceive.mock.calls[0]![0] as Uint8Array)
      expect(Array.from(sent.payload)).toEqual([0])
      serialMock.sendAndReceive.mockResolvedValueOnce({ type: FrameType.NACK, payload: new TextEncoder().encode('bridge auth required') })
      await expect(setDisplayFlip(true)).rejects.toThrow(/bridge auth required/)
    } finally {
      reset()
    }
  })
})

describe('generateRefusalMessage', () => {
  const bytes = (s: string) => new TextEncoder().encode(s)

  it('passes on the signer’s reason, such as the post-wipe RNG restart', () => {
    const msg = generateRefusalMessage(
      bytes('RNG continuity unverified after a wipe: power-cycle the signer once, then retry'),
    )
    expect(msg).toBe(
      'The signer refused to generate an identity: RNG continuity unverified after a wipe: power-cycle the signer once, then retry.',
    )
  })

  it('keeps the storage-failure wording for a bare NACK', () => {
    expect(generateRefusalMessage(new Uint8Array())).toMatch(/storage write failed/)
    expect(generateRefusalMessage(bytes('  '))).toMatch(/storage write failed/)
  })
})

describe('syncIdentityMeta says why nothing was sent', () => {
  beforeEach(() => {
    localStorage.removeItem('heartwood.profileRelays')
    device.mode = 'serial'
    device.connected = true
    serialMock.sendAndReceive.mockReset()
  })

  async function skipMessage(): Promise<string> {
    const err = await syncIdentityMeta().then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(IdentityCardSkipped)
    expect(serialMock.sendAndReceive).not.toHaveBeenCalled()
    return (err as Error).message
  }

  it('before the signer reports its identity', async () => {
    device.masters = []
    expect(await skipMessage()).toMatch(/hasn't reported its identity yet/)
  })

  it('when no profile came back, naming the relays asked', async () => {
    device.masters = [freshMaster().master]
    resolveMock.mockResolvedValue(new Map())
    localStorage.setItem('heartwood.profileRelays', JSON.stringify([
      { url: 'wss://relay.one.example', write: false },
      { url: 'wss://relay.two.example/', write: true },
    ]))
    const message = await skipMessage()
    expect(message).toContain('(relay.one.example, relay.two.example)')
    expect(message).toMatch(/Profile relays/)
  })

  it('when the profile has no name', async () => {
    const { pubHex, master } = freshMaster()
    device.masters = [master]
    resolveMock.mockResolvedValue(new Map([[pubHex, { picture: 'https://x/z.jpg' }]]))
    expect(await skipMessage()).toMatch(/has no name to show/)
  })
})

// --- Pairing cap and paged slot lists ---

describe('paged app list', () => {
  const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
  const summary = (slot_index: number) => ({
    slot_index, label: `app ${slot_index}`, current_pubkey: null, allowed_methods: [], allowed_kinds: [],
  })
  const status = (pubHex: string, extra: Record<string, unknown> = {}) => ({
    master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r', audit: [], ...extra,
  })
  const listCalls = () => relayRequestMock.mock.calls.filter((c) => c[0] === 'list_clients')

  /** A relay signer that pages its table `perPage` at a time. */
  function pagingRelay(pubHex: string, indices: number[], perPage: number, extra: Record<string, unknown> = {}) {
    relayRequestMock.mockImplementation(async (method: unknown, params: unknown) => {
      if (method === 'get_status') return status(pubHex, { capabilities: ['list_clients_paged_v1'], ...extra })
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') {
        const from = (params as { from?: number }).from ?? 0
        const rest = indices.filter((i) => i >= from)
        const page = rest.slice(0, perPage)
        const after = rest[perPage]
        return { clients: page.map(summary), next: after === undefined ? null : after }
      }
      return { ok: true }
    })
  }

  it('relay: walks every page with {from} and lists the whole table', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    pagingRelay(pubHex, Array.from({ length: 32 }, (_, i) => i), 7, { max_client_slots: 32 })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.slots.map((s) => s.slot_index)).toEqual(Array.from({ length: 32 }, (_, i) => i))
      expect(listCalls().slice(0, 5).map((c) => c[1])).toEqual([{ from: 0 }, { from: 7 }, { from: 14 }, { from: 21 }, { from: 28 }])
      expect(clientSlotLimit()).toBe(32)
    } finally {
      await disconnect()
    }
  })

  it('relay: an error mid-walk shows the reason and keeps the earlier list, not half a new one', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    pagingRelay(pubHex, [0, 1, 2, 3], 2)
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.slots).toHaveLength(4)
      const handler = relayRequestMock.getMockImplementation()!
      relayRequestMock.mockImplementation(async (method: unknown, params: unknown, ...rest: unknown[]) => {
        if (method === 'list_clients' && (params as { from?: number }).from === 2) {
          throw new Error('device low on memory; state unchanged, retry shortly')
        }
        return handler(method, params, ...rest)
      })
      await refreshSlots()
      expect(device.slots).toHaveLength(4)
      expect(device.statusError).toMatch(/low on memory.*try again/)
    } finally {
      await disconnect()
    }
  })

  it.each([
    ['heltec-v4', 'Firmware updates for this board are paused, so manage its apps over USB.'],
    ['tdisplay', 'Manage its apps over USB, or update its firmware so the list comes in pages.'],
  ])('relay: says what a %s can do when its firmware cannot send the whole list', async (board, advice) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      version: '0.18.0-beta.53',
      boards: { 'heltec-v4': { version: '0.18.0-beta.39' }, tdisplay: { version: '0.18.0-beta.53' } },
    }))))
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') return status(pubHex, { version: '0.18.0-beta.39', board, capabilities: ['sign_event'] })
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') throw new Error('client list too large for one reply (70000 bytes; the limit is 65535)')
      return { ok: true }
    })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.statusError).toBe(`The signer cannot send this app list over WiFi in one reply. ${advice}`)
    } finally {
      await disconnect()
      vi.unstubAllGlobals()
    }
  })

  it('relay: a next that does not advance stops with an error and never loops', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') return status(pubHex, { capabilities: ['list_clients_paged_v1'] })
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') return { clients: [summary(0)], next: 0 }
      return { ok: true }
    })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.slots).toEqual([])
      expect(device.statusError).toMatch(/could not follow/)
      expect(listCalls()).toHaveLength(1)
    } finally {
      await disconnect()
    }
  })

  it('relay: old firmware (no capability) is asked exactly {} and its list is used as is', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') return status(pubHex, { capabilities: ['sign_event'] })
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') return { clients: [summary(0), summary(1)] }
      return { ok: true }
    })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.slots).toHaveLength(2)
      expect(listCalls().every((c) => JSON.stringify(c[1]) === '{}')).toBe(true)
      expect(clientSlotLimit()).toBe(16)
    } finally {
      await disconnect()
    }
  })

  it('relay: the limit is the status\'s max_client_slots, 16 when absent, and survives a truncated poll', async () => {
    const { pubHex } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    pagingRelay(pubHex, [0], 5, { max_client_slots: 32 })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.relayStatus?.max_client_slots).toBe(32)
      pagingRelay(pubHex, [0], 5, { truncated: true, capabilities: undefined })
      await refreshSlots()
      expect(clientSlotLimit()).toBe(32)
    } finally {
      await disconnect()
    }
    const other = freshMaster().pubHex
    pagingRelay(other, [0], 5)
    await connectRelay(other, ['wss://r.example'])
    try {
      expect(clientSlotLimit()).toBe(16)
    } finally {
      await disconnect()
    }
  })

  const usbSlots = (indices: number[]) => indices.map((slot_index) => ({
    slot_index, label: `app ${slot_index}`, secret: '', current_pubkey: null,
    allowed_methods: [], allowed_kinds: [], auto_approve: false, signing_approved: false,
  }))

  it('USB: a board with max_client_slots above 16 is paged with [master, from]', async () => {
    device.mode = 'serial'
    device.connected = true
    device.selectedSlot = 2
    device.maxClientSlots = 32
    const sent: number[][] = []
    const table = Array.from({ length: 20 }, (_, i) => i)
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array) => {
      const frame = parseFrame(bytes)
      sent.push([...frame.payload])
      const from = frame.payload[1]!
      const rest = table.filter((i) => i >= from)
      const page = rest.slice(0, 8)
      return {
        type: FrameType.CONNSLOT_LIST_RESP,
        payload: enc({ clients: usbSlots(page), next: rest[8] ?? null }),
      }
    })
    await refreshSlots()
    expect(sent).toEqual([[2, 0], [2, 8], [2, 16]])
    expect(device.slots.map((s) => s.slot_index)).toEqual(table)
  })

  it('drops the app list and cached links only when the identity changes', () => {
    device.selectedSlot = 0
    device.slots = usbSlots([0]) as ConnectSlot[]
    device.slotUris = { 0: 'bunker://cached' }
    forgetSlotsUnless(0)
    expect(device.slots).toHaveLength(1)
    forgetSlotsUnless(1)
    expect(device.slots).toEqual([])
    expect(device.slotUris).toEqual({})
  })

  it('USB: a page frame arriving on the listener never replaces the slot list', () => {
    device.slots = usbSlots([0, 1, 2]) as ConnectSlot[]
    for (const fn of serialMock.listeners) {
      fn({ kind: 'frame', frame: { type: FrameType.CONNSLOT_LIST_RESP, payload: enc({ clients: usbSlots([0]), next: 1 }) } })
    }
    expect(device.slots).toHaveLength(3)
  })

  it('USB: an error mid-walk leaves the earlier list and says why', async () => {
    device.mode = 'serial'
    device.connected = true
    device.selectedSlot = 0
    device.maxClientSlots = 32
    device.slots = usbSlots([0, 1]) as ConnectSlot[]
    let n = 0
    serialMock.sendAndReceive.mockImplementation(async () => {
      n += 1
      if (n === 2) return { type: FrameType.NACK, payload: enc('slot list too large').slice(1, -1) }
      return { type: FrameType.CONNSLOT_LIST_RESP, payload: enc({ clients: usbSlots([0]), next: 1 }) }
    })
    await refreshSlots()
    expect(device.slots).toHaveLength(2)
    expect(device.error).toMatch(/too large to send over USB/)
  })

  it('USB: old firmware keeps the [master] request and its bare array, byte for byte', async () => {
    device.mode = 'serial'
    device.connected = true
    device.selectedSlot = 4
    device.maxClientSlots = 16
    serialMock.sendAndReceive.mockResolvedValue({ type: FrameType.CONNSLOT_LIST_RESP, payload: enc(usbSlots([0, 1])) })
    await refreshSlots()
    expect(serialMock.sendAndReceive).toHaveBeenCalledTimes(1)
    const sent = serialMock.sendAndReceive.mock.calls[0]![0] as Uint8Array
    expect(sent).toEqual(buildConnSlotList(4))
    expect([...parseFrame(sent).payload]).toEqual([4])
    expect(device.slots).toHaveLength(2)
  })

  it.each([16, 32])('USB: a slow list for the last identity never lands under the next one (cap %i)', async (cap) => {
    device.mode = 'serial'
    device.connected = true
    device.selectedSlot = 0
    device.maxClientSlots = cap
    const slow = { type: FrameType.CONNSLOT_LIST_RESP, payload: enc(usbSlots([0, 1, 2])) }
    let answer!: (frame: unknown) => void
    serialMock.sendAndReceive.mockImplementationOnce(() => new Promise((done) => { answer = done }))
    const pending = refreshSlots()
    await Promise.resolve()
    forgetSlotsUnless(1)
    device.selectedSlot = 1
    for (const fn of serialMock.listeners) fn({ kind: 'frame', frame: slow })
    answer(slow)
    await pending
    expect(device.slots).toEqual([])
  })

  it('relay: switching identity mid-refresh drops the old list and fetches the new one at once', async () => {
    const { pubHex } = freshMaster()
    const other = freshMaster().pubHex
    resolveMock.mockResolvedValue(new Map())
    let hold: Promise<void> | null = null
    relayRequestMock.mockImplementation(async (method: unknown, _params: unknown, _timeout: unknown, target: unknown) => {
      if (method === 'get_status') return status(pubHex)
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_identities') {
        return { identities: [
          { kind: 'master', slot: 0, label: 'one', npub_hex: pubHex, addressed: true },
          { kind: 'master', slot: 1, label: 'two', npub_hex: other, addressed: false },
        ] }
      }
      if (method === 'list_clients') {
        if (target === other) return { clients: [summary(7)] }
        await hold
        return { clients: [summary(1), summary(2)] }
      }
      return { ok: true }
    })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(device.slots.map((s) => s.slot_index)).toEqual([1, 2])
      let release!: () => void
      hold = new Promise((done) => { release = done })
      const before = relayRequestMock.mock.calls.filter((c) => c[0] === 'list_clients').length
      const pending = refreshSlots()
      await vi.waitFor(() => expect(relayRequestMock.mock.calls.filter((c) => c[0] === 'list_clients').length).toBe(before + 1))
      forgetSlotsUnless(1)
      device.selectedSlot = 1
      await refreshSlots(1) // turned away: one is already running
      release()
      await pending
      await vi.waitFor(() => expect(device.slots.map((s) => s.slot_index)).toEqual([7]))
    } finally {
      await disconnect()
    }
  })

  it('USB: a bare array answer to a page request (firmware that ignored the cursor) ends the walk', async () => {
    device.mode = 'serial'
    device.connected = true
    device.selectedSlot = 0
    device.maxClientSlots = 32
    serialMock.sendAndReceive.mockImplementation(async () => ({
      type: FrameType.CONNSLOT_LIST_RESP, payload: enc(usbSlots([0, 1, 2])),
    }))
    await refreshSlots()
    expect(device.slots).toHaveLength(3)
    expect(serialMock.sendAndReceive).toHaveBeenCalledTimes(1)
  })

  it('USB: the limit is read from FIRMWARE_INFO max_client_slots, and 16 when the board omits it', async () => {
    device.mode = 'serial'
    device.connected = true
    serialMock.sendAndReceive.mockResolvedValue({
      type: FrameType.FIRMWARE_INFO_RESPONSE,
      payload: enc({ version: '0.99.0', board: 'tdisplay', max_client_slots: 32 }),
    })
    expect((await getFirmwareVersion())?.max_client_slots).toBe(32)
    expect(device.maxClientSlots).toBe(32)
    device.maxClientSlots = null
    serialMock.sendAndReceive.mockResolvedValue(FW_RESP)
    await getFirmwareVersion()
    expect(device.maxClientSlots).toBe(16)
  })

  it('USB: after a real connect the cap is unknown, then read from FIRMWARE_INFO, then the list is paged', async () => {
    device.maxClientSlots = 16 // a previous session's value must not survive a new connection
    const order: number[] = []
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array, expected: number[]) => {
      const frame = parseFrame(bytes)
      order.push(frame.type)
      if (expected.includes(FrameType.FIRMWARE_INFO_RESPONSE)) {
        return { type: FrameType.FIRMWARE_INFO_RESPONSE, payload: enc({ version: '0.99.0', board: 'v4', max_client_slots: 32 }) }
      }
      if (expected.includes(FrameType.CONNSLOT_LIST_RESP)) {
        return { type: FrameType.CONNSLOT_LIST_RESP, payload: enc({ clients: usbSlots([0, 1]), next: null }) }
      }
      return ACK
    })
    for (const fn of serialMock.listeners) fn({ kind: 'connected', port: 'usb' })
    expect(device.maxClientSlots).toBeNull()
    device.selectedSlot = 1
    await refreshSlots()
    const afterConnect = order.filter((t) => t === FrameType.FIRMWARE_INFO || t === FrameType.CONNSLOT_LIST)
    expect(afterConnect).toEqual([FrameType.FIRMWARE_INFO, FrameType.CONNSLOT_LIST])
    expect(device.maxClientSlots).toBe(32)
    expect(device.slots).toHaveLength(2)
    const listFrame = serialMock.sendAndReceive.mock.calls.map((c) => parseFrame(c[0] as Uint8Array)).find((f) => f.type === FrameType.CONNSLOT_LIST)!
    expect([...listFrame.payload]).toEqual([1, 0])
  })

  it('USB: when FIRMWARE_INFO cannot be read, the list falls back to [master] and is not retried', async () => {
    serialMock.write.mockResolvedValue(undefined)
    serialMock.write.mockClear()
    serialMock.sendAndReceive.mockImplementation(async () => ({ type: FrameType.NACK, payload: new Uint8Array() }))
    for (const fn of serialMock.listeners) fn({ kind: 'connected', port: 'usb' })
    device.selectedSlot = 6
    await refreshSlots()
    await refreshSlots()
    expect(device.maxClientSlots).toBeNull()
    const infoReads = serialMock.sendAndReceive.mock.calls.filter((c) => parseFrame(c[0] as Uint8Array).type === FrameType.FIRMWARE_INFO)
    expect(infoReads).toHaveLength(1)
    const lists = serialMock.sendAndReceive.mock.calls.map((c) => parseFrame(c[0] as Uint8Array)).filter((f) => f.type === FrameType.CONNSLOT_LIST)
    expect(lists.map((f) => [...f.payload])).toEqual([[6], [6]])
  })

  it('USB: a board that fills 32 slots is reported full with its own number', async () => {
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.selectedSlot = 3
    device.maxClientSlots = 32
    device.masters = [{ slot: 3, label: 'me', mode: 0, npub: nip19.npubEncode('ab'.repeat(32)) }]
    const full = usbSlots(Array.from({ length: 32 }, (_, i) => i)).map((s) => ({ ...s, label: `App ${s.slot_index}`, current_pubkey: 'a'.repeat(64) }))
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array, expected: number[]) => {
      if (expected.includes(FrameType.CONNSLOT_LIST_RESP)) {
        const from = parseFrame(bytes).payload[1] ?? 0
        const rest = full.filter((s) => s.slot_index >= from)
        return { type: FrameType.CONNSLOT_LIST_RESP, payload: enc({ clients: rest.slice(0, 16), next: rest[16]?.slot_index ?? null }) }
      }
      if (expected.includes(FrameType.CONNSLOT_CREATE_RESP)) return { type: FrameType.NACK, payload: new TextEncoder().encode('slots full') }
      return ACK
    })
    await expect(ensureSapwoodPairing()).rejects.toThrow(/32 of 32 connection slots are in use/)
  })

  it('refuses an over-long label before anything is sent, counting bytes', async () => {
    device.mode = 'serial'
    device.connected = true
    serialMock.sendAndReceive.mockClear()
    const policy = fullClientPolicy(false)
    await expect(mgmtCreateClient('é'.repeat(33), policy)).rejects.toThrow(/64 bytes/)
    await expect(mgmtUpdateClient(0, { label: '🙂'.repeat(17) })).rejects.toThrow(/64 bytes/)
    expect(serialMock.sendAndReceive).not.toHaveBeenCalled()
  })
})

describe('moving USB management to this browser', () => {
  const OURS = 'cd'.repeat(32)
  const sessionAck = (code: number) => ({ type: FrameType.SESSION_ACK, payload: new Uint8Array([code]) })
  const NACK_FRAME = { type: FrameType.NACK, payload: new Uint8Array() }
  let sent: string[] = []

  function signer(setReply: () => Promise<unknown> | unknown, auths: unknown[]) {
    localStorage.setItem('heartwood.bridgeSecret', OURS)
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = false
    device.usbPairingRefused = true
    device.masters = []
    sent = []
    const queue = [...auths]
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array, expect: number[]) => {
      const type = parseFrame(frame)?.type
      if (type === FrameType.USB_MOVE_CHALLENGE) return { type: FrameType.NACK, payload: new Uint8Array() } // older firmware
      if (type === FrameType.SET_BRIDGE_SECRET) {
        sent.push('set:' + Array.from(parseFrame(frame)!.payload, b => b.toString(16).padStart(2, '0')).join(''))
        return setReply()
      }
      if (expect.includes(FrameType.SESSION_ACK)) { sent.push('auth'); return queue.shift() ?? sessionAck(0x00) }
      throw new Error('unexpected frame')
    })
  }

  it('sends this browser\'s own pairing, then opens the session with it', async () => {
    signer(() => ACK, [sessionAck(0x00)])
    await replaceUsbPairing()
    expect(sent).toEqual(['set:' + OURS, 'auth'])
    expect(device.bridgeAuthed).toBe(true)
    expect(device.usbPairingRefused).toBe(false)
    expect(device.awaitingButton).toBeNull()
  })

  it('asks for the button while the signer waits', async () => {
    let shown: string | null = null
    signer(() => { shown = device.awaitingButton; return ACK }, [sessionAck(0x00)])
    await replaceUsbPairing()
    expect(shown).toMatch(/Set bridge secret\?/)
  })

  it('waits out the cooldown a refused attempt left, once', async () => {
    vi.useFakeTimers()
    try {
      signer(() => ACK, [sessionAck(0x01), sessionAck(0x00)])
      const done = replaceUsbPairing()
      await vi.advanceTimersByTimeAsync(6_000)
      await done
      expect(sent).toEqual(['set:' + OURS, 'auth', 'auth'])
      expect(device.bridgeAuthed).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('says the button was not held when the signer refuses after its window', async () => {
    vi.useFakeTimers()
    try {
      signer(async () => { await new Promise(r => setTimeout(r, 30_000)); return NACK_FRAME }, [])
      const done = replaceUsbPairing()
      const check = expect(done).rejects.toThrow(USB_HANDOVER_NOT_HELD)
      await vi.advanceTimersByTimeAsync(31_000)
      await check
      expect(device.bridgeAuthed).toBe(false)
      expect(device.usbPairingRefused).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('says it is locked or bridged when the signer refuses without asking', async () => {
    signer(() => NACK_FRAME, [])
    await expect(replaceUsbPairing()).rejects.toThrow(USB_HANDOVER_REFUSED_AT_ONCE)
    expect(sent).toEqual(['set:' + OURS])
  })

  it('does not ask a locked signer at all', async () => {
    signer(() => ACK, [])
    device.masters = [{ slot: 0, label: 'a', npub: 'npub1x', locked: true } as MasterInfo]
    await expect(replaceUsbPairing()).rejects.toThrow(USB_HANDOVER_LOCKED)
    expect(sent).toEqual([])
  })

  it('refuses without a cable', async () => {
    device.mode = 'relay'
    await expect(replaceUsbPairing()).rejects.toThrow(/USB cable/)
  })
})

describe('adopting a bridge secret set from this browser', () => {
  it('makes it this browser\'s pairing, so the browser is not locked out', () => {
    localStorage.setItem('heartwood.bridgeSecret', 'ab'.repeat(32))
    device.bridgeAuthed = true
    device.usbPairingRefused = true
    adoptUsbPairing('EF'.repeat(32))
    expect(localStorage.getItem('heartwood.bridgeSecret')).toBe('ef'.repeat(32))
    expect(device.bridgeAuthed).toBe(false)
    expect(device.usbPairingRefused).toBe(false)
  })

  it('rejects a malformed secret and keeps the old one', () => {
    localStorage.setItem('heartwood.bridgeSecret', 'ab'.repeat(32))
    expect(() => adoptUsbPairing('xyz')).toThrow(/64 hex/)
    expect(localStorage.getItem('heartwood.bridgeSecret')).toBe('ab'.repeat(32))
  })
})

describe('switching identity while the signer is busy', () => {
  const MAIN = 'a'.repeat(64)
  const OTHER = 'd'.repeat(64)
  const uriOf = (secret: string) => ({
    type: FrameType.CONNSLOT_URI_RESP,
    payload: new TextEncoder().encode(`bunker://${MAIN}?relay=wss://r&secret=${secret}`),
  })
  const switchTo = (slot: number) => { forgetSlotsUnless(slot); device.selectedSlot = slot }
  beforeEach(() => {
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.masters = [
      { slot: 0, label: 'one', mode: 1, npub: MAIN } as MasterInfo,
      { slot: 1, label: 'two', mode: 1, npub: OTHER } as MasterInfo,
    ]
    device.selectedSlot = 0
    device.slots = [{ slot_index: 3, label: 'Damus' } as ConnectSlot]
  })
  afterEach(() => { device.mode = 'none'; device.connected = false; switchTo(0); device.masters = [] })

  it('discards a link that arrives late, rather than naming the new identity in it', async () => {
    let answer!: (frame: unknown) => void
    serialMock.sendAndReceive.mockImplementationOnce(() => new Promise((done) => { answer = done }))
    const link = mgmtClientUri(3)
    const refused = expect(link).rejects.toThrow(/identity changed while the link was being fetched/)
    await vi.waitFor(() => expect(answer).toBeTruthy())
    switchTo(1)
    answer(uriOf('old'))
    await refused
  })

  it('asks for, updates and cleans up a new connection only on the identity it was made for', async () => {
    const asked: [number, number][] = []
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array) => {
      const { type, payload } = parseFrame(bytes)
      const reads: number[] = [FrameType.CONNSLOT_LIST, FrameType.PROVISION_LIST, FrameType.FIRMWARE_INFO]
      if (!reads.includes(type)) asked.push([type, payload[0]!])
      if (type === FrameType.CONNSLOT_CREATE) {
        return { type: FrameType.CONNSLOT_CREATE_RESP, payload: new TextEncoder().encode('{"slot_index":3,"secret":"s"}') }
      }
      if (type === FrameType.CONNSLOT_URI) { switchTo(1); return uriOf('new') }
      if (type === FrameType.CONNSLOT_REVOKE) return { type: FrameType.CONNSLOT_REVOKE_RESP, payload: new Uint8Array() }
      return { type: FrameType.NACK, payload: new Uint8Array() } // the hold is missed
    })
    await expect(mgmtCreateClient('Damus', fullClientPolicy(false))).rejects.toThrow(/Not approved on the signer/)
    // Slot 3 of the other identity is a different app: revoking it needs no button.
    expect(asked).toEqual([
      [FrameType.CONNSLOT_CREATE, 0], [FrameType.CONNSLOT_URI, 0],
      [FrameType.CONNSLOT_UPDATE, 0], [FrameType.CONNSLOT_REVOKE, 0],
    ])
  })

  it('bridge: clears waiting apps on a switch and drops a late list of them', () => {
    const emit = (masterSlot: number, pubkey: string) => {
      for (const fn of httpListeners) fn({ kind: 'pending-clients', masterSlot, clients: [{ pubkey, firstSeen: '', lastSeen: '', attempts: 1 }] })
    }
    device.mode = 'http'
    emit(0, 'old')
    expect(device.pendingClients.map((c) => c.pubkey)).toEqual(['old'])
    switchTo(1)
    expect(device.pendingClients).toEqual([])
    emit(0, 'old')
    expect(device.pendingClients).toEqual([])
    emit(1, 'new')
    expect(device.pendingClients.map((c) => c.pubkey)).toEqual(['new'])
  })
})

describe('a pairing link the signer refuses', () => {
  it('reports the signer\'s reason, not a generic failure', async () => {
    localStorage.setItem('heartwood.bridgeSecret', 'ab'.repeat(32))
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = false
    serialMock.sendAndReceive.mockResolvedValue({ type: FrameType.SESSION_ACK, payload: new Uint8Array([0x01]) })
    await expect(mgmtClientUri(0)).rejects.toThrow(/managed over USB from another browser or bridge.* at the top of this page/)
    expect(device.usbPairingRefused).toBe(true)
  })

  it('still prefers a cached link when there is one', async () => {
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = false
    device.slotUris = { 0: 'bunker://cached' }
    serialMock.sendAndReceive.mockResolvedValue({ type: FrameType.SESSION_ACK, payload: new Uint8Array([0x01]) })
    expect(await mgmtClientUri(0)).toBe('bunker://cached')
  })
})

describe('moving USB management with the operator key', () => {
  const OURS = 'cd'.repeat(32)
  const OP_SK = '11'.repeat(32)
  const OP_PUB = Array.from(schnorr.getPublicKey(new Uint8Array(32).fill(0x11)), b => b.toString(16).padStart(2, '0')).join('')
  const CHALLENGE = new Uint8Array(32).fill(4)
  const sessionAck = (code: number) => ({ type: FrameType.SESSION_ACK, payload: new Uint8Array([code]) })
  const nack = (why: string) => ({ type: FrameType.NACK, payload: new TextEncoder().encode(why) })
  let sent: { type: number; payload: Uint8Array }[] = []

  function challengeReply(required: boolean, operator: string | null = OP_PUB) {
    const p = new Uint8Array(65)
    p[0] = (required ? 1 : 0) | (operator ? 2 : 0)
    p.set(CHALLENGE, 1)
    if (operator) p.set(operator.match(/../g)!.map(h => parseInt(h, 16)), 33)
    return { type: FrameType.USB_MOVE_CHALLENGE_RESP, payload: p }
  }

  function signer(replies: Partial<Record<number, () => unknown>>) {
    localStorage.setItem('heartwood.bridgeSecret', OURS)
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = false
    device.usbPairingRefused = true
    device.masters = []
    sent = []
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array) => {
      const f = parseFrame(frame)!
      sent.push({ type: f.type, payload: f.payload })
      const reply = replies[f.type]
      if (!reply) throw new Error('unexpected frame 0x' + f.type.toString(16))
      return reply()
    })
  }

  it('takes the operator path when the owner requires it, and the signature verifies', async () => {
    importOperator(OP_SK)
    signer({
      [FrameType.USB_MOVE_CHALLENGE]: () => challengeReply(true),
      [FrameType.USB_MOVE]: () => ACK,
      [FrameType.SESSION_AUTH]: () => sessionAck(0x00),
    })
    await replaceUsbPairing()
    const move = sent.find(m => m.type === FrameType.USB_MOVE)!
    expect(sent.some(m => m.type === FrameType.SET_BRIDGE_SECRET)).toBe(false)
    const secret = move.payload.slice(0, 32)
    expect(Array.from(secret, b => b.toString(16).padStart(2, '0')).join('')).toBe(OURS)
    expect(schnorr.verify(move.payload.slice(32), usbMoveDigest(CHALLENGE, secret), schnorr.getPublicKey(new Uint8Array(32).fill(0x11)))).toBe(true)
    expect(device.bridgeAuthed).toBe(true)
    expect(device.usbMove).toEqual({ supported: true, required: true, operatorPubHex: OP_PUB })
  })

  it('falls over to the operator path when the button path is refused for it', async () => {
    importOperator(OP_SK)
    let asked = 0
    signer({
      [FrameType.USB_MOVE_CHALLENGE]: () => challengeReply(asked++ > 0),
      [FrameType.SET_BRIDGE_SECRET]: () => nack('operator approval required'),
      [FrameType.USB_MOVE]: () => ACK,
      [FrameType.SESSION_AUTH]: () => sessionAck(0x00),
    })
    await replaceUsbPairing()
    expect(sent.map(m => m.type)).toEqual([
      FrameType.USB_MOVE_CHALLENGE, FrameType.SET_BRIDGE_SECRET, FrameType.USB_MOVE_CHALLENGE, FrameType.USB_MOVE, FrameType.SESSION_AUTH,
    ])
  })

  it('says to restore the operator phrase when this browser lacks it', async () => {
    importOperator('22'.repeat(32))
    signer({ [FrameType.USB_MOVE_CHALLENGE]: () => challengeReply(true) })
    await expect(replaceUsbPairing()).rejects.toThrow(USB_MOVE_WRONG_OPERATOR)
    expect(sent.map(m => m.type)).toEqual([FrameType.USB_MOVE_CHALLENGE, FrameType.USB_MOVE_CHALLENGE])
  })

  it('turns the setting on with a signature over the right direction', async () => {
    importOperator(OP_SK)
    let on = false
    signer({
      [FrameType.USB_MOVE_CHALLENGE]: () => challengeReply(on),
      [FrameType.USB_MOVE_SETTING]: () => { on = true; return ACK },
    })
    await setUsbMoveRequiresOperator(true)
    const set = sent.find(m => m.type === FrameType.USB_MOVE_SETTING)!
    expect(set.payload[0]).toBe(1)
    expect(schnorr.verify(set.payload.slice(1), usbMoveSettingDigest(CHALLENGE, true), schnorr.getPublicKey(new Uint8Array(32).fill(0x11)))).toBe(true)
    expect(device.usbMove?.required).toBe(true)
  })

  it('reports a button not held on the setting card', async () => {
    importOperator(OP_SK)
    signer({
      [FrameType.USB_MOVE_CHALLENGE]: () => challengeReply(false),
      [FrameType.USB_MOVE_SETTING]: () => nack('denied'),
    })
    await expect(setUsbMoveRequiresOperator(true)).rejects.toThrow(USB_HANDOVER_NOT_HELD)
  })

  it('says older firmware lacks the setting', async () => {
    signer({ [FrameType.USB_MOVE_CHALLENGE]: () => ({ type: FrameType.NACK, payload: new Uint8Array() }) })
    await expect(setUsbMoveRequiresOperator(true)).rejects.toThrow(/Update it over USB/)
    expect(device.usbMove).toEqual({ supported: false, required: false, operatorPubHex: null })
  })
})

describe('an error on WiFi', () => {
  const LOST = 'failed to publish to any relay'
  const { pubHex } = freshMaster()
  const connect = () => connectRelay(pubHex, ['wss://r.example'])
  const shown = () => [device.error, device.statusError]
  let answering: boolean

  beforeEach(() => {
    answering = true
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') {
        if (!answering) throw new Error(LOST)
        return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      }
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') return { clients: [] }
      return { ok: true }
    })
  })
  afterEach(() => disconnect())

  it.each([
    ['none', null],
    ['one the signer refused', 'the signer refused'],
    // A network drop fails a change and a status read in the same words.
    ['one that failed the same way', LOST],
  ])('a status read neither hides nor clears that of a change: %s', async (_what, change) => {
    await connect()
    device.error = change
    await refreshSlots()
    expect(shown()).toEqual([change, null])
    answering = false
    await refreshSlots()
    expect(shown()).toEqual([change, LOST])
    answering = true
    await refreshSlots()
    expect(shown()).toEqual([change, null])
  })

  it('goes with the connection', async () => {
    await connect()
    device.error = 'the signer refused'
    answering = false
    await refreshSlots()
    await disconnect()
    expect(shown()).toEqual([null, null])
  })

  it.each([
    ['app', refreshSlots, serialMock.sendAndReceive],
    ['identity', refreshMasters, serialMock.write],
  ])('is not a late one from reading the %s list over the cable', async (_what, read, cable) => {
    device.mode = 'serial'; device.connected = true
    let moved = () => {}
    const move = new Promise<void>((resolve) => { moved = resolve })
    cable.mockImplementation(async () => { await move; throw new Error('timed out') })
    try {
      const late = read()
      await connect()
      moved()
      await late
      expect(shown()).toEqual([null, null])
    } finally {
      cable.mockReset()
    }
  })

  it('is not one from the cable or bridge it moved off', async () => {
    const report = (listeners: ((event: unknown) => void)[]) => {
      device.error = null
      for (const listener of listeners) listener({ kind: 'error', message: 'The device has been lost.' })
      return device.error
    }
    await connect()
    expect([report(serialMock.listeners), report(httpListeners)]).toEqual([null, null])
    await disconnect()
    // A connection that never opened has no mode yet, and must say why.
    expect([report(serialMock.listeners), report(httpListeners)]).toEqual(Array(2).fill('The device has been lost.'))
    device.mode = 'serial'
    expect(report(serialMock.listeners)).toBe('The device has been lost.')
    device.mode = 'http'
    expect(report(httpListeners)).toBe('The device has been lost.')
    device.mode = 'none'
  })
})

describe('an error over a bridge', () => {
  const shown = () => [device.error, device.statusError]
  const tell = (event: object) => { for (const listener of httpListeners) listener(event) }
  /** A list arrives, or fails to: an identity's apps, or the identities. */
  const list = (masterSlot?: number, entries: unknown[] = masterSlot === undefined ? [freshMaster().master] : []) => tell({
    kind: 'frame', masterSlot,
    frame: { type: masterSlot === undefined ? FrameType.PROVISION_LIST_RESPONSE : 0x43, payload: new TextEncoder().encode(JSON.stringify(entries)) },
  })
  const fail = (message: string, masterSlot?: number) => tell({ kind: 'read-failed', message, masterSlot })
  const connect = (software = false) => tell({ kind: 'connected', port: 'HTTP http://bridge', software })

  beforeEach(() => { device.selectedSlot = 0; connect(); list() })
  afterEach(() => { tell({ kind: 'disconnected' }); device.error = device.statusError = null })

  it.each([
    ['none', null],
    ['one the signer refused', 'the signer refused'],
    ['one that failed the same way', 'no answer'],
  ])('a status read neither hides nor clears that of a change: %s', (_what, change) => {
    device.error = change
    list(0)
    expect(shown()).toEqual([change, null])
    fail('no answer', 0)
    expect(shown()).toEqual([change, 'no answer'])
    list(0)
    expect(shown()).toEqual([change, null])
  })

  it('stays until the list it is about can be read', () => {
    fail('no apps', 0)
    list()
    expect(device.statusError).toBe('no apps')
    fail('no identities')
    list(0)
    expect(device.statusError).toBe('no identities')
    list()
    expect(device.statusError).toBeNull()
  })

  it('knows a software signer until that connection ends', () => {
    expect(device.softwareSigner).toBe(false)
    connect(true)
    expect(device.softwareSigner).toBe(true)
    connect()
    expect(device.softwareSigner).toBe(false)
    connect(true)
    tell({ kind: 'disconnected' })
    expect(device.softwareSigner).toBe(false)
  })

  it('tells an identity list that was never read from an empty one', () => {
    const read = () => device.identitiesRead
    connect()
    expect(read()).toBe(false)
    list(0)
    fail('no identities')
    expect(read()).toBe(false)
    list(undefined, [])
    fail('no apps', 0)
    expect(read()).toBe(true)
    connect()
    expect(read()).toBe(false)
  })

  it('forgets which signer the bridge named, as soon as it may be another', () => {
    const names = (signer?: object) => tell({
      kind: 'frame', signer, frame: { type: FrameType.PROVISION_LIST_RESPONSE, payload: new TextEncoder().encode('[]') },
    })
    const V4 = { board: 'heltec-v4', version: '0.18.0' }
    names(V4)
    expect(device.bridgeSigner).toEqual(V4)
    list(0) // which says nothing of it
    fail('no identities')
    expect(device.bridgeSigner).toEqual(V4)
    names()
    expect(device.bridgeSigner).toBeNull()
    for (const next of [connect, () => tell({ kind: 'disconnected' })]) {
      connect()
      names(V4)
      next()
      expect(device.bridgeSigner).toBeNull()
    }
  })

  it('is not about the apps of a signer with no identity', () => {
    fail('master 0 not found', 0)
    expect(device.statusError).toBe('master 0 not found')
    list(undefined, [])
    expect(device.statusError).toBeNull()
    fail('master 0 not found', 0)
    expect(device.statusError).toBeNull()
  })

  it('is not that a locked signer keeps its apps to itself', async () => {
    const locked = { ...freshMaster().master, locked: true }
    vi.mocked(httpTransport.fetchSlots).mockReset()
    // Asked for before it was known to be locked, and refused before or after.
    fail('ESP32 sent NACK', 0)
    list(undefined, [locked])
    expect(device.statusError).toBeNull()
    fail('ESP32 sent NACK', 0)
    expect(device.statusError).toBeNull()
    await refreshSlots()
    expect(httpTransport.fetchSlots).not.toHaveBeenCalled()
    list(undefined, [{ ...locked, locked: false }])
    expect(device.statusError).toBeNull()
    await refreshSlots()
    expect(httpTransport.fetchSlots).toHaveBeenCalledWith(0)
  })

  it('goes with the identity whose apps it is about', () => {
    fail('no apps', 0)
    forgetSlotsUnless(1)
    device.selectedSlot = 1
    expect(device.statusError).toBeNull()
    fail('no apps', 0)
    expect(device.statusError).toBeNull()
  })

  it('says on the connect screen why the session ended, until the next one', () => {
    device.error = 'the signer refused'
    fail('no apps', 0)
    fail('the bridge stopped')
    tell({ kind: 'disconnected' })
    expect(shown()).toEqual(['the signer refused', 'the bridge stopped'])
    connect()
    expect(shown()).toEqual([null, null])
    list() // nor does the next one inherit the app list's trouble
    expect(device.statusError).toBeNull()
  })

  it('goes when the owner disconnects', async () => {
    device.error = 'the signer refused'
    fail('no answer', 0)
    await disconnect()
    expect(shown()).toEqual([null, null])
  })

  it('is not one from a bridge the session has moved off', () => {
    device.mode = 'relay'
    fail('no answer', 0)
    fail('no answer')
    expect(device.statusError).toBeNull()
    device.mode = 'http'
  })
})

describe('a change the signer makes but cannot save', () => {
  const FP = 'cc'.repeat(32), OTHER_FP = 'dd'.repeat(32), CLIENT = 'aa'.repeat(32)
  // `RevocationSave::describe` in heartwood-esp32 firmware/src/policy.rs.
  const heldUntilRestart = (what: string) =>
    `storage_unavailable: ${what} holds until the next restart only; it could not be saved; repeat the request to try the save again`
  const bytes = (text: string) => new TextEncoder().encode(text)
  const nack = (text: string) => ({ type: FrameType.NACK, payload: bytes(text) })
  const app = (slot_index: number, label: string, secret_fingerprint = FP): ConnectSlot => ({
    slot_index, label, secret: '', current_pubkey: CLIENT, allowed_methods: ['sign_event'], allowed_kinds: [],
    auto_approve: true, signing_approved: true, secret_fingerprint,
    client_approvals: [{ client_pubkey: CLIENT, approved_identities: [], legacy_identity_tags: [] }],
  })

  /** A signer that holds `apps`, drops one when told to, and answers changes
   *  with `replies` in turn, then cleanly. */
  function usbSigner(apps: ConnectSlot[], ...replies: { type: number; payload: Uint8Array }[]) {
    const revoked: number[] = []
    serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array) => {
      const { type, payload } = parseFrame(frame)!
      if (type === FrameType.CONNSLOT_LIST) return { type: FrameType.CONNSLOT_LIST_RESP, payload: bytes(JSON.stringify(apps)) }
      if (type === FrameType.CONNSLOT_CREATE) {
        apps.push(app(5, 'new app'))
        return { type: FrameType.CONNSLOT_CREATE_RESP, payload: bytes('{"slot_index":5,"secret":"s"}') }
      }
      if (type === FrameType.CONNSLOT_URI) return { type: FrameType.CONNSLOT_URI_RESP, payload: bytes('bunker://x') }
      if (type === FrameType.CONNSLOT_REVOKE) {
        revoked.push(payload[1]!)
        const at = apps.findIndex((slot) => slot.slot_index === payload[1])
        if (at >= 0) apps.splice(at, 1)
        return replies.shift() ?? { type: FrameType.CONNSLOT_REVOKE_RESP, payload: bytes('ok') }
      }
      if (type === FrameType.CONNSLOT_UPDATE) return replies.shift() ?? { type: FrameType.CONNSLOT_UPDATE_RESP, payload: bytes('ok') }
      return nack('')
    })
    device.mode = 'serial'; device.connected = true; device.bridgeAuthed = true; device.selectedSlot = 0
    device.masters = [freshMaster().master]
    device.slots = [...apps]
    return revoked
  }

  beforeEach(() => { device.storageNotice = null; device.error = null })
  afterEach(() => { device.storageNotice = null })

  it('USB: takes the app off the list and says a restart may bring it back', async () => {
    usbSigner([app(2, 'gossip')], nack(heldUntilRestart('pairing revocation')))
    expect(await mgmtRevokeClient(2, FP)).toBe(false)
    expect(device.slots).toEqual([])
    expect(device.storageNotice?.message).toMatch(/^gossip is disconnected for now, .* a restart may undo it/)
    expect(canRepeatDisconnect()).toBe(true)
  })

  it('USB: gives the reason for a refusal, and leaves the app listed', async () => {
    const apps = [app(2, 'gossip')]
    usbSigner(apps)
    serialMock.sendAndReceive.mockResolvedValueOnce(nack('connection-slot management requires an authenticated bridge session'))
    await expect(mgmtRevokeClient(2, FP)).rejects.toThrow(/did not disconnect the app: .*authenticated bridge session/)
    expect(device.slots).toHaveLength(1)
    expect(device.storageNotice).toBeNull()
  })

  it('repeats a disconnect that is no longer listed, and keeps its name if that fails too', async () => {
    const held = nack(heldUntilRestart('pairing revocation'))
    const revoked = usbSigner([app(2, 'gossip')], held, held)
    await mgmtRevokeClient(2, FP)
    await repeatDisconnect()
    expect(device.storageNotice?.message).toMatch(/^gossip is disconnected for now/)
    await repeatDisconnect()
    expect(revoked).toEqual([2, 2, 2])
    expect(device.storageNotice).toBeNull()
  })

  it('never repeats it against a different app that now has the slot', async () => {
    const apps = [app(2, 'gossip')]
    const revoked = usbSigner(apps, nack(heldUntilRestart('pairing revocation')))
    await mgmtRevokeClient(2, FP)
    apps.push(app(2, 'coracle', OTHER_FP))
    await repeatDisconnect()
    expect(revoked).toEqual([2])
    expect(device.slots.map((slot) => slot.label)).toEqual(['coracle'])
    // Saving that app wrote the whole list, without the first one.
    expect(device.storageNotice).toBeNull()
  })

  it('sends nothing when it cannot tell which app has the slot', async () => {
    const apps = [app(2, 'gossip')]
    const revoked = usbSigner(apps, nack(heldUntilRestart('pairing revocation')))
    await mgmtRevokeClient(2, FP)
    apps.push({ ...app(2, 'gossip'), secret_fingerprint: undefined })
    await expect(repeatDisconnect()).rejects.toThrow(/cannot tell which app/)
    expect(revoked).toEqual([2])
    expect(device.storageNotice?.message).toMatch(/^gossip is disconnected for now/)
  })

  it('does not call it saved when the signer finds nothing to save', async () => {
    usbSigner([app(2, 'gossip')],
      nack(heldUntilRestart('pairing revocation')), { type: FrameType.CONNSLOT_REVOKE_RESP, payload: bytes('not found') })
    await mgmtRevokeClient(2, FP)
    await repeatDisconnect()
    // The firmware says the same of a list it cannot read until a restart.
    expect(device.storageNotice?.message).toMatch(/^gossip is disconnected, .*nothing more to save.* after the next restart/)
    expect(canRepeatDisconnect()).toBe(false)
  })

  it('offers no repeat while another identity is on screen', async () => {
    usbSigner([app(2, 'gossip')], nack(heldUntilRestart('pairing revocation')))
    await mgmtRevokeClient(2, FP)
    device.masters = [freshMaster().master]
    expect(canRepeatDisconnect()).toBe(false)
    expect(device.storageNotice).not.toBeNull()
  })

  it('a later change that saves settles the earlier one', async () => {
    usbSigner([app(2, 'gossip'), app(3, 'coracle', OTHER_FP)], nack(heldUntilRestart('pairing revocation')))
    await mgmtRevokeClient(2, FP)
    expect(await mgmtRevokeClient(3, OTHER_FP)).toBe(true)
    expect(device.storageNotice).toBeNull()
  })

  it('"not found" settles nothing: the signer wrote nothing', async () => {
    usbSigner([app(2, 'gossip'), app(3, 'coracle', OTHER_FP)],
      nack(heldUntilRestart('pairing revocation')), { type: FrameType.CONNSLOT_REVOKE_RESP, payload: bytes('not found') })
    await mgmtRevokeClient(2, FP)
    await mgmtRevokeClient(3, OTHER_FP)
    expect(device.storageNotice?.message).toMatch(/^gossip/)
    serialMock.sendAndReceive.mockResolvedValueOnce({ type: FrameType.CONNSLOT_UPDATE_RESP, payload: bytes('not found') })
    await mgmtUpdateClient(3, { auto_approve: false }, OTHER_FP)
    expect(device.storageNotice?.message).toMatch(/^gossip/)
  })

  it('USB: never calls narrower permissions that took hold a refusal', async () => {
    usbSigner([app(2, 'gossip')], nack(heldUntilRestart('permission change')))
    expect(await mgmtUpdateClient(2, { auto_approve: false }, FP)).toBe(false)
    expect(device.storageNotice?.message).toMatch(/^gossip has its new permissions for now, /)
    expect(canRepeatDisconnect()).toBe(false)
  })

  it('USB: does not keep a new app whose permissions a restart would widen', async () => {
    const revoked = usbSigner([], nack(heldUntilRestart('permission change')))
    await expect(mgmtCreateClient('new app', fullClientPolicy(false))).rejects.toThrow(/could not save/)
    expect(revoked).toEqual([5])
    expect(device.storageNotice).toBeNull()
  })

  it('USB: reports withdrawn consent as withdrawn', async () => {
    usbSigner([app(2, 'gossip')], nack(heldUntilRestart('consent withdrawal')))
    await mgmtWithdrawConsent(app(2, 'gossip'), CLIENT)
    expect(device.storageNotice?.message).toMatch(/^The consent is withdrawn for now, /)
  })

  it('WiFi: the warning outlives a refresh', async () => {
    const { pubHex } = freshMaster()
    let clients = [{ slot_index: 2, label: 'gossip', allowed_methods: [], allowed_kinds: [], secret_fingerprint: FP }]
    resolveMock.mockResolvedValue(new Map())
    relayRequestMock.mockImplementation(async (method: unknown) => {
      if (method === 'get_status') return { master_count: 1, master_npub_hex: pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
      if (method === 'get_network_config') return remoteNetworkResponse()
      if (method === 'list_clients') return { clients }
      if (method === 'revoke_client') { clients = []; throw new Error(heldUntilRestart('client revocation')) }
      return { ok: true }
    })
    await connectRelay(pubHex, ['wss://r.example'])
    try {
      expect(await mgmtRevokeClient(2, FP)).toBe(false)
      expect(device.slots).toEqual([])
      expect(device.error).toBeNull()
      expect(device.storageNotice?.message).toMatch(/^gossip is disconnected for now/)
      relayRequestMock.mockRejectedValueOnce(new Error('no such slot: 2'))
      await repeatDisconnect()
      expect(device.storageNotice?.message).toMatch(/nothing more to save/)
      expect(canRepeatDisconnect()).toBe(false)
    } finally {
      await disconnect()
    }
  })

  it('bridge: tells a refusal from a disconnect the signer could not save', async () => {
    device.mode = 'http'; device.connected = true; device.selectedSlot = 0
    device.masters = [freshMaster().master]
    const revoke = (type: typeof FrameType.ACK | typeof FrameType.NACK, reason: string, left: ConnectSlot[]) => {
      device.slots = [app(2, 'gossip')]
      vi.mocked(httpTransport.revokeSlot).mockResolvedValue({ type, payload: bytes(reason) })
      vi.mocked(httpTransport.fetchSlots).mockImplementation(async () => { device.slots = left })
      return mgmtRevokeClient(2, FP)
    }
    await expect(revoke(FrameType.NACK, '', [app(2, 'gossip')])).rejects.toThrow('The signer did not disconnect the app.')
    expect(device.storageNotice).toBeNull()
    expect(await revoke(FrameType.NACK, heldUntilRestart('pairing revocation'), [])).toBe(false)
    expect(device.storageNotice?.message).toMatch(/^gossip is disconnected for now/)
    // An older bridge drops the signer's reason.
    expect(await revoke(FrameType.NACK, '', [])).toBe(false)
    expect(device.storageNotice?.message).toMatch(/^gossip is disconnected, but the bridge did not say/)
    expect(await revoke(FrameType.ACK, '', [])).toBe(true)
    expect(device.storageNotice).toBeNull()
    expect(httpTransport.revokeSlot).toHaveBeenLastCalledWith(0, 2, CLIENT)
  })

  it('bridge: does not read another identity’s list, or a new connection’s, as a disconnect', async () => {
    const refuseAfter = (moved: () => void) => {
      device.mode = 'http'; device.connected = true; device.selectedSlot = 0
      device.masters = [freshMaster().master]
      device.slots = [app(2, 'gossip')]
      vi.mocked(httpTransport.revokeSlot).mockImplementationOnce(async () => { moved(); return nack('') })
      vi.mocked(httpTransport.fetchSlots).mockImplementation(async () => { device.slots = [] })
      return mgmtRevokeClient(2, FP)
    }
    await expect(refuseAfter(() => { device.selectedSlot = 1 })).rejects.toThrow('The signer did not disconnect the app.')
    await expect(refuseAfter(() => { device.connectionGeneration++ })).rejects.toThrow(/connection changed/)
    expect(device.storageNotice).toBeNull()
  })

  it('bridge: a disconnect whose answer never came shows what the signer holds now', async () => {
    device.mode = 'http'; device.connected = true; device.selectedSlot = 0
    device.masters = [freshMaster().master]
    device.slots = [app(2, 'gossip')]
    vi.mocked(httpTransport.revokeSlot).mockRejectedValueOnce(new Error('no answer'))
    vi.mocked(httpTransport.fetchSlots).mockImplementation(async () => { device.slots = [] })
    await expect(mgmtRevokeClient(2, FP)).rejects.toThrow('no answer')
    expect(device.slots).toEqual([])
    expect(device.storageNotice).toBeNull()
  })

  describe('disconnecting every app', () => {
    // Two identities with apps in the same slots. Work is on screen.
    const [work, home] = [freshMaster(), freshMaster()]
    const masters = [{ ...work.master, label: 'Work' }, { ...home.master, slot: 1, label: 'Home' }]
    const appsOf = (label: string, key: string) => [1, 2, 3].map((slot) => ({
      ...app(slot, `${label} ${slot}`, `${slot}${key}`.repeat(32)), current_pubkey: `${key}${slot}`.repeat(32),
    }))
    const [mine, theirs] = [appsOf('mine', 'a'), appsOf('theirs', 'b')]
    /** What identified the identity and the app in each disconnect sent. */
    let sent: unknown[][]
    /** Answers to give before the signer says yes to the rest. */
    let answers: { type: number; payload: Uint8Array }[]
    /** What the owner does while the signer handles the first one. */
    let meanwhile: () => void
    const chooseHome = () => { forgetSlotsUnless(1); device.selectedSlot = 1; device.slots = [...theirs] }

    type Mode = 'serial' | 'http' | 'relay'
    const inFull: Record<Mode, unknown[][]> = {
      serial: [[0, 3], [0, 2], [0, 1]],
      http: [2, 1, 0].map((i) => [0, mine[i]!.slot_index, mine[i]!.current_pubkey]),
      relay: [2, 1, 0].map((i) => [undefined, mine[i]!.slot_index, mine[i]!.secret_fingerprint]),
    }

    async function connect(mode: Mode) {
      sent = []; answers = []; meanwhile = () => {}
      const take = (...request: unknown[]) => { if (sent.push(request) === 1) meanwhile() }
      serialMock.sendAndReceive.mockImplementation(async (frame: Uint8Array) => {
        const { type, payload } = parseFrame(frame)!
        if (type === FrameType.CONNSLOT_LIST) return { type: FrameType.CONNSLOT_LIST_RESP, payload: bytes(JSON.stringify(payload[0] ? theirs : mine)) }
        if (type !== FrameType.CONNSLOT_REVOKE) return nack('')
        take(payload[0], payload[1])
        return answers.shift() ?? { type: FrameType.CONNSLOT_REVOKE_RESP, payload: bytes('ok') }
      })
      vi.mocked(httpTransport.clearClients).mockReset().mockResolvedValue(nack(''))
      vi.mocked(httpTransport.revokeSlot).mockReset().mockImplementation(async (...request) => { take(...request); return ACK })
      vi.mocked(httpTransport.fetchSlots).mockReset().mockImplementation(async (master) => { device.slots = master ? theirs : mine })
      if (mode === 'relay') {
        resolveMock.mockResolvedValue(new Map())
        relayRequestMock.mockImplementation(async (method: unknown, params: Record<string, unknown>, _timeout: unknown, target: unknown) => {
          if (method === 'get_status') return { master_count: 2, master_npub_hex: work.pubHex, mode: 'wifi-standalone', relay: 'wss://r' }
          if (method === 'get_network_config') return remoteNetworkResponse()
          if (method === 'list_identities') return { identities: [work, home].map(({ pubHex }, slot) => ({ kind: 'master', slot, label: masters[slot]!.label, npub_hex: pubHex, addressed: slot === 0 })) }
          if (method === 'list_clients') return { clients: target === home.pubHex ? theirs : mine }
          if (method === 'revoke_client') {
            take(target, params.slot_index, params.expected_secret_fingerprint)
            const answer = answers.shift()
            if (answer?.type === FrameType.NACK) throw new Error(new TextDecoder().decode(answer.payload))
          }
          return { ok: true }
        })
        await connectRelay(work.pubHex, ['wss://r.example'])
      } else {
        device.mode = mode; device.connected = true; device.bridgeAuthed = true
        device.masters = masters
      }
      device.selectedSlot = 0
      device.slots = [...mine]
    }
    beforeEach(() => { device.revokeAllStopped = null })
    afterEach(async () => { if (device.mode === 'relay') await disconnect() })

    it.each(['serial', 'http', 'relay'] as const)('%s: finishes on its own identity when another is chosen meanwhile', async (mode) => {
      await connect(mode)
      const running: boolean[] = []
      meanwhile = () => { running.push(isRevokingAll()); chooseHome(); running.push(isRevokingAll()) }
      expect(await mgmtRevokeAll()).toBe('Disconnected 3 apps.')
      expect(sent).toEqual(inFull[mode])
      expect(device.selectedSlot).toBe(1)
      // Shown for the identity it is about, and only until it is done.
      device.selectedSlot = 0
      expect([...running, isRevokingAll()]).toEqual([true, false, false])
    })

    it('WiFi: keeps naming an identity other than the one the session is addressed to', async () => {
      await connect('relay')
      chooseHome()
      meanwhile = () => { forgetSlotsUnless(0); device.selectedSlot = 0; device.slots = [...mine] }
      expect(await mgmtRevokeAll()).toBe('Disconnected 3 apps.')
      expect(sent).toEqual([2, 1, 0].map((i) => [home.pubHex, theirs[i]!.slot_index, theirs[i]!.secret_fingerprint]))
    })

    it('Pi: clears them all at once, or its own one by one if that is refused', async () => {
      await connect('http')
      vi.mocked(httpTransport.clearClients).mockResolvedValueOnce(ACK)
      expect(await mgmtRevokeAll()).toBe('Disconnected 3 apps.')
      expect(sent).toEqual([])
      vi.mocked(httpTransport.clearClients).mockImplementationOnce(async () => { chooseHome(); return nack('') })
      expect(await mgmtRevokeAll()).toBe('Disconnected 3 apps.')
      expect(sent).toEqual(inFull.http)
    })

    it.each([
      ['the connection', () => { device.connectionGeneration++ }],
      ['the identity in its slot', () => { device.masters = [{ ...masters[1]!, slot: 0 }] }],
    ])('sends nothing more once %s has changed, and says so', async (_what, change) => {
      await connect('http')
      vi.mocked(httpTransport.fetchSlots).mockImplementationOnce(async () => change())
      const result = await mgmtRevokeAll()
      expect(sent).toHaveLength(1)
      expect(result).toMatch(/^Disconnected 1 of 3 apps from Work, then stopped: .* changed\. Check the app list/)
      expect(device.revokeAllStopped).toEqual({ npub: masters[0]!.npub, message: result })
    })

    it('WiFi: what is left undone outlives a refresh, until it is tried again', async () => {
      await connect('relay')
      answers = [ACK, nack('no answer from the signer')]
      const result = await mgmtRevokeAll()
      expect(result).toBe('Disconnected 1 of 3 apps from Work, then stopped: no answer from the signer')
      await refreshSlots()
      expect(device.revokeAllStopped?.message).toBe(result)
      expect(await mgmtRevokeAll()).toBe('Disconnected 3 apps.')
      expect(device.revokeAllStopped).toBeNull()
    })

    it('warns about the right app when the signer cannot save one', async () => {
      await connect('serial')
      meanwhile = chooseHome
      answers = [{ type: FrameType.CONNSLOT_REVOKE_RESP, payload: bytes('ok') }, nack(heldUntilRestart('pairing revocation'))]
      const result = await mgmtRevokeAll()
      expect(result).toBe('Disconnected 2 of 3 apps from Work, then stopped: The signer could not save everything.')
      expect(device.revokeAllStopped?.message).toBe(result)
      expect(device.storageNotice).toMatchObject({
        npub: masters[0]!.npub, message: expect.stringMatching(/^mine 2 is disconnected for now/),
        repeat: { slotIndex: 2, fingerprint: mine[1]!.secret_fingerprint },
      })
    })

    it('does not say apps are left when only the last could not be saved', async () => {
      await connect('serial')
      const ok = { type: FrameType.CONNSLOT_REVOKE_RESP, payload: bytes('ok') }
      answers = [ok, ok, nack(heldUntilRestart('pairing revocation'))]
      expect(await mgmtRevokeAll()).toBe('Disconnected 3 apps, but the signer could not save everything.')
      expect(device.revokeAllStopped).toBeNull()
      expect(device.storageNotice?.message).toMatch(/^mine 1 is disconnected for now/)
    })
  })

  describe('permission changes over a bridge', () => {
    const update = vi.mocked(httpTransport.updateSlot)
    const reply = (type: typeof FrameType.ACK | typeof FrameType.NACK, reason = '') => ({ type, payload: bytes(reason) })
    const limited = { ...app(2, 'gossip'), allowed_kinds: [1] }
    /** What the signer lists once it has been asked. */
    let held: ConnectSlot[]

    beforeEach(() => {
      device.mode = 'http'; device.connected = true; device.selectedSlot = 0
      device.masters = [freshMaster().master]
      device.slots = [app(2, 'gossip')]
      held = [app(2, 'gossip')]
      update.mockReset()
      vi.mocked(httpTransport.fetchSlots).mockImplementation(async () => { device.slots = held })
    })

    it('asks for the button, and shows the change once it is made', async () => {
      let prompt: string | null = null
      update.mockImplementation(async () => { prompt = device.awaitingButton; held = [limited]; return reply(FrameType.ACK) })
      expect(await mgmtUpdateClient(2, { allowed_kinds: [1] }, FP)).toBe(true)
      expect(update).toHaveBeenCalledWith(0, 2, { allowed_kinds: [1] }, CLIENT)
      expect(prompt).toMatch(/“Update gossip\?”.*hold its button/)
      expect(device.awaitingButton).toBeNull()
      expect(device.slots[0]?.allowed_kinds).toEqual([1])
    })

    it('asks for no button on a software signer, which has none', async () => {
      const prompts: (string | null)[] = []
      update.mockImplementation(async () => { prompts.push(device.awaitingButton); held = [limited]; return reply(FrameType.ACK) })
      device.softwareSigner = true
      try { expect(await mgmtUpdateClient(2, { allowed_kinds: [1] }, FP)).toBe(true) } finally { device.softwareSigner = false }
      expect(prompts).toEqual([null])
      expect(device.slots[0]?.allowed_kinds).toEqual([1])
    })

    it('reports a refusal, with the reason when there is one', async () => {
      update.mockResolvedValueOnce(reply(FrameType.NACK))
      await expect(mgmtUpdateClient(2, { allowed_kinds: [1] }, FP)).rejects.toThrow(/^Not approved on the signer, so nothing was changed/)
      update.mockResolvedValueOnce(reply(FrameType.NACK, 'storage_unavailable: permissions were not saved'))
      await expect(mgmtUpdateClient(2, { allowed_kinds: [1] }, FP)).rejects.toThrow('The signer refused the change: permissions were not saved.')
      expect(device.storageNotice).toBeNull()
    })

    it('never calls a change that took hold a refusal, and a clean save settles it', async () => {
      held = [limited]
      update.mockResolvedValueOnce(reply(FrameType.NACK, heldUntilRestart('permission change')))
      expect(await mgmtUpdateClient(2, { allowed_kinds: [1] }, FP)).toBe(false)
      expect(device.storageNotice?.message).toMatch(/^gossip has its new permissions for now, .* a restart may undo it/)
      update.mockResolvedValueOnce(reply(FrameType.ACK))
      expect(await mgmtUpdateClient(2, { auto_approve: false }, FP)).toBe(true)
      expect(device.storageNotice).toBeNull()
    })

    it('trusts the app list over an older bridge that drops the reason', async () => {
      update.mockImplementation(async () => { held = [limited]; return reply(FrameType.NACK) })
      expect(await mgmtUpdateClient(2, { allowed_kinds: [1] }, FP)).toBe(false)
      expect(device.storageNotice?.message).toMatch(/^gossip has its new permissions, but the bridge did not say whether the signer saved that/)
    })

    it('does not read another identity’s list as the answer', async () => {
      update.mockImplementation(async () => { device.selectedSlot = 1; held = [limited]; return reply(FrameType.NACK) })
      await expect(mgmtUpdateClient(2, { allowed_kinds: [1] }, FP)).rejects.toThrow(/^Not approved on the signer/)
      expect(device.storageNotice).toBeNull()
    })

    it('shows what the signer holds when its answer never came', async () => {
      update.mockImplementation(async () => { held = [limited]; throw new Error('no answer') })
      await expect(mgmtUpdateClient(2, { allowed_kinds: [1] }, FP)).rejects.toThrow('no answer')
      expect(device.slots[0]?.allowed_kinds).toEqual([1])
      expect(device.awaitingButton).toBeNull()
    })

    it('calls an unsaved rename a name', async () => {
      update.mockResolvedValueOnce(reply(FrameType.NACK, heldUntilRestart('permission change')))
      await mgmtUpdateClient(2, { label: 'Gossip' }, FP)
      expect(device.storageNotice?.message).toMatch(/^gossip has its new name for now/)
    })
  })

  describe('connecting an app over a bridge', () => {
    const bridge = vi.mocked(httpTransport)
    const reply = (type: typeof FrameType.ACK | typeof FrameType.NACK, reason = '') => ({ type, payload: bytes(reason) })
    const policy = { allowed_methods: ['get_public_key', 'sign_event'], allowed_kinds: [1], auto_approve: true }
    const link = `bunker://${'a'.repeat(64)}?relay=wss://r&secret=s3`
    /** What the bridge was asked for, in order, and what the owner was told to do. */
    let asked: unknown[][]
    let prompts: (string | null)[]
    const answers = <T>(name: string, answer: () => T | Promise<T>) => async (...args: unknown[]): Promise<T> => {
      asked.push([name, ...args.filter((arg) => arg != null)])
      prompts.push(device.awaitingButton)
      return answer()
    }

    beforeEach(() => {
      device.mode = 'http'; device.connected = true; device.selectedSlot = 0
      device.masters = [freshMaster().master]
      device.slots = []
      asked = []; prompts = []
      bridge.createSlot.mockReset().mockImplementation(answers('create', () => ({ slot_index: 4, label: 'Notes', secret: '' })))
      bridge.getSlotUri.mockReset().mockImplementation(answers('link', () => link))
      bridge.updateSlot.mockReset().mockImplementation(answers('limit', () => reply(FrameType.ACK)))
      bridge.revokeSlot.mockReset().mockImplementation(answers('remove', () => reply(FrameType.ACK)))
      bridge.fetchSlots.mockReset().mockImplementation(answers('list', () => undefined))
    })
    afterEach(() => { device.softwareSigner = false })

    it.each([[true, null], [false, expect.stringMatching(/“Update Notes\?”.*hold its button/)]])(
      'limits it before giving out its link, once the signer is free: software signer %s', async (software, prompt) => {
        device.softwareSigner = software
        await expect(mgmtCreateClient('Notes', policy)).resolves
          .toEqual({ bunker_uri: link, secret: 's3', signing_approved: software, slot_index: 4 })
        expect(asked).toEqual([['create', 0, 'Notes'], ['link', 0, 4], ['limit', 0, 4, policy], ['list', 0], ['list', 0, true]])
        expect(prompts).toEqual([null, null, prompt, null, null])
      })

    it('removes it again when the signer refuses the limits, or cannot save them', async () => {
      const removed = () => asked.filter(([name]) => name !== 'list').at(-1)
      // The list was read in between, and is not to be had again yet.
      device.slots = [app(2, 'gossip')]
      bridge.updateSlot.mockImplementationOnce(answers('limit', () => { device.slots = [...device.slots, { ...app(4, 'Notes'), current_pubkey: null }]; return reply(FrameType.NACK) }))
      await expect(mgmtCreateClient('Notes', policy)).rejects.toThrow(/^Not approved on the signer.*short press refuses\.$/)
      expect(removed()).toEqual(['remove', 0, 4])
      expect(device.slots.map((slot) => slot.label)).toEqual(['gossip'])
      bridge.updateSlot.mockImplementationOnce(answers('limit', () => reply(FrameType.NACK, heldUntilRestart('permission change'))))
      await expect(mgmtCreateClient('Notes', policy)).rejects.toThrow(/could not save this app’s permissions, so the app was not connected/)
      expect(removed()).toEqual(['remove', 0, 4])
      expect(device.storageNotice).toBeNull()
    })

    it('removes it again when its link does not come, and says so if it cannot', async () => {
      bridge.getSlotUri.mockRejectedValue(new Error('No link.'))
      await expect(mgmtCreateClient('Notes', policy)).rejects.toThrow(/^No link\.$/)
      bridge.revokeSlot.mockRejectedValueOnce(new Error('No answer.'))
      await expect(mgmtCreateClient('Notes', policy)).rejects.toThrow(/^No link\. “Notes” may still be in the app list/)
      expect(asked.map(([name]) => name)).toEqual(['create', 'remove', 'list', 'create', 'list'])
    })

    it('never removes an app from the signer that was connected next', async () => {
      bridge.updateSlot.mockImplementationOnce(answers('limit', () => { device.connectionGeneration++; return reply(FrameType.NACK) }))
      await expect(mgmtCreateClient('Notes', policy)).rejects.toThrow(/connection changed/)
      expect(asked.map(([name]) => name)).toEqual(['create', 'link', 'limit'])
    })

    it('records the persona it is for, and names that in the link', async () => {
      const persona = 'b'.repeat(64)
      const made = await mgmtCreateClient('Notes', policy, persona)
      expect(asked[2]).toEqual(['limit', 0, 4, { ...policy, bound_identity: persona }])
      expect(made.bunker_uri).toBe(link.replace('a'.repeat(64), persona))
    })

    it('is not begun on a Pi, where the app could do everything until it was limited', async () => {
      device.masters = [{ ...device.masters[0]!, instanceName: 'personal' }]
      await expect(mgmtCreateClient('Notes', policy)).rejects.toThrow(/cannot limit an app before it connects/)
      expect(asked).toEqual([])
    })
  })
})

describe('the USB session of a signer that locks and unlocks', () => {
  const reply = (type: number, payload = new Uint8Array()) => ({ type, payload })
  const nack = (why: string) => reply(FrameType.NACK, new TextEncoder().encode(why))
  let pubHex = ''
  let master: MasterInfo
  let sent: string[] = []
  /** As the firmware: a locked signer keeps a session of its own, which ends
   *  when it unlocks. A restart ends either one. It announces neither. */
  let signer = { locked: true, session: false }

  const lists = () => emitMasterList([signer.locked ? { ...master, locked: true } : master])
  const becomes = (locked: boolean) => { signer = { locked, session: false }; lists() }

  beforeEach(() => {
    ({ pubHex, master } = freshMaster())
    localStorage.setItem('heartwood.bridgeSecret', 'ab'.repeat(32))
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = false
    device.selectedSlot = 0
    device.slots = [{ slot_index: 3, label: 'Damus' } as ConnectSlot]
    resolveMock.mockResolvedValue(new Map())
    buildMetaMock.mockReturnValue(FAKE_FRAME)
    sent = []
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array) => {
      if (bytes === FAKE_FRAME) {
        sent.push('card')
        return signer.session ? ACK : nack('bridge auth required')
      }
      const { type } = parseFrame(bytes)
      if (type === FrameType.SESSION_AUTH) {
        sent.push('auth')
        signer.session = true
        return reply(FrameType.SESSION_ACK, new Uint8Array([0x00]))
      }
      if (type === FrameType.SESSION_END) {
        sent.push('end')
        signer.session = false
        return ACK
      }
      if (type === FrameType.CONNSLOT_REVOKE) {
        sent.push('change')
        return signer.session ? reply(FrameType.CONNSLOT_REVOKE_RESP)
          : nack('connection-slot management requires an authenticated bridge session')
      }
      return type === FrameType.FIRMWARE_INFO ? FW_RESP : nack('')
    })
  })
  const cable = (kind: 'connected' | 'disconnected') => {
    device.mode = 'serial'
    for (const fn of serialMock.listeners) fn({ kind, port: 'USB' })
  }
  afterEach(() => cable('disconnected'))

  it('is opened again for the first change after it unlocks', async () => {
    becomes(true)
    await ensureBridgeAuth()
    becomes(false)
    expect(await serialRevokeClient(3)).toBe(true)
    expect(sent).toEqual(['auth', 'auth', 'change'])
  })

  it('is opened again once forgotten, before any list says that it has unlocked', async () => {
    becomes(true)
    await ensureBridgeAuth()
    signer = { locked: false, session: false }
    forgetBridgeAuth()
    expect(await serialRevokeClient(3)).toBe(true)
    expect(sent).toEqual(['auth', 'auth', 'change'])
  })

  it('is opened again to unlock one that a restart has locked', async () => {
    becomes(false)
    await ensureBridgeAuth()
    becomes(true)
    await ensureBridgeAuth()
    expect(sent).toEqual(['auth', 'auth'])
  })

  it.each([['locked', true], ['unlocked', false]])('is kept while it stays %s', async (_how, locked) => {
    becomes(locked)
    await ensureBridgeAuth()
    lists()
    await ensureBridgeAuth()
    expect(sent).toEqual(['auth'])
  })

  it('is ended on leaving, once, although a list has since shown the unlock', async () => {
    becomes(true)
    signer = { locked: false, session: false } // by a phone, unseen
    await ensureBridgeAuth()
    lists()
    await disconnect()
    await disconnect()
    expect(sent).toEqual(['auth', 'end'])
    expect(signer.session).toBe(false)
  })

  it('is not ended on leaving when none was opened', async () => {
    becomes(true)
    becomes(false)
    await disconnect()
    expect(sent).toEqual([])
  })

  it('is over once the cable has been out', async () => {
    becomes(true)
    await ensureBridgeAuth()
    becomes(false)
    cable('disconnected')
    cable('connected')
    await disconnect()
    expect(sent).toEqual(['auth'])
  })

  it('is opened again before the identity card is sent', async () => {
    resolveMock.mockResolvedValue(new Map([[pubHex, { name: 'zed' }]]))
    becomes(true)
    await ensureBridgeAuth()
    becomes(false)
    await vi.waitFor(() => expect(device.logs.join()).toContain('identity card synced to signer: zed'))
    expect(sent).toEqual(['auth', 'auth', 'card'])
  })
})

// With room for more than 16 apps the list is read a page at a time.
describe.each([16, 32])('the app list of a signer over USB that is locked, with room for %i apps', (room) => {
  const reply = (type: number, payload = '') => ({ type, payload: new TextEncoder().encode(payload) })
  let master: MasterInfo
  let sent: string[] = []
  /** As the firmware: a locked signer refuses the app list without a reason,
   *  and says that it is locked only in its identity list. */
  let signer = { locked: true, refusal: '' as string | null, answers: true }

  const rows = () => [signer.locked ? { ...master, locked: true } : master]
  const app = { slot_index: 3, label: 'Damus' }

  beforeEach(() => {
    ({ master } = freshMaster())
    resolveMock.mockResolvedValue(new Map())
    device.mode = 'serial'
    device.connected = true
    device.selectedSlot = 0
    device.maxClientSlots = room
    device.slots = []
    device.error = null
    signer = { locked: true, refusal: '', answers: true }
    sent = []
    serialMock.write.mockImplementation(async (bytes: Uint8Array) => {
      if (parseFrame(bytes).type === FrameType.PROVISION_LIST) { sent.push('identities'); emitMasterList(rows()) }
    })
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array) => {
      const { type } = parseFrame(bytes)
      if (type === FrameType.PROVISION_LIST) {
        sent.push('identities')
        if (!signer.answers) throw new Error('No answer from the signer')
        emitMasterList(rows())
        return reply(FrameType.PROVISION_LIST_RESPONSE, JSON.stringify(rows()))
      }
      if (type === FrameType.GET_NET_CONFIG) {
        sent.push('network')
        throw new Error('No answer from the signer')
      }
      if (type !== FrameType.CONNSLOT_LIST) return reply(FrameType.NACK)
      sent.push('apps')
      return signer.locked || signer.refusal !== null
        ? reply(FrameType.NACK, signer.refusal ?? '')
        : reply(FrameType.CONNSLOT_LIST_RESP, JSON.stringify([app]))
    })
  })
  afterEach(() => {
    serialMock.write.mockReset().mockResolvedValue(undefined)
    for (const fn of serialMock.listeners) fn({ kind: 'disconnected' })
  })

  it('is no error, and shows that the signer is locked', async () => {
    emitMasterList([master]) // as last heard, before it restarted
    await refreshSlots()
    expect(device.error).toBeNull()
    expect(device.masters[0]?.locked).toBe(true)
    expect(sent).toEqual(['apps', 'identities'])
  })

  it.each([
    ['gives no reason and is not locked', '', true],
    ['gives no reason and then says nothing', '', false],
    ['gives a reason', 'no such identity', true],
  ])('is an error when a signer %s', async (_what, refusal, answers) => {
    signer = { locked: false, refusal, answers }
    emitMasterList(rows())
    await refreshSlots()
    expect(device.error).toBe(refusal
      ? 'The signer would not list its connections: no such identity.'
      : 'The signer would not list its connections.')
    // A signer that says why has said all there is to know.
    expect(sent).toEqual(refusal ? ['apps'] : ['apps', 'identities'])
  })

  it('leaves no error on the next signer when the cable moves while it asks', async () => {
    emitMasterList([master])
    signer.locked = false
    const answer = serialMock.sendAndReceive.getMockImplementation()!
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array, ...rest: unknown[]) => {
      if (parseFrame(bytes).type === FrameType.PROVISION_LIST) device.connectionGeneration += 1
      return answer(bytes, ...rest)
    })
    await refreshSlots()
    expect(sent).toEqual(['apps', 'identities'])
    expect(device.error).toBeNull()
  })

  it('arrives on a refresh after a phone has unlocked it, and shows that it is unlocked', async () => {
    emitMasterList(rows())
    signer = { locked: false, refusal: null, answers: true }
    await refreshSlots()
    expect(device.slots).toEqual([app])
    expect(device.masters[0]?.locked).toBeFalsy()
    expect(sent).toEqual(['apps', 'identities', 'network'])
  })

  it('is asked for alone when the signer was never locked', async () => {
    signer = { locked: false, refusal: null, answers: true }
    emitMasterList(rows())
    await refreshSlots()
    expect(sent).toEqual(['apps'])
  })
})

describe('a change to the apps of a signer over USB that has restarted and locked', () => {
  const nack = (why = '') => ({ type: FrameType.NACK, payload: new TextEncoder().encode(why) })
  const LOCKED = 'The signer is locked. Unlock it, then try again.'
  let signer = { locked: true, refusal: '' }

  beforeEach(() => {
    const { master } = freshMaster()
    resolveMock.mockResolvedValue(new Map())
    signer = { locked: true, refusal: '' }
    device.mode = 'serial'
    device.connected = true
    device.bridgeAuthed = true
    device.selectedSlot = 0
    device.slots = [{ slot_index: 3, label: 'Damus' } as ConnectSlot]
    emitMasterList([master]) // as last heard, before it restarted
    serialMock.sendAndReceive.mockImplementation(async (bytes: Uint8Array) => {
      if (parseFrame(bytes).type !== FrameType.PROVISION_LIST) return nack(signer.refusal)
      const rows = [signer.locked ? { ...master, locked: true } : master]
      emitMasterList(rows)
      return { type: FrameType.PROVISION_LIST_RESPONSE, payload: new TextEncoder().encode(JSON.stringify(rows)) }
    })
  })
  afterEach(() => {
    for (const fn of serialMock.listeners) fn({ kind: 'disconnected' })
  })

  const changes: [string, () => Promise<unknown>, RegExp][] = [
    ['a new app', () => serialCreateClient('Gossip', 0), /^The signer refused the connection\.$/],
    ['new permissions', () => serialUpdateClient(3, { allowed_kinds: [1] }), /./],
    ['disconnecting one', () => serialRevokeClient(3), /^The signer did not disconnect the app\.$/],
    ['the link of one', () => serialGetUri(3), /^URI fetch failed$/],
  ]

  it.each(changes)('%s: says to unlock it, and shows the lock', async (_what, change) => {
    await expect(change()).rejects.toThrow(LOCKED)
    expect(device.masters[0]?.locked).toBe(true)
  })

  it.each(changes)('%s: an unlocked signer that gives no reason is not called locked', async (_what, change, message) => {
    signer.locked = false
    const refused = await change().then(() => '', (e: Error) => e.message)
    expect(refused).toMatch(message)
    expect(refused).not.toContain('locked')
  })
})
