import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/svelte'
import { nip19 } from 'nostr-tools'
import DevicePanel from './DevicePanel.svelte'
import { tick } from 'svelte'
import { device, getFirmwareVersion, httpTransport, isRevokingAll, mgmtRevokeAll, relaySetLogQuiet, serialTransport, setDisplayFlip, usbDisplayFlip } from '../lib/device.svelte.js'
import { FrameType } from '../lib/frame.js'
import { markPairingBackupStale } from '../lib/pairing-backup.js'

// device.svelte is mocked (no transport). UnlockPhones only needs
// listUnlockPhones/PhoneUnlockAuthRequired/supportsPhoneEnrolRelay wired up;
// a locked signer never calls any of them (it short-circuits to 'locked').
// Reactive, like Connectivity.test.ts and UnlockPhones.test.ts, so a test can
// mutate `device` mid-flow and see the component react.
vi.mock('../lib/device.svelte.js', async () => {
  const { createSubscriber } = await import('svelte/reactivity')
  class PhoneUnlockAuthRequired extends Error {}
  let notify = () => {}
  const subscribe = createSubscriber((update) => {
    notify = update
    return () => { notify = () => {} }
  })
  const state: Record<string, unknown> = {
    connected: true, mode: 'relay', error: null, statusError: null, masters: [], slots: [],
    relayStatus: null, bridgeAuthed: false, connectionGeneration: 0,
    vaultRelayTarget: null, vaultUnlockRequest: null, vaultReconnect: null,
  }
  const device = new Proxy(state, {
    get(target, property, receiver) {
      subscribe()
      return Reflect.get(target, property, receiver)
    },
    set(target, property, value, receiver) {
      const changed = Reflect.get(target, property, receiver) !== value
      const ok = Reflect.set(target, property, value, receiver)
      if (changed) notify()
      return ok
    },
  })
  return {
    device,
    serialTransport: { sendAndReceive: vi.fn() },
    httpTransport: { clearClients: vi.fn(), factoryReset: vi.fn() },
    refreshBridgeBackup: vi.fn(),
    whileAwaitingHold: (_prompt: string, run: () => Promise<unknown>) => run(),
    bridgeRestart: vi.fn(),
    mgmtRevokeAll: vi.fn(),
    isRevokingAll: vi.fn(() => false),
    relaySetLogQuiet: vi.fn(),
    ensureBridgeAuth: vi.fn().mockResolvedValue(undefined),
    usbDisplayFlip: vi.fn().mockResolvedValue(null),
    setDisplayFlip: vi.fn(),
    getFirmwareVersion: vi.fn().mockResolvedValue(null),
    refreshMasters: vi.fn().mockResolvedValue(undefined),
    forgetBridgeAuth: vi.fn(),
    sendVaultKeyOverRelay: vi.fn().mockResolvedValue(undefined),
    vaultRelayDevicePub: vi.fn(() => ''),
    listUnlockPhones: vi.fn(),
    revokeUnlockPhone: vi.fn(),
    setAnnounceOperator: vi.fn(),
    enrolUnlockPhone: vi.fn(),
    supportsPhoneEnrolRelay: vi.fn(() => false),
    PhoneUnlockAuthRequired,
  }
})

const NPUB = nip19.npubEncode('a'.repeat(64))

const summaryRow = (container: HTMLElement, title: string) =>
  [...container.querySelectorAll('.section-row > summary')].find((s) => s.textContent?.startsWith(title))!

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline in tests')))
  ;(device as { masters: unknown[] }).masters = []
  ;(device as { mode: string }).mode = 'relay'
  ;(device as { relayStatus: unknown }).relayStatus = null
  device.error = null
  device.statusError = null
  vi.mocked(serialTransport.sendAndReceive).mockReset()
  // The update panel asks the signer too, so an answer has to stand.
  vi.mocked(getFirmwareVersion).mockReset().mockResolvedValue(null)
})

