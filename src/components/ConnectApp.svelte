<script lang="ts">
  // The "connect an app" guided flow — the one task the admin Home makes trivial.
  //   name → what it can do (presets) → a QR to scan into the app.
  // Wraps the existing mgmt actions (mgmtCreateClient / mgmtUpdateClient) so it
  // works identically over WiFi (relay) and USB. Logic lives in connect-flow.ts
  // and client-presets.ts (both pure + unit-tested); this holds the reactive UI.
  import { qrSvg } from '../lib/qr.js'
  import {
    device, forgetSlotsUnless, mgmtCreateClient, mgmtNostrconnect, supportsPairingIdentity,
  } from '../lib/device.svelte.js'
  import { isLocked } from '../lib/locked.js'
  import { COMMON_KINDS, kindLabel, riskColour } from '../lib/kinds.js'
  import { nameError, canCreate, type ConnectStep } from '../lib/connect-flow.js'
  import { clampLabel, labelCounter } from '../lib/slot-label.js'
  import {
    parseNostrConnectURI, isValidNostrConnect, permissionsToClientPolicy,
    describeNostrConnectPermissions, describeNostrConnectMethods,
    requestedKindRows, sharedRelay,
  } from '../lib/nostrconnect.js'
  import { identityKey } from '../lib/identity-key.js'
  import { identityName } from '../lib/identity-names.svelte.js'
  import { nip19 } from 'nostr-tools'
  import {
    PERMISSION_PRESETS, resolvePolicy, type PresetId,
  } from '../lib/client-presets.js'
  import { updateCard } from '../lib/button-prompt.js'
  import { copyText } from '../lib/clipboard.js'
  import { bunkerHasRelay, bunkerRelayHosts } from '../lib/bunker.js'

  interface Props {
    /** Called after the operator finishes (dismisses the result). */
    ondone?: () => void
    /** Open the signer's relay settings. Omitted where they cannot be changed. */
    onrelays?: () => void
  }
  let { ondone, onrelays }: Props = $props()

  let open = $state(false)
  let step = $state<ConnectStep | 'nc-paste' | 'nc-done'>('name')
  let name = $state('')
  let presetId = $state<PresetId>('posting')
  let customKinds = $state<number[]>([])
  let customKindInput = $state('')
  let customKindError = $state<string | null>(null)
  let creating = $state(false)
  let error = $state<string | null>(null)

  // The created connection — the one time the bunker URI/secret is shown.
  let created = $state<{ bunker_uri: string; secret: string } | null>(null)
  let copied = $state(false)

  /** A signer with a button, on this computer's cable or a bridge's. */
  const asksForHold = $derived(device.mode === 'serial' || (device.mode === 'http' && !device.softwareSigner))
  const locked = $derived(isLocked(device))
  // Which identity the new connection is ADDRESSED to — selectable on every
  // transport, personas included (D2): a persona row shares its owner's slot
  // table, so picking one keeps the owning master as the management target
  // and re-addresses only the pairing endpoint. A bridge too old to name its
  // signer would lose which one the app uses, so none is offered over it.
  const identities = $derived((device.masters ?? []).filter((m) => !m.persona || device.mode !== 'http' || device.bridgeSigner))
  const identityCount = $derived(identities.length)
  let chosenKey = $state<string | null>(null)
  const activeIdentity = $derived(
    identities.find((m) => identityKey(m) === chosenKey)
    ?? identities.find((m) => !m.persona && m.slot === device.selectedSlot)
    ?? identities[0] ?? null,
  )
  const personaEndpointHex = $derived.by(() => {
    if (!activeIdentity?.persona) return null
    try {
      const d = nip19.decode(activeIdentity.npub)
      return d.type === 'npub' ? (d.data as string).toLowerCase() : null
    } catch { return null }
  })
  function pickIdentity(e: Event) {
    const key = (e.currentTarget as HTMLSelectElement).value
    chosenKey = key
    const row = identities.find((m) => identityKey(m) === key)
    // Persona rows carry the OWNING master's slot, so this always lands the
    // management session on the right master.
    if (row) { forgetSlotsUnless(row.slot); device.selectedSlot = row.slot }
  }
  const identityLabel = (m: { label?: string | null; slot: number; persona?: boolean; npub: string }) =>
    m.persona
      ? `${identityName(m) || m.npub.slice(0, 12)} — persona`
      : identityName(m) || `slot ${m.slot}`
  // The nostrconnect flow cannot re-address locally (the signer must AUTHOR
  // the connect ACK as the persona), so personas are offered there only on
  // pairing_identity_v1 firmware.
  const ncIdentities = $derived(identities.filter((m) => !m.persona || supportsPairingIdentity()))
  const ncActiveIdentity = $derived(
    activeIdentity && (!activeIdentity.persona || supportsPairingIdentity())
      ? activeIdentity
      : identities.find((m) => !m.persona && m.slot === device.selectedSlot)
        ?? identities.find((m) => !m.persona) ?? null,
  )
  const ncPersonaEndpointHex = $derived.by(() => {
    if (!ncActiveIdentity?.persona) return null
    try {
      const d = nip19.decode(ncActiveIdentity.npub)
      return d.type === 'npub' ? (d.data as string).toLowerCase() : null
    } catch { return null }
  })
  const qr = $derived(created?.bunker_uri ? qrSvg(created.bunker_uri) : '')
  const commonKindSet = new Set(COMMON_KINDS.map((k) => k.kind))
  const customExtraKinds = $derived(customKinds.filter((k) => !commonKindSet.has(k)).sort((a, b) => a - b))

  // nostrconnect (client-initiated): the app hands US a link. Relay-only — the
  // signer must be on the relay to publish the connect reply.
  const canNostrconnect = $derived(device.mode === 'relay')
  let ncUri = $state('')
  let ncPairing = $state(false)
  let ncError = $state<string | null>(null)
  let ncPaired = $state<{ appName: string } | null>(null)
  const ncReq = $derived(isValidNostrConnect(ncUri) ? parseNostrConnectURI(ncUri.trim()) : null)
  const ncPermissions = $derived(ncReq ? permissionsToClientPolicy(ncReq.perms) : null)
  const ncKindRows = $derived(ncPermissions ? requestedKindRows(ncPermissions) : [])
  const ncDot = (risk: string) => (risk === 'unknown' ? '#666' : riskColour(risk as 'low' | 'medium' | 'high'))
  const ncSharedRelay = $derived(ncReq ? sharedRelay(ncReq.relays, device.relays) : null)
  const ncRelayShared = $derived(ncSharedRelay !== null)
  // No overlap is no longer fatal: the signer can dial the app's relay and keep
  // it as a pinned session. It only refuses when it is already at capacity.
  const ncJoinRelay = $derived(ncReq && !ncRelayShared ? ncReq.relays[0] ?? null : null)
  let ncJoined = $state(false)

  function reset() {
    step = 'name'
    name = ''
    presetId = 'posting'
    customKinds = []
    customKindInput = ''
    customKindError = null
    error = null
    created = null
    chosenKey = null
    ncUri = ''
    ncError = null
    ncPaired = null
    ncJoined = false
  }

  function start() {
    reset()
    open = true
  }

  function cancel() {
    open = false
    reset()
  }

  function toggleKind(kind: number) {
    customKinds = customKinds.includes(kind)
      ? customKinds.filter((k) => k !== kind)
      : [...customKinds, kind].sort((a, b) => a - b)
  }

  function parseKind(value: string): number | null {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const kind = Number(trimmed)
    return Number.isSafeInteger(kind) ? kind : null
  }

  function addCustomKind() {
    const kind = parseKind(customKindInput)
    if (kind === null) {
      customKindError = 'Enter a kind number'
      return
    }
    customKindInput = ''
    customKindError = null
    if (!customKinds.includes(kind)) {
      customKinds = [...customKinds, kind].sort((a, b) => a - b)
    }
  }

  async function create() {
    if (!canCreate(name)) { error = nameError(name); return }
    if (presetId === 'custom' && customKinds.length === 0) {
      error = 'Choose at least one kind, or choose Everything.'
      return
    }
    creating = true
    error = null
    try {
      // The complete method + kind ceiling is committed before a usable secret
      // is returned, so a failed restriction can never become a broad link.
      const res = await mgmtCreateClient(
        name.trim(),
        resolvePolicy(presetId, customKinds),
        personaEndpointHex ?? undefined,
      )

      created = { bunker_uri: res.bunker_uri, secret: res.secret }
      step = 'result'
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not create the connection.'
    } finally {
      creating = false
    }
  }

  async function copyLink() {
    if (!created?.bunker_uri) return
    const ok = await copyText(created.bunker_uri)
    if (ok) {
      copied = true
      setTimeout(() => (copied = false), 1600)
    }
  }

  async function pairNostrconnect() {
    if (!ncReq || !ncPermissions || ncPermissions.issues.length > 0) return
    ncPairing = true
    ncError = null
    try {
      // Always name the relay the app actually listens on: the connect ACK
      // must be published THERE, not merely on whichever session the signer
      // happened to receive this request over.
      const ackRelay = ncJoinRelay ?? ncSharedRelay
      const res = await mgmtNostrconnect({
        clientPubkey: ncReq.clientPubkey,
        secret: ncReq.secret,
        label: ncReq.appName,
        policy: ncPermissions.policy,
        ...(ackRelay ? { relay: ackRelay } : {}),
        ...(ncPersonaEndpointHex ? { identityHex: ncPersonaEndpointHex } : {}),
      })
      ncJoined = res.joined_relay
      ncPaired = { appName: ncReq.appName }
      step = 'nc-done'
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not pair the app.'
      ncError = msg.includes('relay_capacity')
        ? `Your signer already serves its maximum relays, so it cannot join ${ncJoinRelay}. Point the app at ${device.relays[0] ?? 'your signer’s relay'} instead, or remove a connected app that pinned a relay.`
        : msg
    } finally {
      ncPairing = false
    }
  }

  function finish() {
    open = false
    reset()
    ondone?.()
  }
