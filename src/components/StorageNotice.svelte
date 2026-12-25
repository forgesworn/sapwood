<script lang="ts">
  // Two warnings that an app may have access the owner took away: a change the
  // signer made but could not fully save, which a restart may undo, and a
  // "Disconnect all apps" that had to stop. While the page is open they stay on
  // every screen until they are settled or dismissed.
  import { canRepeatDisconnect, device, repeatDisconnect } from '../lib/device.svelte.js'

  let busy = $state(false)
  // How the last repeat went, for the notice it was asked from only.
  let failed = $state.raw<{ notice: unknown; text: string } | null>(null)

  async function repeat() {
    busy = true
    failed = null
    let text = ''
    try {
      await repeatDisconnect()
      // The same warning again would look as if nothing had been tried.
      if (device.storageNotice?.repeat) text = 'The signer still could not save it.'
    } catch (e) {
      text = e instanceof Error ? e.message : 'The signer did not answer.'
    } finally {
      failed = { notice: device.storageNotice, text }
      busy = false
    }
  }
</script>

{#if device.storageNotice || device.revokeAllStopped}
  <section class="storage-notice" role="alert">
    {#if device.storageNotice}
      <strong>The signer could not save everything</strong>
      <p>{device.storageNotice.message}</p>
      {#if failed?.text && failed.notice === device.storageNotice}<p>{failed.text}</p>{/if}
      <div class="actions">
        {#if canRepeatDisconnect()}
          <button class="btn btn-warn btn-sm" onclick={repeat} disabled={busy}>
            {busy ? 'Saving…' : 'Try saving again'}
          </button>
        {/if}
        <button class="btn btn-link btn-sm" onclick={() => { device.storageNotice = null }}>Dismiss</button>
      </div>
    {/if}
    {#if device.revokeAllStopped}
      <strong>Some apps may still be connected</strong>
      <p>{device.revokeAllStopped.message}</p>
      <div class="actions">
        <button class="btn btn-link btn-sm" onclick={() => { device.revokeAllStopped = null }}>Dismiss</button>
      </div>
    {/if}
  </section>
{/if}

<style>
  /* Sticky, so it is seen from the row that was just disconnected. */
  .storage-notice {
    position: sticky; top: 0.75rem; z-index: 59;
    background: #221a08; border: 1px solid var(--amber, #d9a441); border-radius: 6px;
    box-shadow: 0 4px 16px #00000088;
    padding: 0.8rem 1rem; margin-bottom: 1rem;
  }
  p { margin: 0.4rem 0 0; font-size: 0.9rem; line-height: 1.5; color: var(--text); }
  .actions { display: flex; align-items: center; gap: 0.75rem; margin-top: 0.7rem; }
  .actions + strong { display: block; margin-top: 1rem; }
</style>
