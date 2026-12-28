import { render } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'

import { device } from '../lib/device.svelte.js'
import ApiTokenPrompt from './ApiTokenPrompt.svelte'

vi.mock('../lib/device.svelte.js', () => ({
  device: { apiTokenRejected: false },
  submitApiToken: vi.fn(),
  dismissApiTokenPrompt: vi.fn(),
}))

function show(rejected: boolean) {
  device.apiTokenRejected = rejected
  return render(ApiTokenPrompt).container.textContent?.replace(/\s+/g, ' ') ?? ''
}

describe('ApiTokenPrompt', () => {
  it('says where the bridge keeps its token', () => {
    const text = show(false)
    // heartwoodd names this file in its log and never prints the token itself. The
    // file has no line break at its end, so `echo` keeps the shell's prompt off it.
    expect(text).toContain('sudo cat /var/lib/heartwood/api-token; echo')
    expect(text).toContain('HEARTWOOD_API_TOKEN or --api-token')
    expect(text).not.toContain('did not accept')
  })

  it('says when the bridge refused a token', () => {
    expect(show(true)).toContain('The bridge did not accept that token. Check it and try again.')
  })
})
