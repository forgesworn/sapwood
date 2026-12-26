// The app list (connection slots) one page at a time, and the pairing limit.
//
// Newer Heartwood firmware holds up to 32 pairings per identity and can answer
// the list a page at a time (`{"clients":[...],"next":M or null}`), because a
// full table no longer fits one relay reply or one USB frame. Older firmware
// holds 16 and answers the whole list. This module is the pure half: the page
// walk, the limit and the owner-facing wording. The transports stay in
// device.svelte.ts.

/** What older firmware supports, and what to assume when the board says nothing. */
export const DEFAULT_MAX_CLIENT_SLOTS = 16

/** Relay capability that marks `from` paging on `list_clients`. */
export const LIST_CLIENTS_PAGED_CAPABILITY = 'list_clients_paged_v1'

/** Slot indices run 0 to 31 on firmware with the cap of 32. */
const MIN_INDEX_LIMIT = 32

/** A walk of a 32-slot table is at most 32 pages (a page holds one slot at least). */
export const MAX_PAGE_REQUESTS = 32

/** The board's own `max_client_slots`: a sane whole number, else undefined. */
export function parseMaxClientSlots(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 255
    ? value
    : undefined
}

/** True when the firmware pages its list over USB: a cap above what the
 *  whole-list frame carries. Absent (unknown) means older firmware. */
export function usbPagingApplies(maxClientSlots: number | null | undefined): boolean {
  return typeof maxClientSlots === 'number' && maxClientSlots > DEFAULT_MAX_CLIENT_SLOTS
}

/** One reply to a list request. `next` is checked for presence, not value: a
 *  reply with no `next` key is a whole list. */
export interface RawSlotPage {
  clients: unknown
  next?: unknown
}

/** Why a walk could not finish. Nothing partial is ever returned with it. */
export class SlotPageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SlotPageError'
  }
}

const BAD_LIST = 'The signer sent its app list in a form Sapwood could not follow, so nothing was listed. Try again; if it keeps happening, update Sapwood and the signer.'

/**
 * Walk a paged list from slot 0 and return every entry, or throw and return
 * nothing. `fetchPage(from)` makes one request. The rules:
 *
 * - a reply with no `next` key is a whole list, believed only as the very
 *   first reply (after a real page it would repeat entries, so it is an error);
 * - `next: null` ends the walk;
 * - any other `next` must be a whole number above the `from` just sent and
 *   below the index limit, else the walk stops (it can never loop);
 * - at most 32 requests.
 */
export async function walkSlotPages(
  fetchPage: (from: number) => Promise<RawSlotPage>,
  maxClientSlots?: number,
): Promise<unknown[]> {
  const limit = Math.max(MIN_INDEX_LIMIT, maxClientSlots ?? 0)
  const entries: unknown[] = []
  let from = 0
  for (let request = 0; request < MAX_PAGE_REQUESTS; request++) {
    const page = await fetchPage(from)
    if (!Array.isArray(page.clients)) throw new SlotPageError(BAD_LIST)
    if (!('next' in page)) {
      if (request > 0) throw new SlotPageError(BAD_LIST)
      return page.clients
    }
    entries.push(...page.clients)
    if (page.next === null) return entries
    const next = page.next
    if (typeof next !== 'number' || !Number.isInteger(next) || next <= from || next >= limit) {
      throw new SlotPageError(BAD_LIST)
    }
    from = next
  }
  throw new SlotPageError('The signer\'s app list ran to more pages than it should, so Sapwood stopped and listed nothing. Try again.')
}

/** A relay `list_clients` reply as a page. */
export function relayPage(raw: unknown): RawSlotPage {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SlotPageError('Malformed list_clients response')
  }
  return raw as RawSlotPage
}

/** A USB 0x43 payload as a page: a bare array is the whole list (older
 *  firmware, or a firmware that ignored the cursor); an object is a page. */
export function usbPage(payload: Uint8Array): RawSlotPage {
  let root: unknown
  try {
    root = JSON.parse(new TextDecoder().decode(payload))
  } catch {
    throw new SlotPageError('Malformed USB slot list payload')
  }
  if (Array.isArray(root)) return { clients: root }
  if (typeof root === 'object' && root !== null) return root as RawSlotPage
  throw new SlotPageError('Malformed USB slot list payload')
}

/** The refusal of a list that newer firmware would send in pages. */
export const LIST_TOO_LARGE = /client list too large/i

/** The owner-facing words for a refused relay `list_clients`, from the
 *  signer's error text. Anything unrecognised passes through unchanged.
 *  `paused` is for a board that has no newer firmware to install. */
export function relayListRefusal(message: string, paused = false): string {
  if (LIST_TOO_LARGE.test(message)) {
    return `The signer cannot send this app list over WiFi in one reply. ${paused
      ? 'Firmware updates for this board are paused, so manage its apps over USB.'
      : 'Manage its apps over USB, or update its firmware so the list comes in pages.'}`
  }
  if (/low on memory/i.test(message)) {
    return 'The signer is low on memory, so it could not list its apps. Wait a moment and try again.'
  }
  if (/invalid params\.from/i.test(message)) {
    return 'The signer did not accept Sapwood\'s request for a page of its app list. Update Sapwood, then try again.'
  }
  return message
}

/** The wording for "this identity's table is full". `limit` null means the
 *  board's number was not read, so none is claimed. */
export function slotsFullText(limit: number | null): string {
  return limit === null
    ? 'all of its connection slots are in use'
    : `${limit} of ${limit} connection slots are in use`
}
