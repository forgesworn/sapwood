<script lang="ts">
  // Why something the owner asked for did not happen. In the app shell's
  // sticky stack, so it is seen from the button that was pressed. Without a
  // connection the connect screen shows it instead, under its own buttons.
  import { connectSerial, device } from '../lib/device.svelte.js'

  // One-click recovery from a USB hiccup (e.g. after pressing RESET): re-pick
  // the port. connectSerial requests the port first, so this single click
  // carries the user gesture Chrome needs.
  let reconnecting = $state(false)
  async function reconnect() {
    reconnecting = true
    try { await connectSerial() }
    finally { reconnecting = false }
  }
</script>

{#if device.connected && device.error}
  <div class="error-notice" role="alert">
    <span class="message">⚠ {device.error}</span>
    <div class="actions">
      <!-- Reconnecting cannot fix a refused USB pairing: it is offered as a
           hand-over (UsbHandover, in the app shell) instead. -->
      {#if device.mode === 'serial' && 'serial' in navigator && !device.usbPairingRefused}
        <button class="btn btn-warn btn-sm" onclick={reconnect} disabled={reconnecting}>
          {reconnecting ? 'Reconnecting…' : 'Reconnect'}
        </button>
      {/if}
      <button class="btn btn-link btn-sm" onclick={() => { device.error = null }}>Dismiss</button>
    </div>
  </div>
{/if}

<style>
  .error-notice {
    display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem 0.75rem;
    background: #160c0a; border: 1px solid var(--red-dim); border-radius: 6px;
    padding: 0.6rem 0.9rem; margin-bottom: 1rem;
    font-size: 0.85rem; color: var(--amber);
  }
  /* Where they would leave it a few letters a line, the buttons go under the text. */
  .message { flex: 1 1 11rem; word-break: break-word; }
  .actions { display: flex; align-items: center; gap: 0.75rem; }
</style>
