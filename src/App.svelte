<script lang="ts">
  import UsbHandover from './components/UsbHandover.svelte'
  import ErrorNotice from './components/ErrorNotice.svelte'
  import StorageNotice from './components/StorageNotice.svelte'
  import ConnectionPicker from './components/ConnectionPicker.svelte'
  import ApiTokenPrompt from './components/ApiTokenPrompt.svelte'
  import PasswordReveal from './components/PasswordReveal.svelte'
  import StatusBar from './components/StatusBar.svelte'
  import Home from './components/Home.svelte'
  import Cockpit from './components/Cockpit.svelte'
  import { device } from './lib/device.svelte.js'
  import { usbUpdate, usbUpdateBusy, clearUsbUpdate } from './lib/usb-update.svelte.js'
  import ResetCallout from './components/ResetCallout.svelte'
  import {
    importNotice, pendingImport, confirmPendingImport, dismissPendingImport,
    pendingPin, submitPin, dismissPin,
    handoffConnection, retryHandoffConnection, dismissHandoffConnection,
    type HandoffFailure, type HandoffProgressStage,
  } from './lib/import-link.svelte.js'
  import { nip19 } from 'nostr-tools'

  // Short, recognisable npub for the overwrite confirmation (first/last chars).
  function shortNpub(pubHex: string): string {
    try {
      const npub = nip19.npubEncode(pubHex)
      return `${npub.slice(0, 12)}…${npub.slice(-6)}`
    } catch {
      return pubHex.slice(0, 10) + '…'
    }
  }

  // Two connected surfaces: the guided Home (default) and the advanced console.
  let view = $state<'home' | 'advanced'>('home')
  // Which console section to land on — Home's nudges deep-link (e.g. firmware → device).
  let advancedTab = $state<'apps' | 'identity' | 'device' | 'logs'>('apps')
  // A setting within that section to open and scroll to, for links that name one.
  let advancedSection = $state<'relays' | undefined>(undefined)

  // Elapsed-seconds ticker on the physical-action banner. Long device
  // operations (multi-master re-encryption, full wipe) can hold the ACK for
  // tens of seconds; a live counter is the difference between "working" and
  // "wedged".
  let awaitingSince = $state<number | null>(null)
  let awaitingElapsed = $state(0)
  $effect(() => {
    if (device.awaitingButton && awaitingSince === null) awaitingSince = Date.now()
    if (!device.awaitingButton) awaitingSince = null
  })
  $effect(() => {
    if (awaitingSince === null) return
    const tick = setInterval(() => {
      awaitingElapsed = Math.floor((Date.now() - (awaitingSince ?? Date.now())) / 1000)
    }, 1000)
    return () => clearInterval(tick)
  })

  // Receiving side of a PIN-protected handoff link: collect the PIN, decrypt.
  let pinInput = $state('')
  let pinShow = $state(false)
  let pinError = $state('')
  function unlockPin() {
    const res = submitPin(pinInput)
    if (!res.ok) { pinError = res.error ?? 'Wrong PIN'; return }
    pinInput = ''
    pinShow = false
    pinError = ''
  }
  function cancelPin() {
    dismissPin()
    pinInput = ''
    pinShow = false
    pinError = ''
  }

  function openAdvanced(tab?: 'apps' | 'identity' | 'device' | 'logs', section?: 'relays') {
    // With no identity yet there is nothing for an app to connect to, so land on
    // Identity (where you add one) rather than the empty Apps tab.
    const fallback = device.masters.length === 0 ? 'identity' : 'apps'
    advancedTab = tab ?? fallback
    advancedSection = section
    view = 'advanced'
  }

  // A fresh connection always lands on Home, never deep inside the console.
  $effect(() => { if (!device.connected) view = 'home' })

  const showBottomNav = $derived(device.connected && view === 'advanced')

  const handoffProgress: Array<{ stage: HandoffProgressStage; label: string }> = [
    { stage: 'opening-relays', label: 'Opening secure relay connection' },
    { stage: 'request-published', label: 'Signed status request sent to relays' },
    { stage: 'waiting-for-signer', label: 'Waiting for the signer to answer' },
    { stage: 'response-authenticated', label: 'Signer response authenticated' },
  ]

  function handoffProgressIndex(stage: HandoffProgressStage): number {
    return handoffProgress.findIndex((step) => step.stage === stage)
  }

  function handoffStageLabel(stage: HandoffProgressStage): string {
    return handoffProgress[handoffProgressIndex(stage)]?.label ?? 'Connecting remotely'
  }

  function handoffFailureTitle(failure: HandoffFailure): string {
    if (failure === 'relay-open-failed') return 'Phone paired, but no relay connection opened'
    if (failure === 'request-publish-failed') return 'Phone paired, but the signed request was not accepted'
    if (failure === 'signer-response-timeout') return 'Phone paired, but the signer did not answer'
    if (failure === 'credential-unavailable') return 'This pairing credential is no longer available'
    if (failure === 'connection-lost') return 'Phone paired, but the relay connection closed'
    return 'Phone paired, but the remote connection stopped'
  }
