<script lang="ts">
  // One app on Home: what it may do, its pairing link, and the way out. The
  // rest (client keys, presets, approvals while away) is in Advanced › Apps.
  import { appIdentity, describeAppIdentity } from '../lib/app-identity.js'
  import {
    device, mgmtApproveSigning, mgmtCanApproveSigning, mgmtRevokeClient, mgmtUpdateClient, type ClientUpdate,
  } from '../lib/device.svelte.js'
  import type { ConnectSlot } from '../lib/types.js'
  import ConfirmButton from './ConfirmButton.svelte'
  import KindPermissions from './KindPermissions.svelte'
  import ReconnectApp from './ReconnectApp.svelte'

  let { slot }: { slot: ConnectSlot } = $props()

  let link = $state<'show' | 'reconnect' | null>(null)
  let busy = $state<'allowing' | 'saving' | 'disconnecting' | null>(null)

  // Over a bridge, permissions are changed in Advanced.
  const editable = $derived(device.mode === 'serial' || device.mode === 'relay')
  // An exact policy without signing. "Allow signing" would lift its limits.
  const noSigning = $derived(!!slot.strict_permissions && !(slot.allowed_methods ?? []).includes('sign_event'))
  const identity = $derived(describeAppIdentity(appIdentity(slot, device.masters, device.selectedSlot)))

  // One badge, and a line only for what neither it nor the permissions below say.
  const status = $derived.by((): { badge: string; line?: string } => {
    if (!slot.current_pubkey) return { badge: 'waiting', line: 'Waiting for the app to connect with the link.' }
    if (noSigning) {
      return {
        badge: 'no signing',
        line: 'Its exact policy does not include signing. To let it sign, connect it again with a preset that names the event kinds.',
      }
    }
    if (device.softwareSigner && !slot.auto_approve) {
      return { badge: 'asks each time', line: 'Each request, reading messages included, waits for your approval in Sapwood.' }
    }
    if (device.softwareSigner && !slot.signing_approved) {
      return { badge: 'paired', line: 'Each signature waits for your approval in Sapwood.' }
    }
    if (!slot.signing_approved) {
      return { badge: 'paired', line: `Not allowed to sign yet.${slot.strict_permissions ? '' : ' The signer asks for its button when the app tries.'}` }
    }
    if (!slot.auto_approve) return { badge: 'asks each time', line: 'Can’t read messages until set to automatic.' }
    return { badge: 'automatic', line: editable ? undefined : 'Signs what it is allowed to without asking.' }
  })

  async function run(what: NonNullable<typeof busy>, change: () => Promise<unknown>) {
    busy = what
    device.error = null
    try { await change() }
    catch (e) { device.error = e instanceof Error ? e.message : 'Could not change this app.' }
    finally { if (busy === what) busy = null }
  }
  const update = (changes: ClientUpdate) =>
    run('saving', () => mgmtUpdateClient(slot.slot_index, changes, slot.secret_fingerprint))
</script>

