// Vault key (encrypted-at-rest) tests — storage, serial frames, and the
// kind-24135/24136 relay announcement/delivery pair.

import { describe, expect, it, beforeEach } from 'vitest'
import { getPublicKey } from 'nostr-tools/pure'
import { getConversationKey, decrypt } from 'nostr-tools/nip44'
import { hexToBytes } from '@noble/hashes/utils.js'
import { FrameType, parseFrame } from './frame.js'
import {
  VAULT_ANNOUNCE_KIND,
  VAULT_DELIVER_KIND,
  VaultAnnouncementWatcher,
  buildVaultDeliveryEvent,
  generateVaultKeyHex,
  isVaultKeyHex,
  loadVaultKey,
  normaliseVaultKeyHex,
  parseVaultAnnouncement,
  removeVaultKey,
  serialPinUnlock,
  serialVaultLockedSlots,
  serialVaultSet,
  serialVaultUnlock,
  storeVaultKey,
  vaultUnlockTimeoutMs,
} from './vault.js'
import type { Frame } from './frame.js'

const DEVICE = 'a'.repeat(64)
const OTHER_DEVICE = 'b'.repeat(64)
const KEY = 'c'.repeat(64)
const OPERATOR_SK = '1'.repeat(64)
const UNLOCK_SK = 'd'.repeat(64)
const UNLOCK_PUB = getPublicKey(hexToBytes(UNLOCK_SK))

beforeEach(() => {
  localStorage.clear()
})

describe('vault key generation and validation', () => {
  it('generates 64 lowercase-hex characters (32 bytes)', () => {
    const key = generateVaultKeyHex()
    expect(isVaultKeyHex(key)).toBe(true)
    expect(key).toHaveLength(64)
  })

  it('generates distinct keys', () => {
    expect(generateVaultKeyHex()).not.toBe(generateVaultKeyHex())
  })

  it('rejects malformed keys', () => {
    expect(isVaultKeyHex('abc')).toBe(false)
    expect(isVaultKeyHex('g'.repeat(64))).toBe(false)
    expect(isVaultKeyHex('C'.repeat(64))).toBe(false) // uppercase is not canonical
    expect(isVaultKeyHex(42)).toBe(false)
    expect(isVaultKeyHex(null)).toBe(false)
  })

  it('normalises pasted input (whitespace, uppercase)', () => {
    expect(normaliseVaultKeyHex(`  ${'C'.repeat(64)}\n`)).toBe(KEY)
    expect(normaliseVaultKeyHex('not a key')).toBeNull()
  })
})

describe('vault key storage', () => {
  it('stores and loads a key per device', () => {
    storeVaultKey(DEVICE, KEY)
    expect(loadVaultKey(DEVICE)).toBe(KEY)
    expect(loadVaultKey(OTHER_DEVICE)).toBeNull()
  })

  it('keeps keys for several devices apart', () => {
    storeVaultKey(DEVICE, KEY)
    storeVaultKey(OTHER_DEVICE, 'e'.repeat(64))
    expect(loadVaultKey(DEVICE)).toBe(KEY)
    expect(loadVaultKey(OTHER_DEVICE)).toBe('e'.repeat(64))
  })

  it('normalises on store and rejects malformed keys', () => {
    storeVaultKey(DEVICE, ` ${'C'.repeat(64)} `)
    expect(loadVaultKey(DEVICE)).toBe(KEY)
    expect(() => storeVaultKey(DEVICE, 'short')).toThrow(/64 hexadecimal/)
  })

  it('removes a key', () => {
    storeVaultKey(DEVICE, KEY)
    removeVaultKey(DEVICE)
    expect(loadVaultKey(DEVICE)).toBeNull()
  })

  it('fails closed on a corrupt store', () => {
    localStorage.setItem('heartwood.vaultKeys.v1', '{not json')
    expect(loadVaultKey(DEVICE)).toBeNull()
    localStorage.setItem('heartwood.vaultKeys.v1', JSON.stringify({ [DEVICE]: 'rubbish' }))
    expect(loadVaultKey(DEVICE)).toBeNull()
  })
})

// A minimal SerialTransport stand-in: replies with a queued frame.
function fakeTransport(reply: Frame) {
  const calls: { frame: Uint8Array; types: number[]; timeout: number }[] = []
  return {
    calls,
    transport: {
      sendAndReceive: (frame: Uint8Array, types: number[], timeout: number) => {
        calls.push({ frame, types, timeout })
        return Promise.resolve(reply)
      },
    },
  }
}

function ack(): Frame {
  return { type: FrameType.ACK, payload: new Uint8Array(0) }
}

