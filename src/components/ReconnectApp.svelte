<script lang="ts">
  // An existing app's pairing link, shown again on request, with the steps for
  // reconnecting one that was reinstalled or moved.
  import { onMount } from 'svelte'
  import PairingQr from './PairingQr.svelte'
  import PairingIdentity from './PairingIdentity.svelte'
  import { device, mgmtClientUri } from '../lib/device.svelte.js'
  import { copyText } from '../lib/clipboard.js'
  import { bunkerHasRelay } from '../lib/bunker.js'
  import type { ConnectSlot } from '../lib/types.js'

  let { slot, onclose, instructions = true }: { slot: ConnectSlot; onclose: () => void; instructions?: boolean } = $props()
  const generation = device.connectionGeneration
  const identity = device.selectedSlot
  let uri = $state('')
  let error = $state('')
  let copied = $state('')

  $effect(() => {
    if (!device.connected || device.connectionGeneration !== generation || device.selectedSlot !== identity) onclose()
  })

  onMount(() => {
    let active = true
    void mgmtClientUri(slot.slot_index, slot.secret_fingerprint).then(value => {
      if (!active || !device.connected || device.connectionGeneration !== generation || device.selectedSlot !== identity) return
      if (!bunkerHasRelay(value)) {
        error = 'This pairing link has no relay. Check Advanced → Device → Network, then try again.'
      } else uri = value
    }).catch(e => {
      if (active) error = e instanceof Error ? e.message : 'Could not get the pairing link. Reconnect Sapwood and try again.'
    })
    return () => { active = false }
  })

  async function copy(link: string) {
    copied = await copyText(link) ? link : ''
    if (!copied) error = 'Could not copy the link. Scan the QR code instead.'
  }
</script>

<section class="reconnect" aria-label={`${instructions ? 'Reconnect' : 'Pairing link for'} ${slot.label || 'app'}`}>
  <h4>{instructions ? 'Reconnect' : 'Pairing link for'} {slot.label || 'app'}</h4>
  {#if instructions}
  <p>After reinstalling an app or moving to another device, its connection key can change.
    Heartwood may still show the old device as automatic while refusing the new one.</p>
  <ol>
    <li>In the app, scan this QR code or paste the pairing link to reconnect to the same identity.</li>
    <li>If Heartwood shows <strong>ADD DEVICE</strong> (<strong>rebind</strong> on older firmware), hold its button to approve the new device.
      Stay beside Heartwood while pairing: automatic signing does not skip this approval.</li>
    {#if device.mode === 'http'}
      <li>If your Heartwood is software with no board, approve the new device here within a minute, under <strong>Pending approval</strong>.</li>
    {/if}
    <li>Return to the app and retry the action that failed. Signing in alone does not prove it can decrypt.</li>
  </ol>
  <p>This reuses the existing connection and its permissions. You do not need to disconnect it first.</p>
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if uri}
    <PairingIdentity {slot} {uri}>
      {#snippet children(link)}
        {#if !instructions}<p>Scan this in the app, or copy the link. Showing it again does not change the pairing.</p>{/if}
        <PairingQr uri={link} />
        <div class="uri-box"><code>{link}</code></div>
        <button class="btn btn-secondary btn-sm" onclick={() => copy(link)}>{copied === link ? 'Pairing link copied' : 'Copy pairing link'}</button>
        <p class="hint">Keep this link private: it contains the connection's pairing secret.</p>
      {/snippet}
    </PairingIdentity>
  {:else if !error}
    <p role="status">Getting the existing pairing link…</p>
  {/if}
  <button class="btn btn-secondary btn-sm" onclick={onclose}>Close</button>
</section>

<style>
  .reconnect {
    margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--border);
    font-size: 0.85rem; color: var(--text-dim);
  }
  h4 { margin: 0 0 0.75rem; font-size: 0.95rem; color: #fff; }
  strong { color: var(--text); }
  p, li { line-height: 1.55; }
  ol { padding-left: 2rem; }
  li + li { margin-top: 0.5rem; }
  .uri-box { margin-bottom: 0.75rem; }
  .hint { margin: 0.6rem 0 1rem; font-size: 0.78rem; }
</style>
