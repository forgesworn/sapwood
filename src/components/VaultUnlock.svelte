<script lang="ts">
  // Locked-signer banner: encrypted-at-rest unlock, by vault key or boot PIN.
  //
  // USB: a PROVISION_LIST row with locked:true means the signer booted into
  //   "Locked — Await unlock" and refuses everything until VAULT_UNLOCK lands
  //   over an authenticated bridge session, or PIN_UNLOCK with no session.
  // Bridge: the same rows, but heartwoodd takes neither secret from us, so the
  //   banner only says how to unlock it there.
  // WiFi: a locked signer can't answer management at all; it announces on
  //   kind 24135 (one-time unlock keypair, p-tagged to the operator) and we
  //   answer with a kind-24136 NIP-44 delivery. Delivery is manual-tap only,
  //   never automatic: an announcement proves someone powered the device on,
  //   not that the owner did.
  import {
    device, serialTransport, ensureBridgeAuth, forgetBridgeAuth, getFirmwareVersion, refreshMasters,
    sendVaultKeyOverRelay, vaultRelayDevicePub,
  } from '../lib/device.svelte.js'
  import { isBootPin } from '../lib/frame.js'
  import { bridgeSignerLocked, signerLocked } from '../lib/locked.js'
  import { npubToHex } from '../lib/known-devices.js'
  import {
    loadVaultKey, storeVaultKey, normaliseVaultKeyHex, serialVaultUnlock, serialVaultLockedSlots,
    vaultUnlockTimeoutMs,
  } from '../lib/vault.js'
  import { noteUnlock, unlocking, unlockWithPin } from '../lib/unlock.svelte.js'
  import PasswordReveal from './PasswordReveal.svelte'

  // Announcements re-publish about every 60s while locked; older than this
  // and the signer has either unlocked or gone quiet — stop asking.
  const ANNOUNCE_STALE_MS = 150_000

  let now = $state(Date.now())
  $effect(() => {
    const tick = setInterval(() => { now = Date.now() }, 15_000)
    return () => clearInterval(tick)
  })

  const usbLocked = $derived(signerLocked(device))
  // Over WiFi the signer may be one we are connected to (it rebooted under us)
  // or one we dialled and could not reach because it was already locked — a
  // locked signer never completes the handshake, so `mode` never becomes
  // 'relay' for it and `vaultRelayTarget` is the only record of who it is.
  const relayContext = $derived(device.mode === 'relay' || !!device.vaultRelayTarget)
  const relayAsking = $derived(
    relayContext
    && !!device.vaultUnlockRequest
    && now - device.vaultUnlockRequest.lastSeen < ANNOUNCE_STALE_MS,
  )

  // The identity the vault key is stored against: the signer's master pubkey
  // (first non-persona row over USB; the management address over WiFi).
  const deviceKey = $derived(
    relayContext
      ? vaultRelayDevicePub() || null
      : npubToHex(device.masters.find((m) => !m.persona)?.npub ?? ''),
  )

  const reconnectElapsed = $derived(
    device.vaultReconnect ? Math.max(0, Math.round((now - device.vaultReconnect.startedAt) / 1000)) : 0,
  )

  let storedKey = $state<string | null>(null)
  $effect(() => { storedKey = deviceKey ? loadVaultKey(deviceKey) : null })

  let pasteValue = $state('')
  let pasteShow = $state(false)
  const busy = $derived(unlocking.busy)
  const status = $derived(unlocking.generation === device.connectionGeneration ? unlocking.status : null)
  let sent = $state(false)
  // A new session (the post-unlock reconnect landing, or the operator dialling
  // afresh) retires the "sent" note: the signer is answering again.
  let sentGeneration = $state<number | null>(null)
  $effect(() => {
    if (sentGeneration !== null && device.connectionGeneration !== sentGeneration) {
      sent = false
      sentGeneration = null
    }
  })

  // A fresh announcement (new one-time pubkey) resets any stale "sent" note;
  // the same one re-publishing does not.
  let lastUnlockPub = $state<string | null>(null)
  $effect(() => {
    const pub = device.vaultUnlockRequest?.unlockPub ?? null
    if (pub !== lastUnlockPub) {
      lastUnlockPub = pub
      if (pub) sent = false
    }
  })

  // What it is locked with, asked each time it locks. A guessed PIN counts
  // towards the wipe on a signer with a vault key too, so the PIN is offered
  // only when the signer says it has one, or when it cannot say and the owner
  // does. No field shows before the answer: none changes under someone typing.
  let lockedWith = $state<'asking' | 'pin' | 'vault' | 'unknown'>('asking')
  let choosePin = $state(false)
  $effect(() => {
    void device.connectionGeneration
    if (!usbLocked) return
    let current = true
    lockedWith = 'asking'
    choosePin = false
    void getFirmwareVersion().then((info) => {
      const said = info?.at_rest
      if (current) lockedWith = said === 'pin' || said === 'vault' ? said : 'unknown'
    })
    return () => { current = false }
  })

  let pinValue = $state('')
  let pinShow = $state(false)
  $effect(() => {
    if (usbLocked) return
    // It unlocked, or it went: neither the PIN nor the note is for the next one.
    pinValue = ''
    noteUnlock(null)
  })

  function submitPin(event: SubmitEvent) {
    event.preventDefault()
    if (busy || !isBootPin(pinValue)) return
    const pin = pinValue
    pinValue = '' // the next try has to be typed
    void unlockWithPin(pin)
  }

  function pastedKey(): string | null {
    return normaliseVaultKeyHex(pasteValue)
  }

  /**
   * Unlock over USB: SESSION_AUTH (pairing hold if first time), then ask which
   * identities are still sealed, then VAULT_UNLOCK sized to that count. The
   * ask matters twice over: a signer that already unsealed (a first attempt
   * whose ACK we missed) answers in a blink instead of paying the whole KDF to
   * say "already unlocked", and the count sets a wait long enough that the
   * first attempt is the only one.
   */
  async function unlockUsb(keyHex: string, remember: boolean) {
    if (!deviceKey) { noteUnlock('The signer did not name an identity to unlock.'); return }
    unlocking.busy = true
    noteUnlock(null)
    try {
      await ensureBridgeAuth()
      let lockedSlots: number | null = null
      try { lockedSlots = await serialVaultLockedSlots(serialTransport) } catch { /* unlock blind */ }
      if (lockedSlots === 0) {
        noteUnlock('The signer is already unlocked.')
        try { await refreshMasters() } catch { /* the list reply will update the banner */ }
        return
      }
      const seconds = Math.round(vaultUnlockTimeoutMs(lockedSlots) / 1000)
      const count = lockedSlots === null ? 'each identity' : `${lockedSlots} ${lockedSlots === 1 ? 'identity' : 'identities'}`
      device.awaitingButton = `Unlocking: the signer unseals ${count} with a slow key derivation on purpose, about 25 seconds each. This waits up to ${seconds} seconds; leave the cable in.`
      try {
        await serialVaultUnlock(serialTransport, keyHex, lockedSlots)
      } finally {
        device.awaitingButton = null
      }
      // The session that took the key ended with the lock. The signer may take
      // half a minute more to list its identities, so do not wait for that.
      forgetBridgeAuth()
      if (remember) {
        storeVaultKey(deviceKey, keyHex)
        storedKey = keyHex
      }
      pasteValue = ''
      noteUnlock('Unlocked. The signer is resuming normally.')
      try { await refreshMasters() } catch { /* the signer may reboot to resume */ }
    } catch (e) {
      noteUnlock(e instanceof Error ? e.message : 'Unlock failed.')
    } finally {
      unlocking.busy = false
    }
  }

  /** Unlock over WiFi: kind-24136 delivery to the announced one-time pubkey. */
  async function unlockRelay(keyHex: string | undefined, remember: boolean) {
    unlocking.busy = true
    noteUnlock(null)
    device.awaitingButton = 'Sending the vault key: the signer unseals each identity with a slow key derivation on purpose, about 25 seconds each, then rejoins its relays.'
    try {
      await sendVaultKeyOverRelay(keyHex)
      if (remember && keyHex && deviceKey) {
        storeVaultKey(deviceKey, keyHex)
        storedKey = keyHex
      }
      pasteValue = ''
      sent = true
      sentGeneration = device.connectionGeneration
    } catch (e) {
      noteUnlock(e instanceof Error ? e.message : 'Could not deliver the vault key.')
    } finally {
      device.awaitingButton = null
      unlocking.busy = false
    }
  }
