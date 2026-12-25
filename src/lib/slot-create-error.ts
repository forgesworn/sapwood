import { LABEL_TOO_LONG, isLabelTooLongReason } from './slot-label.js'
import { plainReason } from './storage-outcomes.js'

/** A refused CONNSLOT_CREATE, carrying the signer's own reason. The firmware
 *  answers a full table with `slots full`; older builds send a bare NACK, so an
 *  empty reason is treated as possibly-full too. */
export class SlotCreateError extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(
      isLabelTooLongReason(reason) ? LABEL_TOO_LONG
        : reason ? `The signer refused the connection: ${plainReason(reason)}.` : 'The signer refused the connection.',
    )
    this.name = 'SlotCreateError'
    this.reason = reason
  }
  /** True when the refusal is (or may be) a full slot table. The signer's own
   *  `slots full` is the answer; only a bare NACK needs the count to settle it.
   *  `storage_full` is a full flash, not a full table. */
  get full(): boolean {
    return this.reason === '' || /\b(slots|table) full\b/i.test(this.reason)
  }

}
