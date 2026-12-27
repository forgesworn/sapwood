<script lang="ts">
  // What heartwoodd's software signer holds until the owner answers: it has no
  // button to ask with. Shows nothing when nothing waits.
  import { device, httpTransport } from '../lib/device.svelte.js'
  import { kindLabel } from '../lib/kinds.js'
  import { identityName } from '../lib/identity-names.svelte.js'

  let errors = $state<Record<string, string>>({})

  async function resolve(id: string, action: 'approve' | 'deny') {
    const result = await httpTransport.resolveApproval(id, action)
    if (result.ok) {
      const { [id]: _gone, ...rest } = errors
      errors = rest
      device.approvals = device.approvals.filter(a => a.id !== id)
    } else {
      const verb = action === 'deny' ? 'deny' : 'approve'
      errors = { ...errors, [id]: `Could not ${verb}: ${result.error}` }
    }
  }
</script>

{#if device.approvals.length > 0}
  <section class="card card--warn">
    <h3 class="section-label section-label--amber">Pending approval</h3>
    {#each device.approvals as req (req.id)}
      {@const joining = req.method === 'connect'}
      {@const identity = device.masters.length > 1 && device.masters.find((m) => m.slot === req.master_slot)}
      <div class="approval-card">
        <div class="approval-info">
          <span class="approval-method">{joining ? `New device for ${req.slot_label || 'an app'}` : req.method}</span>
          {#if req.event_kind != null}
            <span class="approval-kind">{kindLabel(req.event_kind)}</span>
          {/if}
          {#if !joining}
            <span class="approval-client">{req.slot_label || 'Not paired'}</span>
          {/if}
          {#if identity}
            <span class="approval-client">as {identityName(identity) || `${identity.npub.slice(0, 12)}…`}</span>
          {/if}
          {#if req.client_pubkey}
            <span class="approval-client" title={req.client_pubkey}>{req.client_pubkey.slice(0, 8)}…{req.client_pubkey.slice(-8)}</span>
          {/if}
        </div>
        {#if joining}
          <p class="approval-more">It has the app’s pairing link. Approve it only if you are connecting it now:
            it can then do all that the app is allowed to do.
            {#if req.replaces_oldest}<strong>This pairing is full, so approving it removes the oldest device.</strong>{/if}</p>
        {:else}
          {#if req.content_preview}<p class="approval-more">“{req.content_preview}”</p>{/if}
          {#if !req.slot_label}
            <p class="approval-more"><strong>Anyone who knows your signer’s address can send this. Deny it unless you know what it is.</strong></p>
          {/if}
        {/if}
        <div class="approval-actions">
          <button class="btn btn-primary btn-sm" onclick={() => resolve(req.id, 'approve')}>Approve</button>
          <button class="btn btn-danger btn-sm" onclick={() => resolve(req.id, 'deny')}>Deny</button>
        </div>
        {#if errors[req.id]}
          <p class="error-text approval-error" role="alert">{errors[req.id]}</p>
        {/if}
      </div>
    {/each}
  </section>
{/if}

<style>
  .approval-card {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.5rem 1rem;
    padding: 0.6rem 0;
    border-top: 1px solid #221c00;
  }
  .approval-card:first-of-type { border-top: none; }

  .approval-info {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.3rem 0.6rem;
    min-width: 0;
  }

  .approval-method {
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--amber);
    font-family: inherit;
    overflow-wrap: anywhere;
  }

  .approval-kind {
    font-size: 0.75rem;
    color: var(--text-dim);
    background: #1a1500;
    border: 1px solid #2a2000;
    border-radius: 3px;
    padding: 0.15rem 0.45rem;
  }

  .approval-client {
    font-size: 0.75rem;
    color: var(--text-muted);
    overflow-wrap: anywhere;
  }

  .approval-more, .approval-error { grid-column: 1 / -1; margin: 0; }
  .approval-more { font-size: 0.8rem; line-height: 1.5; color: var(--text-dim); overflow-wrap: anywhere; }
  .approval-more strong { color: var(--amber); }

  .approval-actions {
    display: flex;
    gap: 0.5rem;
    grid-area: 1 / 2;
  }
  /* What is being approved is read before the buttons. */
  @media (max-width: 480px) {
    .approval-card { grid-template-columns: minmax(0, 1fr); }
    .approval-actions { grid-area: auto; }
  }
</style>
