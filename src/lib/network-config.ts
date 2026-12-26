// The network settings a signer reports, and the changes Sapwood sends it: their
// shapes, strict reading, and the checks a change has to pass before it goes out.
// Nothing here talks to a signer or keeps anything.
import { relayAddressProblem } from './relay-rule.js'

/** Network state returned by relay management. Password material is never
 * returned: `password_set` is the only credential information the UI sees. */
export interface RedactedNetworkConfig {
  mode: 'usb' | 'wifi'
  ssid: string
  relays: string[]
  password_set: boolean
  /** Ordered fallback networks (redacted). Present (possibly empty) exactly
   * when the firmware supports the network list; absent on older firmware. */
  networks?: Array<{ ssid: string; password_set: boolean }>
}

export interface NetworkConfigTrial extends RedactedNetworkConfig {
  transaction_id: string
  attempted: number
  phase: 'staged' | 'trying'
}

export interface RemoteNetworkState {
  revision: number
  active: RedactedNetworkConfig
  /** Which network in `active` the signer joined (`0` for `ssid`, `n` for
   * `networks[n - 1]`), when its firmware reports it. See `joinedSsid`. */
  joined_index?: number
  trial: NetworkConfigTrial | null
  last_result: {
    transaction_id: string
    revision: number
    outcome: 'committed' | 'aborted' | 'rolled_back'
  } | null
}

/** Current password-redacted state read directly from this USB-attached signer. */
export interface UsbNetworkState {
  version: 1
  configured: boolean
  revision: number
  mode?: 'usb' | 'wifi'
  ssid?: string
  relays?: string[]
  password_set?: boolean
  /** Ordered fallback networks after the primary SSID (redacted). Present
   * (possibly empty) exactly when the firmware supports the network list —
   * older firmware omits it and rejects `networks` in patches. */
  networks?: Array<{ ssid: string; password_set: boolean }>
  /** Which stored network the station actually joined, from the firmware's
   * `runtime.wifi_index`: `0` for `ssid`, `n` for `networks[n - 1]`. Absent
   * while WiFi is down, on older firmware, or when the value is not one we
   * understand. Display only: resolve it with `joinedSsid` (joined-network.ts). */
  joined_index?: number
  op_mgmt?: string
  recovery_ok: boolean
  /** A non-null value means the stored active route is not proof of the route
   * this boot is actually trying. Phone handoff must remain locked until the
   * firmware reports a terminal state. */
  trial: {
    transaction_id: string
    revision: number
    phase: 'staged' | 'trying' | 'committed'
    mode: 'usb' | 'wifi'
    ssid: string
    relays: string[]
    password_set: boolean
    attempted: boolean
  } | null
}

export type RemotePasswordChange =
  | { action: 'keep' }
  | { action: 'set'; value: string }
  | { action: 'clear' }

/** Remote management deliberately cannot switch the signer to USB-only or
 * rotate `op_mgmt`: either would let a remote session lock out its owner. */
