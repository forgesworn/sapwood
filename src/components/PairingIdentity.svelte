<script lang="ts">
  // A pairing link names one identity. When nothing says which one an app
  // uses, the owner picks it before any link or QR is shown: one that silently
  // named the main identity would connect the app as the wrong identity.
  import type { Snippet } from 'svelte'
  import { device } from '../lib/device.svelte.js'
  import { appIdentity, linkIdentity } from '../lib/app-identity.js'
  import { bunkerUriWithEndpoint } from '../lib/bunker.js'
  import type { ConnectSlot } from '../lib/types.js'

  interface Props {
    slot: ConnectSlot
    /** The link as the signer reissued it. */
    uri: string
    /** Shown only once the identity is known, with the link that names it. */
    children: Snippet<[string]>
  }
  let { slot, uri, children }: Props = $props()

  const app = $derived(appIdentity(slot, device.masters, device.selectedSlot))
  const known = $derived(linkIdentity(app))
  // A recorded persona is certain. One inferred from approvals can be changed.
  const certain = $derived(!!known && (!!app.bound || app.choices.length === 1))
  let picked = $state('')
  const target = $derived(certain ? known!.hex : picked || known?.hex || '')
</script>

{#if app.choices.length > 0 && !certain}
  <label class="pick">
    <span>This link connects as</span>
    <select class="field-input" value={target} onchange={(e) => { picked = e.currentTarget.value }}>
      {#if !target}<option value="" disabled>Choose…</option>{/if}
      {#each app.choices as choice (choice.hex)}
        <option value={choice.hex}>{choice.label}{choice.persona ? ' (persona)' : ''}</option>
      {/each}
    </select>
  </label>
  {#if !target}
    <p class="warn-text">{app.bound
      ? `This app was paired with ${app.bound.label}, which is no longer one of this identity’s personas. Choose who it should connect as.`
      : 'The signer has no record of which persona this app uses. Choose the one you paired it with, or the app will connect as a different identity.'}</p>
  {/if}
{/if}

{#if app.choices.length === 0}
  {@render children(uri)}
{:else if target}
  {@render children(picked && !certain ? bunkerUriWithEndpoint(uri, picked) : uri)}
{/if}

<style>
  .pick { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; margin: 0.75rem 0; font-size: 0.85rem; }
  .pick select { width: auto; max-width: 100%; }
</style>
