// Which of the signer's identities an app connection uses.
//
// The signer keeps one app table per main identity, personas included, and
// records a persona only as the slot's `bound_identity`. Connections made over
// USB before Sapwood wrote that binding have none: the persona was only ever
// in the link, so it can be unknown, and must not be guessed.
import type { ConnectSlot, MasterInfo } from './types.js'
import { identityName } from './identity-names.svelte.js'
import { npubToHex } from './known-devices.js'

export interface IdentityChoice { hex: string; label: string; persona: boolean }

export interface AppIdentity {
  /** The identity the signer records for this app, or null when it has none. */
  bound: IdentityChoice | null
  /** Identities of this table the owner has approved the app to act as. */
  approved: IdentityChoice[]
  /** The main identity and its personas: everything a link could name. */
  choices: IdentityChoice[]
  /** The signer holds no other identity, so naming this one says nothing. */
  sole: boolean
}

const tagOf = (hex: string) => hex.toLowerCase().slice(0, 16)

export function appIdentity(slot: ConnectSlot, masters: MasterInfo[], masterSlot: number): AppIdentity {
  const choices = masters.filter((m) => m.slot === masterSlot).flatMap((m): IdentityChoice[] => {
    const hex = npubToHex(m.npub)
    return hex ? [{ hex, label: identityName(m) || `${m.npub.slice(0, 12)}…`, persona: !!m.persona }] : []
  }).sort((a, b) => Number(a.persona) - Number(b.persona))

  const boundHex = slot.bound_identity?.toLowerCase()
  // A binding can name any identity on the signer, or one since removed.
  const other = boundHex ? masters.find((m) => npubToHex(m.npub) === boundHex) : undefined
  const bound = boundHex
    ? choices.find((c) => c.hex === boundHex)
      ?? { hex: boundHex, label: (other && identityName(other)) || `identity ${boundHex.slice(0, 8)}…`, persona: !!other?.persona }
    : null

  const tags = new Set([
    ...(slot.approved_identities ?? []),
    ...(slot.ids?.match(/.{16}/g) ?? []),
    ...(slot.client_approvals ?? []).flatMap((c) => [...c.approved_identities, ...c.legacy_identity_tags]),
  ].map(tagOf))
  return { bound, approved: choices.filter((c) => tags.has(tagOf(c.hex))), choices, sole: masters.length <= 1 }
}

const served = (app: AppIdentity, c: IdentityChoice) => app.choices.some((x) => x.hex === c.hex)

/** The identity a reissued link should name, or null when only the owner can
 *  say: nothing recorded, and not exactly one identity approved; or the
 *  recorded one is not served here, so a link naming it would reach nobody. */
export function linkIdentity(app: AppIdentity): IdentityChoice | null {
  if (app.bound) return served(app, app.bound) ? app.bound : null
  if (app.approved.length === 1) return app.approved[0]!
  return app.choices.length === 1 ? app.choices[0]! : null
}

const named = (c: IdentityChoice) => (c.persona ? `${c.label} (persona)` : c.label)

/** One line for the app lists. */
export function describeAppIdentity(app: AppIdentity): string {
  if (app.bound && !served(app, app.bound)) {
    return `Paired with ${named(app.bound)}, which is no longer one of this identity’s personas.`
  }
  if (app.sole) return ''
  if (app.bound) return `Uses ${named(app.bound)}.`
  if (app.approved.length) return `Approved to act as ${app.approved.map(named).join(', ')}.`
  if (app.choices.length === 1) return `Uses ${named(app.choices[0]!)}.`
  const main = app.choices.find((c) => !c.persona)
  return main ? `Uses ${main.label}, unless it was paired with a persona before Sapwood recorded them.` : ''
}
