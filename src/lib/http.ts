// HTTP transport for connecting to the Heartwood bridge management API.
//
// Used when the bridge is running on a Pi and Sapwood is loaded from
// GitHub Pages or another origin. Speaks REST to /api/* endpoints.

import { FrameType, slotListRefusal } from './frame.js'
import { SlotCreateError } from './slot-create-error.js'
import type { Frame, FrameTypeValue } from './frame.js'
import type { ConnectSlot, MasterInfo, PendingApproval } from './types.js'

/**
 * Read the API bearer token from the meta tag that older Heartwood bridges
 * injected into index.html at serve time. Current heartwoodd deliberately does
 * NOT template the token (any unauthenticated LAN client could fetch `/` and
 * lift it), so the placeholder stays literal and we return null — the operator
 * is prompted for the token instead. Only ever sent back to the same origin
 * that served the page.
 */
function readBridgeToken(): string | null {
  if (typeof document === 'undefined') return null
  const meta = document.querySelector('meta[name="heartwood-api-token"]')
  const value = meta?.getAttribute('content') ?? ''
  // Unsubstituted placeholder means we are not served from a bridge with auth.
  if (!value || value === '__HEARTWOOD_API_TOKEN__') return null
  return value
}

/** localStorage key for operator-entered API tokens, keyed by exact origin.
 *  A token saved for one bridge origin must never be sent to another. */
const TOKENS_STORAGE_KEY = 'heartwood-api-tokens'

/** Legacy single-token key (pre origin-keying); migrated on first use. */
const LEGACY_TOKEN_STORAGE_KEY = 'heartwood-api-token'

/** Read the per-origin token map (persists across reloads). */
function readStoredTokens(): Record<string, string> {
  try {
    const raw = localStorage.getItem(TOKENS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>
    }
  } catch { /* corrupted or unavailable storage — start empty */ }
  return {}
}

function writeStoredTokens(tokens: Record<string, string>): void {
  try { localStorage.setItem(TOKENS_STORAGE_KEY, JSON.stringify(tokens)) } catch { /* */ }
}

/** What heartwoodd passes on for an app. It drops any other field and still
 *  answers yes. */
const APP_FIELDS = ['label', 'allowed_methods', 'allowed_kinds', 'auto_approve']
/** What a Pi keeps for an app. */
const PI_APP_FIELDS = ['label', 'allowed_kinds']

/** Normalise an operator-entered address to its exact origin, or null. */
function originOf(address: string): string | null {
  let url = address.trim()
  if (!url.startsWith('http://') && !url.startsWith('https://')) url = `http://${url}`
  url = url.replace(/\/+$/, '')
  try { return new URL(url).origin } catch { return null }
}

/** One-time migration: the pre-origin-keying build kept a single token under
 *  LEGACY_TOKEN_STORAGE_KEY and attached it to whatever bridge address was
 *  connected. Re-key it to the saved bridge address's exact origin, then drop
 *  the legacy key. If the address can't be parsed the token is dropped and the
 *  operator is simply re-prompted. */
export function migrateLegacyToken(): void {
  let legacy: string | null = null
  try {
    legacy = localStorage.getItem(LEGACY_TOKEN_STORAGE_KEY)
    if (!legacy) return
    localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY)
  } catch { return }
  const address = HttpTransport.savedAddress()
  const origin = address ? originOf(address) : null
  if (!origin || !legacy.trim()) return
  const tokens = readStoredTokens()
  if (!tokens[origin]) {
    tokens[origin] = legacy.trim()
    writeStoredTokens(tokens)
  }
}

export interface PendingClientInfo {
  pubkey: string
  firstSeen: string
  lastSeen: string
  attempts: number
}

export type HttpEvent =
  /** `software` when heartwoodd is the signer itself, with no board behind it. */
  | { kind: 'connected'; port: string; software: boolean }
  | { kind: 'disconnected' }
  /** `masterSlot` says which identity an app list is for. `signer` comes with the
   *  identities, if the bridge passes it on. */
  | { kind: 'frame'; frame: Frame; masterSlot?: number; signer?: BridgeSigner }
  /** Why a list could not be read. `masterSlot` is as for `frame`. */
  | { kind: 'read-failed'; message: string; masterSlot?: number }
  | { kind: 'pending-clients'; clients: PendingClientInfo[]; masterSlot: number }
  | { kind: 'log'; line: string }
  /** Whether a request is waiting for the signer to finish another one. */
  | { kind: 'busy'; busy: boolean }
  /** Why a connection could not be opened. */
  | { kind: 'error'; message: string }
  /** The bridge answered 401: it needs a token we do not have, or rejected the
   *  one we sent (`rejected` distinguishes "wrong token" from "no token yet"). */
  | { kind: 'auth-required'; rejected: boolean }

export type HttpListener = (event: HttpEvent) => void

/** What a bridge says its signer is, and which firmware it runs. */
export interface BridgeSigner { board: string; version: string }

function bridgeSigner(said: unknown): BridgeSigner | undefined {
  const { board, version } = (said ?? {}) as Record<keyof BridgeSigner, unknown>
  return typeof board === 'string' && board && typeof version === 'string' && version ? { board, version } : undefined
}