export interface RemoteNetworkPatch {
  mode?: 'wifi'
  ssid?: string
  relays?: string[]
  password?: RemotePasswordChange
  /** Replacement fallback-network list (saved order; firmware chooses join policy). Per-entry `keep`
   * reuses the password the signer already stores for that SSID. Only valid
   * against firmware that reports a `networks` array in its active state. */
  networks?: Array<{ ssid: string; password: RemotePasswordChange }>
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function redactedNetworkConfig(value: unknown): RedactedNetworkConfig {
  const raw = record(value)
  if (!raw) throw new Error('The signer returned an invalid network configuration.')
  const mode = raw.mode === 'usb' ? 'usb' : raw.mode === 'wifi' ? 'wifi' : null
  if (!mode) throw new Error('The signer returned an invalid network mode.')
  let networks: RedactedNetworkConfig['networks']
  if (raw.networks !== undefined) {
    if (!Array.isArray(raw.networks) || raw.networks.length > 8) {
      throw new Error('The signer returned an invalid fallback-network list.')
    }
    networks = raw.networks.map((entry) => {
      const item = record(entry)
      if (!item || typeof item.ssid !== 'string' || item.ssid.length > 32) {
        throw new Error('The signer returned an invalid fallback-network entry.')
      }
      return { ssid: item.ssid, password_set: item.password_set === true }
    })
  }
  return {
    mode,
    ssid: typeof raw.ssid === 'string' ? raw.ssid : '',
    relays: Array.isArray(raw.relays)
      ? raw.relays.filter((relay): relay is string => typeof relay === 'string' && !!relay.trim())
      : [],
    password_set: raw.password_set === true,
    ...(networks !== undefined ? { networks } : {}),
  }
}

export function remoteNetworkState(raw: Record<string, unknown>): RemoteNetworkState {
  // `network_revision` was used by the first firmware implementation; accept
  // it as a read-only alias while all mutation checks still bind the value.
  const revision = Number(raw.revision ?? raw.network_revision)
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('The signer returned an invalid network configuration revision.')
  }
  const active = redactedNetworkConfig(raw.active)
  // The relay reply carries the index at top level, the USB frame in `runtime`.
  const joinedIndex = parseJoinedIndex(raw)
  const joined = joinedIndex !== undefined ? { joined_index: joinedIndex } : {}
  const lastRaw = record(raw.last_result)
  const lastOutcome = lastRaw?.outcome
  const lastRevision = Number(lastRaw?.revision)
  const lastResult = lastRaw
    && typeof lastRaw.transaction_id === 'string'
    && !!lastRaw.transaction_id
    && Number.isSafeInteger(lastRevision)
    && (lastOutcome === 'committed' || lastOutcome === 'aborted' || lastOutcome === 'rolled_back')
    ? {
        transaction_id: lastRaw.transaction_id,
        revision: lastRevision,
        outcome: lastOutcome,
      } as RemoteNetworkState['last_result']
    : null
  if (raw.trial === null || raw.trial === undefined) {
    return { revision, active, ...joined, trial: null, last_result: lastResult }
  }
  const trialRaw = record(raw.trial)
  if (!trialRaw || typeof trialRaw.transaction_id !== 'string' || !trialRaw.transaction_id) {
    throw new Error('The signer returned an invalid staged network transaction.')
  }
  if (trialRaw.phase !== 'staged' && trialRaw.phase !== 'trying') {
    throw new Error('The signer returned an invalid staged network phase.')
  }
  const trialRevision = Number(trialRaw.revision ?? revision)
  if (trialRevision !== revision) {
    throw new Error('The signer returned a staged transaction under the wrong network revision.')
  }
  return {
    revision,
    active,
    ...joined,
    last_result: lastResult,
    trial: {
      ...redactedNetworkConfig(trialRaw),
      transaction_id: trialRaw.transaction_id,
      attempted: Number.isFinite(Number(trialRaw.attempted)) ? Number(trialRaw.attempted) : 0,
      phase: trialRaw.phase,
    },
  }
}

export function cleanRelaySet(
  relays: string[],
  options: { deduplicate?: boolean; maxRelays?: number } = {},
): string[] {
  const deduplicate = options.deduplicate ?? false
  const maxRelays = options.maxRelays ?? 8
  const seen = new Set<string>()
  const clean: string[] = []
  for (const value of relays) {
    const relay = value
    const problem = relayAddressProblem(relay)
    if (problem) throw new Error(problem)
    const key = relay.replace(/\/+$/, '').toLowerCase()
    if (seen.has(key)) {
      if (deduplicate) continue
      throw new Error(`Remote relay URLs must not be duplicated (${value})`)
    }
    seen.add(key)
    clean.push(relay)
  }
  if (clean.length > maxRelays) {
    const limit = maxRelays === 8 ? 'eight' : String(maxRelays)
    throw new Error(`Remote network settings support at most ${limit} relays.`)
  }
  return clean
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}

/** Pre-network-list firmware stores at most 512 B; firmware that reports a
 * `networks` array raised the ceiling to 1024 B alongside it. */