</script>

<main class:has-bottom-nav={showBottomNav}>
  <header>
    <div class="brand">
      <h1>SAPWOOD</h1>
      <span class="divider"></span>
      <p class="tagline">SHAPE YOUR SIGNER</p>
    </div>
    {#if device.connected}
      {#if view === 'home'}
        <button class="header-link" onclick={() => openAdvanced()}>Advanced ⚙</button>
      {:else}
        <button class="header-link" onclick={() => (view = 'home')}>← Home</button>
      {/if}
    {/if}
  </header>

  <div class="alpha-banner" role="alert">
    <strong>ALPHA · RECOVERY WORDS V1 IS NOT HARDWARE TESTED</strong>
    <span>Use test keys only, keep an independent backup, and do not rely on this recovery flow for funds or an irreplaceable identity.</span>
  </div>

  <!-- What must not scroll out of sight. One stack, so none covers another. -->
  <div class="notices">
    {#if device.awaitingButton}
      <div class="pairing-banner" role="status" aria-live="polite">
        <span class="pairing-dot"></span>
        <p>{device.awaitingButton} <span class="pairing-elapsed">{awaitingElapsed}s</span></p>
      </div>
    {/if}
    <ErrorNotice />
    <StorageNotice />
  </div>
  <UsbHandover />

  <!-- A USB re-flash closes the console's connection before it writes, which
       unmounts the device panel holding its progress. Carry it here until a
       signer is connected again (the panel then shows the outcome itself). -->
  {#if !device.connected && usbUpdate.status !== 'idle'}
    <div
      class="usb-update-banner"
      class:usb-update-banner--error={usbUpdate.status === 'error'}
      class:usb-update-banner--done={usbUpdate.status === 'done'}
      role={usbUpdate.status === 'error' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <div class="usb-update-head">
        {#if usbUpdateBusy()}<span class="pairing-dot"></span>{/if}
        <strong>
          {usbUpdate.status === 'error' ? 'Firmware update failed'
            : usbUpdate.status === 'done' ? 'Firmware updated'
            : 'Updating firmware over USB'}
        </strong>
        {#if !usbUpdateBusy()}
          <button class="btn btn-link btn-sm usb-update-dismiss" onclick={clearUsbUpdate}>Dismiss</button>
        {/if}
      </div>
      {#if usbUpdate.status === 'uploading'}
        <div class="progress" role="progressbar" aria-valuenow={usbUpdate.progress} aria-valuemin="0" aria-valuemax="100">
          <div class="progress-fill" style="width: {usbUpdate.progress}%"></div>
        </div>
      {/if}
      <p>{usbUpdate.message}</p>
      {#if usbUpdate.status === 'done'}
        <ResetCallout boardId={usbUpdate.board?.id} label={usbUpdate.board?.label} />
      {/if}
    </div>
  {/if}

  {#if device.wifiJoinError && device.mode === 'serial'}
    <div class="wifi-error-banner" role="alert">
      <p><strong>Your signer can't join WiFi.</strong> It keeps failing with: <code>{device.wifiJoinError}</code></p>
      <p class="wifi-error-hint">Check it's a <strong>2.4 GHz</strong> network (the ESP32 can't use 5 GHz), the
        password is right, and the security is <strong>WPA2</strong> (not WPA3-only). A phone hotspot on 2.4 GHz
        is the quickest test. Set it under Device › Network.</p>
    </div>
  {/if}

  {#if device.apiTokenRequired}
    <ApiTokenPrompt />
  {/if}

  {#if pendingPin.link}
    <div class="import-confirm" role="alertdialog" aria-modal="true" aria-labelledby="pin-title">
      <h2 id="pin-title">Unlock this pairing link</h2>
      <p>This link is protected. Enter the PIN shown on the other device to connect to your signer.</p>
      <label class="field-label" for="pairing-pin">PIN or passphrase</label>
      <div class="pw-wrap">
        <input
          id="pairing-pin"
          type="text"
          class="field-input"
          class:masked={!pinShow}
          bind:value={pinInput}
          placeholder="PIN or passphrase"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          data-1p-ignore
          data-lpignore="true"
          onkeydown={(e) => { if (e.key === 'Enter') unlockPin() }}
        />
        <PasswordReveal bind:shown={pinShow} />
      </div>
      {#if pinError}<p class="error-text">{pinError}</p>{/if}
      <div class="import-confirm-actions">
        <button class="btn btn-secondary" onclick={cancelPin}>Cancel</button>
        <button class="btn btn-primary" onclick={unlockPin}>Unlock</button>
      </div>
    </div>
  {/if}

  {#if pendingImport.link}
    <div class="import-confirm" role="alertdialog" aria-labelledby="import-confirm-title">
      <h2 id="import-confirm-title">Replace your operator key?</h2>
      <p>
        This link wants to switch you to a different operator key. If you continue, the key
        you currently manage signers with is <strong>replaced and lost</strong>, so any signer
        set up with it would need re-flashing.
      </p>
      <dl class="key-compare">
        <div><dt>Current</dt><dd>{shortNpub(pendingImport.currentPubHex)}</dd></div>
        <div><dt>From this link</dt><dd>{shortNpub(pendingImport.incomingPubHex)}</dd></div>
      </dl>
      <div class="import-confirm-actions">
        <button class="btn btn-secondary" onclick={dismissPendingImport}>Keep my key</button>
        <button class="btn btn-danger-solid" onclick={confirmPendingImport}>Replace it</button>
      </div>
    </div>
  {/if}

  {#if importNotice.shown}
    <div class="import-banner" role="status">
      <span>
        {handoffConnection.phase === 'connecting'
          ? `Phone paired. ${handoffStageLabel(handoffConnection.stage)}…`
          : handoffConnection.phase === 'error'
            ? 'Phone paired. The operator key is saved; retry the internet connection below.'
          : handoffConnection.phase === 'connected'
            ? 'Phone paired. Signer response authenticated; remote management is ready.'
            : 'Operator key loaded. You can manage this signer from here.'}
      </span>
      <button class="import-dismiss" onclick={() => (importNotice.shown = false)} aria-label="Dismiss">×</button>
    </div>
  {/if}

  <!-- On the connected Home the signer card owns the connection state + Disconnect,
       so the picker only shows when disconnected or in the Advanced cockpit. -->
  {#if !device.connected && (handoffConnection.phase === 'connecting' || handoffConnection.phase === 'error')}
    <section
      class="card card--raised handoff-connect"
      class:handoff-connect--error={handoffConnection.phase === 'error'}
      role={handoffConnection.phase === 'error' ? 'alert' : 'status'}
      data-testid="handoff-connect-state"
    >
      {#if handoffConnection.phase === 'connecting'}
        <span class="handoff-spinner" aria-hidden="true"></span>
      {/if}
      <div>
        {#if handoffConnection.phase === 'connecting'}
          <h2>Connecting to your signer over the internet…</h2>
          <p>
            Your phone can use mobile data or Wi-Fi. The signer can stay powered on anywhere;
            this authenticated check stops after 45 seconds and then offers a retry.
          </p>
        {:else}
          <h2>{handoffFailureTitle(handoffConnection.failure)}</h2>
          <p>This connection runs over the internet; your phone can use mobile data or Wi-Fi. {handoffConnection.error}</p>
        {/if}

        <ol class="handoff-progress" aria-label="Remote connection progress">
          {#each handoffProgress as step, index}
            <li
              class:handoff-progress--done={index < handoffProgressIndex(handoffConnection.stage)}
              class:handoff-progress--active={index === handoffProgressIndex(handoffConnection.stage) && handoffConnection.phase === 'connecting'}
              class:handoff-progress--failed={index === handoffProgressIndex(handoffConnection.stage) && handoffConnection.phase === 'error'}
              aria-current={index === handoffProgressIndex(handoffConnection.stage) ? 'step' : undefined}
            >
              <span class="handoff-progress-marker" aria-hidden="true">
                {index < handoffProgressIndex(handoffConnection.stage) ? '✓' : index + 1}
              </span>
              <span>{step.label}</span>
            </li>
          {/each}
        </ol>

        {#if handoffConnection.phase === 'error'}
          <div class="handoff-connect-actions">
            <button class="btn btn-primary" onclick={retryHandoffConnection}>Retry connection</button>
            <button class="btn btn-ghost" onclick={dismissHandoffConnection}>Connect another signer</button>
          </div>
        {/if}
      </div>
    </section>
  {:else if !device.connected || view === 'advanced'}
    <ConnectionPicker />
  {/if}

  {#if device.connected}
    {#if view === 'advanced'}
      <StatusBar />
      <Cockpit initialTab={advancedTab} initialSection={advancedSection} />
    {:else}
      <Home onadvanced={openAdvanced} />
    {/if}
  {/if}

  <p class="version">Sapwood app <span class="ver">v{__APP_VERSION__} · {__BUILD__}</span></p>
</main>

<style>
  main {
    max-width: 1100px;
    margin: 0 auto;
    padding: 2.25rem 2.5rem;
    /* With viewport-fit=cover the notch may intrude in landscape. */
    padding-left: max(2.5rem, env(safe-area-inset-left));
    padding-right: max(2.5rem, env(safe-area-inset-right));
  }

  .version {
    text-align: center;
    font-size: 0.78rem;
    color: var(--text-dim);
    margin: 2rem 0 0;
    letter-spacing: 0.05em;
  }
  /* The version + build read clearly — this is how a tester tells builds apart. */
  .version .ver {
    color: var(--green);
    font-weight: 600;
    letter-spacing: 0.03em;
  }

  header {
    margin-bottom: 2rem;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .alpha-banner {
    display: grid;
    gap: 0.35rem;
    margin: -0.75rem 0 1.25rem;
    padding: 0.85rem 1rem;
    border: 1px solid var(--amber, #d9a441);
    border-radius: 6px;
    background: #221a08;
    color: var(--text);
    line-height: 1.45;
  }
  .alpha-banner strong {
    color: var(--amber, #d9a441);
    font-size: 0.78rem;
    letter-spacing: 0.06em;
  }
  .alpha-banner span { font-size: 0.82rem; }

  .handoff-connect {
    display: flex;
    align-items: flex-start;
    gap: 1rem;
    padding: 1.25rem 1.4rem;
    margin-bottom: 1rem;
    border-color: var(--green-dim);
  }
  .handoff-connect h2 { margin: 0 0 0.45rem; font-size: 1.05rem; }
  .handoff-connect p { margin: 0; color: var(--text-muted); line-height: 1.55; }
  .handoff-spinner {
    width: 18px;
    height: 18px;
    margin-top: 0.15rem;
    flex: 0 0 auto;
    border: 2px solid var(--green-dim);
    border-top-color: var(--green);
    border-radius: 50%;
    animation: handoff-spin 0.9s linear infinite;
  }
  .handoff-connect--error { border-color: var(--amber); }
  .handoff-progress {
    list-style: none;
    display: grid;
    gap: 0.45rem;
    margin: 1rem 0 0;
    padding: 0;
  }
  .handoff-progress li {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    color: var(--text-dim);
    font-size: 0.82rem;
    line-height: 1.35;
  }
  .handoff-progress-marker {
    width: 1.3rem;
    height: 1.3rem;
    flex: 0 0 auto;
    display: inline-grid;
    place-items: center;
    border: 1px solid var(--text-dim);
    border-radius: 50%;
    font-size: 0.68rem;
  }
  .handoff-progress--done,
  .handoff-progress--active { color: var(--green) !important; }
  .handoff-progress--done .handoff-progress-marker,
  .handoff-progress--active .handoff-progress-marker { border-color: var(--green); }
  .handoff-progress--active .handoff-progress-marker { box-shadow: var(--green-glow); }
  .handoff-progress--failed { color: var(--amber) !important; }
  .handoff-progress--failed .handoff-progress-marker { border-color: var(--amber); }
  .handoff-connect-actions { display: flex; flex-wrap: wrap; gap: 0.6rem; margin-top: 1rem; }
  @keyframes handoff-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .handoff-spinner { animation: none; } }

  .brand {
    display: flex;
    align-items: baseline;
    gap: 1rem;
  }

  .header-link {
    background: none;
    border: none;
    /* Padding pulled back by margin: a finger-sized target, no layout shift. */
    padding: 0.65rem 0.5rem;
    margin: -0.65rem -0.5rem;
    font-family: inherit;
    font-size: 0.8rem;
    color: var(--green-dim);
    cursor: pointer;
    white-space: nowrap;
  }
  .header-link:hover { color: var(--green); }

  .import-banner {
    display: flex; align-items: center; justify-content: space-between; gap: 1rem;
    background: #06120e; border: 1px solid var(--green-dim); border-radius: 6px;
    padding: 0.7rem 1rem; margin-bottom: 1rem; color: var(--green); font-size: 0.85rem;
  }
  .import-dismiss {
    background: none; border: none; color: var(--text-dim); font-size: 1.2rem;
    line-height: 1; cursor: pointer; padding: 0 0.25rem; flex-shrink: 0;
  }
  .import-dismiss:hover { color: var(--text); }

  /* Sticky: a prompt or an error that scrolls out of view gets missed. Several
     at once scroll in half the screen. The space below is outside the box, so
     the page can be pressed there. */
  .notices {
    position: sticky; top: 0.75rem; z-index: 60;
    max-height: 50dvh; overflow-y: auto; border-radius: 6px;
  }
  .notices:has(:global(*)) { margin-bottom: 1rem; box-shadow: 0 4px 16px #00000088; }
  .notices > :global(:last-child) { margin-bottom: 0; }

  /* Physical-action prompt (e.g. the one-time USB pairing hold). Amber, with a
     pulsing dot, so it reads as "the signer is waiting on you right now". */
  .pairing-banner {
    display: flex; align-items: center; gap: 0.7rem;
    background: #221a08; border: 1px solid var(--amber, #d9a441); border-radius: 6px;
    padding: 0.8rem 1rem; margin-bottom: 1rem;
  }
  .pairing-banner p { margin: 0; font-size: 0.9rem; color: var(--text); line-height: 1.5; }
  .pairing-elapsed { color: var(--amber, #d9a441); font-variant-numeric: tabular-nums; font-weight: 600; }
  .pairing-dot {
    flex-shrink: 0; width: 10px; height: 10px; border-radius: 50%;
    background: var(--amber, #d9a441); animation: pairing-pulse 1.1s ease-in-out infinite;
  }
  @keyframes pairing-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }
  @media (prefers-reduced-motion: reduce) { .pairing-dot { animation: none; } }

  .usb-update-banner {
    position: sticky; top: 0.75rem; z-index: 60;
    background: #221a08; border: 1px solid var(--amber, #d9a441); border-radius: 6px;
    box-shadow: 0 4px 16px #00000088;
    padding: 0.8rem 1rem; margin-bottom: 1rem;
  }
  .usb-update-banner--done { background: #08200f; border-color: var(--green, #4ade80); }
  .usb-update-banner--error { background: #16060688; border-color: var(--red, #ef4444); }
  .usb-update-head { display: flex; align-items: center; gap: 0.7rem; }
  .usb-update-head strong { font-size: 1.05rem; color: var(--text); }
  .usb-update-dismiss { margin-left: auto; }
  .usb-update-banner .progress { margin-top: 0.6rem; }
  .usb-update-banner > p { margin: 0.5rem 0 0; font-size: 1rem; color: var(--text); line-height: 1.55; }

  /* WiFi-join failure lifted out of the log stream — a real error, so red. */
  .wifi-error-banner {
    background: #16060688; border: 1px solid var(--red, #ef4444); border-radius: 6px;
    padding: 0.85rem 1rem; margin-bottom: 1rem;
  }
  .wifi-error-banner p { margin: 0; font-size: 0.9rem; color: var(--text); line-height: 1.5; }
  .wifi-error-banner code { color: var(--red, #ef4444); word-break: break-all; }
  .wifi-error-hint { margin-top: 0.5rem !important; font-size: 0.82rem !important; color: var(--text-dim); }

  .import-confirm {
    background: #140b06; border: 1px solid var(--red, #ef4444); border-radius: 6px;
    padding: 1rem 1.1rem; margin-bottom: 1rem; color: var(--text);
  }
  .import-confirm h2 { margin: 0 0 0.5rem; font-size: 1rem; color: #fff; }
  .import-confirm p { margin: 0 0 0.8rem; font-size: 0.85rem; color: var(--text-dim); line-height: 1.55; }
  .import-confirm p strong { color: var(--red, #ef4444); }
  .key-compare { margin: 0 0 1rem; display: grid; gap: 0.35rem; }
  .key-compare div { display: flex; justify-content: space-between; gap: 1rem; font-size: 0.82rem; }
  .key-compare dt { color: var(--text-muted); margin: 0; }
  .key-compare dd { margin: 0; color: var(--text); font-variant-numeric: tabular-nums; word-break: break-all; }
  .import-confirm-actions { display: flex; gap: 0.6rem; justify-content: flex-end; }
  .btn-danger-solid { background: var(--red, #ef4444); color: #150505; border-color: var(--red, #ef4444); }
  .btn-danger-solid:hover:not(:disabled) { filter: brightness(1.1); }

  h1 {
    margin: 0;
    font-size: 2.2rem;
    font-weight: 700;
    color: #fff;
    letter-spacing: 0.15em;
  }

  .divider {
    width: 2px;
    height: 1.4rem;
    background: var(--green);
    box-shadow: var(--green-glow);
    align-self: center;
  }

  .tagline {
    margin: 0;
    font-size: 0.85rem;
    font-weight: 500;
    color: var(--green-dim);
    letter-spacing: 0.2em;
  }

  /* Mobile-first: tighten the shell. The advanced cockpit docks a fixed tab bar
     to the bottom, so reserve room for it only in that view. */
  @media (max-width: 640px) {
    main {
      padding: 1.25rem 1rem;
      padding-left: max(1rem, env(safe-area-inset-left));
      padding-right: max(1rem, env(safe-area-inset-right));
    }
    main.has-bottom-nav { padding-bottom: 5.5rem; }
    h1 { font-size: 1.5rem; letter-spacing: 0.08em; }
    .divider { height: 1rem; }
    .tagline { font-size: 0.68rem; }
    .header-link { font-size: 0.72rem; }
  }
</style>