describe('DevicePanel errors on WiFi', () => {
  it.each([
    ['Quiet', relaySetLogQuiet],
    ['Flipped', setDisplayFlip],
  ])('a retry of "%s" clears the error before it', async (label, change) => {
    ;(device as { relayStatus: unknown }).relayStatus = { log_quiet: false, display_flip: false }
    vi.mocked(change).mockReset().mockRejectedValueOnce(new Error('refused'))
    render(DevicePanel)
    await fireEvent.click(screen.getByText(label))
    await waitFor(() => expect(device.error).toBe('refused'))
    await fireEvent.click(screen.getByText(label))
    expect(change).toHaveBeenCalledTimes(2)
    expect(device.error).toBeNull()
  })

  it('says the signer stopped answering only when a status read failed', async () => {
    device.error = 'refused'
    render(DevicePanel)
    expect(screen.queryByText(/stopped answering over WiFi/)).toBeNull()
    device.statusError = 'timeout waiting for device (get_status)'
    expect(await screen.findByText(/stopped answering over WiFi/)).toBeTruthy()
  })
})

describe('DevicePanel summary: the firmware row', () => {
  const running = (version: string, board = 'heltec-v4') => {
    ;(device as { relayStatus: unknown }).relayStatus = { version, board }
  }
  const state = (container: HTMLElement) => {
    const el = summaryRow(container, 'Firmware').querySelector('.section-row-state')!
    return [el.querySelector('.dot')!.className.match(/dot-(\w+)/)![1], el.textContent]
  }
  const bundle = (v4: string) => ({ ok: true, json: async () => ({ version: v4, boards: { 'heltec-v4': { version: v4 } } }) })
  // The update panel inside the row reads the same file, so every read is
  // answered. Each is held until the test lets it go.
  function hold() {
    const reads: Array<(answer: unknown) => void> = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { reads.push(resolve) })))
    return (answer: unknown) => { for (const read of reads.splice(0)) read(answer) }
  }

  it('is up to date only once the check says so', async () => {
    const answer = hold()
    running('0.18.0')
    const { container } = render(DevicePanel)
    expect(state(container)).toEqual(['unknown', 'Checking for updates (v0.18.0)'])
    answer(bundle('0.18.0'))
    await waitFor(() => expect(state(container)).toEqual(['ok', 'Up to date (v0.18.0)']))
  })

  it.each([
    ['the check fails', () => Promise.reject(new Error('offline'))],
    ['the page host answers with something else', async () => ({ ok: true, json: async () => JSON.parse('<!doctype html>') })],
    ['the bundle has no firmware for this board', async () => ({ ok: true, json: async () => ({ version: '0.18.0', boards: { c6: { version: '0.18.0' } } }) })],
  ])('says it could not check when %s', async (_when, read) => {
    vi.stubGlobal('fetch', vi.fn(read))
    running('0.18.0')
    const { container } = render(DevicePanel)
    await waitFor(() => expect(state(container)).toEqual(['unknown', 'Could not check for updates (v0.18.0)']))
  })

  it('checks again for another version, and ignores the answer about the last one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bundle('0.18.0')))
    running('0.18.0')
    const { container } = render(DevicePanel)
    await waitFor(() => expect(state(container)).toEqual(['ok', 'Up to date (v0.18.0)']))

    const answerSecond = hold()
    running('0.17.0')
    await waitFor(() => expect(state(container)).toEqual(['unknown', 'Checking for updates (v0.17.0)']))
    const answerThird = hold()
    running('0.18.0')
    await waitFor(() => expect(state(container)).toEqual(['unknown', 'Checking for updates (v0.18.0)']))
    // v0.17.0 was behind. That answer is late, and not about this signer.
    answerSecond(bundle('0.18.0'))
    await new Promise((r) => setTimeout(r, 20))
    expect(state(container)).toEqual(['unknown', 'Checking for updates (v0.18.0)'])
    answerThird(bundle('0.18.0'))
    await waitFor(() => expect(state(container)).toEqual(['ok', 'Up to date (v0.18.0)']))
  })
})

describe('DevicePanel: trying the list of bundled firmware again', () => {
  it('checks the row again as well as the update panel', async () => {
    ;(device as { mode: string }).mode = 'serial'
    vi.mocked(getFirmwareVersion).mockResolvedValue({ version: '0.18.0', board: 'heltec-v4' })
    const { container } = render(DevicePanel)
    const row = () => summaryRow(container, 'Firmware').textContent
    const panel = container.querySelector<HTMLElement>('.ota')!
    await waitFor(() => expect(row()).toContain('Could not check for updates (v0.18.0)'))

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: '0.18.0', boards: { 'heltec-v4': {} } }))))
    await fireEvent.click(await within(panel).findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(row()).toContain('Up to date (v0.18.0)'))
    expect(panel.textContent).toContain('Your signer is up to date.')
  })
})