function nack(reason: string): Frame {
  return { type: FrameType.NACK, payload: new TextEncoder().encode(reason) }
}

describe('serialVaultSet', () => {
  it('sends VAULT_SET (0x62) with the 32-byte key', async () => {
    const { transport, calls } = fakeTransport(ack())
    await serialVaultSet(transport as never, KEY)
    expect(calls).toHaveLength(1)
    const frame = parseFrame(calls[0]!.frame)
    expect(frame.type).toBe(FrameType.VAULT_SET)
    expect(frame.payload).toEqual(hexToBytes(KEY))
    expect(calls[0]!.types).toEqual([FrameType.ACK, FrameType.NACK])
  })

  it('sends an empty payload to disable', async () => {
    const { transport, calls } = fakeTransport(ack())
    await serialVaultSet(transport as never, null)
    const frame = parseFrame(calls[0]!.frame)
    expect(frame.type).toBe(FrameType.VAULT_SET)
    expect(frame.payload).toHaveLength(0)
  })

  it('throws the device reason on NACK', async () => {
    const { transport } = fakeTransport(nack('not confirmed'))
    await expect(serialVaultSet(transport as never, KEY)).rejects.toThrow('not confirmed')
  })

  it('rejects a malformed key before sending', async () => {
    const { transport, calls } = fakeTransport(ack())
    await expect(serialVaultSet(transport as never, 'short')).rejects.toThrow(/64 hexadecimal/)
    expect(calls).toHaveLength(0)
  })
})

describe('vaultUnlockTimeoutMs', () => {
  it('budgets per sealed identity — three masters measured at 73.8 s must fit', () => {
    expect(vaultUnlockTimeoutMs(3)).toBeGreaterThan(74_000 * 1.5)
    expect(vaultUnlockTimeoutMs(1)).toBeGreaterThan(25_000 * 2)
    expect(vaultUnlockTimeoutMs(3)).toBeGreaterThan(vaultUnlockTimeoutMs(1))
  })

  it('assumes a typical signer when the count is unknown, and clamps', () => {
    expect(vaultUnlockTimeoutMs(null)).toBe(vaultUnlockTimeoutMs(3))
    expect(vaultUnlockTimeoutMs(0)).toBe(vaultUnlockTimeoutMs(1))
    expect(vaultUnlockTimeoutMs(999)).toBe(vaultUnlockTimeoutMs(16))
  })
})

describe('serialVaultLockedSlots', () => {
  function list(rows: unknown): Frame {
    return { type: FrameType.PROVISION_LIST_RESPONSE, payload: new TextEncoder().encode(JSON.stringify(rows)) }
  }

  it('asks PROVISION_LIST and counts locked masters', async () => {
    const { transport, calls } = fakeTransport(list([
      { slot: 0, label: 'a', npub: 'x', locked: true },
      { slot: 1, label: 'b', npub: 'y' },
      { slot: 2, label: 'c', npub: 'z', locked: true },
    ]))
    await expect(serialVaultLockedSlots(transport as never)).resolves.toBe(2)
    expect(parseFrame(calls[0]!.frame).type).toBe(FrameType.PROVISION_LIST)
    expect(calls[0]!.types).toEqual([FrameType.PROVISION_LIST_RESPONSE, FrameType.NACK])
  })

  it('reports zero for a signer that already unsealed', async () => {
    const { transport } = fakeTransport(list([{ slot: 0, label: 'a', npub: 'x' }]))
    await expect(serialVaultLockedSlots(transport as never)).resolves.toBe(0)
  })

  it('returns null when the signer does not say (NACK or garbage)', async () => {
    await expect(serialVaultLockedSlots(fakeTransport(nack('nope')).transport as never)).resolves.toBeNull()
    const garbage: Frame = { type: FrameType.PROVISION_LIST_RESPONSE, payload: new TextEncoder().encode('{') }
    await expect(serialVaultLockedSlots(fakeTransport(garbage).transport as never)).resolves.toBeNull()
  })
})

