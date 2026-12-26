import { describe, it, expect, vi } from 'vitest'
import {
  MAX_PAGE_REQUESTS, SlotPageError, parseMaxClientSlots, relayListRefusal, relayPage, slotsFullText,
  usbPage, usbPagingApplies, walkSlotPages, type RawSlotPage,
} from './slot-pages.js'

const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

/** A signer answering pages out of `table`, `perPage` slots at a time, in the
 *  contract's shape: `next` is the index of the first slot not on the page. */
function pager(indices: number[], perPage: number) {
  const calls: number[] = []
  const fetchPage = async (from: number): Promise<RawSlotPage> => {
    calls.push(from)
    const rest = indices.filter((i) => i >= from)
    const page = rest.slice(0, perPage)
    const after = rest[perPage]
    return { clients: page.map((slot_index) => ({ slot_index })), next: after === undefined ? null : after }
  }
  return { fetchPage, calls }
}

describe('walkSlotPages', () => {
  it('concatenates every page in order and stops at next: null', async () => {
    const { fetchPage, calls } = pager([0, 1, 2, 3, 4, 5, 6], 3)
    const all = await walkSlotPages(fetchPage)
    expect(all.map((c) => (c as { slot_index: number }).slot_index)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(calls).toEqual([0, 3, 6])
  })

  it('follows a cursor across a hole left by an earlier revoke', async () => {
    const { fetchPage, calls } = pager([0, 1, 5, 9], 2)
    const all = await walkSlotPages(fetchPage)
    expect(all).toHaveLength(4)
    expect(calls).toEqual([0, 5])
  })

  it('walks a full table of 32', async () => {
    const { fetchPage } = pager(Array.from({ length: 32 }, (_, i) => i), 1)
    expect(await walkSlotPages(fetchPage)).toHaveLength(32)
  })

  it('treats a first reply with no next as the whole list (older firmware)', async () => {
    const fetchPage = vi.fn(async () => ({ clients: [{ slot_index: 0 }, { slot_index: 1 }] }))
    expect(await walkSlotPages(fetchPage)).toHaveLength(2)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('refuses a missing next after a real page, which would repeat entries', async () => {
    const replies: RawSlotPage[] = [
      { clients: [{ slot_index: 0 }], next: 1 },
      { clients: [{ slot_index: 0 }, { slot_index: 1 }] },
    ]
    await expect(walkSlotPages(async () => replies.shift()!)).rejects.toBeInstanceOf(SlotPageError)
  })

  it('returns nothing when a page fails mid-walk', async () => {
    let n = 0
    const fetchPage = async (): Promise<RawSlotPage> => {
      n += 1
      if (n === 2) throw new Error('device low on memory; state unchanged, retry shortly')
      return { clients: [{ slot_index: 0 }], next: 1 }
    }
    await expect(walkSlotPages(fetchPage)).rejects.toThrow(/low on memory/)
  })

  it.each([
    ['equal to from', 0],
    ['below from', -1],
    ['32 or more', 32],
    ['a float', 1.5],
    ['a string', '1'],
    ['undefined', undefined],
  ])('stops with an error on a next that is %s, without looping', async (_name, bad) => {
    const fetchPage = vi.fn(async () => ({ clients: [{ slot_index: 0 }], next: bad }))
    await expect(walkSlotPages(fetchPage)).rejects.toBeInstanceOf(SlotPageError)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('refuses a next that does not advance from a later page', async () => {
    const fetchPage = vi.fn(async (from: number) => ({ clients: [{ slot_index: from }], next: from === 0 ? 4 : 4 }))
    await expect(walkSlotPages(fetchPage)).rejects.toBeInstanceOf(SlotPageError)
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })

  it('stops at 32 requests', async () => {
    // Every page advances by one and never ends: the bound is what stops it.
    const fetchPage = vi.fn(async (from: number) => ({ clients: [], next: from + 1 }))
    await expect(walkSlotPages(fetchPage, 255)).rejects.toThrow(/more pages than it should/)
    expect(fetchPage).toHaveBeenCalledTimes(MAX_PAGE_REQUESTS)
  })

  it('refuses a page whose clients is not an array', async () => {
    await expect(walkSlotPages(async () => ({ clients: 'nope', next: null }))).rejects.toBeInstanceOf(SlotPageError)
    await expect(walkSlotPages(async () => ({ clients: undefined }))).rejects.toBeInstanceOf(SlotPageError)
  })
})

describe('usbPage and relayPage', () => {
  it('reads a bare array as the whole list, by shape', () => {
    const page = usbPage(enc([{ slot_index: 0 }]))
    expect(page.clients).toEqual([{ slot_index: 0 }])
    expect('next' in page).toBe(false)
  })

  it('reads an object as a page with its next', () => {
    const page = usbPage(enc({ clients: [{ slot_index: 0 }], next: 3 }))
    expect(page.next).toBe(3)
    expect(usbPage(enc({ clients: [], next: null })).next).toBeNull()
  })

  it('rejects text that is not JSON, and JSON that is neither shape', () => {
    expect(() => usbPage(new TextEncoder().encode('not json'))).toThrow(/Malformed/)
    expect(() => usbPage(enc(7))).toThrow(/Malformed/)
    expect(() => usbPage(enc(null))).toThrow(/Malformed/)
  })

  it('rejects a relay reply that is not an object', () => {
    expect(() => relayPage([])).toThrow(/Malformed/)
    expect(() => relayPage(null)).toThrow(/Malformed/)
    expect(relayPage({ clients: [] }).clients).toEqual([])
  })
})

describe('the pairing limit', () => {
  it('parses a sane whole number and nothing else', () => {
    expect(parseMaxClientSlots(32)).toBe(32)
    expect(parseMaxClientSlots(16)).toBe(16)
    for (const bad of [undefined, null, 0, -1, 1.5, '32', 256, Number.NaN, true]) {
      expect(parseMaxClientSlots(bad)).toBeUndefined()
    }
  })

  it('pages over USB only above 16', () => {
    expect(usbPagingApplies(null)).toBe(false)
    expect(usbPagingApplies(undefined)).toBe(false)
    expect(usbPagingApplies(16)).toBe(false)
    expect(usbPagingApplies(32)).toBe(true)
  })

  it('names the board\'s number in the full-table text, or none when unread', () => {
    expect(slotsFullText(32)).toBe('32 of 32 connection slots are in use')
    expect(slotsFullText(16)).toBe('16 of 16 connection slots are in use')
    expect(slotsFullText(null)).toBe('all of its connection slots are in use')
  })
})

describe('relayListRefusal', () => {
  it('words the contract\'s relay refusals', () => {
    expect(relayListRefusal('client list too large for one reply (70000 bytes; the limit is 65535)'))
      .toMatch(/cannot send this app list over WiFi/)
    expect(relayListRefusal('device low on memory; state unchanged, retry shortly'))
      .toMatch(/low on memory.*try again/)
    expect(relayListRefusal('invalid params.from: expected a slot index from 0 to 31'))
      .toMatch(/page of its app list/)
  })

  it('does not suggest an update to a board that has none', () => {
    const refusal = 'client list too large for one reply (70000 bytes; the limit is 65535)'
    expect(relayListRefusal(refusal)).toMatch(/update its firmware/)
    expect(relayListRefusal(refusal, true)).toBe('The signer cannot send this app list over WiFi in one reply. '
      + 'Firmware updates for this board are paused, so manage its apps over USB.')
  })

  it('passes anything else through unchanged', () => {
    expect(relayListRefusal('timeout waiting for device (list_clients)')).toBe('timeout waiting for device (list_clients)')
  })
})