describe('DevicePanel: an update for a signer over USB', () => {
  it.each([
    ['heltec-v4', false, true],
    ['heltec-v4', true, false],
    // Rewritten from outside its firmware, so the lock does not matter.
    ['tdisplay', true, true],
  ])('%s, locked %s: asks for attention %s', async (board, locked, card) => {
    Object.assign(device, { mode: 'serial', masters: [{ slot: 0, locked, npub: NPUB }] })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: '0.18.0', boards: { 'heltec-v4': { ota: true }, tdisplay: { ota: false } } }))))
    vi.mocked(getFirmwareVersion).mockResolvedValue({ version: '0.17.0', board })
    const { container } = render(DevicePanel)
    await waitFor(() => expect(summaryRow(container, 'Firmware').textContent).toContain('Update available: v0.18.0'))
    expect(container.querySelector('.attention-block')?.textContent?.includes('Update available') ?? false).toBe(card)
  })
})

describe('DevicePanel: a backup without personas', () => {
  it.each([
    ['heltec-v4', 'Personas are saved only by newer signer firmware, and updates for this board are paused.'],
    ['tdisplay', 'Personas are saved only by newer signer firmware.'],
  ])('says what a %s can do about it', async (board, words) => {
    Object.assign(device, { mode: 'serial', masters: [{ slot: 0, locked: false, npub: NPUB }] })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      version: '0.18.0-beta.53', boards: { 'heltec-v4': { version: '0.18.0-beta.39' }, tdisplay: { version: '0.18.0-beta.53' } },
    }))))
    vi.mocked(getFirmwareVersion).mockResolvedValue({ version: '0.18.0-beta.39', board })
    const { container } = render(DevicePanel)
    await waitFor(() => expect(container.querySelector('.backup-restore')?.textContent?.replace(/\s+/g, ' ')).toContain(`${words} The file lists`))
  })
})

describe('DevicePanel: after an install over USB', () => {
  it('has the firmware row and the readings follow the restarted signer', async () => {
    ;(device as { mode: string }).mode = 'serial'
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.endsWith('version.json')
      ? JSON.stringify({ version: '0.18.0', boards: { 'heltec-v4': { ota: true } } }) : new Uint8Array(8))))
    vi.mocked(getFirmwareVersion).mockResolvedValue({ version: '0.17.0', board: 'heltec-v4', last_reset: 'power-on', uptime_s: 90 })
    // The signer takes every update frame: ready, chunk received, verified.
    vi.mocked(serialTransport.sendAndReceive).mockImplementation(async (frame) =>
      ({ type: FrameType.OTA_STATUS, payload: Uint8Array.of(frame[2] - FrameType.OTA_BEGIN) }))
    const { container } = render(DevicePanel)
    const row = (title: string) => summaryRow(container, title).textContent
    const update = await screen.findByRole('button', { name: 'Update to v0.18.0 →' })
    await waitFor(() => expect(row('Firmware')).toContain('Update available: v0.18.0'))
    expect(row('Diagnostics')).toContain('OK')

    let answer!: (info: Awaited<ReturnType<typeof getFirmwareVersion>>) => void
    vi.mocked(getFirmwareVersion).mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    await fireEvent.click(update)
    await waitFor(() => expect(row('Firmware')).toContain('Version unknown'))
    expect(row('Diagnostics')).toContain('No readings')
    answer({ version: '0.18.0', board: 'heltec-v4', last_reset: 'panic', uptime_s: 3 })
    await waitFor(() => expect(row('Firmware')).toContain('Up to date (v0.18.0)'))
    expect(row('Diagnostics')).toContain('Needs a look')
  })
})

