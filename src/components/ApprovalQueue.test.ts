import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/svelte'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { device, httpTransport } from '../lib/device.svelte.js'
import type { MasterInfo, PendingApproval } from '../lib/types.js'
import ApprovalQueue from './ApprovalQueue.svelte'

vi.mock('../lib/device.svelte.js', () => ({
  device: { approvals: [] as PendingApproval[], masters: [] as MasterInfo[] },
  httpTransport: { resolveApproval: vi.fn() },
}))

const resolveApproval = httpTransport.resolveApproval as unknown as ReturnType<typeof vi.fn>

// As `list_approvals` in heartwoodd/src/backend/soft.rs writes them.
const signature: PendingApproval = {
  id: 'a1', method: 'sign_event', event_kind: 1, content_preview: 'Good morning', slot_label: 'Damus',
  master_slot: 0, client_pubkey: 'd'.repeat(64), replaces_oldest: false, age_secs: 3,
}
const newDevice: PendingApproval = {
  id: 'a2', method: 'connect', event_kind: null, content_preview: '', slot_label: 'Notes',
  master_slot: 0, client_pubkey: '1a2b3c4d' + '0'.repeat(48) + '5e6f7a8b', replaces_oldest: false, age_secs: 1,
}
const shown = () => document.querySelector('.card')?.textContent?.replace(/\s+/g, ' ') ?? ''

beforeEach(() => {
  resolveApproval.mockReset()
  device.approvals = [signature]
})

describe('ApprovalQueue', () => {
  it('says what is to be signed, and for which app', () => {
    render(ApprovalQueue)
    expect(shown()).toContain('Note (1)')
    expect(shown()).toContain('Damus')
    expect(shown()).toContain('Good morning')
  })

  it('says which app a new device would join, and what approving it gives', () => {
    device.approvals = [newDevice]
    render(ApprovalQueue)
    expect(shown()).toContain('New device for Notes')
    expect(shown()).toContain('1a2b3c4d…5e6f7a8b')
    expect(shown()).toContain('Approve it only if you are connecting it now')
    expect(shown()).not.toMatch(/oldest|null|connect\b/)
  })

  it('says which identity a request is for, when there is more than one', () => {
    const masters = [{ slot: 0, label: 'personal', npub: 'npub1a' }, { slot: 2, label: 'work', npub: 'npub1b' }, { slot: 5, label: '', npub: 'npub1cdefghijklmnop' }]
    device.approvals = [{ ...signature, master_slot: 2 }, { ...newDevice, master_slot: 5 }]
    device.masters = masters.slice(1, 2)
    render(ApprovalQueue)
    expect(shown()).not.toContain('work')
    cleanup()
    device.masters = masters
    render(ApprovalQueue)
    expect([...document.querySelectorAll('.approval-info')].map((el) => el.textContent?.replace(/\s+/g, ' ')))
      .toEqual([expect.stringContaining('as work'), expect.stringContaining('as npub1cdefghi…')])
    expect(shown()).not.toContain('personal')
    device.masters = []
  })

  it('warns when approving a device removes another', () => {
    device.approvals = [{ ...newDevice, replaces_oldest: true }]
    render(ApprovalQueue)
    expect(shown()).toContain('This pairing is full, so approving it removes the oldest device.')
  })

  it('warns that a request from an app that is not paired can come from anyone', () => {
    const warning = 'Anyone who knows your signer’s address can send this. Deny it unless you know what it is.'
    render(ApprovalQueue)
    expect(shown()).not.toContain(warning)
    cleanup()
    device.approvals = [{ ...signature, slot_label: '' }]
    render(ApprovalQueue)
    expect(shown()).toContain('Not paired')
    expect(shown()).toContain('Good morning')
    expect(shown()).toContain(warning)
  })

  it('shows a request from an older heartwoodd, which does not send the key', () => {
    const { client_pubkey: _key, replaces_oldest: _oldest, ...older } = signature
    device.approvals = [{ ...older, method: 'nip44_decrypt', event_kind: null, content_preview: '' }]
    render(ApprovalQueue)
    expect(shown()).toContain('nip44_decrypt')
    expect(shown()).toContain('Damus')
    expect(shown()).not.toMatch(/null|undefined/)
  })

  it('shows the reason and keeps the card when deny fails, then allows a retry', async () => {
    resolveApproval.mockResolvedValueOnce({ ok: false, error: 'daemon is locked' })
    render(ApprovalQueue)
    await fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(screen.getByText('Could not deny: daemon is locked')).toBeTruthy())
    expect(screen.getByText('sign_event')).toBeTruthy()
    expect(device.approvals).toHaveLength(1)

    resolveApproval.mockResolvedValueOnce({ ok: true })
    await fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(device.approvals).toHaveLength(0))
    expect(screen.queryByText(/Could not deny/)).toBeNull()
  })

  it('shows the reason and keeps the card when approve fails', async () => {
    resolveApproval.mockResolvedValueOnce({ ok: false, error: 'HTTP 503' })
    render(ApprovalQueue)
    await fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(screen.getByText('Could not approve: HTTP 503')).toBeTruthy())
    expect(device.approvals).toHaveLength(1)
  })

  it('removes the card when deny succeeds', async () => {
    resolveApproval.mockResolvedValueOnce({ ok: true })
    render(ApprovalQueue)
    await fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(device.approvals).toHaveLength(0))
    expect(resolveApproval).toHaveBeenCalledWith('a1', 'deny')
  })
})
