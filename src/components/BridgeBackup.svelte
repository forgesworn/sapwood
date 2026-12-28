<script lang="ts">
  // The backups heartwoodd makes of its board, in Device > Backup over a bridge.
  import { device, httpTransport, refreshBridgeBackup, whileAwaitingHold } from '../lib/device.svelte.js'
  import { exportRefusalMessage } from '../lib/backup.js'
  import { holdPrompt } from '../lib/button-prompt.js'
  import { FrameType } from '../lib/frame.js'
  import type { BridgeBackup } from '../lib/http.js'
  import { isLocked } from '../lib/locked.js'
  import { backupTime } from '../lib/pairing-backup.js'

  let { backup }: { backup: BridgeBackup } = $props()

  const changing = $derived(backup.passphrase === 'set')

  // What has just been done: shown by "Back up now", or by the form.
  let note = $state<string | null>(null)
  let changed = $state(false)
  function clearNotes() {
    note = saveError = backupError = null
    changed = false
  }

  // --- The passphrase ---
  let current = $state('')
  let next = $state('')
  let again = $state('')
  let saving = $state(false)
  let saveError = $state<string | null>(null)

  function wrongWith(): string | null {
    if (changing && !current) return 'Enter the current passphrase.'
    if (next.length < 8) return 'Use at least 8 characters.'
    if (next === 'heartwood') return 'Older bridges set that one by themselves, so it is public. Choose another.'
    return next === again ? null : 'The passphrases do not match.'
  }

  async function save() {
    if (saving) return
    clearNotes()
    saveError = wrongWith()
    if (saveError) return
    saving = true
    const first = !changing
    try {
      await httpTransport.setBackupPassphrase(next, first ? undefined : current)
      if (first) note = 'Passphrase set. Press “Back up now” for a backup that opens with it.'
      else changed = true
      current = next = again = ''
    } catch (e) {
      saveError = e instanceof Error ? e.message : 'The passphrase could not be saved.'
    } finally {
      await refreshBridgeBackup()
      saving = false
    }
  }

  // --- A backup now ---
  let backingUp = $state(false)
  let backupError = $state<string | null>(null)

  async function backUpNow() {
    clearNotes()
    backingUp = true
    try {
      const reply = await whileAwaitingHold(holdPrompt('Export backup?'), () => httpTransport.backUpNow())
      if (reply.type === FrameType.ACK) note = 'Backup made.'
      else {
        backupError = reply.payload.length ? exportRefusalMessage(reply.payload)
          : 'Not approved on the signer. Try again, and hold its button for a full 2 seconds when it asks. A short press refuses.'
      }
    } catch (e) {
      backupError = e instanceof Error ? e.message : 'The bridge could not make a backup.'
    } finally {
      await refreshBridgeBackup()
      backingUp = false
    }
  }
</script>

{#snippet passphraseForm(button: string)}
  <form onsubmit={(e) => { e.preventDefault(); void save() }}>
    {#if changing}
      <input class="field-input" type="password" bind:value={current} placeholder="Current passphrase"
        aria-label="Current passphrase" autocomplete="current-password" spellcheck="false" disabled={saving} />
    {/if}
    <input class="field-input" type="password" bind:value={next} placeholder="New passphrase"
      aria-label="New passphrase" autocomplete="new-password" spellcheck="false" disabled={saving} />
    <input class="field-input" type="password" bind:value={again} placeholder="Confirm new passphrase"
      aria-label="Confirm new passphrase" autocomplete="new-password" spellcheck="false" disabled={saving} />
    <button class="btn {changing ? 'btn-secondary' : 'btn-primary'}" disabled={saving}>{saving ? 'Saving…' : button}</button>
  </form>
  {#if saveError}<p class="hint-sm error-text" role="alert">{saveError}</p>{/if}
  {#if changed}<p class="hint-sm success-text" role="status">Passphrase changed.</p>{/if}
{/snippet}

<div class="bridge-backup">
  <p class="hint">
    The bridge can keep an encrypted backup of your app pairings on the computer it runs on. Without one,
    every connected app has to pair again if the signer is reset or lost. A backup never holds your keys.
  </p>

  {#if backup.passphrase === 'unreadable'}
    <div class="card sub">
      <h3 class="sub-title">The passphrase cannot be read</h3>
      <p class="hint-sm">
        The bridge makes no backups, because it cannot read the passphrase it has stored. Its API token has
        changed since the passphrase was set, or the file is damaged. If the token changed by mistake, change it back.
        Otherwise delete <code>backup-passphrase.json</code> from the bridge’s data folder, then set a passphrase here.
        A backup it has already made still needs the old one.
      </p>
    </div>
  {:else if backup.passphrase === 'none'}
    <div class="card sub">
      <h3 class="sub-title">Set a passphrase</h3>
      <p class="hint-sm">
        The bridge makes no backups until it has a passphrase. From then on, your signer asks for one after
        each change to an app: when it shows “Export backup?”, hold its button for 2 seconds. Apps get no
        answer until you do, or until it stops asking. You can change the passphrase here later, but not remove it.
      </p>
      <p class="hint-sm">
        The bridge stores the passphrase, so use one you use nowhere else. Keep a copy yourself: without it,
        a backup cannot be opened.
      </p>
      {@render passphraseForm('Set passphrase')}
    </div>
  {:else}
    <div class="card sub">
      <h3 class="sub-title">{backup.madeAt ? `Last backup: ${backupTime(backup.madeAt)}` : 'No backup yet'}</h3>
      <p class="hint-sm">
        Your signer asks for a backup after each change to an app. If you do not hold its button for 2 seconds,
        the last one stays as it is.
      </p>
      <button class="btn btn-primary" onclick={backUpNow} disabled={backingUp || isLocked(device)}>
        {backingUp ? 'Confirm on the signer…' : 'Back up now'}
      </button>
      {#if isLocked(device)}<p class="hint-sm">The signer is locked. Unlock it to make a backup.</p>{/if}
      {#if backupError}<p class="hint-sm error-text" role="alert">There is no new backup. {backupError}</p>{/if}
      {#if note}<p class="hint-sm success-text" role="status">{note}</p>{/if}
    </div>
    <div class="card sub">
      <h3 class="sub-title">Change the passphrase</h3>
      <p class="hint-sm">The last backup then opens with the new one. Copies of it made before still need the old one.</p>
      {@render passphraseForm('Change passphrase')}
    </div>
  {/if}
</div>

<style>
  .bridge-backup { display: flex; flex-direction: column; gap: 0.75rem; }
  .bridge-backup .hint { margin-bottom: 0; }
  .sub { padding: 1rem 1.1rem; display: flex; flex-direction: column; gap: 0.6rem; }
  .sub-title { font-size: 0.98rem; font-weight: 600; color: #fff; margin: 0; }
  .sub .btn { align-self: flex-start; }
  .sub .hint-sm { margin: 0; }
  form { display: flex; flex-direction: column; gap: 0.4rem; }
  form .field-input { padding: 0.45rem 0.6rem; font-size: 0.85rem; }
  form .btn { margin-top: 0.2rem; }
  code { overflow-wrap: anywhere; }
</style>