describe('DevicePanel summary: the firmware row behind a bridge', () => {
  it('follows what the bridge says its signer runs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: '0.18.0', boards: { 'heltec-v4': { ota: true } } }))))
    Object.assign(device, { mode: 'http', bridgeSigner: { board: 'heltec-v4', version: '0.17.0' } })
    try {
      const { container } = render(DevicePanel)
      const row = () => summaryRow(container, 'Firmware').textContent
      const card = () => screen.queryByText('v0.18.0 is ready to install.')
      await waitFor(() => expect(row()).toContain('Update available: v0.18.0'))
      expect(card()).toBeTruthy()
      ;(device as { masters: unknown[] }).masters = [{ slot: 0, label: 'master', npub: NPUB, locked: true }]
      await waitFor(() => expect(card()).toBeNull())
      ;(device as { masters: unknown[] }).masters = [{ slot: 0, label: 'master', npub: NPUB, locked: false }]
      await waitFor(() => expect(card()).toBeTruthy())
      ;(device as { bridgeSigner: unknown }).bridgeSigner = { board: 'heltec-v4', version: '0.18.0' }
      await waitFor(() => expect(row()).toContain('Up to date (v0.18.0)'))
    } finally {
      ;(device as { bridgeSigner: unknown }).bridgeSigner = null
    }
  })
})

describe('DevicePanel summary: the diagnostics row', () => {
  const word = (container: HTMLElement) =>
    summaryRow(container, 'Diagnostics').querySelector('.section-row-state')!.textContent
  const show = (relayStatus: unknown, mode = 'relay') => {
    ;(device as { mode: string }).mode = mode
    ;(device as { relayStatus: unknown }).relayStatus = relayStatus
    return render(DevicePanel).container
  }
  const nvs = (used: number) => ({ nvs: { used_entries: used, free_entries: 100 - used, total_entries: 100 } })
  const NOT_SENT = 'The signer has not sent its restart, memory or storage readings.'

  it.each([
    ['nothing', null],
    ['only its version and board', { version: '0.18.0', board: 'heltec-v4' }],
    ['only how long it has been up', { uptime_s: 60 }],
    ['free memory without its largest block', { free_heap: 100_000 }],
  ])('has no readings when the signer has sent %s', (_what, relayStatus) => {
    const container = show(relayStatus)
    expect(word(container)).toBe('No readings')
    expect(container.textContent).toContain(NOT_SENT)
  })

  it('has no readings over a bridge, and says so', () => {
    const container = show(null, 'http')
    expect(word(container)).toBe('No readings')
    expect(container.textContent).toContain('Sapwood gets no restart, memory or storage readings over a bridge.')
  })

  it.each([
    ['a planned restart', { last_reset: 'software-restart' }],
    ['memory in one piece', { free_heap: 100_000, largest_free_block: 80_000 }],
    ['room in its storage', nvs(40)],
  ])('is OK on %s alone', (_what, relayStatus) => {
    const container = show(relayStatus)
    expect(word(container)).toBe('OK')
    expect(container.textContent).not.toContain(NOT_SENT)
  })

  it.each([
    ['a crash', { last_reset: 'panic' }],
    ['a restart to recover', { last_reset: 'software-restart', crashed_during: 'relay watchdog' }],
    ['fragmented memory', { free_heap: 100_000, largest_free_block: 10_000 }],
    ['a report trimmed for lack of memory', { truncated: true }],
    ['storage filling up', nvs(85)],
  ])('needs a look on %s', (_what, relayStatus) => {
    expect(word(show(relayStatus))).toBe('Needs a look')
  })

  it('waits for the signer to answer over USB, and needs more than its version', async () => {
    let answer!: (info: unknown) => void
    vi.mocked(getFirmwareVersion).mockReturnValue(new Promise((resolve) => { answer = resolve as typeof answer }))
    const container = show(null, 'serial')
    expect(word(container)).toBe('No readings')
    answer({ version: '0.18.0', board: 'heltec-v4', last_reset: 'power-on' })
    await waitFor(() => expect(word(container)).toBe('OK'))
  })

  it('has no readings from older firmware that answers over USB without them', async () => {
    vi.mocked(getFirmwareVersion).mockResolvedValue({ version: '0.13.0', board: 'heltec-v4' })
    const container = show(null, 'serial')
    await waitFor(() => expect(summaryRow(container, 'Firmware').textContent).toContain('v0.13.0'))
    expect(word(container)).toBe('No readings')
  })
})

