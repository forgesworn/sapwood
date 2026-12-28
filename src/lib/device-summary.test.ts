import { describe, it, expect } from 'vitest'
import { deviceSummaryRows, attentionRows, type DeviceSummaryInput } from './device-summary.js'

function base(overrides: Partial<DeviceSummaryInput> = {}): DeviceSummaryInput {
  return {
    updateCheck: 'done',
    updateAvailable: false,
    updateThroughFirmware: false,
    updateVersion: null,
    updatesPaused: false,
    runningVersion: '0.18.0',
    unlockMode: 'sapwood',
    phoneCount: null,
    atRestUnrecognised: false,
    overUsb: true,
    overBridge: false,
    locked: false,
    needsBackup: false,
    lastExportAt: Date.parse('2026-09-01T00:00:00Z'),
    bridgeBackup: null,
    crash: false,
    fragmented: false,
    recovering: false,
    storageState: 'ok',
    storagePct: null,
    statusLost: false,
    ...overrides,
  }
}

describe('deviceSummaryRows', () => {
  it('reports firmware up to date, in fixed section order', () => {
    const rows = deviceSummaryRows(base())
    expect(rows.map((r) => r.id)).toEqual(['power-cut', 'firmware', 'backup'])
    expect(rows.find((r) => r.id === 'firmware')).toEqual({
      id: 'firmware', label: 'Firmware', dot: 'ok', text: 'Up to date (v0.18.0)',
    })
  })

  it('gives an unknown version a grey dot, never green', () => {
    const rows = deviceSummaryRows(base({ runningVersion: null }))
    const row = rows.find((r) => r.id === 'firmware')!
    expect(row.dot).toBe('unknown')
    expect(row.text).toBe('Version unknown')
  })

  it.each([
    ['checking', 'Checking for updates (v0.18.0)'],
    ['failed', 'Could not check for updates (v0.18.0)'],
  ] as const)('is not up to date while the check is %s', (updateCheck, text) => {
    const input = base({ updateCheck })
    expect(deviceSummaryRows(input).find((r) => r.id === 'firmware')).toEqual({
      id: 'firmware', label: 'Firmware', dot: 'unknown', text,
    })
    // There is nothing to press, so it never becomes a card.
    expect(attentionRows(input)).toEqual([])
  })

  it('has nothing to check for a signer that has not said its version', () => {
    const rows = deviceSummaryRows(base({ updateCheck: 'checking', runningVersion: null }))
    expect(rows.find((r) => r.id === 'firmware')?.text).toBe('Version unknown')
  })

  it('flags an available update on the firmware row', () => {
    const rows = deviceSummaryRows(base({ updateAvailable: true, updateVersion: '0.19.0' }))
    expect(rows.find((r) => r.id === 'firmware')).toEqual({
      id: 'firmware', label: 'Firmware', dot: 'attention', text: 'Update available: v0.19.0',
    })
  })

  it('does not call a board up to date while its updates are paused', () => {
    const rows = deviceSummaryRows(base({ updatesPaused: true }))
    expect(rows.find((r) => r.id === 'firmware')).toEqual({
      id: 'firmware', label: 'Firmware', dot: 'unknown', text: 'Updates paused (v0.18.0)',
    })
    // There is nothing to press, so it never becomes a card.
    expect(attentionRows(base({ updatesPaused: true }))).toEqual([])
  })

  it('still offers a paused board the last build it got', () => {
    const rows = deviceSummaryRows(base({ updatesPaused: true, updateAvailable: true, updateVersion: '0.19.0' }))
    expect(rows.find((r) => r.id === 'firmware')?.text).toBe('Update available: v0.19.0')
  })

  it('describes phone unlock with a phone count', () => {
    const rows = deviceSummaryRows(base({ unlockMode: 'phone', phoneCount: 2 }))
    expect(rows.find((r) => r.id === 'power-cut')).toEqual({
      id: 'power-cut', label: 'After a power cut', dot: 'ok', text: 'Unlocks from your phone (2 phones)',
    })
  })

  it('singularises one phone', () => {
    const rows = deviceSummaryRows(base({ unlockMode: 'phone', phoneCount: 1 }))
    expect(rows.find((r) => r.id === 'power-cut')?.text).toBe('Unlocks from your phone (1 phone)')
  })

  it('marks no encryption as a problem, row text just "Not encrypted"', () => {
    const rows = deviceSummaryRows(base({ unlockMode: 'none' }))
    expect(rows.find((r) => r.id === 'power-cut')).toEqual({
      id: 'power-cut', label: 'After a power cut', dot: 'problem', text: 'Not encrypted',
    })
  })

  it('gives a locked signer a problem row reading "Locked"', () => {
    const rows = deviceSummaryRows(base({ locked: true, unlockMode: null }))
    expect(rows.find((r) => r.id === 'power-cut')).toEqual({
      id: 'power-cut', label: 'After a power cut', dot: 'problem', text: 'Locked',
    })
  })

  it('names an unknown mode over WiFi and over USB, both neutral', () => {
    const wifi = deviceSummaryRows(base({ unlockMode: null, overUsb: false }))
    expect(wifi.find((r) => r.id === 'power-cut')).toEqual({
      id: 'power-cut', label: 'After a power cut', dot: 'unknown', text: 'Unknown: connect by USB to check',
    })
    const usb = deviceSummaryRows(base({ unlockMode: null, overUsb: true }))
    expect(usb.find((r) => r.id === 'power-cut')).toEqual({
      id: 'power-cut', label: 'After a power cut', dot: 'unknown', text: 'Unknown: no vault key held here',
    })
  })

  it('names an unrecognised firmware report distinctly', () => {
    const rows = deviceSummaryRows(base({ unlockMode: null, atRestUnrecognised: true }))
    const row = rows.find((r) => r.id === 'power-cut')!
    expect(row.dot).toBe('unknown')
    expect(row.text).toBe('Update Sapwood to read this setting')
  })

  it('reads a fresh backup with its date, green', () => {
    const rows = deviceSummaryRows(base({ lastExportAt: Date.parse('2026-09-01T00:00:00Z') }))
    const row = rows.find((r) => r.id === 'backup')!
    expect(row.dot).toBe('ok')
    expect(row.text).toContain('Backed up')
  })

  it('reports backup needed, over USB or WiFi', () => {
    expect(deviceSummaryRows(base({ needsBackup: true })).find((r) => r.id === 'backup')).toEqual({
      id: 'backup', label: 'Backup', dot: 'attention', text: 'Backup needed',
    })
    expect(deviceSummaryRows(base({ overUsb: false, needsBackup: true })).find((r) => r.id === 'backup')).toEqual({
      id: 'backup', label: 'Backup', dot: 'attention', text: 'Backup needed',
    })
  })

  it('points a WiFi signer at USB for backup, neutral', () => {
    const rows = deviceSummaryRows(base({ overUsb: false }))
    expect(rows.find((r) => r.id === 'backup')).toEqual({
      id: 'backup', label: 'Backup', dot: 'unknown', text: 'Connect by USB to back up',
    })
  })

  it.each([
    [{ passphrase: 'none', madeAt: Date.parse('2026-09-02T12:00:00Z') }, 'attention', /^Off: no passphrase set$/],
    [{ passphrase: 'unreadable', madeAt: null }, 'attention', /^Off: passphrase unreadable$/],
    [{ passphrase: 'set', madeAt: null }, 'attention', /^None made yet$/],
    // Never green: nothing says whether it holds the latest change.
    [{ passphrase: 'set', madeAt: Date.parse('2026-09-02T12:00:00Z') }, 'unknown', /^Last backup .*2026/],
  ] as const)('goes by what a bridge says of its own backups: %j', (bridgeBackup, dot, text) => {
    for (const needsBackup of [true, false]) {
      const row = deviceSummaryRows(base({ overUsb: false, overBridge: true, needsBackup, bridgeBackup })).find((r) => r.id === 'backup')!
      expect([row.dot, row.text]).toEqual([dot, expect.stringMatching(text)])
    }
  })
})