/** What heartwoodd says of the backups it makes of its board's app pairings. */
export interface BridgeBackup {
  /** It makes one after each change to an app, but none until it has a
   *  passphrase for them, or while it cannot read the one it has. */
  passphrase: 'set' | 'none' | 'unreadable'
  /** When it made the last one, in ms by its own clock, or null. */
  madeAt: number | null
}

const BRIDGE_LOST = 'The bridge stopped answering. Check that it is running, then connect again.'
const BRIDGE_LOCKED = 'The bridge is locked. It needs its passphrase, which Sapwood cannot send.'
/** heartwoodd from before it could say which signer it has. After a timeout, or
 *  with the cable pulled, it reaches the signer again only when it is restarted. */
const SIGNER_SILENT = 'The signer has stopped answering the bridge, so what is shown may be out of date. Check its cable, restart the bridge program on the computer it runs on, then connect again.'
/** Later ones get it back by themselves, as when it restarts for an update. */
const SIGNER_RETURNING = 'The bridge is waiting for its signer to come back, so what is shown may be out of date. If this goes on, check the cable.'
const SIGNER_REFUSES = 'The signer on the cable refuses this bridge’s secret, so the bridge cannot use it. Check that it is the right signer. If its secret has changed, set HEARTWOOD_BRIDGE_SECRET to match and restart heartwoodd.'

const SIGNER_BUSY = 'The signer is busy with another request, so it did not get this one. Try again in a moment.'
/** How long a request waits for a busy signer, whose cards stay up for 30 s,
 *  and how soon it asks again. */
const BUSY_WAIT_MS = 50_000
const BUSY_RETRY_MS = 500

/** HTTP transport to the bridge management API. */
export class HttpTransport {
  private baseUrl = ''
  /** Exact origin (scheme://host[:port]) of the current baseUrl; '' until a
   *  connect is attempted. Tokens are keyed by this and never leave it. */
  private origin = ''
  private _connected = false
  /** Counts sessions, so that a read can tell when its own has ended. */
  private session = 0
  private listeners: HttpListener[] = []
  private pollInterval: ReturnType<typeof setInterval> | null = null
  private logSocket: WebSocket | null = null
  /** API token for the CURRENT origin only — operator-entered (per-origin
   *  store) or the meta-tag token of the very origin that served this page.
   *  Loaded in connect(), never carried across origins. */
  private bridgeToken: string | null = null
  /** True once the current origin has proven itself a Heartwood bridge (probe
   *  shape check) or the operator entered a token for it. Until then requests
   *  go out WITHOUT the token: the first contact with any origin is an
   *  unauthenticated probe, so a freshly entered address can never receive a
   *  stored credential it has no claim to. */
  private originTrusted = false
  /** Set once a 401 has been surfaced, so polling does not spam auth-required. */
  private authPrompted = false
  /** The bridge gets a lost signer back by itself. */
  private getsSignerBack = false
  /** The bridge is too old to say whether it makes backups. */
  private silentOnBackups = false
  /** How many requests are waiting for a busy signer. */
  private waiting = 0

  constructor() {
    migrateLegacyToken()
  }

  /** Build the Authorization header, or an empty object when there is no token
   *  for this origin or the origin has not yet been trusted. */
  private authHeaders(): Record<string, string> {
    return this.originTrusted && this.bridgeToken
      ? { Authorization: `Bearer ${this.bridgeToken}` }
      : {}
  }

  get connected(): boolean {
    return this._connected
  }