describe('DevicePanel diagnostics: how many apps', () => {
  it.each([
    ['counts them', { locked: false }, '1'],
    ['leaves it open while the signer is locked', { locked: true }, '--'],
    ['leaves it open while the signer behind heartwoodd is locked', { locked: true }, '--', 'http'],
  ])('%s', (_what, row, says, mode = 'serial') => {
    Object.assign(device, { mode, masters: [{ slot: 0, npub: NPUB, ...row }], slots: [{ slot_index: 1 }] })
    const { container } = render(DevicePanel)
    const cells = [...container.querySelectorAll('.kv-table tr')].find((r) => r.querySelector('.label')?.textContent === 'Apps')
    expect(cells?.querySelector('td:not(.label)')?.textContent).toBe(says)
    device.slots = []
  })
})

describe('DevicePanel boot PIN', () => {
  it.each([
    ['unlocked', false, 1],
    ['locked, when the banner asks for the PIN and a new one is refused', true, 0],
  ])('offers to set one on a signer that is %s', async (_how, locked, sections) => {
    Object.assign(device, { mode: 'serial', masters: [{ slot: 0, locked, npub: NPUB }] })
    const { container } = render(DevicePanel)
    await fireEvent.click(summaryRow(container, 'After a power cut'))
    expect(container.querySelectorAll('.boot-pin')).toHaveLength(sections)
  })
})

describe('DevicePanel over USB: a signer that is locked', () => {
  it('offers no backup, screen or network change, and does not disconnect every app, until it has unlocked', async () => {
    const becomes = (locked: boolean) => Object.assign(device, { mode: 'serial', masters: [{ slot: 0, locked, npub: NPUB }] })
    Object.assign(device, { slots: [{ slot_index: 1, label: 'Damus' }] })
    vi.mocked(usbDisplayFlip).mockClear().mockResolvedValue(false)
    becomes(true)
    render(DevicePanel)
    const all = () => screen.getByRole('button', { name: 'Disconnect all 1', hidden: true }) as HTMLButtonElement
    const locked = () => (document.body.textContent?.match(/The signer is locked\. Unlock it above/g) ?? []).length
    await tick()
    expect(usbDisplayFlip).not.toHaveBeenCalled()
    expect(all().disabled).toBe(true)
    expect(locked()).toBe(3)

    becomes(false)
    await waitFor(() => expect(screen.getByRole('group', { name: 'Screen orientation', hidden: true })).toBeTruthy())
    expect(usbDisplayFlip).toHaveBeenCalledTimes(1)
    expect(all().disabled).toBe(false)
    expect(locked()).toBe(0)
    Object.assign(device, { slots: [] })
  })
})

describe('DevicePanel summary: locked signer with phones', () => {
  it('reports the firmware-known phone count, not the (unlisted) enumerated one', async () => {
    // Locked: UnlockPhones cannot authenticate to list phones, so its own
    // count binding stays null. The firmware's own unlock_phone_count (sent
    // even while locked) must still reach the summary row.
    ;(device as { masters: unknown[] }).masters = [{ slot: 0, locked: true, npub: NPUB }]
    ;(device as { relayStatus: unknown }).relayStatus = { at_rest: 'encrypted', unlock_phone_count: 2 }

    render(DevicePanel)

    const row = await screen.findByText(/Unlocks from your phone/)
    expect(row.textContent).toBe('Unlocks from your phone (2 phones)')
    expect(row.textContent).not.toContain('(0 phones)')
  })
})