describe('attentionRows', () => {
  it('is empty when nothing needs attention', () => {
    expect(attentionRows(base())).toEqual([])
  })

  it('flags no encryption as a problem card, with a "Choose how it unlocks" action', () => {
    const rows = attentionRows(base({ unlockMode: 'none' }))
    expect(rows).toEqual([{
      id: 'not-encrypted', dot: 'problem', label: 'Not encrypted',
      text: 'Anyone holding it can read the keys.', actionLabel: 'Choose how it unlocks',
    }])
  })

  it('does not flag a locked signer as "not encrypted"', () => {
    expect(attentionRows(base({ locked: true, unlockMode: null }))).toEqual([])
  })

  // A locked signer refuses an update sent to its firmware. A board rewritten
  // from outside its firmware takes one, locked or not.
  it.each([
    [true, true, []],
    [true, false, ['firmware']],
    [false, true, ['firmware']],
  ])('offers an update a signer would refuse to nobody (locked %s, through its firmware %s)', (locked, updateThroughFirmware, cards) => {
    const input = base({ locked, updateThroughFirmware, updateAvailable: true, updateVersion: '0.19.0' })
    expect(attentionRows(input).map((r) => r.id)).toEqual(cards)
    expect(deviceSummaryRows(input).find((r) => r.id === 'firmware')?.text).toBe('Update available: v0.19.0')
  })

  it('offers an Update action over USB, and How to update over WiFi', () => {
    const usb = attentionRows(base({ updateAvailable: true, updateVersion: '0.19.0' }))
    expect(usb).toEqual([{
      id: 'firmware', dot: 'attention', label: 'Update available',
      text: 'v0.19.0 is ready to install.', actionLabel: 'Update',
    }])
    const wifi = attentionRows(base({ updateAvailable: true, updateVersion: '0.19.0', overUsb: false }))
    expect(wifi).toEqual([{
      id: 'firmware', dot: 'attention', label: 'Update available',
      text: 'v0.19.0 is ready. Updates need the USB cable.', actionLabel: 'How to update',
    }])
  })

  it.each([
    [true, 'v0.19.0 is ready to install.', 'Update'],
    // Its firmware takes no updates, so there is nothing for the bridge to pass on.
    [false, 'v0.19.0 is ready. Updates need the USB cable.', 'How to update'],
  ])('offers an Update action over a bridge if the board can take one: %s', (updateThroughFirmware, text, actionLabel) => {
    const input = base({ updateAvailable: true, updateVersion: '0.19.0', overUsb: false, overBridge: true, updateThroughFirmware })
    expect(attentionRows(input)).toEqual([{ id: 'firmware', dot: 'attention', label: 'Update available', text, actionLabel }])
  })

  it('names the backup date when one is on record, over USB', () => {
    const rows = attentionRows(base({ needsBackup: true, lastExportAt: Date.parse('2026-09-01T00:00:00Z') }))
    expect(rows[0].text).toContain('Pairings changed since your last backup on')
    expect(rows[0].actionLabel).toBe('Back up')
  })

  it('says no backup is on record when none exists', () => {
    const rows = attentionRows(base({ needsBackup: true, lastExportAt: null }))
    expect(rows[0].text).toBe('Pairings changed and this browser has no backup on record.')
  })

  it('gives a WiFi backup card no button, and the USB-cable copy', () => {
    const rows = attentionRows(base({ overUsb: false, needsBackup: true }))
    expect(rows).toEqual([{
      id: 'backup', dot: 'attention', label: 'Back up your app pairings',
      text: 'Connect by USB to back up. The signer asks for a button press.', actionLabel: null,
    }])
  })

  it('asks for a passphrase when apps change behind a bridge without one, and leaves the rest to the bridge', () => {
    const over = (passphrase: 'set' | 'none' | 'unreadable', needsBackup = true) =>
      attentionRows(base({ overUsb: false, overBridge: true, needsBackup, bridgeBackup: { passphrase, madeAt: null } }))
        .map(({ text, actionLabel }) => [text, actionLabel])
    expect(over('none')).toEqual([['The bridge makes no backups until it has a passphrase.', 'Set a passphrase']])
    expect(over('unreadable')).toEqual([['The bridge cannot read its backup passphrase, so it makes no backups.', 'How to fix it']])
    expect(over('set')).toEqual([])
    expect(over('none', false)).toEqual([])
  })

  it('shows the storage percentage, and problem dot only when full', () => {
    const warn = attentionRows(base({ storageState: 'warn', storagePct: 87 }))
    expect(warn[0]).toEqual({
      id: 'storage', dot: 'attention', label: 'Storage 87% full',
      text: 'Remove an unused persona or app pairing to free space.', actionLabel: 'Details',
    })
    const full = attentionRows(base({ storageState: 'full', storagePct: 98 }))
    expect(full[0].dot).toBe('problem')
    expect(full[0].label).toBe('Storage 98% full')
  })

  it('is null (absent) when nothing needs a health card', () => {
    expect(attentionRows(base())).toHaveLength(0)
  })

  it('joins several health reasons with a space, as a Health card, not Connection', () => {
    const rows = attentionRows(base({ crash: true, fragmented: true, recovering: true }))
    expect(rows).toEqual([{
      id: 'health', dot: 'attention', label: 'Health',
      text: 'The last restart was a crash. Memory is fragmented. It restarted itself to recover.',
      actionLabel: 'Details',
    }])
  })

  it('flags a stopped relay as "Not answering", with no button', () => {
    const rows = attentionRows(base({ statusLost: true }))
    expect(rows).toEqual([{
      id: 'status-lost', dot: 'problem', label: 'Not answering',
      text: 'The signer stopped answering over WiFi. What you see may be out of date.', actionLabel: null,
    }])
  })

  it('orders problem cards before attention cards', () => {
    const rows = attentionRows(base({ unlockMode: 'none', storageState: 'warn', storagePct: 50 }))
    expect(rows.map((r) => r.dot)).toEqual(['problem', 'attention'])
    expect(rows[0].id).toBe('not-encrypted')
  })
})
