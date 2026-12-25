import { afterEach, expect, it } from 'vitest'
import { render, screen } from '@testing-library/svelte'
import { device } from '../lib/device.svelte.js'
import StatusBar from './StatusBar.svelte'

afterEach(() => {
  device.connected = false
  device.mode = 'none'
  device.relayStatusError = null
})

it('WiFi: says why no identity has been read yet', () => {
  device.connected = true
  device.mode = 'relay'
  device.masters = []
  device.relayStatusError = 'timeout waiting for device (get_status)'
  render(StatusBar)
  expect(screen.getByText(/timeout waiting for device \(get_status\)/)).toBeTruthy()
})
