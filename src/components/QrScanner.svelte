<script lang="ts">
  // Reads a QR code from this computer's camera. Frames are decoded in the
  // browser; nothing leaves it. The camera stops when a code is read, on
  // Cancel, or when the component goes away.
  import { onDestroy, onMount } from 'svelte'
  import { readQr, scanSize } from '../lib/qr.js'

  interface Props {
    /** Called with each decoded text until it returns true (accepted). */
    onresult: (text: string) => boolean
    oncancel: () => void
  }
  let { onresult, oncancel }: Props = $props()

  // A few reads a second is plenty for a code held up to the camera.
  const READ_GAP_MS = 200

  let video = $state<HTMLVideoElement | null>(null)
  let error = $state<string | null>(null)
  let stream: MediaStream | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  function release(s: MediaStream) {
    for (const track of s.getTracks()) track.stop()
  }

  function stop() {
    stopped = true
    if (timer) { clearTimeout(timer); timer = null }
    if (stream) release(stream)
    stream = null
  }

  onMount(async () => {
    if (!video) return
    if (!navigator.mediaDevices?.getUserMedia) {
      error = 'This browser gives no access to a camera. Copy the code on the phone and paste it instead.'
      return
    }
    try {
      // Any camera will do; where there is a choice, the one facing away.
      const opened = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
      })
      if (stopped) { release(opened); return }
      stream = opened
      video.srcObject = opened
    } catch {
      error = 'The camera could not be opened (no camera, or permission refused). Copy the code on the phone and paste it instead.'
      return
    }
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) {
      stop()
      error = 'This browser cannot read the camera picture. Copy the code on the phone and paste it instead.'
      return
    }
    // Each read is scheduled after the last finishes, so a slow frame never queues more.
    const read = () => {
      timer = null
      if (stopped) return
      const player = video
      if (player && player.readyState >= 2 && player.videoWidth > 0) {
        const { width, height } = scanSize(player.videoWidth, player.videoHeight)
        if (canvas.width !== width) canvas.width = width
        if (canvas.height !== height) canvas.height = height
        let text: string | undefined
        try {
          context.drawImage(player, 0, 0, width, height)
          text = readQr(context.getImageData(0, 0, width, height))
        } catch { /* an unreadable frame; try the next */ }
        if (text && onresult(text)) { stop(); return }
      }
      if (!stopped) timer = setTimeout(read, READ_GAP_MS)
    }
    timer = setTimeout(read, READ_GAP_MS)
  })

  onDestroy(stop)
</script>

<div class="scanner">
  <!-- svelte-ignore a11y_media_has_caption -->
  <video bind:this={video} autoplay playsinline muted class:hidden={!!error}></video>
  {#if error}
    <p class="warn-text">{error}</p>
  {:else}
    <p class="hint-sm">Hold the phone's code up to this computer's camera.</p>
  {/if}
  <button class="btn btn-ghost btn-sm" onclick={() => { stop(); oncancel() }}>Stop the camera</button>
</div>

<style>
  .scanner { display: flex; flex-direction: column; gap: 0.5rem; align-items: flex-start; }
  video {
    width: 280px; max-width: 100%; aspect-ratio: 4 / 3; object-fit: cover;
    border: 1px solid var(--border); border-radius: 6px; background: #000;
  }
  .hidden { display: none; }
</style>
