import { describe, it, expect } from 'vitest'
import { appIdentity, describeAppIdentity, linkIdentity } from './app-identity.js'
import type { ConnectSlot, MasterInfo } from './types.js'

const MAIN = 'a'.repeat(64)
const WORK = 'b'.repeat(64)
const PLAY = 'c'.repeat(64)
const row = (npub: string, label: string, persona = false, slot = 0) =>
  ({ slot, label, npub, mode: 1, modeLabel: '', persona }) as MasterInfo
const masters = [row(WORK, 'work', true), row(MAIN, 'main'), row(PLAY, 'play', true), row('d'.repeat(64), 'other', false, 1)]
const slot = (extra: Partial<ConnectSlot> = {}) => ({
  slot_index: 0, label: 'App', secret: '', current_pubkey: null, allowed_methods: [], allowed_kinds: [],
  auto_approve: true, signing_approved: false, ...extra,
}) as ConnectSlot
const of = (extra?: Partial<ConnectSlot>, rows = masters) => appIdentity(slot(extra), rows, 0)

describe('which identity an app uses', () => {
  it('names the recorded persona', () => {
    const app = of({ bound_identity: WORK })
    expect(describeAppIdentity(app)).toBe('Uses work (persona).')
    expect(linkIdentity(app)?.hex).toBe(WORK)
  })
  it('names a binding to another identity on the signer, or to one it no longer has', () => {
    for (const [hex, name] of [['d'.repeat(64), 'other'], ['e'.repeat(64), 'identity eeeeeeee…']] as const) {
      const app = of({ bound_identity: hex })
      expect(describeAppIdentity(app)).toBe(`Paired with ${name}, which is no longer one of this identity’s personas.`)
      // A link naming it would reach nobody, so the owner must choose.
      expect(linkIdentity(app)).toBeNull()
    }
  })
  it('says so when none is recorded, and guesses no link', () => {
    const app = of()
    expect(describeAppIdentity(app)).toBe('Uses main, unless it was paired with a persona before Sapwood recorded them.')
    expect(linkIdentity(app)).toBeNull()
    expect(app.choices.map((c) => c.label)).toEqual(['main', 'work', 'play'])
  })
  it('falls back to the one identity the owner approved, from any wire shape', () => {
    for (const extra of [
      { ids: 'b'.repeat(16) },
      { approved_identities: ['b'.repeat(16)] },
      { client_approvals: [{ client_pubkey: 'e'.repeat(64), approved_identities: [WORK], legacy_identity_tags: [] }] },
    ]) {
      expect(linkIdentity(of(extra))?.hex).toBe(WORK)
      expect(describeAppIdentity(of(extra))).toBe('Approved to act as work (persona).')
    }
  })
  it('does not choose between two approved identities', () => {
    expect(linkIdentity(of({ ids: 'b'.repeat(16) + 'c'.repeat(16) }))).toBeNull()
  })
  it('is certain when the identity has no personas', () => {
    const app = of({}, [row(MAIN, 'main')])
    expect(describeAppIdentity(app)).toBe('')
    expect(linkIdentity(app)?.hex).toBe(MAIN)
    expect(describeAppIdentity(of({}, [row(MAIN, 'main'), row('d'.repeat(64), 'other', false, 1)]))).toBe('Uses main.')
  })
})

describe('names given in this browser', () => {
  it('names an app’s identity the way the rest of Sapwood does', async () => {
    const { setIdentityName } = await import('./identity-names.svelte.js')
    setIdentityName(MAIN, 'Alice')
    try {
      expect(describeAppIdentity(of({}, [row(MAIN, 'default'), row('d'.repeat(64), 'other', false, 1)]))).toBe('Uses Alice.')
    } finally { setIdentityName(MAIN, '') }
  })
})
