// Names this browser gives the signer's main identities. The signer fixes an
// identity's own label when it is created and has no way to change it, so a
// rename lives here: keyed by public key, shown wherever Sapwood names the
// identity, and never sent to the signer. Personas are renamed on the signer.
import { npubToHex } from './known-devices.js'

const STORAGE_KEY = 'heartwood.identityNames'
/** Long enough for any sensible name, short enough to fit a picker. */
export const IDENTITY_NAME_MAX = 40

function load(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter(
      (e): e is [string, string] => /^[0-9a-f]{64}$/.test(e[0]) && typeof e[1] === 'string' && e[1].trim() !== '',
    ))
  } catch { return {} }
}

const names = $state<{ byHex: Record<string, string> }>({ byHex: load() })

/** The name this browser gave the identity, if any. */
export function localIdentityName(npub: string): string | null {
  const hex = npubToHex(npub)
  return (hex && names.byHex[hex]) || null
}

/** The name to show for an identity: this browser's, else the signer's label.
 *  Empty when neither exists, so callers keep their own fallback. */
export function identityName(identity: { npub: string; label?: string | null }): string {
  return localIdentityName(identity.npub) ?? identity.label ?? ''
}

/** Name an identity in this browser. A blank name goes back to the signer's label. */
export function setIdentityName(npub: string, name: string): void {
  const hex = npubToHex(npub)
  if (!hex) return
  const clean = name.trim().replace(/\s+/g, ' ').slice(0, IDENTITY_NAME_MAX)
  const next = { ...names.byHex }
  if (clean) next[hex] = clean
  else delete next[hex]
  names.byHex = next
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)) } catch { /* kept for this visit */ }
}
