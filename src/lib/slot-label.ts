// An app pairing's label is capped at 64 bytes of UTF-8 by the firmware (it
// refuses a longer one on create and update). The cap is in bytes, not
// characters: a name in another script or with emoji runs out sooner than it
// looks. Labels already on the signer may be longer and still display.

export const SLOT_LABEL_MAX_BYTES = 64

const encoder = new TextEncoder()

export function labelByteLength(label: string): number {
  return encoder.encode(label).length
}

export function labelFits(label: string): boolean {
  return labelByteLength(label) <= SLOT_LABEL_MAX_BYTES
}

/** Cut a label to the cap on a whole character, never mid-sequence. */
export function clampLabel(label: string, max = SLOT_LABEL_MAX_BYTES): string {
  if (encoder.encode(label).length <= max) return label
  let out = ''
  let used = 0
  for (const ch of label) {
    const size = encoder.encode(ch).length
    if (used + size > max) break
    out += ch
    used += size
  }
  return out
}

/** The counter shown beside a name field. */
export function labelCounter(label: string): string {
  return `${labelByteLength(label)} of ${SLOT_LABEL_MAX_BYTES} bytes`
}

/** What to say when a label is over the cap. */
export const LABEL_TOO_LONG = `Names can be up to ${SLOT_LABEL_MAX_BYTES} bytes. Some characters, such as accents, other scripts and emoji, take more than one.`

/** Throw when a label is over the cap (call after trimming). */
/** True when a signer refused a label for its length. The firmware answers
 *  `label too long: at most 64 bytes` (heartwood-esp32 `SLOT_LABEL_TOO_LONG`);
 *  older heartwoodd answered `label too long (max 255 bytes)`. */
export function isLabelTooLongReason(reason: string): boolean {
  return reason.trim().toLowerCase().startsWith('label too long')
}

export function assertLabelFits(label: string): void {
  if (!labelFits(label)) throw new Error(LABEL_TOO_LONG)
}
