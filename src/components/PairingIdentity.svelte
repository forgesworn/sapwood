<script lang="ts">
  // A pairing link names one identity. When the signer has no record of which
  // one an app uses, the owner picks it here instead of getting a link that
  // silently names the main identity.
  import { device } from '../lib/device.svelte.js'
  import { appIdentity, linkIdentity } from '../lib/app-identity.js'
  import { bunkerUriWithEndpoint } from '../lib/bunker.js'
  import type { ConnectSlot } from '../lib/types.js'

  let { slot, uri = $bindable() }: { slot: ConnectSlot; uri: string } = $props()
  const app = $derived(appIdentity(slot, device.masters, device.selectedSlot))
  const current = $derived(/^bunker:\/\/([0-9a-f]{64})/i.exec(uri)?.[1]?.toLowerCase() ?? '')
</script>

{#if !app.bound && app.choices.length > 1}
  <label class="pick">
    <span>This link connects as</span>
    <select class="field-input" value={current}
      onchange={(e) => { uri = bunkerUriWithEndpoint(uri, e.currentTarget.value) }}>
      {#each app.choices as choice (choice.hex)}
        <option value={choice.hex}>{choice.label}{choice.persona ? ' (persona)' : ''}</option>
      {/each}
    </select>
  </label>
  {#if !linkIdentity(app)}
    <p class="warn-text">The signer has no record of which persona this app uses. Choose the one you
      paired it with, or the app will connect as a different identity.</p>
  {/if}
{/if}

<style>
  .pick { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; margin: 0.75rem 0; font-size: 0.85rem; }
  .pick select { width: auto; max-width: 100%; }
</style>