  on(listener: HttpListener): () => void {
    this.listeners.push(listener)
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener)
    }
  }

  private emit(event: HttpEvent) {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* */ }
    }
  }

  private endSession(): void {
    this._connected = false
    this.session += 1
    this.logSocket?.close()
    this.logSocket = null
    this.emit({ kind: 'disconnected' })
  }

  /** `emit` for one read, which does nothing once the read's session has ended.
   *  Reads hang while the bridge's computer sleeps, and may only fail after the
   *  owner has connected again. False if the session had ended. */
  private readEmitter(): (event: HttpEvent) => boolean {
    const session = this.session
    return (event) => {
      if (session !== this.session) return false
      this.emit(event)
      return true
    }
  }

  /** Supply an API token at runtime. Persisted to localStorage under the
   *  CURRENT origin only, so a returning operator is not re-prompted; it is
   *  never sent to any other origin. Entering a token is the operator vouching
   *  for this origin, so it also marks the origin trusted. */
  setToken(token: string): void {
    const trimmed = token.trim()
    if (!trimmed) return
    this.bridgeToken = trimmed
    this.authPrompted = false
    this.originTrusted = true
    if (this.origin) {
      const tokens = readStoredTokens()
      tokens[this.origin] = trimmed
      writeStoredTokens(tokens)
    }
  }

  /** Drop the operator-entered token for the current origin. A bridge-injected
   *  meta token, if the bridge still injects one, is unaffected. */
  clearToken(): void {
    if (this.origin) {
      const tokens = readStoredTokens()
      delete tokens[this.origin]
      writeStoredTokens(tokens)
    }
    this.bridgeToken = this.sameOriginMetaToken()
    this.authPrompted = false
  }

  /** The meta-tag token, but only when the current target IS the origin that
   *  served this page — the token came from that origin, so returning it there
   *  exposes nothing. Null in every other case. */
  private sameOriginMetaToken(): string | null {
    if (typeof window === 'undefined' || !this.origin) return null
    return this.origin === window.location.origin ? readBridgeToken() : null
  }

  /** A 401 means the bridge requires a token we do not have, or the one we
   *  sent is wrong/stale. `rejected` is true only when we actually sent a
   *  token (an unauthenticated probe that gets a 401 is not a rejection and
   *  must not clear a stored token we never sent). Surface auth-required
   *  (once, until a new token is supplied) instead of a generic error. */
  private handleUnauthorized(rejected: boolean): void {
    if (rejected) {
      this.bridgeToken = null
      if (this.origin) {
        const tokens = readStoredTokens()
        delete tokens[this.origin]
        writeStoredTokens(tokens)
      }
    }
    if (!this.authPrompted) {
      this.authPrompted = true
      this.emit({ kind: 'auth-required', rejected })
    }
  }

  /** Connect to the bridge at the given address. */
  async connect(address: string): Promise<void> {
    // Normalise: strip trailing slash, ensure http://
    let url = address.trim()
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      url = `http://${url}`
    }
    url = url.replace(/\/+$/, '')
    const origin = originOf(url)
    if (!origin) {
      const err = new Error(`Invalid bridge address: ${address}`)
      this.emit({ kind: 'error', message: err.message })
      throw err
    }

    // Connecting to a different origin starts unauthenticated: tokens are
    // keyed by exact origin, so the previous origin's token never follows us
    // here, and the operator is re-prompted if this origin needs one.
    if (origin !== this.origin) {
      this.origin = origin
      this.originTrusted = false
    }
    this.baseUrl = url
    this.session += 1
    this.getsSignerBack = false
    this.silentOnBackups = false
    this.software = false
    // Load this origin's own token (operator-entered), or the meta token when
    // the target is the origin that served this page. A same-origin meta token
    // came FROM this origin, so it is trusted by construction.
    const metaToken = this.sameOriginMetaToken()
    if (metaToken) {
      this.bridgeToken = metaToken
      this.originTrusted = true
    } else {
      this.bridgeToken = readStoredTokens()[origin] ?? null
    }

    // Save the address on attempt (not just on success) so the token-entry
    // retry after a 401 knows where to reconnect.
    try { localStorage.setItem('sapwood-bridge-address', address) } catch { /* */ }

    // Test connectivity. heartwoodd exposes /api/info; ESP32 bridge exposes
    // /api/bridge/info. Try heartwoodd first, fall back to bridge endpoint.
    // Detection logic:
    //   - probe has 'tier' field  → heartwoodd
    //   - probe has 'masters'     → ESP32 bridge
    //   - neither                 → Pi multi-instance (heartwood-device)
    // The first probe of an untrusted origin deliberately carries NO token;
    // only once a reply passes the shape check (or the operator enters a
    // token) is the stored token attached to further requests.
    const probeAuth = { skipAuth: !this.originTrusted }
    try {
      let probeOk = false
      try {
        const res = await this.apiFetch(`${this.baseUrl}/api/info`, undefined, probeAuth)
        if (res.ok) {
          probeOk = true
          try {
            const probe = await res.clone().json()
            if (probe.tier !== undefined) {
              this.heartwooddMode = true
              this.piMode = false
              this.software = probe.tier === 'soft'
              this.originTrusted = true
            }
          } catch { /* non-fatal */ }
        }
      } catch { /* heartwoodd not present, try bridge endpoint */ }

      if (!probeOk) {
        const res = await this.apiFetch(`${this.baseUrl}/api/bridge/info`, undefined, probeAuth)
        // 404 is OK (fresh Heartwood in setup mode). Anything else is a real error.
        if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`)

        if (res.ok) {
          probeOk = true
          // Detect Pi multi-instance mode: heartwood-device returns a flat
          // status object (no 'masters' array). ESP32 bridge returns { masters }.
          try {
            const probe = await res.clone().json()
            if (probe && typeof probe === 'object') this.originTrusted = true
            if (!probe.masters) {
              this.piMode = true
              this.heartwooddMode = false
            } else {
              this.piMode = false
              this.heartwooddMode = false
            }
          } catch { /* non-fatal */ }
        }
      }

      this._connected = true
      // Connected: any earlier auth prompt is resolved, so a later 401 (e.g.
      // the token was rotated) re-prompts rather than failing silently.
      this.authPrompted = false
      this.emit({ kind: 'connected', port: `HTTP ${url}`, software: this.software })

      // Connect WebSocket for log streaming, unless the page turned this down.
      if (this._connected) this.connectLogSocket()
    } catch (e) {
      this.emit({ kind: 'error', message: e instanceof Error ? e.message : 'Connection failed' })
      if (this._connected) this.endSession()
      throw e
    }
  }

  async disconnect(): Promise<void> {
    this._connected = false
    if (this.pollInterval) {
      clearInterval(this.pollInterval)
      this.pollInterval = null
    }
    this.endSession()
  }

  private connectLogSocket(): void {
    const session = this.session
    this.logSocket?.close()
    // heartwoodd authenticates this socket with the bearer token as a query
    // param (browsers cannot set headers on a WebSocket upgrade). The token is
    // this origin's own and only sent once the origin is trusted — exactly the
    // same policy as the Authorization header. Older daemons that leave
    // /api/logs public simply ignore the param; setups without a token connect
    // without it as before.
    const base = this.baseUrl.replace(/^http/, 'ws') + '/api/logs'
    const wsUrl = this.originTrusted && this.bridgeToken
      ? `${base}?token=${encodeURIComponent(this.bridgeToken)}`
      : base
    try {
      const ws = new WebSocket(wsUrl)
      ws.onmessage = (event) => {
        if (typeof event.data === 'string' && event.data.trim()) {
          this.emit({ kind: 'log', line: event.data.trim() })
        }
      }
      ws.onerror = () => {
        // Non-fatal -- log streaming is best-effort.
      }
      ws.onclose = () => {
        // Reconnect if still connected. A later session opens its own.
        if (session !== this.session) return
        setTimeout(() => { if (session === this.session) this.connectLogSocket() }, 2000)
      }
      this.logSocket = ws
    } catch {
      // WebSocket not available or blocked -- continue without logs.
    }
  }

  /** Get the saved bridge address from localStorage. */
  static savedAddress(): string | null {
    try { return localStorage.getItem('sapwood-bridge-address') } catch { return null }
  }

  // --- API methods that emit frame-shaped events ---

  /** Known Pi instances exposed via nginx /api/instance/<name>/. */
  private static readonly PI_INSTANCES: { name: string; label: string; port: number }[] = [
    { name: 'personal', label: 'The Crypto Donkey', port: 3000 },
    { name: 'forgesworn', label: 'ForgeSworn', port: 3001 },
  ]

  async fetchStatus(): Promise<void> {
    const emit = this.readEmitter()
    try {
      if (this.heartwooddMode) {
        // heartwoodd: /api/status returns { masters: [...], daemon: {...} }
        const res = await this.fetch('/api/status')
        if (!res.ok) return await this.reportTrouble(emit, res)
        const data = await res.json()
        // Older software signers call an identity's number its index.
        const masters = (data.masters as (MasterInfo & { index?: number })[]).map((m) => ({ ...m, slot: m.slot ?? m.index }))
        const payload = new TextEncoder().encode(JSON.stringify(masters))
        const signer = bridgeSigner(data.signer)
        this.getsSignerBack = !!signer
        emit({
          kind: 'frame',
          frame: { type: FrameType.PROVISION_LIST_RESPONSE as FrameTypeValue, payload },
          signer,
        })
        return
      }

      // ESP32 bridge format (returns { masters: [...] }).
      const res = await this.fetch('/api/status')
      if (res.status === 423) return
      const data = await res.json()

      if (data.masters) {
        // ESP32 bridge — use as-is.
        const payload = new TextEncoder().encode(JSON.stringify(data.masters))
        emit({
          kind: 'frame',
          frame: { type: FrameType.PROVISION_LIST_RESPONSE as FrameTypeValue, payload },
        })
        return
      }

      // Pi multi-instance: query each instance via nginx proxy.
      const masters = await this.fetchPiInstances()
      const payload = new TextEncoder().encode(JSON.stringify(masters))
      emit({
        kind: 'frame',
        frame: { type: FrameType.PROVISION_LIST_RESPONSE as FrameTypeValue, payload },
      })
    } catch (e) {
      this.readFailed(emit, e)
    }
  }

  /** Query all Pi heartwood instances and return as MasterInfo[]. */
  private async fetchPiInstances() {
    const results = await Promise.allSettled(
      HttpTransport.PI_INSTANCES.map(async (inst, slot) => {
        const res = await this.apiFetch(`${this.baseUrl}/api/instance/${inst.name}/status`)
        if (!res.ok) return null
        const data = await res.json()
        return {
          slot,
          label: inst.label,
          mode: data.mode === 'hsm' ? 3 : data.mode === 'bunker' ? 0 : data.mode === 'tree-mnemonic' ? 1 : data.mode === 'tree-nsec' ? 2 : 0,
          npub: data.npub ?? '',
          instanceName: inst.name,
          bunkerUri: data.bunker_uri ?? '',
          status: data.status ?? 'unknown',
          locked: data.locked ?? false,
        }
      }),
    )
    return results
      .map((r) => (r.status === 'fulfilled' ? r.value : null))
      .filter((m) => m !== null)
  }

  /** Get the instance name for a given master slot index. */
  private instanceForSlot(slot: number): string {
    return HttpTransport.PI_INSTANCES[slot]?.name ?? 'hsm'
  }

  /** True once we know the backend is a Pi (no /api/slots/ endpoint). */
  private piMode = false

  /** True once we know the backend is heartwoodd (native daemon API). */
  private heartwooddMode = false

  /** Whether that heartwoodd is a software signer, with no board behind it. */
  private software = false

  /** The board's own words when heartwoodd answers 422 (a board NACK with a
   *  reason, passed through `{"error": "<reason>"}`), else null. Older
   *  heartwoodd answers 500 "ESP32 sent NACK" and gets null: unchanged. */
  private async refusalReason(res: Response): Promise<string | null> {
    if (res.status !== 422) return null
    const body = await res.json().catch(() => null) as { error?: unknown } | null
    return typeof body?.error === 'string' ? body.error : null
  }

  /** A NACK frame carrying a refusal's reason as UTF-8, as the USB path does. */
  private nackWith(reason: string | null): Frame {
    return {
      type: FrameType.NACK as FrameTypeValue,
      payload: reason === null ? new Uint8Array(0) : new TextEncoder().encode(reason),
    }
  }

  /** `inTurn` waits for a busy signer, which otherwise leaves the list as it was. */
  async fetchSlots(slot: number, inTurn = false): Promise<void> {
    const emit = this.readEmitter()
    try {
      if (this.heartwooddMode) {
        // heartwoodd: /api/slots/{master} returns ConnectSlot[] directly.
        const res = await (inTurn ? this.fetchInTurn(`/api/slots/${slot}`) : this.fetch(`/api/slots/${slot}`))
        const refused = await this.refusalReason(res)
        if (refused !== null) {
          emit({ kind: 'read-failed', message: slotListRefusal(new TextEncoder().encode(refused)), masterSlot: slot })
          return
        }
        if (!res.ok) return await this.reportTrouble(emit, res, slot)
        const data = await res.json() as ConnectSlot[]
        // A software signer goes by the methods alone. The other two marks are a board's.
        const apps = this.software
          ? data.map((app) => ({ ...app, signing_approved: app.allowed_methods.includes('sign_event'), strict_permissions: false }))
          : data
        emit({
          kind: 'frame',
          frame: { type: 0x43 as FrameTypeValue, payload: new TextEncoder().encode(JSON.stringify(apps)) },
          masterSlot: slot,
        })
        return
      }

      if (!this.piMode) {
        // Try ESP32 bridge endpoint first.
        const res = await this.fetch(`/api/slots/${slot}`)
        if (res.status === 404) {
          this.piMode = true
        } else {
          if (res.status === 423) return
          const data = await res.json()
          emit({
            kind: 'frame',
            frame: { type: 0x43 as FrameTypeValue, payload: new TextEncoder().encode(JSON.stringify(data)) },
            masterSlot: slot,
          })
          return
        }
      }

      // Pi mode: fetch from per-instance clients endpoint.
      const inst = this.instanceForSlot(slot)
      const res = await this.apiFetch(`${this.baseUrl}/api/instance/${inst}/clients`)
      if (!res.ok || res.status === 423) return
      const data = await res.json()
      // Translate { approved: { pubkey: {...} }, pending: { ... } } to ConnectSlot[].
      const slots = Object.entries(data.approved ?? {}).map(([pubkey, _info], i) => ({
        slot_index: i,
        label: ((_info as Record<string, unknown>).label as string) ?? pubkey.slice(0, 8),
        secret: '',
        current_pubkey: pubkey,
        authorized_pubkeys: [pubkey],
        allowed_methods: ((_info as Record<string, unknown>).allowed_methods as string[]) ?? ['sign_event'],
        allowed_kinds: ((_info as Record<string, unknown>).allowedKinds as number[]) ?? ((_info as Record<string, unknown>).allowed_kinds as number[]) ?? [],
        auto_approve: true,
        signing_approved: true,
      }))
      emit({
        kind: 'frame',
        frame: { type: 0x43 as FrameTypeValue, payload: new TextEncoder().encode(JSON.stringify(slots)) },
        masterSlot: slot,
      })
      // Emit pending clients separately.
      const pending: PendingClientInfo[] = Object.entries(data.pending ?? {}).map(([pubkey, info]) => ({
        pubkey,
        firstSeen: (info as Record<string, unknown>).firstSeen as string ?? '',
        lastSeen: (info as Record<string, unknown>).lastSeen as string ?? '',
        attempts: (info as Record<string, unknown>).attempts as number ?? 0,
      }))
      emit({ kind: 'pending-clients', clients: pending, masterSlot: slot })
    } catch (e) {
      this.readFailed(emit, e, slot)
    }
  }

  /**
   * Remove an identity from the signer (heartwoodd only). In Hard mode the
   * device shows the slot + npub on its OLED and waits for a physical hold
   * before deleting, then reboots — so this can take a human's worth of time
   * and the device drops off the USB bus right after succeeding.
   */
  async deleteMaster(slot: number): Promise<void> {
    if (!this.heartwooddMode) {
      throw new Error('Removing an identity over HTTP needs heartwoodd')
    }
    const res = await this.fetch(`/api/masters/${slot}`, { method: 'DELETE' })
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
      throw new Error((err as Record<string, string>).error ?? `Remove failed: ${res.status}`)
    }
  }

  async createSlot(masterSlot: number, label: string): Promise<Record<string, unknown>> {
    if (this.piMode) {
      // Pi mode: create a pre-authorised connect slot with a secret.
      // The bunker auto-approves clients that connect with the matching secret.
      const inst = this.instanceForSlot(masterSlot)
      const res = await this.apiFetch(`${this.baseUrl}/api/instance/${inst}/slots/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: label.trim() }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
        throw new Error((err as Record<string, string>).error ?? `Create failed: ${res.status}`)
      }
      return res.json()
    }
    const res = await this.sendAppChange('POST', `/api/slots/${masterSlot}`, { label })
    if (res.ok) return res.json()
    // A refusal is the same error the USB path throws.
    throw new SlotCreateError(new TextDecoder().decode((await this.appChangeReply(res)).payload))
  }

  /** Disconnect an app. Answers, and takes `pubkey`, as `updateSlot` does. */
  async revokeSlot(masterSlot: number, slotIndex: number, pubkey?: string | null): Promise<Frame> {
    return this.appChangeReply(this.piMode
      ? await this.changePiApp('revoke', masterSlot, slotIndex, pubkey)
      : await this.sendAppChange('DELETE', `/api/slots/${masterSlot}/${slotIndex}`))
  }

  /** Clear all approved and pending clients for a Pi instance. Not used in heartwooddMode. */
  async clearClients(masterSlot: number): Promise<Frame> {
    if (this.heartwooddMode) {
      // heartwoodd uses per-slot revocation; no bulk clear endpoint.
      return { type: FrameType.NACK as FrameTypeValue, payload: new Uint8Array(0) }
    }
    if (this.piMode) {
      const inst = this.instanceForSlot(masterSlot)
      const res = await this.apiFetch(`${this.baseUrl}/api/instance/${inst}/clients/clear`, {
        method: 'POST',
      })
      const type = res.ok ? FrameType.ACK : FrameType.NACK
      return { type: type as FrameTypeValue, payload: new Uint8Array(0) }
    }
    // ESP32 mode: revoke one by one (no bulk clear endpoint)
    return { type: FrameType.NACK as FrameTypeValue, payload: new Uint8Array(0) }
  }

  /** Approve a pending client by pubkey (Pi mode). */
  async approveClient(masterSlot: number, pubkey: string, label?: string): Promise<boolean> {
    const inst = this.instanceForSlot(masterSlot)
    const res = await this.apiFetch(`${this.baseUrl}/api/instance/${inst}/clients/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey, label }),
    })
    return res.ok
  }

  /**
   * Change an app's name or permissions. An ACK is a yes, and a NACK is the
   * signer's own refusal, with its reason where the bridge passes that on.
   * Anything else throws: the signer was not asked, or its answer is not
   * known, and a NACK would tell the owner that nothing changed.
   *
   * `pubkey` names the app on a Pi, where the index is only its place in a list
   * that shifts as apps come and go.
   */
  async updateSlot(masterSlot: number, slotIndex: number, changes: Record<string, unknown>, pubkey?: string | null): Promise<Frame> {
    // A bridge that names its signer also passes on which persona an app uses.
    const fields = this.piMode ? PI_APP_FIELDS : this.getsSignerBack ? [...APP_FIELDS, 'bound_identity'] : APP_FIELDS
    if (Object.keys(changes).some((field) => !fields.includes(field))) {
      throw new Error('This bridge does not support that change, so nothing was changed.')
    }
    if (!this.piMode) return this.appChangeReply(await this.sendAppChange('PUT', `/api/slots/${masterSlot}/${slotIndex}`, changes))
    // A Pi changes an app by approving it again, which replaces its whole
    // record, and an app with no kind list may sign every kind. So what is not
    // changing is sent back as it was.
    return this.appChangeReply(await this.changePiApp('approve', masterSlot, slotIndex, pubkey, (app) => {
      // Sapwood asks for every kind with an empty list. A Pi reads that as none.
      const all = Array.isArray(changes.allowed_kinds) && changes.allowed_kinds.length === 0
      const kinds = all ? undefined : changes.allowed_kinds ?? app.allowedKinds ?? app.allowed_kinds
      return { label: changes.label ?? app.label, allowed_kinds: kinds ?? undefined }
    }))
  }

  private async appChangeReply(res: Response): Promise<Frame> {
    if (res.ok) return { type: FrameType.ACK as FrameTypeValue, payload: new Uint8Array(0) }
    if (res.status === 423) throw new Error(SIGNER_BUSY)
    if (res.status === 504) {
      throw new Error(`The signer did not answer, so the change may or may not have been made. ${this.getsSignerBack
        ? 'Check the app list once the bridge has it back.'
        : 'Restart the bridge program on the computer it runs on, then check the app list.'}`)
    }
    const body = await res.json().catch(() => null) as { error?: unknown; reconnecting?: unknown } | null
    if (body?.reconnecting === true) throw new Error('The bridge is waiting for its signer to come back, so this change was not sent. Try again in a moment.')
    const why = typeof body?.error === 'string' ? body.error : ''
    if (res.status === 422 && why) return this.nackWith(why)
    // How bridges report a refusal that came without a reason, or whose reason
    // they keep to themselves.
    if (res.status === 403 || why === 'ESP32 sent NACK') return this.nackWith(null)
    throw new Error(`The bridge could not confirm the change: ${why || `HTTP ${res.status}`}. Check the app list before trying again.`)
  }

  private async sendAppChange(method: string, path: string, body?: unknown): Promise<Response> {
    try {
      return await this.fetchInTurn(path, body === undefined ? { method }
        : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    } catch (e) {
      // `fetch` fails with a TypeError when the connection does, which may be
      // after the bridge took the request.
      throw e instanceof TypeError
        ? new Error('The connection to the bridge was lost, so the change may or may not have been made. Reconnect, then check the app list.')
        : e
    }
  }

  /** Find an app in a Pi's list, then send the change with its key. */
  private async changePiApp(
    action: 'approve' | 'revoke', masterSlot: number, slotIndex: number, pubkey?: string | null,
    fields: (app: Record<string, unknown>) => object = () => ({}),
  ): Promise<Response> {
    const clients = `/api/instance/${this.instanceForSlot(masterSlot)}/clients`
    const list = await this.fetch(clients)
    if (!list.ok) return list
    const approved = (await list.json()).approved ?? {}
    const key = pubkey ?? Object.keys(approved)[slotIndex]
    const app = key ? approved[key] : undefined
    if (!app) throw new Error('The bridge no longer lists this app, so nothing was changed.')
    return this.sendAppChange('POST', `${clients}/${action}`, { pubkey: key, ...fields(app) })
  }

  /** Fetch connect slots (Pi mode) — returns array of { label, secret, bunker_uri, clients }. */
  async getConnectSlots(masterSlot: number): Promise<{ label: string; secret: string; bunker_uri: string; clients: string[] }[]> {
    if (!this.piMode) return []
    const inst = this.instanceForSlot(masterSlot)
    const res = await this.apiFetch(`${this.baseUrl}/api/instance/${inst}/slots`)
    if (!res.ok) return []
    return res.json()
  }

  async getSlotUri(masterSlot: number, slotIndex: number): Promise<string> {
    const res = await this.fetchInTurn(`/api/slots/${masterSlot}/${slotIndex}/uri`).catch((e: unknown) => {
      throw e instanceof TypeError ? new Error(BRIDGE_LOST) : e
    })
    if (res.status === 423) throw new Error(SIGNER_BUSY)
    const body = await res.json().catch(() => null) as { bunker_uri?: unknown; error?: unknown } | null
    if (res.ok && typeof body?.bunker_uri === 'string' && body.bunker_uri) return body.bunker_uri
    throw new Error(`The bridge could not get the link: ${typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`}.`)
  }

  async factoryReset(): Promise<Frame> {
    const res = await this.fetch('/api/device/factory-reset', { method: 'POST' })
    if (res.ok) return { type: FrameType.ACK as FrameTypeValue, payload: new Uint8Array(0) }
    return this.nackWith(await this.refusalReason(res))
  }

  async bridgeInfo(): Promise<Record<string, unknown>> {
    const res = await this.fetch('/api/bridge/info')
    return res.json()
  }

  async otaUpload(firmware: ArrayBuffer, signatureHex?: string): Promise<void> {
    const res = await this.apiFetch(`${this.baseUrl}/api/device/ota`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        // The release signature rides a header; the daemon forwards it to the
        // device in OTA_BEGIN (signature-enforcing firmware refuses without it).
        ...(signatureHex ? { 'X-Firmware-Signature': signatureHex } : {}),
      },
      body: firmware,
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
      throw new Error((body as Record<string, string>).error ?? `OTA failed: ${res.status}`)
    }
  }

  async bridgeRestart(): Promise<void> {
    await this.fetch('/api/bridge/restart', { method: 'POST' })
    this.endSession()
  }

  /** Fetch pending approval requests. */
  async fetchApprovals(): Promise<PendingApproval[]> {
    if (!this.heartwooddMode) return []
    try {
      const res = await this.fetch('/api/approvals')
      if (!res.ok) return []
      return res.json()
    } catch { return [] }
  }

  /** Approve or deny a pending request. On failure, `error` carries the
   *  daemon's reason where it gave one. */
  async resolveApproval(id: string, action: 'approve' | 'deny'): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.heartwooddMode) return { ok: false, error: 'Not connected to a bridge' }
    try {
      const res = await this.fetch(`/api/approvals/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      if (res.ok) return { ok: true }
      let reason = ''
      try {
        const body = await res.json() as { error?: unknown; message?: unknown }
        const text = body.error ?? body.message
        if (typeof text === 'string') reason = text
      } catch { /* no JSON body */ }
      return { ok: false, error: reason || `HTTP ${res.status}` }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Request failed' }
    }
  }

  // --- The backups heartwoodd makes itself ---

  /** Null if the bridge makes none, or is too old to say. Null for a software
   *  signer too: it keeps its pairings in the same file as its keys, and a backup
   *  goes back only on keys it still has, so one is no use once that is lost. */
  async fetchBackup(): Promise<BridgeBackup | null> {
    if (!this.heartwooddMode || this.software || this.silentOnBackups) return null
    const session = this.session
    const res = await this.fetch('/api/backup/status')
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`)
    const said = await res.json().catch(() => null) as { passphrase_state?: unknown; last_modified?: unknown } | null
    const [passphrase, made] = [said?.passphrase_state, said?.last_modified]
    if (passphrase !== 'set' && passphrase !== 'none' && passphrase !== 'unreadable') {
      if (session === this.session) this.silentOnBackups = true
      return null
    }
    return { passphrase, madeAt: typeof made === 'number' && made > 0 ? made * 1000 : null }
  }

  /** Set the passphrase, or change it from `current`. */
  async setBackupPassphrase(passphrase: string, current?: string): Promise<void> {
    const res = await this.fetch('/api/backup/passphrase', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ old_passphrase: current, new_passphrase: passphrase }),
    }).catch((e: unknown) => {
      throw e instanceof TypeError ? new Error('The connection to the bridge was lost, so the passphrase may or may not have been saved. Connect again to see.') : e
    })
    if (res.ok) return
    const { why } = await this.whyNot(res)
    throw new Error(why === 'old passphrase does not match' ? 'That is not the current passphrase, so nothing was changed.'
      : why.startsWith('wrong passphrase') ? 'The last backup was made with another passphrase, so it cannot be moved to a new one, and nothing was changed. Press “Back up now” to replace it, then try again.'
      : `The bridge could not save the passphrase: ${why}.`)
  }

  /** Have the bridge make a backup now. A NACK is the signer's own refusal, as
   *  for `updateSlot`. */
  async backUpNow(): Promise<Frame> {
    const res = await this.fetchInTurn('/api/backup/export', { method: 'POST' }).catch((e: unknown) => {
      throw e instanceof TypeError ? new Error(BRIDGE_LOST) : e
    })
    if (res.ok) return { type: FrameType.ACK as FrameTypeValue, payload: new Uint8Array(0) }
    if (res.status === 423) throw new Error(SIGNER_BUSY)
    const { why, trouble } = await this.whyNot(res)
    if (res.status === 422) return this.nackWith(why)
    if (why === 'ESP32 sent NACK') return this.nackWith(null)
    throw new Error(trouble ?? `The bridge could not make it: ${why}.`)
  }

  // --- Internal ---

  private async fetch(path: string, init?: RequestInit): Promise<Response> {
    if (!this._connected && !path.includes('bridge/info')) {
      throw new Error('Not connected')
    }
    return this.apiFetch(`${this.baseUrl}${path}`, init)
  }

  /** `fetch`, but wait while the signer is busy. A bridge that says so has not
   *  passed the request on, so it is safe to send again. heartwoodd has a board
   *  ask for a backup after each change to an app, and until that card goes the
   *  board takes nothing else. */
  private async fetchInTurn(path: string, init?: RequestInit): Promise<Response> {
    const session = this.session
    const giveUp = Date.now() + BUSY_WAIT_MS
    let res = await this.fetch(path, init)
    // A Pi may say this because it is locked, and waiting does not unlock it.
    if (res.status !== 423 || this.piMode) return res
    this.countWaiting(1)
    try {
      while (res.status === 423 && Date.now() < giveUp) {
        await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS))
        // It was meant for the bridge it began with.
        if (session !== this.session) throw new Error('The bridge connection changed before this was sent. Try again.')
        res = await this.fetch(path, init)
      }
      return res
    } finally {
      this.countWaiting(-1)
    }
  }

  private countWaiting(change: 1 | -1): void {
    this.waiting += change
    this.emit({ kind: 'busy', busy: this.waiting > 0 })
  }

  /** Raw fetch with auth headers merged and 401 surfaced as auth-required.
   *  The token itself is never logged or included in errors.
   *  `opts.skipAuth` forces an unauthenticated request (used for the first
   *  probe of an origin, before it has identified as a Heartwood bridge). */
  private async apiFetch(url: string, init?: RequestInit, opts?: { skipAuth?: boolean }): Promise<Response> {
    const auth = opts?.skipAuth ? {} : this.authHeaders()
    const mergedHeaders = {
      ...auth,
      ...(init?.headers as Record<string, string> | undefined),
    }
    const session = this.session
    const res = await fetch(url, { ...init, headers: mergedHeaders })
    if (res.status === 401) {
      // From a session that has ended, it says nothing of the token used since.
      if (session === this.session) this.handleUnauthorized('Authorization' in auth)
      return res
    }
    return this.handleBusy(res)
  }

  private handleBusy(res: Response): Response {
    if (res.status === 423) {
      // Device busy (serial lock held by relay handler). Silently skip —
      // the next poll cycle will retry. Not an error worth surfacing.
      return new Response('{}', { status: 423 })
    }
    return res
  }

  /** Report a read that threw. One the bridge did not answer ends the session. */
  private readFailed(emit: (event: HttpEvent) => boolean, e: unknown, masterSlot?: number): void {
    // `fetch` fails with a TypeError when the connection does. The words differ
    // from browser to browser.
    if (!(e instanceof TypeError)) {
      emit({ kind: 'read-failed', message: e instanceof Error ? e.message : 'Request failed', masterSlot })
    } else if (emit({ kind: 'read-failed', message: BRIDGE_LOST })) {
      this.endSession()
    }
  }

  /** Report why heartwoodd has no list to give. Nothing is said while the signer
   *  is busy, of a token, which is asked for elsewhere, or of what the bridge
   *  does not offer. */
  private async reportTrouble(emit: (event: HttpEvent) => boolean, res: Response, masterSlot?: number): Promise<void> {
    if ([401, 404, 423].includes(res.status)) return
    const { why, trouble } = await this.whyNot(res)
    emit({ kind: 'read-failed', message: trouble ?? `The bridge could not read the signer: ${why}.`, masterSlot })
  }

  /** What heartwoodd gives as its reason, and what that comes to if it cannot
   *  use its signer. */
  private async whyNot(res: Response): Promise<{ why: string; trouble: string | null }> {
    const body = await res.json().catch(() => null) as { error?: unknown; reconnecting?: unknown } | null
    const why = typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`
    const lost = this.getsSignerBack || body?.reconnecting === true ? SIGNER_RETURNING : SIGNER_SILENT
    const trouble = res.status === 503 && why.includes('locked') ? BRIDGE_LOCKED
      : res.status === 503 && why.includes('refuses') ? SIGNER_REFUSES
      : res.status === 503 || res.status === 504 || why.startsWith('serial ') ? lost
      : null
    return { why, trouble }
  }
}

export const httpTransport = new HttpTransport()
