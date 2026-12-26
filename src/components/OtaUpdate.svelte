<script lang="ts">
  // Firmware update over USB. The device only accepts OTA over the cable (never
  // the relay), and a WiFi signer boots straight into its relay loop — so the
  // first job is to get the owner onto USB, then stream + verify the image.
  // The transfer logic lives in lib/ota.ts (unit-tested); this is the UI over it.
  //
  // The bundled firmware is described by /firmware/version.json (published by the
  // heartwood-esp32 release and pulled in with `npm run sync:firmware`), so we can
  // show "running vX → update to vY" and update in one click — no .bin hunting.
  import { onMount } from 'svelte'
  import {
    device, serialTransport, httpTransport, getFirmwareVersion, refreshMasters, forgetBridgeAuth, disconnect,
    type FirmwareInfo,
  } from '../lib/device.svelte.js'
  import { isLocked } from '../lib/locked.js'
  import { streamOta, OtaError, OtaRefused, OtaStatus } from '../lib/ota.js'
  import { isUpgrade, compareVersions } from '../lib/version.js'
  import { BOARDS } from '../lib/flasher'
  import { FIRMWARE_ASSETS, fetchFirmwareManifest, type FirmwareManifest } from '../lib/firmware-assets'
  import { bundledFirmwareVersion, firmwareBoardKey, releaseWithoutBoard, signerFirmware, updatesThroughFirmware } from '../lib/update-check'
  import { usbUpdate, runUsbUpdate, usbUpdateBusy, clearUsbUpdate } from '../lib/usb-update.svelte.js'
  import ResetCallout from './ResetCallout.svelte'

  /** 128-hex release signature → 64 bytes; undefined for pre-signature manifests. */
  function parseSignature(hex: string | undefined): Uint8Array | undefined {
    if (!hex || !/^[0-9a-fA-F]{128}$/.test(hex)) return undefined
    const sig = new Uint8Array(64)
    for (let i = 0; i < 64; i++) sig[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    return sig
  }

  // Only OTA-capable boards need an app path here. The factory-only 4 MB boards
  // (T-Display/C6) and the esp8266 carry ota:false in the manifest and update by
  // re-flashing, so they are intentionally absent.
  const BOARD_DIR: Record<string, string> = { 'heltec-v4': 'v4', 'heltec-v3': 'v3' }

  let file = $state<File | null>(null)
  let sigFile = $state<File | null>(null)
  let progress = $state(0)
  let status = $state<'idle' | 'waiting' | 'uploading' | 'verifying' | 'done' | 'error'>('idle')
  let message = $state('')
  let showAdvanced = $state(false)
  // Set when an over-the-air update fails to prepare a slot. On a board with a
  // single firmware slot (an early V4 on the legacy table) OTA can never install:
  // ESP-IDF proposes the running slot and the device refuses. The USB app-only
  // update is its in-place route. flashAppOnly checks the chip and the partition
  // table before writing, but a V3 and a V4 have the same chip: only offer it to
  // a signer that named its board.
  let suggestUsb = $state(false)

  // The list of firmware that ships with this app. Undefined while it loads,
  // null if it did not.
  let available = $state<FirmwareManifest | null | undefined>()
  // What the signer on the cable says it is. Undefined until it has answered,
  // null if it never did.
  let usbInfo = $state<FirmwareInfo | null | undefined>()
  // Raised when an install over the cable restarts the signer, so what it said
  // before no longer counts.
  let restarts = $state(0)
  // An install over a bridge has restarted the signer, and the bridge does not
  // have it back yet.
  let returning = $state(false)

  const canUpdate = $derived(device.connected && (device.mode === 'serial' || device.mode === 'http'))
  // A USB re-flash runs from app-level state (lib/usb-update), because it
  // disconnects the console and unmounts this panel part-way through; while
  // one is in flight or its outcome is unread, it is what this panel shows.
  const shown = $derived(usbUpdate.status !== 'idle'
    ? { status: usbUpdate.status, progress: usbUpdate.progress, message: usbUpdate.message }
    : { status, progress, message })
  const busy = $derived(
    status === 'waiting' || status === 'uploading' || status === 'verifying' || usbUpdateBusy(),
  )
  // What the signer is running: over WiFi from get_status (firmware ≥0.13.2),
  // over USB from the FIRMWARE_INFO frame, over a bridge from its status. Older
  // firmware, or an older bridge → unknown. Never the version an install sent:
  // only the signer knows what it is running.
  const running = $derived(signerFirmware(device, usbInfo).version)
  // Null when the signer has not said, or its bridge does not pass it on.
  const deviceBoard = $derived(signerFirmware(device, usbInfo).board)
  const boardKey = $derived(available ? firmwareBoardKey(available, deviceBoard) : null)
  const latest = $derived(available ? bundledFirmwareVersion(available, deviceBoard) : null)
  // Set while updates for this board are paused: the release that left it out.
  const missedRelease = $derived(available ? releaseWithoutBoard(available, deviceBoard) : null)
  // "Up to date" means the bundle has nothing newer, not that the versions
  // match exactly. A signer running a NEWER build than the bundled manifest — a
  // locally built image, or a manifest lagging a release — is up to date, and
  // must not be offered the older one: installing it would silently revert
  // whatever the newer build fixed.
  const upToDate = $derived(!!running && !!latest && !isUpgrade(running, latest))
  /** The signer is ahead of the bundle, so the offer below is a downgrade. */
  const runningAhead = $derived(
    !!running && !!latest && (compareVersions(running, latest) ?? 0) > 0,
  )

  async function loadList() {
    available = undefined
    try {
      available = await fetchFirmwareManifest()
    } catch {
      available = null
    }
  }
  onMount(loadList)

  // What the connected device is running over USB (older firmware → null).
  // Re-read on every reconnect: an answer belongs to the connection that gave
  // it, and the next one may be another board. Re-read after an install too. The
  // signer restarts without reading another frame, so the next answer is from
  // the firmware it started. Joining WiFi can keep it from the cable for longer
  // than one read lasts, so it is asked up to three times.
  $effect(() => {
    usbInfo = undefined
    if (!device.connected || device.mode !== 'serial') return
    const restarted = restarts > 0
    if (restarted) onreading?.(null)
    let current = true
    void (async () => {
      let info = await getFirmwareVersion()
      for (let more = restarted ? 2 : 0; more && !info && current; more--) info = await getFirmwareVersion()
      if (!current) return
      usbInfo = info
      if (!restarted) return
      onreading?.(info)
      if (status === 'done') message = info ? `Your signer has restarted and reports v${info.version}.` : ''
      // A PIN or a vault key locks it again at every restart.
      if (info) void refreshMasters()
    })()
    return () => { current = false }
  })

  // The bridge turns every request away until it has the signer back, so what it
  // says next is what the signer has restarted with.
  $effect(() => {
    if (!returning || (device.mode === 'http' && !running)) return
    returning = false
    message = device.mode === 'http' ? `Your signer has restarted and reports v${running}.` : ''
  })

  /** The signer itself reports the version a USB re-flash wrote. */
  const updateConfirmed = $derived(!!usbUpdate.installedVersion && usbInfo?.version === usbUpdate.installedVersion)

  // The connected board's manifest entry, and whether it supports OTA at all.
  // Factory-only boards carry ota:false (no OTA slot — they update by re-flashing);
  // an omitted ota is treated as capable (legacy manifest).
  const boardMeta = $derived(boardKey ? (available?.boards?.[boardKey] ?? null) : null)
  const otaCapable = $derived(!!available && updatesThroughFirmware(available, deviceBoard))
  const appUrl = $derived(otaCapable && boardKey && BOARD_DIR[boardKey] ? `${FIRMWARE_ASSETS}/${BOARD_DIR[boardKey]}/app.bin` : null)
  const usbBoard = $derived(BOARDS.find((board) => board.id === boardKey))
  /** With one firmware slot, it refuses any image sent to it, a chosen file too. */
  const oneSlot = $derived(!!latest && !!boardMeta && !otaCapable && (!!usbBoard || boardKey === 'esp8266'))
  // A locked signer refuses every image sent to its firmware. Re-flashing goes
  // round the firmware, so `quickUsbUpdate` works all the same.
  const locked = $derived(isLocked(device))
  const lockedOut = $derived(locked && !!appUrl)

  async function runUpdate(data: Uint8Array, signature?: Uint8Array) {
    clearUsbUpdate()
    progress = 0
    suggestUsb = false
    try {
      if (device.mode === 'http') {
        // The bridge call blocks through approval AND upload, so the status
        // must cover both — setting 'uploading' immediately used to overwrite
        // the approval prompt before it ever rendered, and the user was left
        // clicking a button that seemed to do nothing.
        status = 'waiting'
        message =
          'Look at your signer: hold its button for 2 seconds to approve. The firmware is then sent via the bridge.'
        const sigHex = signature
          ? Array.from(signature, (b) => b.toString(16).padStart(2, '0')).join('')
          : undefined
        device.awaitingButton = message
        await httpTransport.otaUpload(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer, sigHex)
        status = 'done'
        message = 'Done. Your signer is restarting with the new firmware.'
        returning = !!device.bridgeSigner
        device.bridgeSigner = null
        return
      }
      await streamOta(serialTransport, data, {
        onPhase: (phase) => {
          status = phase
          device.awaitingButton = null
          if (phase === 'waiting') {
            message =
              'Your signer is showing the update size. Hold its button for 2 seconds to approve (the lower front button on a two-button board).'
            device.awaitingButton = message
          } else if (phase === 'verifying') {
            message = 'Checking the firmware arrived safely…'
          }
        },
        onProgress: (pct) => { progress = pct; message = `Sending… ${pct}%` },
      }, signature)
      status = 'done'
      message = 'Done. Your signer is restarting with the new firmware.'
      forgetBridgeAuth()
      restarts++
    } catch (e) {
      // Offered because it was not locked when Sapwood last asked. It locks
      // itself by restarting, which ends the USB session too.
      if (e instanceof OtaRefused) {
        forgetBridgeAuth()
        void refreshMasters()
      }
      status = 'error'
      message = e instanceof Error ? e.message : 'The update could not be completed.'
      suggestUsb =
        e instanceof OtaError && e.status === OtaStatus.ERR_WRITE && BOARDS.some((b) => b.id === boardKey)
    } finally {
      device.awaitingButton = null
    }
  }

  /**
   * App-only USB re-flash for boards with a single firmware slot (T-Display,
   * C6, and an early V4 on the legacy single-slot table): writes just the
   * firmware region, so identity, keys and network settings stay on the device.
   * flashAppOnly reads the partition table first and refuses a two-slot board.
   * Frees the console's serial connection first (esptool needs the port
   * exclusively), which unmounts this panel: the progress lives in
   * lib/usb-update, which App shows while no signer is connected.
   */
  async function quickUsbUpdate() {
    const board = usbBoard
    if (!board || busy) return
    suggestUsb = false
    status = 'idle'
    message = ''
    await runUsbUpdate(board, {
      version: latest,
      release: async () => {
        if (device.connected && device.mode === 'serial') await disconnect()
      },
    })
  }

  async function updateToLatest() {
    if (!appUrl || busy) return
    clearUsbUpdate()
    try {
      status = 'waiting'
      message = 'Fetching the firmware…'
      const res = await fetch(appUrl, { cache: 'no-store' })
      if (!res.ok) throw new Error('Could not load the bundled firmware.')
      await runUpdate(new Uint8Array(await res.arrayBuffer()), parseSignature(boardMeta?.signature))
    } catch (e) {
      status = 'error'
      message = e instanceof Error ? e.message : 'The update could not be completed.'
    }
  }

  function handleFileSelect(e: Event) {
    const input = e.target as HTMLInputElement
    file = input.files?.[0] ?? null
    clearUsbUpdate()
    status = 'idle'
    message = ''
    progress = 0
  }

  function handleSigFileSelect(e: Event) {
    const input = e.target as HTMLInputElement
    sigFile = input.files?.[0] ?? null
  }

  async function updateFromFile() {
    if (!file || busy) return
    // A .sig file holds the 128-hex signature (comment lines allowed).
    let signature: Uint8Array | undefined
    if (sigFile) {
      const text = await sigFile.text()
      const hex = text.split('\n').map((l) => l.trim()).filter((l) => !l.startsWith('#')).join('')
      signature = parseSignature(hex)
      if (!signature) {
        status = 'error'
        message = "That signature file doesn't look right: expected 128 hex characters."
        return
      }
    }
    await runUpdate(new Uint8Array(await file.arrayBuffer()), signature)
  }

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  interface Props {
    /** False when nested under a parent heading (e.g. a collapsible section summary). */
    heading?: boolean
    /** The owner asked for the list of bundled firmware again. */
    onretry?: () => void
    /** An install restarted the signer: null, then what it reports (null if it never does). */
    onreading?: (info: FirmwareInfo | null) => void
  }
  let { heading = true, onretry, onreading }: Props = $props()
</script>

{#snippet pausedNotice()}
  <p class="hint">
    <strong>Updates for this board are paused.</strong> Its newest firmware is v{latest}.
    Release v{missedRelease} does not include this board.
  </p>
{/snippet}

{#snippet bridgeSteps()}
  <!-- The cable update needs the button and a signed image, not the bridge's
       pairing, so management can stay where it is. An older bridge does not reopen
       a cable that was pulled, hence the stop and start. -->
  <div class="card card--live usb-steps">
    <p class="steps-head">To update a Heartwood board:</p>
    <ol>
      <li>Stop the bridge.</li>
      <li>Plug the board into this computer and connect over USB.</li>
      <li>Update it on this screen. If Sapwood offers to move USB management to this computer,
        leave it with the bridge.</li>
      <li>Plug the board back in and start the bridge again.</li>
    </ol>
  </div>
{/snippet}

{#snippet lockedNotice(what: string)}
  <p class="hint">Your signer is locked, so it refuses {what}.</p>
  <!-- Nothing tells Sapwood when a phone unlocks it. -->
  <button class="btn btn-secondary btn-sm check-again" onclick={() => refreshMasters()}>Check again</button>
{/snippet}

<section class="ota" aria-label="Update firmware">
  {#if heading}<h2 class="section-title">Update firmware</h2>{/if}

  {#if !canUpdate}
    <!-- Version state is knowable over WiFi (get_status carries the running
         version on current firmware) even though the update itself needs the
         cable — show it, so "is my signer current?" has an answer here. -->
    {#if running || latest}
      <table class="kv-table fw-status"><tbody>
        <tr><td class="label">On your signer</td><td>{running ? `v${running}` : 'unknown (older firmware)'}</td></tr>
        <tr><td class="label">Bundled with this app</td><td>{latest ? `v${latest}` : '—'}</td></tr>
      </tbody></table>
      {#if missedRelease}
        {@render pausedNotice()}
      {:else if upToDate}
        <p class="success-text fw-ok">Your signer is up to date.</p>
      {/if}
    {/if}
    <p class="hint">
      Firmware updates run <strong>over USB</strong>, never over WiFi, for safety. Connect this
      signer with a cable to update it.
    </p>
    <div class="card card--live usb-steps">
      <p class="steps-head">Already-set-up WiFi signer? Put it in USB mode first:</p>
      <ol>
        <li>Plug it into this computer with a USB cable.</li>
        <li>Press <strong>RESET</strong> on the board (or unplug and replug it).</li>
        <li>As it starts it shows <strong>"Hold PRG = USB"</strong> for 3 seconds. Hold the
          <strong>PRG</strong> button until the screen says <strong>"USB mode"</strong>.</li>
        <li>Then connect over USB here and come back to this screen.</li>
      </ol>
    </div>
  {:else}
    {#if running || latest}
      <table class="kv-table fw-status"><tbody>
        <tr><td class="label">On your signer</td><td>{running ? `v${running}` : 'unknown'}</td></tr>
        <tr><td class="label">Bundled with this app</td><td>{latest ? `v${latest}` : '—'}</td></tr>
      </tbody></table>
    {/if}
    {#if missedRelease}{@render pausedNotice()}{/if}
    {#if lockedOut}{@render lockedNotice('updates until it is unlocked')}{/if}

    {#if returning}
      <p class="hint">Waiting for your signer to come back…</p>
    {:else if device.mode === 'http' && !deviceBoard}
      <p class="hint">
        This bridge does not say which board it is using, so no firmware is offered here.
      </p>
      {@render bridgeSteps()}
      <p class="hint-sm">
        A V3 or V4 that only the bridge can unlock refuses updates elsewhere. Install a firmware
        file below instead.
      </p>
    {:else if device.mode === 'serial' && usbInfo === undefined}
      <p class="hint">Reading which firmware your signer has…</p>
    {:else if device.mode === 'serial' && !usbInfo && status === 'done'}
      <p class="hint">
        Your signer has not answered since the update. Disconnect and connect again to see which
        firmware it runs.
      </p>
    {:else if !deviceBoard}
      <p class="hint">
        Your signer did not say which board it is, so no firmware is offered here. Disconnect and
        connect again, or choose your board in the <a href="#/flash">Flasher</a>.
      </p>
    {:else if available === undefined}
      <p class="hint">Checking for updates…</p>
    {:else if !available}
      <p class="hint">The list of firmware bundled with this app did not load, so none is offered here.</p>
      <button class="btn btn-secondary btn-sm" disabled={busy} onclick={() => { void loadList(); onretry?.() }}>Try again</button>
    {:else if upToDate}
      {#if runningAhead}
        <p class="success-text fw-ok">
          Your signer is ahead of the firmware bundled here (v{running} against v{latest}).
        </p>
        <p class="hint">
          Nothing to install. Re-installing v{latest} would take your signer backwards and
          undo whatever the newer build changed.
        </p>
      {:else}
        {#if !missedRelease}<p class="success-text fw-ok">Your signer is up to date.</p>{/if}
        {#if appUrl && !locked}
          <button class="btn btn-secondary" disabled={busy} onclick={updateToLatest}>Re-install v{latest}</button>
        {/if}
      {/if}
    {:else if latest && appUrl}
      {#if !locked}
        <p class="hint">
          A newer firmware is bundled here. Your signer will ask you to approve it with its button,
          check it, and restart, rolling back on its own if anything is wrong.
        </p>
        <button class="btn btn-primary" disabled={busy} onclick={updateToLatest}>
          {busy ? 'Updating…' : `Update to v${latest} →`}
        </button>
      {/if}
      {#if device.mode === 'serial'}
        <p class="hint-sm">
          Board with only one firmware slot, such as an early V4? It can't install over the air.
          <button class="btn btn-link btn-sm" disabled={busy} onclick={quickUsbUpdate}>Update over USB instead</button>
          — Sapwood reads the board's partition table first and writes nothing to a board with two slots.
        </p>
      {/if}
    {:else if latest && boardMeta && !otaCapable && usbBoard && device.mode === 'http'}
      <p class="hint">This board cannot take an update through the bridge.</p>
      {@render bridgeSteps()}
    {:else if latest && boardMeta && !otaCapable && usbBoard}
      <p class="hint">
        This board has no over-the-air update slot, so it updates over USB. The quick update
        rewrites <strong>only the firmware</strong> — your identity, keys and Wi-Fi settings
        stay on the device, and you won't need your recovery words.
      </p>
      <button class="btn btn-primary" disabled={busy} onclick={quickUsbUpdate}>
        {busy ? 'Updating…' : `Update to v${latest} over USB →`}
      </button>
      <p class="hint-sm">
        For a full reinstall (new identity or changed partitions), use the
        <a href="#/flash">Flasher</a> instead.
      </p>
    {:else if latest && boardKey === 'esp8266'}
      <p class="hint">The ESP8266 uses the USB-tethered flow in the <a href="#/flash">Flasher</a>.</p>
    {:else}
      <p class="hint">No bundled firmware was found. Use your own <code>.bin</code> below.</p>
    {/if}

    {#if !lockedOut && !oneSlot}
      <button class="advanced-toggle" onclick={() => (showAdvanced = !showAdvanced)}>
        {showAdvanced ? '▾' : '▸'} Advanced: install a firmware file
      </button>
      {#if showAdvanced && locked}
        {@render lockedNotice('a firmware file')}
      {:else if showAdvanced}
        <label class="file-picker" class:has-file={!!file}>
          <input type="file" accept=".bin" onchange={handleFileSelect} disabled={busy} />
          {file ? `${file.name} · ${formatSize(file.size)}` : 'Choose a firmware .bin file'}
        </label>
        {#if file}
          <label class="file-picker" class:has-file={!!sigFile}>
            <input type="file" accept=".sig" onchange={handleSigFileSelect} disabled={busy} />
            {sigFile ? sigFile.name : 'Signature (.sig): newer firmware requires it'}
          </label>
          <button class="btn btn-primary" disabled={busy} onclick={updateFromFile}>
            {busy ? 'Updating…' : device.mode === 'http' ? 'Update through the bridge →' : 'Update over USB →'}
          </button>
        {/if}
      {/if}
    {/if}

    {#if shown.status === 'uploading'}
      <div class="progress ota-progress" role="progressbar" aria-valuenow={shown.progress} aria-valuemin="0" aria-valuemax="100">
        <div class="progress-fill" style="width: {shown.progress}%"></div>
      </div>
    {:else if shown.status === 'waiting' || shown.status === 'verifying'}
      <!-- No byte counts in these phases, but the update is live — show an
           indeterminate sweep so a click never appears to have done nothing. -->
      <div class="progress ota-progress" role="progressbar">
        <div class="progress-fill progress-indeterminate"></div>
      </div>
    {/if}

    {#if shown.message}
      <p
        class="status-msg"
        class:error-text={shown.status === 'error'}
        class:success-text={shown.status === 'done'}
        class:hint-sm={shown.status !== 'error' && shown.status !== 'done'}
      >{shown.message}</p>
    {/if}
    {#if usbUpdate.status === 'done' && !updateConfirmed}
      <ResetCallout boardId={usbUpdate.board?.id} label={usbUpdate.board?.label} />
    {/if}
    {#if suggestUsb && shown.status === 'error'}
      <p class="hint">
        If this board has only one firmware slot, over-the-air updates can't install on it. Update over
        USB instead: it rewrites only the firmware, keeps your identity and settings, and checks the
        partition table before writing anything.
      </p>
      <button class="btn btn-primary" disabled={busy} onclick={quickUsbUpdate}>Update over USB instead →</button>
    {/if}
    {#if updateConfirmed}
      <p class="status-msg success-text">Confirmed: the signer itself reports v{usbInfo?.version}.</p>
      {#if usbUpdate.status === 'done'}
        <button class="btn btn-link btn-sm" onclick={clearUsbUpdate}>Dismiss</button>
      {/if}
    {/if}
  {/if}
</section>

<style>
  .ota { color: var(--text); }
  .ota a { color: var(--green); }
  .ota .btn { white-space: normal; }

  .usb-steps { font-size: 0.88rem; }
  .steps-head { margin: 0 0 0.5rem; color: var(--text); font-weight: 600; }
  .usb-steps ol { margin: 0; padding-left: 1.3rem; }
  .usb-steps li { margin: 0.2rem 0; }
  .usb-steps strong { color: var(--green); }
  .usb-steps + p { margin-top: 0.8rem; }

  .fw-status { margin-bottom: 1rem; }
  .fw-ok { margin: 0 0 0.8rem; }
  .check-again { margin-bottom: 0.8rem; }

  .advanced-toggle {
    display: block; margin: 1rem 0 0.6rem; padding: 0; background: none; border: none;
    color: var(--text-muted); cursor: pointer; font-family: inherit; font-size: 0.8rem;
  }
  .advanced-toggle:hover { color: var(--text-dim); }

  .file-picker {
    display: block; padding: 1rem; border: 1px dashed var(--border-bright); border-radius: 6px;
    text-align: center; color: var(--text-muted); font-size: 0.85rem; cursor: pointer;
    margin-bottom: 1rem; word-break: break-all;
  }
  .file-picker:hover { border-color: var(--green-dim); color: var(--text-dim); }
  .file-picker.has-file { color: var(--green); border-color: var(--green-dim); }
  .file-picker input { display: none; }

  .ota-progress { margin-top: 1rem; }
  .progress-indeterminate {
    width: 35%;
    animation: ota-sweep 1.4s ease-in-out infinite;
  }
  @keyframes ota-sweep {
    0% { margin-left: 0; }
    50% { margin-left: 65%; }
    100% { margin-left: 0; }
  }

  .status-msg { margin-top: 0.8rem; }
</style>
