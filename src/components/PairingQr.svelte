<script lang="ts">
  // A pairing link as a scannable code. The white card is the quiet zone.
  import { qrSvg } from '../lib/qr.js'

  let { uri }: { uri: string } = $props()
  const qr = $derived(qrSvg(uri))
</script>

<div class="qr" role="img" aria-label="Pairing QR code">{@html qr}</div>

<style>
  .qr { width: 196px; max-width: 100%; box-sizing: border-box; padding: 12px; background: white; border-radius: 6px; margin: 1rem 0; }
  .qr :global(svg) { display: block; width: 100%; height: auto; }
</style>