const REMOTE_NET_CONFIG_MAX_BYTES = 512
const REMOTE_NET_CONFIG_MAX_BYTES_WITH_LIST = 1024

/** Whether this config stores a password for `ssid` (primary or fallback).
 * `null` means the SSID is unknown to the config, so a `keep` cannot resolve. */
export function knownPasswordSet(active: RedactedNetworkConfig, ssid: string): boolean | null {
  if (active.ssid === ssid) return active.password_set
  const entry = active.networks?.find((network) => network.ssid === ssid)
  return entry ? entry.password_set : null
}

/** Mirror firmware's serialized NVS candidate ceiling. `get_network_config`
 * redacts a kept password, so model its largest valid JSON representation:
 * 63 quote bytes become 126 escaped bytes. The management pubkey is always a
 * fixed 64-hex field on an authenticated relay connection. */
export function validateRemoteCandidateSerializedSize(
  active: RedactedNetworkConfig,
  patch: RemoteNetworkPatch,
): void {
  const worstCaseKept = (passwordSet: boolean | null) => (passwordSet ? '"'.repeat(63) : '')
  const password = patch.password ?? { action: 'keep' as const }
  const candidatePassword = password.action === 'set'
    ? password.value
    : password.action === 'clear'
      ? ''
      : worstCaseKept(knownPasswordSet(active, patch.ssid ?? active.ssid) ?? active.password_set)
  const networks = patch.networks !== undefined
    ? patch.networks.map((entry) => ({
        ssid: entry.ssid,
        password: entry.password.action === 'set'
          ? entry.password.value
          : entry.password.action === 'clear'
            ? ''
            : worstCaseKept(knownPasswordSet(active, entry.ssid)),
      }))
    : (active.networks ?? []).map((entry) => ({
        ssid: entry.ssid,
        password: worstCaseKept(entry.password_set),
      }))
  const candidate = {
    ssid: patch.ssid ?? active.ssid,
    password: candidatePassword,
    relays: patch.relays ?? active.relays,
    mode: 'wifi',
    op_mgmt: '0'.repeat(64),
    // Firmware skips an empty list on serialisation.
    ...(networks.length ? { networks } : {}),
  }
  const limit = active.networks !== undefined
    ? REMOTE_NET_CONFIG_MAX_BYTES_WITH_LIST
    : REMOTE_NET_CONFIG_MAX_BYTES
  const serializedBytes = utf8Length(JSON.stringify(candidate))
  if (serializedBytes > limit) {
    throw new Error(`The staged network configuration may serialize to ${serializedBytes} bytes, exceeding the signer's ${limit}-byte limit.`)
  }
}

function assertSafeSsid(ssid: string): void {
  const length = utf8Length(ssid)
  if (length < 1 || length > 32) throw new Error('A WiFi SSID must be 1–32 bytes.')
  if ([...ssid].some((char) => char.codePointAt(0)! < 0x20 || char.codePointAt(0) === 0x7f)) {
    throw new Error('A WiFi SSID cannot contain control characters.')
  }
}

function safePasswordChange(password: RemotePasswordChange | undefined): RemotePasswordChange {
  const change = password ?? { action: 'keep' as const }
  if (change.action === 'set') {
    const length = utf8Length(change.value)
    const rawPsk = length === 64 && /^[0-9a-f]{64}$/i.test(change.value)
    if (!(length >= 8 && length <= 63) && !rawPsk) {
      throw new Error('A WiFi password must be 8–63 bytes, or a 64-character hexadecimal PSK.')
    }
    if ([...change.value].some((char) => char.codePointAt(0)! < 0x20 || char.codePointAt(0) === 0x7f)) {
      throw new Error('A WiFi password cannot contain control characters.')
    }
    return { action: 'set', value: change.value }
  }
  return change.action === 'clear' ? { action: 'clear' } : { action: 'keep' }
}