describe('serialVaultUnlock', () => {
  it('waits long enough for the sealed identities it was told about', async () => {
    const { transport, calls } = fakeTransport(ack())
    await serialVaultUnlock(transport as never, KEY, 3)
    expect(calls[0]!.timeout).toBe(vaultUnlockTimeoutMs(3))
    await serialVaultUnlock(transport as never, KEY)
    expect(calls[1]!.timeout).toBe(vaultUnlockTimeoutMs(null))
  })

  it('sends VAULT_UNLOCK (0x63) with the 32-byte key', async () => {
    const { transport, calls } = fakeTransport(ack())
    await serialVaultUnlock(transport as never, KEY)
    const frame = parseFrame(calls[0]!.frame)
    expect(frame.type).toBe(FrameType.VAULT_UNLOCK)
    expect(frame.payload).toEqual(hexToBytes(KEY))
  })

  it('maps "wrong vault key" to a friendly error', async () => {
    const { transport } = fakeTransport(nack('wrong vault key'))
    await expect(serialVaultUnlock(transport as never, KEY)).rejects.toThrow(/did not unlock/)
  })

  it('treats "already unlocked" as success', async () => {
    const { transport } = fakeTransport(nack('already unlocked'))
    await expect(serialVaultUnlock(transport as never, KEY)).resolves.toBeUndefined()
  })

  it('maps "bridge auth required" to a retry hint', async () => {
    const { transport } = fakeTransport(nack('bridge auth required'))
    await expect(serialVaultUnlock(transport as never, KEY)).rejects.toThrow(/bridge session/)
  })

  it('surfaces unknown NACK reasons as-is', async () => {
    const { transport } = fakeTransport(nack('busy'))
    await expect(serialVaultUnlock(transport as never, KEY)).rejects.toThrow('busy')
  })
})

describe('serialPinUnlock', () => {
  const list = (locked: boolean): Frame => ({
    type: FrameType.PROVISION_LIST_RESPONSE,
    payload: new TextEncoder().encode(JSON.stringify([{ slot: 0, label: 'a', npub: 'x', ...(locked ? { locked } : {}) }])),
  })
  /** Answers each request in turn; an Error stands for no answer. */
  function script(...replies: (Frame | Error)[]) {
    const sent: { type: number; payload: Uint8Array; timeout: number; retry: unknown }[] = []
    return {
      sent,
      transport: {
        sendAndReceive: async (bytes: Uint8Array, _types: number[], timeout: number, retry?: unknown) => {
          sent.push({ ...parseFrame(bytes), timeout, retry })
          const reply = replies.shift()
          if (!reply || reply instanceof Error) throw reply ?? new Error('nothing left to answer')
          return reply
        },
      } as never,
    }
  }
  const pins = (sent: { type: number }[]) => sent.filter((f) => f.type === FrameType.PIN_UNLOCK).length

  it('sends the PIN once, never to be sent again, and waits as long as for a vault key', async () => {
    const { transport, sent } = script(ack())
    await serialPinUnlock(transport, '4719', 3)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: FrameType.PIN_UNLOCK, timeout: vaultUnlockTimeoutMs(3), retry: undefined })
    expect(new TextDecoder().decode(sent[0]!.payload)).toBe('4719')
  })

  it('sends nothing for a PIN the signer could not hold', async () => {
    const { transport, sent } = script(ack())
    await expect(serialPinUnlock(transport, '471', 1)).rejects.toThrow(/4 to 8 digits/)
    expect(sent).toHaveLength(0)
  })

  it('says a refused PIN was wrong, and where to read the tries left', async () => {
    const { transport, sent } = script(nack(''), list(true))
    await expect(serialPinUnlock(transport, '4719', 1)).rejects.toThrow(/wrong.*screen/i)
    expect(pins(sent)).toBe(1)
  })

  // A phone can unlock it while the PIN waits its turn, and an unlocked signer refuses a PIN.
  it.each(['', 'unknown frame'])('takes a refusal (%j) from a signer that is no longer locked as unlocked', async (reason) => {
    const { transport, sent } = script(nack(reason), list(false))
    await expect(serialPinUnlock(transport, '4719', 1)).resolves.toBeUndefined()
    expect(pins(sent)).toBe(1)
  })

  it.each([
    ['does not answer', new Error('No response from the device.')],
    ['does not say', nack('')],
  ])('does not call the PIN wrong when the signer %s afterwards', async (_how, after) => {
    const { transport } = script(nack(''), after)
    const failed = serialPinUnlock(transport, '4719', 1)
    await expect(failed).rejects.toThrow(/may have used a try/)
    await expect(failed).rejects.not.toThrow(/wrong/i)
  })

  it('says no try was used when the signer could not count it', async () => {
    const { transport, sent } = script(nack('storage_full: the PIN was not tried'))
    await expect(serialPinUnlock(transport, '4719', 1)).rejects.toThrow(/storage is full.*used no try/i)
    expect(sent).toHaveLength(1)
  })

  it('says the signer is erasing itself when it reports trouble doing so', async () => {
    const { transport } = script(nack('erase_failed'))
    await expect(serialPinUnlock(transport, '4719', 1)).rejects.toThrow(/erasing itself/)
  })

  it('passes on a refusal it does not know', async () => {
    const { transport } = script(nack('radio busy'), list(true))
    await expect(serialPinUnlock(transport, '4719', 1)).rejects.toThrow(/radio busy/)
  })

  // The fifth wrong PIN gets no reply: the signer erases itself and restarts.
  it.each(['Disconnected', 'No response from the device.'])('explains no answer (%s), and does not send it again', async (message) => {
    const { transport, sent } = script(new Error(message))
    await expect(serialPinUnlock(transport, '4719', 1)).rejects.toThrow(/did not answer.*erased.*still locked/i)
    expect(sent).toHaveLength(1)
  })
})

