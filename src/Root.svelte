<script lang="ts">
  import { atOldAddress, NEW_ADDRESS } from './lib/address.js'
  import { router } from './lib/route.svelte.js'
  import type { Route } from './lib/route.svelte.js'
  import type { Component } from 'svelte'

  const routes = {
    admin: () => import('./App.svelte'),
    flash: () => import('./Flasher.svelte'),
    move: () => import('./Move.svelte'),
  } satisfies Record<Route, () => Promise<{ default: Component }>>

  // At the address being retired, no new device is set up and nothing is brought in:
  // the notice says where to go instead.
  const moved = atOldAddress()
  const here = $derived(!moved || router.route === 'admin')

  let RouteComponent = $state<Component | null>(null)
  let routeError = $state('')
  let loadSeq = 0

  $effect(() => {
    const seq = ++loadSeq
    routeError = ''
    RouteComponent = null
    if (!here) return
    void routes[router.route]().then((mod) => {
      if (seq === loadSeq) RouteComponent = mod.default
    }).catch((e) => {
      if (seq === loadSeq) routeError = e instanceof Error ? e.message : 'Route failed to load'
    })
  })
</script>

{#if moved}
  {#await import('./components/OldAddress.svelte') then { default: OldAddress }}
    <OldAddress />
  {:catch}
    <p class="moved">Sapwood has moved to <a href={NEW_ADDRESS}>sapwood.forgesworn.dev</a>. Reload this page to bring your keys.</p>
  {/await}
{/if}
{#if !here}
  <!-- Only the notice. -->
{:else if routeError}
  <main class="route-loading" role="alert">
    <p>Could not load Sapwood.</p>
    <button class="btn btn-secondary btn-sm" onclick={() => location.reload()}>Reload</button>
  </main>
{:else if RouteComponent}
  <RouteComponent />
{:else}
  <main class="route-loading" aria-busy="true">
    <p>Loading Sapwood…</p>
  </main>
{/if}

<style>
  .moved { margin: 1rem; color: var(--amber); }
  .moved a { color: var(--green); }
  .route-loading {
    min-height: 100vh;
    min-height: 100dvh;
    display: grid;
    place-content: center;
    gap: 1rem;
    color: var(--text-muted);
    font-size: 0.9rem;
    text-align: center;
  }
  .route-loading p { margin: 0; }
</style>