export function safeRemoteNetworkPatch(patch: RemoteNetworkPatch): RemoteNetworkPatch {
  const safe: RemoteNetworkPatch = {}
  if (patch.mode !== undefined) {
    if (patch.mode !== 'wifi') throw new Error('A remote session cannot switch the signer to USB-only mode.')
    safe.mode = 'wifi'
  }
  if (patch.ssid !== undefined) {
    assertSafeSsid(patch.ssid)
    safe.ssid = patch.ssid
  }
  if (patch.relays !== undefined) {
    const relays = cleanRelaySet(patch.relays)
    if (relays.length === 0) throw new Error('WiFi mode needs at least one relay.')
    safe.relays = relays
  }
  safe.password = safePasswordChange(patch.password)
  if (patch.networks !== undefined) {
    if (patch.networks.length > 7) {
      throw new Error('The signer stores up to 7 fallback networks beside the primary.')
    }
    const seen = new Set<string>()
    safe.networks = patch.networks.map((entry) => {
      assertSafeSsid(entry.ssid)
      if (seen.has(entry.ssid)) throw new Error(`Duplicate network "${entry.ssid}" in the fallback list.`)
      seen.add(entry.ssid)
      return { ssid: entry.ssid, password: safePasswordChange(entry.password) }
    })
  }
  return safe
}

export function newNetworkTransactionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function expectedRemoteNetworkConfig(
  active: RedactedNetworkConfig,
  patch: RemoteNetworkPatch,
): RedactedNetworkConfig {
  const ssid = patch.ssid ?? active.ssid
  const password = patch.password ?? { action: 'keep' as const }
  // `keep` resolves by SSID on the firmware: unchanged primary keeps its own
  // password; a promote pulls the stored fallback's.
  const keptSet = knownPasswordSet(active, ssid) ?? active.password_set
  const networks = patch.networks !== undefined
    ? patch.networks.map((entry) => ({
        ssid: entry.ssid,
        password_set: entry.password.action === 'set' ? true
          : entry.password.action === 'clear' ? false
            : knownPasswordSet(active, entry.ssid) === true,
      }))
    : active.networks?.map((entry) => ({ ...entry }))
  return {
    mode: 'wifi',
    ssid,
    relays: patch.relays ?? active.relays,
    password_set: password.action === 'set' ? true
      : password.action === 'clear' ? false
        : keptSet,
    ...(networks !== undefined ? { networks } : {}),
  }
}

export function sameRedactedNetworkConfig(a: RedactedNetworkConfig, b: RedactedNetworkConfig): boolean {
  const an = a.networks
  const bn = b.networks
  const networksMatch = an === undefined && bn === undefined
    ? true
    : Array.isArray(an) && Array.isArray(bn)
      && an.length === bn.length
      && an.every((entry, index) => entry.ssid === bn[index].ssid
        && entry.password_set === bn[index].password_set)
  return a.mode === b.mode
    && a.ssid === b.ssid
    && a.password_set === b.password_set
    && a.relays.length === b.relays.length
    && a.relays.every((relay, index) => relay === b.relays[index])
    && networksMatch
}

export function isCommittedNetworkState(
  state: RemoteNetworkState,
  transactionId: string,
  revision: number,
  expectedActive: RedactedNetworkConfig,
): boolean {
  return state.revision === revision
    && state.trial === null
    && sameRedactedNetworkConfig(state.active, expectedActive)
    && state.last_result?.transaction_id === transactionId
    && state.last_result.revision === revision
    && state.last_result.outcome === 'committed'
}

function containsPasswordField(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(containsPasswordField)
  const record = value as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(record, 'password')) return true
  return Object.values(record).some(containsPasswordField)
}

/** `wifi_index` from the object holding it (GET_NET_CONFIG's `runtime`, or
 * the relay reply itself), or `undefined`. Lenient on purpose, unlike the
 * rest of the parser: it only labels the screen, so a missing or odd value
 * means "unknown" and never discards the state. */
