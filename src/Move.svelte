<script lang="ts">
  // `#/move`: add the file saved at the old address (OldAddress.svelte) to this
  // browser's own keys and settings.
  import { OLD_ADDRESS } from './lib/address.js'
  import { addSaved, describeSaved, differences, openSaved, type Differences, type Saved } from './lib/move.js'
  import { navigate } from './lib/route.svelte.js'

  let file = $state<File | null>(null)
  let pass = $state('')
  let busy = $state(false)
  let error = $state('')
  let found = $state.raw<{ saved: Saved; differs: Differences } | null>(null)
  let usbPairing = $state(false)
  let vaultKeys = $state<string[]>([])
  let done = $state(false)

  const differs = $derived(!!found && (found.differs.usbPairing || found.differs.vaultKeys.length > 0))
  const leftOut = $derived(!!found
    && ((found.differs.usbPairing && !usbPairing) || found.differs.vaultKeys.length > vaultKeys.length))

  async function open() {
    if (!file) return
    error = ''
    busy = true
    // Let the button say so before the passphrase work holds the page up.
    await new Promise((resolve) => setTimeout(resolve, 30))
    try {
      const saved = openSaved(await file.text(), pass)
      found = { saved, differs: differences(saved) }
      usbPairing = false
      vaultKeys = []
      pass = ''
    } catch (e) {
      error = e instanceof Error ? e.message : 'The file could not be read.'
    } finally {
      busy = false
    }
  }

  function add() {
    if (!found) return
    error = ''
    try {
      addSaved(found.saved, { usbPairing, vaultKeys })
      done = true
    } catch {
      error = 'This browser did not save everything. Check that it allows this page to store data, then try again.'
    }
  }

  function openSapwood() {
    history.replaceState(null, '', location.pathname)
    location.reload()
  }
</script>

<!-- Everything that read storage before the file was added has to read it again. -->
<svelte:window onhashchange={() => { if (done) location.reload() }} />

<main>
  <header>
    <div class="brand">
      <h1>SAPWOOD</h1>
      <span class="divider"></span>
      <p class="tagline">SHAPE YOUR SIGNER</p>
    </div>
    {#if !done}<button class="btn-link" onclick={() => navigate('admin')}>← Back to Sapwood</button>{/if}
  </header>

  <section class="card card--raised">
    <h2>Bring your keys and settings</h2>
    {#if done}
      <p class="success-text" role="status">Added to this browser.</p>
      <p class="hint">
        Once you can manage your signer from here, use the file to remove your keys from
        <a href={OLD_ADDRESS} target="_blank" rel="noopener">the old address</a>.
        {#if leftOut}
          Then keep it: it still has what you left out, in case your signer refuses this browser.
        {:else}
          Then keep it somewhere safe as a backup, or delete it.
        {/if}
      </p>
      <button class="btn btn-primary" onclick={openSapwood}>Open Sapwood</button>
    {:else if found}
      <p class="hint">
        The file holds {describeSaved(found.saved) || 'nothing'}. They are added to what this browser already has.
      </p>
      {#if differs}
        <fieldset class="card card--warn">
          <legend class="hint">
            These are not the same in the file as in this browser, and a signer accepts only one of
            each. Tick only what your signer has refused: it replaces this browser’s own.
          </legend>
          {#if found.differs.usbPairing}
            <label>
              <input type="checkbox" bind:checked={usbPairing} />
              My signer refuses this browser over USB. Use the USB pairing in the file.
            </label>
          {/if}
          {#each found.differs.vaultKeys as { signer, name } (signer)}
            <label>
              <input type="checkbox" bind:group={vaultKeys} value={signer} />
              “{name}” refuses this browser’s vault key. Use the one in the file.
            </label>
          {/each}
        </fieldset>
      {/if}
      <div class="actions">
        <button class="btn btn-primary" onclick={add}>Add to this browser</button>
        <button class="btn btn-ghost" onclick={() => { found = null; error = '' }}>Choose another file</button>
      </div>
    {:else}
      <p class="hint">
        Choose the file you saved at Sapwood’s old address, and enter its passphrase. Open only a file
        that you made yourself: it can hold keys that manage your signers.
      </p>
      <form onsubmit={(e) => { e.preventDefault(); void open() }}>
        <input class="field-input" type="file" aria-label="The file you saved" accept=".json,application/json"
          onchange={(e) => { file = e.currentTarget.files?.[0] ?? null; error = '' }} disabled={busy} />
        <input class="field-input" type="password" aria-label="Passphrase" placeholder="Passphrase"
          autocomplete="off" bind:value={pass} disabled={busy} />
        <button class="btn btn-primary" disabled={busy || !file || !pass}>{busy ? 'Opening…' : 'Open the file'}</button>
      </form>
    {/if}
    {#if error}<p class="error-text" role="alert">{error}</p>{/if}
  </section>
</main>

<style>
  main { max-width: 640px; margin: 0 auto; padding: 2.5rem 1.5rem 3rem; }
  header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 1rem; margin-bottom: 2rem; }
  .brand { display: flex; align-items: baseline; gap: 1rem; }
  h1 { margin: 0; font-size: 1.9rem; font-weight: 700; color: #fff; letter-spacing: 0.15em; }
  .divider { width: 2px; height: 1.2rem; background: var(--green); box-shadow: var(--green-glow); align-self: center; }
  .tagline { margin: 0; font-size: 0.7rem; font-weight: 500; color: var(--green-dim); letter-spacing: 0.2em; }
  h2 { margin: 0 0 0.75rem; font-size: 1.2rem; font-weight: 600; color: #fff; }
  form { display: flex; flex-direction: column; align-items: flex-start; gap: 0.6rem; }
  .field-input { width: 100%; box-sizing: border-box; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.6rem; }
  fieldset { margin: 0 0 1rem; padding: 0.9rem 1rem; min-width: 0; display: grid; gap: 0.7rem; }
  legend { float: left; margin: 0; padding: 0; }
  label { display: flex; align-items: flex-start; gap: 0.6rem; font-size: 0.85rem; line-height: 1.5; color: var(--text); }
  .success-text { margin: 0 0 0.6rem; }
  a { color: var(--green); }
  @media (max-width: 640px) {
    main { padding: 1.25rem 1rem 2.5rem; }
    h1 { font-size: 1.5rem; letter-spacing: 0.08em; }
  }
</style>
