import { test, expect } from '@playwright/test'
import { UsbSigner } from './usb-signer.js'

test('Home stops calling a signer live when it freezes, until it answers again', async ({ page }) => {
  // A second at a time, so that the simulated signer keeps up with the clock.
  const pass = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) await page.clock.runFor(1_000)
  }
  const doSomething = () => page.getByRole('heading', { name: 'SAPWOOD' }).click()
  const live = page.getByText('Your signer is live')
  const why = page.getByText('The signer is not answering over the cable.')

  await page.clock.install()
  const signer = new UsbSigner()
  signer.locked = false
  await signer.plugInto(page)
  await page.goto('/#/')
  await page.getByRole('button', { name: 'Connect by USB cable' }).click()
  await expect(live).toBeVisible()
  await pass(5)

  signer.silent = true
  await doSomething()
  await pass(20)
  await expect(live).toBeVisible() // it may only be joining WiFi
  await pass(20)
  await expect(page.getByText('Last check failed')).toBeVisible()
  await expect(why).toBeVisible()

  signer.silent = false
  await doSomething()
  await pass(10)
  await expect(live).toBeVisible()
  await expect(why).toHaveCount(0)
})