</script>

{#if usbLocked}
  <section class="card card--warn vault-banner" role="alert">
    <h2 class="vault-title">Signer is locked</h2>
    <p class="hint no-gap">
      Its keys are encrypted at rest, so it signs nothing until it is unlocked.
      It shows <strong>“Locked: Await unlock”</strong>.
    </p>
    {#if lockedWith === 'asking'}
      <p class="hint-sm vault-sub">Asking the signer how to unlock it…</p>
    {:else if lockedWith === 'pin' || choosePin}
      <form class="pin-form" onsubmit={submitPin}>
        <label class="field-label" for="unlock-pin">Boot PIN</label>
        <div class="vault-actions">
          <div class="pw-wrap">
            <input
              id="unlock-pin"
              class="field-input vault-key-input"
              class:masked={!pinShow}
              bind:value={pinValue}
              inputmode="numeric"
              placeholder="4 to 8 digits"
              maxlength="8"
              spellcheck="false"
              autocomplete="off"
              aria-describedby="unlock-pin-warning"
              disabled={busy}
            />
            <PasswordReveal bind:shown={pinShow} disabled={busy} />
          </div>
          <button class="btn btn-warn" type="submit" disabled={busy || !isBootPin(pinValue)}>
            {busy ? 'Unlocking…' : 'Unlock'}
          </button>
        </div>
      </form>
      <p class="warn-text" id="unlock-pin-warning">
        Five wrong PINs erase the signer and every key on it. Restarting it does not reset the count.
        {#if lockedWith !== 'pin'}
          If you never set a PIN, do not guess: a signer with a vault key counts it as wrong.
        {/if}
      </p>
      {#if lockedWith !== 'pin'}
        <button class="btn btn-link btn-sm" disabled={busy}
          onclick={() => { choosePin = false; pinValue = '' }}>Use a vault key instead</button>
      {/if}
    {:else if storedKey}
      <div class="vault-actions">
        <button class="btn btn-warn" disabled={busy} onclick={() => unlockUsb(storedKey!, false)}>
          {busy ? 'Unlocking…' : 'Unlock'}
        </button>
      </div>
      <p class="hint-sm vault-sub">Uses the vault key held by this browser.</p>
    {:else}
      <p class="hint-sm vault-sub">
        This browser doesn't hold the vault key. Paste the copy you escrowed to unlock.
      </p>
      <div class="vault-actions">
        <div class="pw-wrap">
          <input
            class="field-input vault-key-input"
            class:masked={!pasteShow}
            bind:value={pasteValue}
            placeholder="64 hex characters"
            maxlength="64"
            spellcheck="false"
            autocomplete="off"
            disabled={busy}
          />
          <PasswordReveal bind:shown={pasteShow} disabled={busy} />
        </div>
        <button class="btn btn-warn" disabled={busy || !pastedKey()} onclick={() => unlockUsb(pastedKey()!, true)}>
          {busy ? 'Unlocking…' : 'Unlock'}
        </button>
      </div>
    {/if}
    {#if lockedWith === 'unknown' && !choosePin}
      <button class="btn btn-link btn-sm" disabled={busy} onclick={() => (choosePin = true)}>It has a boot PIN</button>
    {/if}
    {#if status}<p class="hint-sm vault-status">{status}</p>{/if}
  </section>
{:else if bridgeSignerLocked(device)}
  <section class="card card--warn vault-banner" role="alert">
    <h2 class="vault-title">Signer is locked</h2>
    <p class="hint no-gap">
      Its keys are encrypted at rest, so it signs nothing until it is unlocked. Sapwood cannot do
      that through a bridge.
    </p>
    <p class="hint-sm vault-sub">
      Unlock it from an enrolled phone. Or give heartwoodd its boot PIN (<code>HEARTWOOD_PIN</code>)
      or its vault key (<code>vault.key</code> in the data folder), then restart heartwoodd.
    </p>
    <p class="warn-text">
      Be sure of the PIN. Five wrong ones erase the signer and every key on it, and an older
      heartwoodd sends it again at every start.
    </p>
  </section>
{:else if relayAsking}
  <section class="card card--warn vault-banner" role="alert">
    <h2 class="vault-title">Signer is locked</h2>
    <p class="hint no-gap">
      Your signer is locked and asking for its vault key. Unlock it only if you know it just
      restarted.
    </p>
    <p class="hint-sm vault-sub">
      A boot PIN goes over the cable only: connect the signer to a computer by USB, open Sapwood
      there and type it.
    </p>
    {#if storedKey}
      <div class="vault-actions">
        <button class="btn btn-warn" disabled={busy} onclick={() => unlockRelay(undefined, false)}>
          {busy ? 'Sending…' : 'Unlock'}
        </button>
      </div>
      <p class="hint-sm vault-sub">
        Sends the vault key held by this browser, encrypted so only the signer's one-time
        unlock key can read it.
      </p>
    {:else}
      <p class="hint-sm vault-sub">
        This browser doesn't hold the vault key. Paste the copy you escrowed to unlock.
      </p>
      <div class="vault-actions">
        <div class="pw-wrap">
          <input
            class="field-input vault-key-input"
            class:masked={!pasteShow}
            bind:value={pasteValue}
            placeholder="64 hex characters"
            maxlength="64"
            spellcheck="false"
            autocomplete="off"
            disabled={busy}
          />
          <PasswordReveal bind:shown={pasteShow} disabled={busy} />
        </div>
        <button class="btn btn-warn" disabled={busy || !pastedKey()} onclick={() => unlockRelay(pastedKey()!, true)}>
          {busy ? 'Sending…' : 'Unlock'}
        </button>
      </div>
    {/if}
    {#if status}<p class="hint-sm vault-status">{status}</p>{/if}
  </section>
{:else if device.vaultReconnect}
  <section class="card card--live vault-banner" role="status">
    <p class="hint no-gap">
      Vault key sent. Waiting for the signer to unseal and rejoin its relays, about 25 seconds an
      identity, then ~20 seconds to reconnect. Dialling it again every 10 seconds
      (attempt {device.vaultReconnect.attempt}, {reconnectElapsed}s so far).
    </p>
  </section>
{:else if sent && relayContext}
  <section class="card card--live vault-banner" role="status">
    <p class="hint no-gap">
      {#if device.connected}
        Vault key sent. The signer should unlock within a minute or so; this screen recovers
        on its own once it does.
      {:else}
        Vault key sent. The signer did not come back within five minutes. If its screen
        says it is unlocked, retry the connection; if it still says locked, unlock it again.
      {/if}
    </p>
  </section>
{/if}

<style>
  .vault-banner { padding: 1.2rem 1.4rem; }
  .vault-title { font-size: 1.05rem; font-weight: 700; color: var(--amber); margin: 0 0 0.5rem; }
  .vault-actions { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; margin-top: 0.8rem; }
  .vault-key-input { font-size: 0.85rem; padding: 0.45rem 0.7rem; flex: 1; min-width: min(16rem, 100%); }
  .vault-actions .pw-wrap { min-width: min(16rem, 100%); }
  .vault-sub { margin: 0.5rem 0 0; }
  .pin-form { margin-top: 0.8rem; }
  .pin-form .vault-actions { margin-top: 0.4rem; }
  .pin-form .pw-wrap { flex: 0 1 10rem; min-width: 0; }
  .pin-form .field-input { min-width: 0; }
  .vault-status { margin: 0.6rem 0 0; color: var(--text); }
</style>