describe('DevicePanel: the session override on a fresh firmware report', () => {
  it('stands down once a later FIRMWARE_INFO report disagrees with the value seen when the PIN was set', async () => {
    ;(device as { mode: string }).mode = 'serial'
    ;(device as { masters: unknown[] }).masters = [{ slot: 0, npub: NPUB }]
    // No report yet at mount (older behaviour, or just not fetched): the
    // firmware's own answer is unknown, so the panel starts on "Unknown".
    const getFirmwareVersion = (await import('../lib/device.svelte.js')).getFirmwareVersion
    vi.mocked(getFirmwareVersion).mockResolvedValueOnce(null)
    vi.mocked(serialTransport.sendAndReceive).mockResolvedValue({ type: FrameType.ACK, payload: new Uint8Array() })

    const { container } = render(DevicePanel)
    await waitFor(() => expect(screen.getAllByText(/After a power cut/).length).toBeGreaterThan(0))

    const pinInput = container.querySelector('input.field-input[type="password"]') as HTMLInputElement
    expect(pinInput).toBeTruthy()
    await fireEvent.input(pinInput, { target: { value: '1234' } })

    // Setting the PIN wins immediately: the session knows encryption just
    // turned on, well ahead of a re-read of FIRMWARE_INFO.
    const buttons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Set PIN')
    // The re-read of FIRMWARE_INFO that the PIN action triggers reports
    // `at_rest: 'none'`, deliberately disagreeing with the PIN just set, so a
    // pass demonstrates the fresh report winning rather than the session's own
    // snapshot ("PIN set" => 'sapwood') sticking forever.
    vi.mocked(getFirmwareVersion).mockResolvedValueOnce({ version: '0.18.0', board: 'heltec-v4', at_rest: 'none', unlock_phone_count: 0 })
    await fireEvent.click(buttons[0])

    // Without the fix, the session's own "PIN set" snapshot would win forever
    // and this would stay "Waits for Sapwood" even once FIRMWARE_INFO
    // disagreed; the retired override lets the fresh report show through.
    await waitFor(() => expect(screen.getAllByText('Not encrypted').length).toBeGreaterThan(0))
    expect(screen.getByText('Anyone holding it can read the keys.')).toBeTruthy()
  })
})

describe('DevicePanel: a refused PIN change says why', () => {
  async function clearPin(container: HTMLElement) {
    const button = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as HTMLButtonElement
    await fireEvent.click(button('Clear PIN'))
    const ack = container.querySelector('label.ack input[type="checkbox"]') as HTMLInputElement
    await fireEvent.click(ack)
    await fireEvent.click(button('Clear the PIN'))
  }

  beforeEach(() => {
    ;(device as { mode: string }).mode = 'serial'
    ;(device as { masters: unknown[] }).masters = [{ slot: 0, npub: NPUB }]
  })

  it("shows the signer's reason when it keeps at-rest on", async () => {
    // heartwood-esp32 refuses an empty SET_PIN while a note is sealed or
    // unreadable, and names the reason in the NACK payload.
    vi.mocked(serialTransport.sendAndReceive).mockResolvedValue({
      type: FrameType.NACK,
      payload: new TextEncoder().encode('at-rest stays on while notes cannot be read'),
    })
    const { container } = render(DevicePanel)
    await waitFor(() => expect(container.querySelector('#boot-pin-input')).toBeTruthy())

    await clearPin(container)

    await waitFor(() => expect(screen.getByText('at-rest stays on while notes cannot be read')).toBeTruthy())
    expect(screen.queryByText(/PIN cleared/)).toBeNull()
  })

  it('falls back to the generic refusal when the NACK carries no reason', async () => {
    vi.mocked(serialTransport.sendAndReceive).mockResolvedValue({ type: FrameType.NACK, payload: new Uint8Array() })
    const { container } = render(DevicePanel)
    await waitFor(() => expect(container.querySelector('#boot-pin-input')).toBeTruthy())

    await clearPin(container)

    await waitFor(() => expect(screen.getByText('The device rejected the PIN change.')).toBeTruthy())
  })
})

