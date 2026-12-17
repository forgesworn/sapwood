import { describe, expect, it } from 'vitest'
import { nip19 } from 'nostr-tools'
import { identityName, localIdentityName, setIdentityName, IDENTITY_NAME_MAX } from './identity-names.svelte.js'

const HEX = 'ab'.repeat(32)
const NPUB = nip19.npubEncode(HEX)

describe('identity names kept in this browser', () => {
  it('shows the signer label until renamed, then the new name, whichever form the key is in', () => {
    expect(identityName({ npub: NPUB, label: 'default' })).toBe('default')
    setIdentityName(NPUB, '  Alice   adult  ')
    expect(identityName({ npub: NPUB, label: 'default' })).toBe('Alice adult')
    expect(identityName({ npub: HEX, label: 'default' })).toBe('Alice adult')
    expect(JSON.parse(localStorage.getItem('heartwood.identityNames')!)).toEqual({ [HEX]: 'Alice adult' })
  })

  it('goes back to the signer label when cleared, and leaves other identities alone', () => {
    setIdentityName(NPUB, 'Alice')
    expect(identityName({ npub: 'cd'.repeat(32), label: 'other' })).toBe('other')
    setIdentityName(NPUB, '   ')
    expect(localIdentityName(NPUB)).toBeNull()
    expect(identityName({ npub: NPUB, label: 'default' })).toBe('default')
    expect(identityName({ npub: NPUB })).toBe('')
  })

  it('caps a long name and ignores a key it cannot read', () => {
    setIdentityName(NPUB, 'x'.repeat(100))
    expect(localIdentityName(NPUB)).toHaveLength(IDENTITY_NAME_MAX)
    setIdentityName('not a key', 'Bob')
    expect(localIdentityName('not a key')).toBeNull()
    setIdentityName(NPUB, '')
  })
})