describe('vault announcements (kind 24135)', () => {
  it('accepts a locked announcement and returns the one-time unlock pubkey', () => {
    expect(parseVaultAnnouncement({ pubkey: UNLOCK_PUB, content: '{"status":"locked"}' })).toBe(UNLOCK_PUB)
  })

  it('rejects malformed announcements', () => {
    expect(parseVaultAnnouncement({ pubkey: UNLOCK_PUB, content: 'not json' })).toBeNull()
    expect(parseVaultAnnouncement({ pubkey: UNLOCK_PUB, content: '{"status":"unlocked"}' })).toBeNull()
    expect(parseVaultAnnouncement({ pubkey: 'nope', content: '{"status":"locked"}' })).toBeNull()
  })

  it('watcher routes valid announcements and ignores the rest', () => {
    const seen: string[][] = []
    const [operator, another] = [OPERATOR_SK, '2'.repeat(64)].map((sk) => getPublicKey(hexToBytes(sk))) as [string, string]
    const events: { pubkey: string; content: string; tags: string[][] }[] = []
    const pool = {
      subscribe: (_relays: string[], filter: Record<string, unknown>, params: { onevent: (ev: (typeof events)[number]) => void }) => {
        expect(filter.kinds).toEqual([VAULT_ANNOUNCE_KIND])
        expect(filter['#p']).toEqual([operator, another])
        for (const ev of events) params.onevent(ev)
        return { close: () => {} }
      },
      publish: () => [],
      destroy: () => {},
    }
    const watcher = new VaultAnnouncementWatcher(
      ['wss://relay.example'],
      [operator, another],
      (...announced) => seen.push(announced),
      pool,
    )
    const tags = [['p', another]]
    events.push(
      { pubkey: 'junk', content: '{"status":"locked"}', tags },
      { pubkey: UNLOCK_PUB, content: '{"status":"locked"}', tags },
      { pubkey: UNLOCK_PUB, content: '{"status":"other"}', tags },
      { pubkey: UNLOCK_PUB, content: '{"status":"locked"}', tags: [['p', DEVICE]] },
    )
    watcher.start()
    // The signer heeds only the operator it asked, so which one matters.
    expect(seen).toEqual([[UNLOCK_PUB, another]])
    watcher.close()
  })
})

describe('vault delivery (kind 24136)', () => {
  it('builds an operator-signed event p-tagged to the unlock pubkey', () => {
    const ev = buildVaultDeliveryEvent(OPERATOR_SK, UNLOCK_PUB, KEY)
    expect(ev.kind).toBe(VAULT_DELIVER_KIND)
    expect(ev.pubkey).toBe(getPublicKey(hexToBytes(OPERATOR_SK)))
    expect(ev.tags).toContainEqual(['p', UNLOCK_PUB])
  })

  it('encrypts the hex vault key so only the unlock keypair can read it', () => {
    const ev = buildVaultDeliveryEvent(OPERATOR_SK, UNLOCK_PUB, KEY)
    const ck = getConversationKey(hexToBytes(UNLOCK_SK), ev.pubkey)
    expect(decrypt(ev.content, ck)).toBe(KEY)
  })

  it('normalises pasted keys before encrypting', () => {
    const ev = buildVaultDeliveryEvent(OPERATOR_SK, UNLOCK_PUB, ` ${'C'.repeat(64)} `)
    const ck = getConversationKey(hexToBytes(UNLOCK_SK), ev.pubkey)
    expect(decrypt(ev.content, ck)).toBe(KEY)
  })

  it('rejects malformed inputs', () => {
    expect(() => buildVaultDeliveryEvent('short', UNLOCK_PUB, KEY)).toThrow(/operator secret/)
    expect(() => buildVaultDeliveryEvent(OPERATOR_SK, 'short', KEY)).toThrow(/unlock pubkey/)
    expect(() => buildVaultDeliveryEvent(OPERATOR_SK, UNLOCK_PUB, 'short')).toThrow(/64 hexadecimal/)
  })
})
