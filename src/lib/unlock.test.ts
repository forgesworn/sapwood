// One PIN typed is one PIN sent. Each one uses a try, and the fifth wrong one
// erases the signer, so these count the frames as well as read the words.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { unlocking, unlockWithPin } from './unlock.svelte.js'
import { device, forgetBridgeAuth, refreshMasters, serialTransport } from './device.svelte.js'
import { FrameType, parseFrame, type Frame } from './frame.js'

vi.mock('./device.svelte.js', () => ({
  device: { connected: true, connectionGeneration: 4, error: null, awaitingButton: null },
  serialTransport: { sendAndReceive: vi.fn() },
  forgetBridgeAuth: vi.fn(),
  refreshMasters: vi.fn(),
}))

const reply = (type: Frame['type'], text = ''): Frame => ({ type, payload: new TextEncoder().encode(text) })
const rows = (locked: boolean) => reply(FrameType.PROVISION_LIST_RESPONSE, JSON.stringify([{ slot: 0, locked }]))

let sent: number[]
let listed: () => Promise<Frame>
let checked: () => Promise<Frame>
const pins = () => sent.filter((type) => type === FrameType.PIN_UNLOCK).length

beforeEach(() => {
  sent = []
  listed = async () => rows(true)
  checked = async () => reply(FrameType.ACK)
  Object.assign(device, { connected: true, connectionGeneration: 4, error: null, awaitingButton: null })
  Object.assign(unlocking, { busy: false, status: null })
  vi.mocked(forgetBridgeAuth).mockReset()
  vi.mocked(refreshMasters).mockReset().mockResolvedValue(undefined)
  // Nothing else may go out: a locked signer refuses to pair a new computer,
  // so a PIN that waited for that would be no use to its owner.
  vi.mocked(serialTransport.sendAndReceive).mockReset().mockImplementation(async (bytes) => {
    const { type } = parseFrame(bytes)
    sent.push(type)
    if (type === FrameType.PROVISION_LIST) return listed()
    if (type === FrameType.PIN_UNLOCK) return checked()
    throw new Error(`frame 0x${type.toString(16)} has no place here`)
  })
})

describe('unlockWithPin', () => {
  it('asks whether the signer is locked, sends the PIN once, then reads the identities', async () => {
    const order: string[] = []
    vi.mocked(forgetBridgeAuth).mockImplementation(() => { order.push('session dropped') })
    vi.mocked(refreshMasters).mockImplementation(async () => { order.push('identities read') })
    await unlockWithPin('4719')
    expect(sent).toEqual([FrameType.PROVISION_LIST, FrameType.PIN_UNLOCK])
    expect(order).toEqual(['session dropped', 'identities read'])
    expect(unlocking).toMatchObject({ busy: false, status: expect.stringMatching(/^Unlocked/), generation: 4 })
  })

  it('sends one PIN however often it is asked while that one is checked', async () => {
    let answer!: (frame: Frame) => void
    checked = () => new Promise((resolve) => { answer = resolve })
    const first = unlockWithPin('4719')
    void unlockWithPin('4719')
    await vi.waitFor(() => expect(pins()).toBe(1))
    expect(unlocking.busy).toBe(true)
    await unlockWithPin('4719')
    answer(reply(FrameType.ACK))
    await first
    expect(pins()).toBe(1)
    expect(unlocking.busy).toBe(false)
  })

  it('warns against cutting the power for as long as the PIN is checked', async () => {
    let card: string | null = null
    checked = async () => { card = device.awaitingButton; return reply(FrameType.ACK) }
    await unlockWithPin('4719')
    expect(card).toMatch(/Do not unplug.*disconnect.*close this page.*even if the PIN is right/)
    expect(device.awaitingButton).toBeNull()
  })

  it('takes down an earlier error, whose Reconnect button would cut the check short', async () => {
    device.error = 'The signer would not list its connections.'
    let shown: string | null = 'not checked'
    checked = async () => { shown = device.error; return reply(FrameType.ACK) }
    await unlockWithPin('4719')
    expect(shown).toBeNull()
  })

  it.each([
    ['does not answer', async () => { throw new Error('No response from the device.') }],
    ['does not say', async () => reply(FrameType.NACK)],
  ])('keeps the PIN back when the signer %s whether it is locked', async (_how, list) => {
    listed = list
    await unlockWithPin('4719')
    expect(pins()).toBe(0)
    expect(unlocking.status).toMatch(/was not sent.*no try was used/)
  })

  it('keeps the PIN back from a signer that is already unlocked', async () => {
    listed = async () => rows(false)
    await unlockWithPin('4719')
    expect(pins()).toBe(0)
    expect(unlocking.status).toMatch(/already unlocked/)
    expect(refreshMasters).toHaveBeenCalled()
  })

  it('never sends a PIN that is not 4 to 8 digits', async () => {
    await unlockWithPin('47a9')
    expect(pins()).toBe(0)
    expect(unlocking).toMatchObject({ busy: false, status: expect.stringMatching(/4 to 8 digits/) })
    expect(device.awaitingButton).toBeNull()
  })

  it('leaves the session and the identities alone after a wrong PIN', async () => {
    checked = async () => reply(FrameType.NACK)
    await unlockWithPin('4719')
    expect(pins()).toBe(1)
    expect(unlocking).toMatchObject({ busy: false, status: expect.stringMatching(/PIN is wrong/) })
    expect(device).toMatchObject({ awaitingButton: null, error: null })
    expect(forgetBridgeAuth).not.toHaveBeenCalled()
  })

  // The banner goes with the connection, so the words have to go elsewhere.
  it('says it on the connect screen when the cable session ends without an answer', async () => {
    checked = async () => { device.connected = false; throw new Error('Disconnected') }
    await unlockWithPin('4719')
    expect(pins()).toBe(1)
    expect(device.error).toMatch(/did not answer.*erased/)
    expect(unlocking).toMatchObject({ busy: false, status: null })
    expect(device.awaitingButton).toBeNull()
  })
})
