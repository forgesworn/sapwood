<script lang="ts">
  // Shown when the signer refused this browser's USB pairing because another
  // browser or bridge holds it. Moving management here is one button hold on
  // the signer: the firmware asks "Set bridge secret?" before it replaces the
  // pairing, and a signer locked after a power cut refuses until unlocked.
  import { device, replaceUsbPairing } from '../lib/device.svelte.js'
  import ConfirmButton from './ConfirmButton.svelte'

  let busy = $state(false)
  let error = $state('')

  async function handOver() {
    busy = true
    error = ''
    try {
      await replaceUsbPairing()
    } catch (e) {
      error = e instanceof Error ? e.message : 'The signer did not take the new pairing.'
    } finally {
      busy = false
    }
  }
</script>

{#if device.mode === 'serial' && device.usbPairingRefused}
  <section class="card card--warn usb-handover" aria-labelledby="usb-handover-title">
    <h2 id="usb-handover-title" class="handover-title">This signer is managed from another computer</h2>
    <p class="hint">Over USB, a signer takes management from one browser or bridge at a time, and it
      is paired with a different one. To manage it from here, move USB
      management to this computer. The signer asks for its button, and the other browser or
      bridge stops managing it over USB.</p>
    <p class="hint-sm">Your keys, apps and WiFi settings stay as they are. If this signer is locked
      after a power cut, unlock it with its PIN or a phone first: a locked signer refuses a new
      manager, which is what protects a stolen board. A signer with no encryption only asks for
      the button.</p>
    <ConfirmButton
      label="Make this computer the USB manager"
      question="Move USB management to this computer? The browser or bridge it is paired with will no longer manage it over USB."
      confirmLabel="Yes, ask the signer"
      busyLabel="Waiting for the button…"
      {busy}
      buttonClass="btn btn-primary btn-sm"
      onconfirm={handOver}
    />
    {#if error}<p class="warn-text" role="alert">{error}</p>{/if}
  </section>
{/if}

<style>
  .usb-handover { display: flex; flex-direction: column; gap: 0.6rem; margin-bottom: 1rem; }
  .handover-title { font-size: 1rem; margin: 0; }
  .usb-handover .hint, .usb-handover .hint-sm { margin: 0; }
</style>