describe('DevicePanel over a bridge', () => {
  const sections = (container: HTMLElement) => [...container.querySelectorAll('.section-row-title')].map((el) => el.textContent)
  const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ') ?? ''
  const show = (softwareSigner: boolean) => {
    Object.assign(device, { mode: 'http', softwareSigner, masters: [{ slot: 0, npub: NPUB }], awaitingButton: null })
    markPairingBackupStale(NPUB)
    return render(DevicePanel).container
  }
  afterEach(() => { Object.assign(device, { softwareSigner: false, awaitingButton: null, bridgeBackup: null }) })

  it('has the bridge\'s own backups set up here, if it says that it makes them', async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn()
    ;(device as { bridgeBackup: unknown }).bridgeBackup = { passphrase: 'none', madeAt: null }
    const container = show(false)
    expect(text(summaryRow(container, 'Backup'))).toContain('Off: no passphrase set')
    expect(text(container)).not.toMatch(/backed up over USB|Connect by USB to back up/)
    await fireEvent.click(within(container.querySelector<HTMLElement>('.attention-block')!).getByRole('button', { name: 'Set a passphrase' }))
    expect(summaryRow(container, 'Backup').closest('details')!.open).toBe(true)
    expect(screen.getByLabelText('New passphrase')).toBeTruthy()

    ;(device as { bridgeBackup: unknown }).bridgeBackup = { passphrase: 'set', madeAt: null }
    await tick()
    expect(text(summaryRow(container, 'Backup'))).toContain('None made yet')
    expect(container.querySelector('.attention-block')).toBeNull()
  })

  it('offers what rests on a board only when there is one', () => {
    const board = show(false)
    expect(sections(board)).toEqual(['Firmware', 'Backup', 'Network', 'Display and light', 'Diagnostics'])
    expect(text(board.querySelector('.attention-block'))).toContain('The signer asks for a button press.')
    cleanup()
    const software = show(true)
    expect(sections(software)).toEqual(['Network', 'Diagnostics'])
    expect(text(software.querySelector('.section-group'))).not.toMatch(/button|cable|USB/)
    expect(text(software.querySelector('.section-group'))).toContain('Default relays')
    expect(software.querySelector('.attention-block')).toBeNull()
  })

  it.each([
    [false, /asks for its button to confirm/, 'Waiting for the button…', /Hold the signer’s button/, 'Factory reset complete. The device will reboot.'],
    [true, /straight away.*Nothing else will ask/, 'Erasing…', null, 'Everything is erased. The signer stays locked until it is given a new passphrase.'],
  ])('says what a factory reset takes: software signer %s', async (software, before, busy, prompt, after) => {
    let done!: () => void
    vi.mocked(httpTransport.factoryReset).mockImplementationOnce(() => new Promise((resolve) => {
      done = () => resolve({ type: FrameType.ACK, payload: new Uint8Array() })
    }))
    const container = show(software)
    const danger = container.querySelector('.danger')!
    expect(text(danger)).toMatch(before)
    await fireEvent.click(screen.getByRole('button', { name: 'Factory reset' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, erase it all' }))
    expect(screen.getByRole('button', { name: busy })).toBeTruthy()
    if (prompt) expect(device.awaitingButton).toMatch(prompt)
    else expect(device.awaitingButton).toBeNull()
    done()
    expect(await screen.findByText(after)).toBeTruthy()
    if (software) expect(text(danger)).not.toMatch(/button|PIN|reboot|device/i)
    expect(device.masters).toHaveLength(software ? 0 : 1)
  })
})

describe('DevicePanel: disconnect all apps', () => {
  beforeEach(() => {
    ;(device as { mode: string }).mode = 'serial'
    ;(device as { masters: unknown[] }).masters = [{ slot: 0, npub: NPUB }]
    ;(device as { slots: unknown[] }).slots = [0, 1, 2].map((slot_index) => ({ slot_index, label: `app ${slot_index}` }))
    vi.mocked(mgmtRevokeAll).mockReset()
    vi.mocked(isRevokingAll).mockReset().mockReturnValue(false)
  })

  it('asks first, then says how it went', async () => {
    vi.mocked(mgmtRevokeAll).mockResolvedValue('Disconnected 3 apps.')
    device.error = 'The signer did not disconnect the app.'
    render(DevicePanel)
    await fireEvent.click(await screen.findByRole('button', { name: 'Disconnect all 3' }))
    expect(mgmtRevokeAll).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, disconnect all' }))
    expect(await screen.findByText('Disconnected 3 apps.')).toBeTruthy()
    expect(mgmtRevokeAll).toHaveBeenCalledTimes(1)
    expect(device.error).toBeNull()
  })

  it('shows one that is still running when the page is opened again', async () => {
    vi.mocked(isRevokingAll).mockReturnValue(true)
    render(DevicePanel)
    expect(await screen.findByRole<HTMLButtonElement>('button', { name: 'Disconnecting…' })).toHaveProperty('disabled', true)
    expect(screen.queryByRole('button', { name: 'Disconnect all 3' })).toBeNull()
  })
})