<div class="card app-card">
  <div class="app-row">
    <div class="app-info">
      <span class="app-name">
        {slot.label || `app ${slot.slot_index}`}
        <span class="app-badge" class:auto={status.badge === 'automatic'} class:ask={status.badge === 'asks each time'}>{status.badge}</span>
      </span>
      {#if identity}<span class="app-state">{identity}</span>{/if}
      {#if status.line}<span class="app-state">{status.line}</span>{/if}
    </div>
    <div class="app-actions">
      {#if slot.current_pubkey && !slot.signing_approved && !slot.strict_permissions && mgmtCanApproveSigning()}
        <button class="btn btn-secondary btn-sm allow" disabled={busy !== null}
          onclick={() => run('allowing', () => mgmtApproveSigning(slot.slot_index, slot.secret_fingerprint))}>
          {busy === 'allowing' ? 'Allowing…' : 'Allow signing'}
        </button>
      {/if}
      {#if slot.current_pubkey && slot.signing_approved && editable}
        <!-- Automatic is also what lets an app read messages: the signer will not
             ask for its button for each one, and refuses instead. -->
        <button class="btn btn-secondary btn-sm" disabled={busy !== null} onclick={() => update({ auto_approve: !slot.auto_approve })}>
          {busy === 'saving' ? 'Saving…' : slot.auto_approve ? 'Ask each time' : 'Make automatic'}
        </button>
      {/if}
      <button class="btn btn-secondary btn-sm" aria-expanded={link !== null}
        onclick={() => { link = link ? null : slot.current_pubkey ? 'reconnect' : 'show' }}>
        {link ? 'Hide link' : slot.current_pubkey ? 'Reconnect app' : 'Show link'}
      </button>
      <ConfirmButton
        label="Disconnect"
        question="Disconnect this app? It loses access straight away. No button press is needed. To use it again, you’ll have to pair it again."
        confirmLabel="Yes, disconnect"
        busyLabel="Disconnecting…"
        busy={busy === 'disconnecting'}
        disabled={busy !== null}
        buttonClass="btn btn-danger btn-sm borderless"
        onconfirm={() => run('disconnecting', () => mgmtRevokeClient(slot.slot_index, slot.secret_fingerprint))}
      />
    </div>
  </div>
  {#if link}
    {#key slot.secret_fingerprint}
      <ReconnectApp {slot} instructions={link === 'reconnect'} onclose={() => { link = null }} />
    {/key}
  {/if}
  {#if editable && slot.signing_approved && !noSigning}
    <KindPermissions
      allowedKinds={slot.allowed_kinds}
      unrestricted={slot.allowed_kinds.length === 0}
      signingApproved
      autoApprove={slot.auto_approve}
      strictPermissions={slot.strict_permissions ?? false}
      updating={busy === 'saving'}
      onchange={(kinds) => update({ allowed_kinds: kinds ?? [] })}
    />
  {/if}
</div>

<style>
  .app-card { padding: 0.85rem 1.1rem; margin-bottom: 0.5rem; }
  .app-row { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
  .app-info { display: flex; flex-direction: column; gap: 0.2rem; min-width: 0; }
  .app-name {
    display: flex; flex-wrap: wrap; align-items: center; gap: 0.2rem 0.7rem;
    font-size: 0.98rem; font-weight: 600; color: #fff; overflow-wrap: anywhere;
  }
  .app-badge {
    font-size: 0.58rem; letter-spacing: 0.06em; text-transform: uppercase; font-weight: 600;
    border-radius: 3px; padding: 0.08rem 0.4rem;
    border: 1px solid var(--border-bright); color: var(--text-dim);
  }
  .app-badge.auto { color: var(--green); border-color: var(--green-dim); background: #08130d; }
  .app-badge.ask { color: #cba24a; border-color: #5a4a20; background: #120f06; }
  .app-state { font-size: 0.78rem; color: var(--text-muted); line-height: 1.45; }
  .app-actions { display: flex; gap: 0.4rem; flex-shrink: 0; align-items: center; }
  .allow { color: var(--green); border-color: var(--green-dim); }
  .allow:hover:not(:disabled) { background: #002a12; border-color: var(--green); }
  /* Home's app rows read calmer with a borderless disconnect. */
  .app-actions :global(.btn-danger.borderless) { border-color: transparent; }
  /* While a disconnect question is open, the actions take a line of their own:
     the full-sentence question otherwise widens the no-shrink action row past
     the card and squeezes the app's details into a thin column. */
  .app-row:has(:global(.confirm-inline)) { flex-wrap: wrap; }
  .app-actions:has(:global(.confirm-inline)) { width: 100%; flex-wrap: wrap; justify-content: flex-end; }

  /* Below desktop width there is no room for an app's details beside its
     buttons, so the buttons take a line of their own. */
  @media (max-width: 1023px) {
    .app-row { flex-wrap: wrap; }
    /* The actions must wrap too: three no-wrap buttons overflow a phone-width
       card and poke out of its left edge when forced onto one line. */
    .app-actions { width: 100%; justify-content: flex-end; flex-wrap: wrap; }
  }
</style>