</script>

{#if !open}
  {#if !locked}
    <button class="hero" onclick={start}>
      <span class="hero-plus">+</span>
      <span class="hero-text">
        <span class="hero-title">Connect an app</span>
        <span class="hero-sub">Let a Nostr app sign with this device</span>
      </span>
      <span class="hero-arrow">→</span>
    </button>
  {/if}
{:else}
  <section class="flow" aria-label="Connect an app">
    {#if step === 'name'}
      <h3 class="flow-title">What are you connecting?</h3>
      <p class="hint">Give it a name you will recognise: the app and where it runs.</p>
      <input
        type="text"
        class="field-input"
        bind:value={name}
        oninput={() => { name = clampLabel(name) }}
        placeholder="e.g. Damus on my phone"
        onkeydown={(e) => { if (e.key === 'Enter' && canCreate(name)) step = 'permissions' }}
        disabled={creating}
      />
      <p class="hint-bytes">{labelCounter(name)}</p>
      {#if identityCount > 1}
        <!-- The signer holds several identities: the app binds to exactly one,
             so the choice belongs here in the first step, not hidden away.
             Works over USB and WiFi alike, personas included (D2 — the link
             is re-addressed to the persona's own pubkey). -->
        <label class="field flow-note">
          <span class="field-label">It will sign as</span>
          <select class="field-input" value={activeIdentity ? identityKey(activeIdentity) : ''} onchange={pickIdentity} disabled={creating}>
            {#each identities as m (identityKey(m))}
              <option value={identityKey(m)}>{identityLabel(m)}</option>
            {/each}
          </select>
        </label>
      {/if}
      {#if error}<p class="error-text">{error}</p>{/if}
      <div class="flow-actions">
        <button class="btn btn-ghost" onclick={cancel}>Cancel</button>
        <button class="btn btn-primary" disabled={!canCreate(name)} onclick={() => { error = null; step = 'permissions' }}>
          Continue
        </button>
      </div>
      {#if canNostrconnect}
        <button class="nc-entry" onclick={() => { ncError = null; step = 'nc-paste' }}>
          Have a connect link from the app? Paste it →
        </button>
      {/if}

    {:else if step === 'permissions'}
      <h3 class="flow-title">What can “{name.trim()}” do?</h3>
      <p class="hint">You can change this later under Advanced.</p>
      <div class="presets">
        {#each PERMISSION_PRESETS as preset (preset.id)}
          <button
            class="preset"
            class:selected={presetId === preset.id}
            onclick={() => (presetId = preset.id)}
          >
            <span class="preset-radio" class:on={presetId === preset.id}></span>
            <span class="preset-body">
              <span class="preset-label">{preset.label}</span>
              <span class="preset-desc">{preset.description}</span>
            </span>
          </button>
        {/each}
      </div>

      {#if presetId === 'custom'}
        <div class="kind-grid">
          {#each COMMON_KINDS as ki (ki.kind)}
            <button
              class="kind-chip"
              class:on={customKinds.includes(ki.kind)}
              onclick={() => toggleKind(ki.kind)}
            >{ki.label}</button>
          {/each}
        </div>
        {#if customExtraKinds.length > 0}
          <div class="selected-custom-kinds">
            {#each customExtraKinds as kind}
              <button class="custom-kind-chip" onclick={() => toggleKind(kind)}>
                {kindLabel(kind)}
              </button>
            {/each}
          </div>
        {/if}
        <div class="custom-kind">
          <input
            class="custom-kind-input"
            value={customKindInput}
            placeholder="Custom kind number"
            inputmode="numeric"
            pattern="[0-9]*"
            aria-label="Custom kind number"
            oninput={(e) => { customKindInput = (e.target as HTMLInputElement).value; customKindError = null; error = null }}
            onkeydown={(e) => { if (e.key === 'Enter') addCustomKind() }}
          />
          <button class="btn btn-secondary btn-sm" disabled={!customKindInput.trim()} onclick={addCustomKind}>Add kind</button>
        </div>
        {#if customKindError}<p class="error-text">{customKindError}</p>{/if}
      {/if}

      {#if asksForHold}
        <p class="hint-sm flow-note">Your signer asks you to approve this. When it shows “{updateCard(name.trim())}”, hold its button for 2 seconds. The app's first signature is approved the same way.</p>
      {:else if device.softwareSigner}
        <p class="hint-sm flow-note">Your signer does this without asking you. Anything else the app asks for waits for your approval in Sapwood.</p>
      {/if}
      {#if identityCount > 1 && activeIdentity}
        <!-- Echo the choice made on the first step so it is visible at the
             moment of creation too. -->
        <p class="hint-sm flow-note">“{name.trim()}” will sign as <strong>“{identityLabel(activeIdentity)}”</strong>.</p>
      {/if}
      {#if error}<p class="error-text">{error}</p>{/if}
      <div class="flow-actions">
        <button class="btn btn-ghost" onclick={() => { error = null; step = 'name' }} disabled={creating}>Back</button>
        <button class="btn btn-primary" onclick={create} disabled={creating}>
          {creating ? (device.awaitingButton || device.signerBusy ? 'Waiting for your signer…' : 'Creating…') : 'Create connection'}
        </button>
      </div>

    {:else if step === 'result' && created}
      <div class="result-head">
        <span class="result-dot"></span>
        <h3 class="flow-title">Connection ready</h3>
      </div>
      {#if created.bunker_uri && bunkerHasRelay(created.bunker_uri)}
        <p class="hint">Scan this with the app, or copy the link and paste it in to finish pairing.{#if identityCount > 1 && activeIdentity}&#32;It signs as <strong>“{identityLabel(activeIdentity)}”</strong>.{/if}</p>
        <div class="qr">{@html qr}</div>
        <div class="uri-box copy-uri">
          <code>{created.bunker_uri}</code>
        </div>
        <button class="btn btn-secondary copy-link" class:copied onclick={copyLink}>{copied ? 'Link copied ✓' : 'Copy link'}</button>
        <p class="hint-sm">Treat this link like a password: it lets this one app connect and sign within
          the permissions you set, nothing else on your signer. You can copy it again from the app's
          card below; the signer remembers each client key that connects with it.</p>
        <p class="hint-sm">The app reaches your signer through {bunkerRelayHosts(created.bunker_uri).join(', ')}.
          {#if onrelays}<button class="btn-link" onclick={onrelays}>Manage relays</button>{/if}</p>
      {:else}
        <p class="warn-text">
          Created, but the link names no relay, so a remote app like Primal cannot reach the signer
          (it reports “no relays specified”). Set the signer's relays under Advanced › Device › Network,
          then reopen the connection. The secret is
          <code class="inline-secret">{created.secret}</code>.
          {#if onrelays}<button class="btn-link" onclick={onrelays}>Manage relays</button>{/if}
        </p>
      {/if}
      <div class="flow-actions">
        <button class="btn btn-primary" onclick={finish}>Done</button>
      </div>

    {:else if step === 'nc-paste'}
      <h3 class="flow-title">Paste the app's connect link</h3>
      <p class="hint">Some apps offer a <code>nostrconnect://</code> link or QR to connect a signer.
        Paste it here and your signer pairs with it, no link to copy back.</p>
      {#if ncIdentities.length > 1}
        <!-- This entry point skips the name step, so the identity choice must
             be offered here too: the pairing binds the app to exactly one.
             Personas appear only on firmware that can author the connect ACK
             as the persona (pairing_identity_v1). -->
        <label class="field nc-identity">
          <span class="field-label">It will sign as</span>
          <select class="field-input" value={ncActiveIdentity ? identityKey(ncActiveIdentity) : ''} onchange={pickIdentity} disabled={ncPairing}>
            {#each ncIdentities as m (identityKey(m))}
              <option value={identityKey(m)}>{identityLabel(m)}</option>
            {/each}
          </select>
        </label>
      {/if}
      <textarea
        class="field-input nc-input"
        bind:value={ncUri}
        rows="3"
        placeholder="nostrconnect://..."
        autocomplete="off"
        spellcheck="false"
      ></textarea>
      {#if ncUri.trim() && !ncReq}
        <p class="error-text">That does not look like a valid nostrconnect link.</p>
      {/if}
      {#if ncReq}
        <div class="nc-summary" class:bad={!ncRelayShared && !ncJoinRelay}>
          <p class="nc-app">{ncReq.appName}{#if ncReq.appUrl} · <span class="nc-url">{ncReq.appUrl}</span>{/if}</p>
          {#if ncRelayShared}
            <p class="hint-sm">Pairs on <code>{ncSharedRelay}</code>, a relay you and the app share. Your signer will send the connection reply there.</p>
          {:else if ncJoinRelay}
            <p class="hint-sm">This app listens on <code>{ncJoinRelay}</code>, which your signer does not
              serve yet. Your signer will join that relay and keep serving it for this app.</p>
          {:else}
            <p class="warn-text">This link names no usable relay, so the pairing cannot reach the app.</p>
          {/if}
          {#if ncPermissions}
            {#if ncKindRows.length > 0}
              <p class="hint-sm"><strong>Automatic access:</strong> sign the event kinds below{#if describeNostrConnectMethods(ncPermissions)}; {describeNostrConnectMethods(ncPermissions)}{/if}.</p>
              <div class="nc-kind-rows">
                {#each ncKindRows as row (row.kind)}
                  <span class="nc-kind-chip" data-risk={row.risk} title={`kind ${row.kind} · ${row.risk === 'unknown' ? 'not in the kind registry' : `${row.risk} risk`}`}>
                    <span class="nc-risk-dot" style={`background:${ncDot(row.risk)}`}></span>{row.label}
                    <span class="nc-kind-num">{row.kind}</span>
                  </span>
                {/each}
              </div>
            {:else}
              <p class="hint-sm"><strong>Automatic access:</strong> {describeNostrConnectPermissions(ncPermissions)}.</p>
            {/if}
            {#each ncPermissions.issues as issue}
              <p class="warn-text">{issue}</p>
            {/each}
          {/if}
        </div>
      {/if}
      {#if ncError}<p class="error-text">{ncError}</p>{/if}
      <div class="flow-actions">
        <button class="btn btn-ghost" onclick={() => { step = 'name'; ncError = null }} disabled={ncPairing}>Back</button>
        <button class="btn btn-primary" disabled={!ncReq || !ncPermissions || ncPermissions.issues.length > 0 || (!ncRelayShared && !ncJoinRelay) || ncPairing} onclick={pairNostrconnect}>
          {ncPairing ? 'Pairing…' : 'Pair this app'}
        </button>
      </div>

    {:else if step === 'nc-done' && ncPaired}
      <div class="result-head">
        <span class="result-dot"></span>
        <h3 class="flow-title">Paired “{ncPaired.appName}”</h3>
      </div>
      <p class="hint">Your signer sent the connection reply. The app should show as connected now, and
        appears under your connected apps.{#if ncIdentities.length > 1 && ncActiveIdentity}&#32;It signs as <strong>“{identityLabel(ncActiveIdentity)}”</strong>.{/if}</p>
      {#if ncJoined}
        <p class="hint-sm">Your signer joined the app's relay and keeps serving it while this
          connection exists. Removing the app releases the relay.</p>
      {/if}
      <div class="flow-actions">
        <button class="btn btn-primary" onclick={finish}>Done</button>
      </div>
    {/if}
  </section>
{/if}

<style>
  /* Hero call-to-action */
  .hero {
    display: flex;
    align-items: center;
    gap: 1rem;
    width: 100%;
    text-align: left;
    background: var(--green);
    color: #050505;
    border: none;
    border-radius: 8px;
    padding: 1.1rem 1.4rem;
    cursor: pointer;
    font-family: inherit;
    transition: background 0.15s, box-shadow 0.15s;
  }
  .hero:hover { background: #00ff88; box-shadow: var(--green-glow); }
  .hero-plus { font-size: 1.8rem; font-weight: 700; line-height: 1; }
  .hero-text { display: flex; flex-direction: column; gap: 0.15rem; flex: 1; }
  .hero-title { font-size: 1.1rem; font-weight: 700; }
  .hero-sub { font-size: 0.82rem; opacity: 0.75; }
  .hero-arrow { font-size: 1.3rem; font-weight: 700; }

  /* The flow */
  .flow {
    background: var(--surface-raised);
    border: 1px solid var(--border-bright);
    border-radius: 8px;
    padding: 1.4rem;
  }
  .flow-title { font-size: 1.1rem; font-weight: 600; color: #fff; margin: 0 0 0.35rem; }
  /* .hint/.hint-sm default to zero or generic top margin; this flow stacks
     them after other elements so they need a little breathing room above. */
  .flow-note { margin-top: 0.9rem; }
  .inline-secret { color: var(--green); word-break: break-all; user-select: all; }

  /* nostrconnect door + paste summary */
  .nc-entry {
    display: block; width: 100%; margin-top: 0.8rem; padding: 0.55rem 0;
    background: none; border: none; border-top: 1px solid var(--border);
    color: var(--text-dim); cursor: pointer; font-family: inherit; font-size: 0.82rem; text-align: center;
  }
  .nc-entry:hover { color: var(--green); }
  .nc-input { resize: vertical; }
  .nc-identity { margin-bottom: 0.7rem; }
  .nc-summary {
    margin-top: 0.7rem; padding: 0.7rem 0.85rem; border-radius: 6px;
    border: 1px solid var(--green-dim); background: #08130d;
  }
  .nc-summary.bad { border-color: #3a3320; background: #120f06; }
  .nc-app { font-size: 0.92rem; font-weight: 600; color: #fff; margin: 0 0 0.3rem; }
  .nc-url { font-weight: 400; color: var(--text-dim); font-size: 0.8rem; word-break: break-all; }

  .presets { display: flex; flex-direction: column; gap: 0.5rem; }
  .preset {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    text-align: left;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.8rem 1rem;
    cursor: pointer;
    font-family: inherit;
    transition: border-color 0.12s, background 0.12s;
  }
  .preset:hover { border-color: #444; }
  .preset.selected { border-color: var(--green-dim); background: #08130d; }
  .preset-radio {
    width: 14px; height: 14px; border-radius: 50%; flex-shrink: 0; margin-top: 0.2rem;
    border: 2px solid #444; transition: all 0.12s;
  }
  .preset-radio.on { border-color: var(--green); background: var(--green); box-shadow: var(--green-glow); }
  .preset-body { display: flex; flex-direction: column; gap: 0.2rem; }
  .preset-label { font-size: 0.95rem; font-weight: 600; color: #fff; }
  .preset-desc { font-size: 0.8rem; color: var(--text-dim); line-height: 1.45; }

  .kind-grid { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.9rem; }
  .kind-chip {
    background: var(--surface); border: 1px solid var(--border); border-radius: 4px;
    padding: 0.35rem 0.7rem; font-family: inherit; font-size: 0.8rem; color: var(--text);
    cursor: pointer; transition: all 0.12s;
  }
  .kind-chip:hover { border-color: #444; }
  .kind-chip.on { border-color: var(--green); color: var(--green); background: #08130d; }

  /* Requested-permission kinds on the nostrconnect approval card: read-only
     chips, each carrying the registry label and a risk dot the operator can
     weigh before pairing. */
  .nc-kind-rows { display: flex; flex-wrap: wrap; gap: 0.3rem; margin: 0.4rem 0 0.2rem; }
  .nc-kind-chip {
    display: inline-flex; align-items: center; gap: 0.35rem;
    background: var(--surface); border: 1px solid var(--border); border-radius: 4px;
    padding: 0.25rem 0.55rem; font-size: 0.76rem; color: var(--text);
  }
  .nc-risk-dot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; }
  .nc-kind-num { color: var(--text-dim); font-size: 0.7rem; }

  .selected-custom-kinds {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    margin-top: 0.6rem;
  }
  .custom-kind-chip {
    background: #08130d;
    border: 1px solid var(--green-dim);
    border-radius: 4px;
    color: var(--green);
    cursor: pointer;
    font: inherit;
    font-size: 0.8rem;
    padding: 0.35rem 0.7rem;
  }
  .custom-kind-chip:hover { border-color: var(--green); }
  .custom-kind {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
    align-items: center;
    margin-top: 0.65rem;
  }
  .custom-kind-input {
    min-width: 9rem;
    max-width: 13rem;
    flex: 1 1 9rem;
    height: 2rem;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 0.8rem;
    padding: 0 0.6rem;
  }
  .custom-kind-input:focus { outline: none; border-color: #444; }

  .result-head { display: flex; align-items: center; gap: 0.55rem; margin-bottom: 0.35rem; }
  .result-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--green); box-shadow: var(--green-glow); }
  .result-head .flow-title { margin: 0; }
  .qr { width: 196px; max-width: 100%; padding: 12px; background: #fff; border-radius: 6px; margin: 0.25rem 0 0.9rem; }
  .qr :global(svg) { display: block; width: 100%; height: auto; }

  /* The bunker link as selectable text — always copyable by hand, even if the
     clipboard button is blocked. Tap/click selects the whole URI. */
  .copy-uri { margin: 0 0 0.7rem; }
  .copy-link.copied { border-color: var(--green-dim); color: var(--green); }

  .flow-actions { display: flex; gap: 0.6rem; justify-content: flex-end; margin-top: 1.2rem; }

  @media (max-width: 640px) {
    .flow { padding: 1.1rem; }
    .flow-actions { flex-direction: column-reverse; }
    .flow-actions button { width: 100%; }
  }
</style>
