<script lang="ts">
  // Above everything at the old GitHub Pages address. Browsers keep storage per
  // address, so what the owner has saved here has to be carried to the new one.
  import { NEW_ADDRESS } from '../lib/address.js'
  import { downloadText } from '../lib/download.js'
  import { describeSaved, openSaved, removeSavedHere, savedHere, sealSaved } from '../lib/move.js'
  import { navigate, router } from '../lib/route.svelte.js'
  import { tick } from 'svelte'
  import ConfirmButton from './ConfirmButton.svelte'

  const FILE = 'sapwood-keys-and-settings.json'
  const contents = describeSaved(savedHere())
  const setup = $derived(router.route === 'flash')

  let open = $state(false)
  let steps = $state<HTMLElement | null>(null)
  let busy = $state<'' | 'saving' | 'removing'>('')

  let pass = $state('')
  let again = $state('')
  let saveError = $state('')
  let made = $state(false)

  let file = $state<File | null>(null)
  let filePass = $state('')
  let removeError = $state('')

  const text = (e: unknown) => (e instanceof Error ? e.message : 'This browser refused.')
  /** Let the button say so before the passphrase work holds the page up. */
  const painted = () => new Promise((resolve) => setTimeout(resolve, 30))

  async function showSteps() {
    open = true
    await tick()
    steps?.focus()
  }

  async function save() {
    saveError = ''
    made = false
    if (!pass) { saveError = 'Enter a passphrase.'; return }
    if (pass !== again) { saveError = 'The passphrases do not match.'; return }
    busy = 'saving'
    await painted()
    try {
      downloadText(FILE, sealSaved(savedHere(), pass))
      made = true
      pass = again = ''
    } catch (e) {
      saveError = text(e)
    } finally {
      busy = ''
    }
  }

  async function remove() {
    if (!file) return
    removeError = ''
    busy = 'removing'
    await painted()
    try {
      removeSavedHere(openSaved(await file.text(), filePass))
      // Parts of the page still hold what they read when it opened.
      location.reload()
    } catch (e) {
      removeError = text(e)
      busy = ''
    }
  }
</script>

<section class="old-address" aria-labelledby="moved-title">
  <h2 id="moved-title">Sapwood has moved</h2>
  <p>
    It is now at <a href={NEW_ADDRESS}>sapwood.forgesworn.dev</a>. This copy is being retired{setup ? ', so set up your device there' : ''}.
    {#if contents}
      Browsers keep keys separately for each address: here you have {contents}.
    {:else}
      You have nothing saved here.
    {/if}
  </p>
  {#if !open}
    <div class="actions">
      {#if contents}
        <button class="btn btn-primary" onclick={showSteps}>Take them with me</button>
      {/if}
      <a class="btn {contents ? 'btn-secondary' : 'btn-primary'}" href={setup ? `${NEW_ADDRESS}/#/flash` : NEW_ADDRESS}>
        {setup ? 'Set up a device there' : 'Open the new address'}
      </a>
      {#if setup}<button class="btn btn-ghost" onclick={() => navigate('admin')}>Back</button>{/if}
    </div>
  {:else}
    <ol tabindex="-1" bind:this={steps}>
      <li>
        <h3>Save them to a file</h3>
        <p>Whoever has the file and its passphrase can manage your signers, so choose a strong one.</p>
        <form onsubmit={(e) => { e.preventDefault(); void save() }}>
          <input class="field-input" type="password" aria-label="Passphrase" placeholder="Passphrase"
            autocomplete="new-password" bind:value={pass} disabled={!!busy} />
          <input class="field-input" type="password" aria-label="Confirm passphrase" placeholder="Confirm passphrase"
            autocomplete="new-password" bind:value={again} disabled={!!busy} />
          <button class="btn btn-primary btn-sm" disabled={!!busy}>{busy === 'saving' ? 'Encrypting…' : 'Save the file'}</button>
        </form>
        {#if saveError}<p class="error-text" role="alert">{saveError}</p>{/if}
        {#if made}<p class="success-text" role="status">Look for {FILE} in your downloads.</p>{/if}
      </li>
      <li>
        <h3>Open the file at the new address</h3>
        <a class="btn btn-secondary btn-sm" href="{NEW_ADDRESS}/#/move" target="_blank" rel="noopener">Open sapwood.forgesworn.dev</a>
      </li>
      <li>
        <h3>Remove them from this address</h3>
        <p>
          Do this once Sapwood works at the new address. Choose the file again: nothing is removed
          unless it holds everything saved here.
        </p>
        <div class="form">
          <input class="field-input" type="file" aria-label="The file you saved" accept=".json,application/json"
            onchange={(e) => { file = e.currentTarget.files?.[0] ?? null; removeError = '' }} disabled={!!busy} />
          <input class="field-input" type="password" aria-label="Passphrase of the file" placeholder="Passphrase"
            autocomplete="off" bind:value={filePass} disabled={!!busy} />
          <ConfirmButton
            label="Remove them"
            question="Remove Sapwood’s keys from this address?"
            confirmLabel="Yes, remove them"
            busyLabel="Checking the file…"
            busy={busy === 'removing'}
            disabled={!file || !filePass || !!busy}
            onconfirm={remove}
          />
        </div>
        {#if removeError}<p class="error-text" role="alert">{removeError}</p>{/if}
      </li>
    </ol>
  {/if}
</section>

<style>
  .old-address {
    max-width: 1020px; margin: 1rem auto 0; padding: 1rem 1.2rem; box-sizing: border-box;
    background: #221a08; border: 1px solid var(--amber); border-radius: 6px;
    font-size: 0.85rem; line-height: 1.55; color: var(--text);
  }
  @media (max-width: 1052px) { .old-address { margin-inline: 1rem; } }
  h2 { margin: 0 0 0.4rem; font-size: 1.05rem; color: #fff; }
  h3 { margin: 0 0 0.4rem; font-size: 0.92rem; color: var(--text); }
  p:not(.error-text, .success-text) { margin: 0; }
  a:not(.btn) { color: var(--green); }
  .actions { display: flex; flex-wrap: wrap; gap: 0.6rem; margin-top: 0.8rem; }
  a.btn { text-decoration: none; }
  ol { margin: 1.2rem 0 0; padding-left: 1.6rem; display: grid; gap: 1.2rem; outline: none; }
  li::marker { color: var(--amber); font-weight: 600; font-size: 0.92rem; }
  form, .form { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin-top: 0.6rem; }
  .field-input { flex: 1 1 14rem; min-width: 0; padding: 0.45rem 0.6rem; font-size: 0.85rem; }
</style>
