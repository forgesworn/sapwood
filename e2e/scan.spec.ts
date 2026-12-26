import { test, expect } from '@playwright/test'
import { encode } from '@forgesworn/qr'
import { UsbSigner } from './usb-signer.js'

const CODE = `heartwood-unlock:enrol?v=1&p=${'ab'.repeat(32)}&r=${'cd'.repeat(16)}&label=Pixel&relay=wss%3A%2F%2Frelay.example`

// The library falls back to a slower decoder without a word if its WebAssembly
// is missing, blocked or broken, so this says which one read the code.
test('reads a phone\'s code from the camera, with the WebAssembly decoder', async ({ page }) => {
  const signer = new UsbSigner()
  signer.locked = false
  await signer.plugInto(page)
  const { size, modules } = encode(CODE)
  await page.addInitScript(({ size, modules }) => {
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', ({ data }) => {
          if (data.hits?.length) document.documentElement.dataset.decoder = data.backend
        })
      }
    }
    // A camera held up to the phone's screen.
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 })
      const view = canvas.getContext('2d')!
      const side = Math.floor(600 / size)
      const draw = () => {
        view.fillStyle = '#fff'
        view.fillRect(0, 0, canvas.width, canvas.height)
        view.fillStyle = '#000'
        modules.forEach((dark, at) => {
          if (dark) view.fillRect(340 + (at % size) * side, 60 + Math.floor(at / size) * side, side, side)
        })
      }
      draw()
      setInterval(draw, 100)
      return canvas.captureStream(10)
    }
  }, { size, modules: [...modules] })

  await page.goto('/#/')
  await page.getByRole('button', { name: 'Connect by USB cable' }).click()
  await expect(page.getByText('Your signer is live')).toBeVisible()
  await page.getByRole('button', { name: 'Advanced ⚙', exact: true }).click()
  await page.getByRole('button', { name: 'Device', exact: true }).click()
  // With no phone enrolled, "After a power cut" opens by itself.
  await page.getByText('Phone shows a code instead?').click()
  await page.getByRole('button', { name: "Scan the phone's code" }).click()

  await expect(page.getByText('Check Cambium shows these five words')).toBeVisible()
  await page.getByText('Why compare with the phone').click()
  await expect(page.getByRole('cell', { name: 'Pixel' })).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-decoder', 'wasm')
})