function parseJoinedIndex(holder: unknown): number | undefined {
  const index = record(holder)?.wifi_index
  return Number.isInteger(index) && Number(index) >= 0 && Number(index) <= 8
    ? Number(index)
    : undefined
}

export function parseUsbNetworkState(payload: Uint8Array): UsbNetworkState | null {
  let raw: unknown
  try { raw = JSON.parse(new TextDecoder().decode(payload)) } catch { return null }
  if (!raw || typeof raw !== 'object' || containsPasswordField(raw)) return null
  const value = raw as Record<string, unknown>
  if (value.version !== 1 || typeof value.configured !== 'boolean'
    || !Number.isInteger(value.revision) || Number(value.revision) < 0
    || Number(value.revision) > 0xffffffff || typeof value.recovery_ok !== 'boolean') return null

  let trial: UsbNetworkState['trial'] = null
  if (value.trial !== null && value.trial !== undefined) {
    const candidate = record(value.trial)
    if (!candidate
      || typeof candidate.transaction_id !== 'string'
      || !/^[0-9a-f]{32}$/i.test(candidate.transaction_id)
      || !Number.isInteger(candidate.revision)
      || Number(candidate.revision) !== Number(value.revision)
      || (candidate.phase !== 'staged' && candidate.phase !== 'trying' && candidate.phase !== 'committed')
      || (candidate.mode !== 'usb' && candidate.mode !== 'wifi')
      || typeof candidate.ssid !== 'string' || candidate.ssid.length > 32
      || !Array.isArray(candidate.relays) || candidate.relays.length > 8
      || !candidate.relays.every((relay) => typeof relay === 'string' && relay.startsWith('wss://'))
      || typeof candidate.password_set !== 'boolean'
      || (typeof candidate.attempted !== 'boolean'
        && (!Number.isInteger(candidate.attempted) || Number(candidate.attempted) < 0))) return null
    trial = {
      transaction_id: candidate.transaction_id.toLowerCase(),
      revision: Number(candidate.revision),
      phase: candidate.phase,
      mode: candidate.mode,
      ssid: candidate.ssid,
      relays: [...candidate.relays] as string[],
      password_set: candidate.password_set,
      attempted: typeof candidate.attempted === 'boolean'
        ? candidate.attempted
        : Number(candidate.attempted) > 0,
    }
  }

  const base: UsbNetworkState = {
    version: 1,
    configured: value.configured,
    revision: Number(value.revision),
    recovery_ok: value.recovery_ok,
    trial,
  }
  if (!value.configured) return trial === null ? base : null
  if (value.mode !== 'usb' && value.mode !== 'wifi') return null
  if (typeof value.ssid !== 'string' || value.ssid.length > 32) return null
  if (!Array.isArray(value.relays) || value.relays.length > 8
    || !value.relays.every((relay) => typeof relay === 'string' && relay.startsWith('wss://'))) return null
  if (typeof value.password_set !== 'boolean') return null
  if (typeof value.op_mgmt !== 'string'
    || (value.op_mgmt !== '' && !/^[0-9a-f]{64}$/.test(value.op_mgmt))) return null
  let networks: UsbNetworkState['networks']
  if (value.networks !== undefined) {
    if (!Array.isArray(value.networks) || value.networks.length > 8) return null
    const parsed: Array<{ ssid: string; password_set: boolean }> = []
    for (const entry of value.networks) {
      const item = record(entry)
      if (!item || typeof item.ssid !== 'string' || item.ssid.length > 32
        || typeof item.password_set !== 'boolean') return null
      parsed.push({ ssid: item.ssid, password_set: item.password_set })
    }
    networks = parsed
  }
  const joinedIndex = parseJoinedIndex(value.runtime)
  return {
    ...base,
    mode: value.mode,
    ssid: value.ssid,
    relays: [...value.relays] as string[],
    password_set: value.password_set,
    ...(networks !== undefined ? { networks } : {}),
    ...(joinedIndex !== undefined ? { joined_index: joinedIndex } : {}),
    op_mgmt: value.op_mgmt,
  }
}
