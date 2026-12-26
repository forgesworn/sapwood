import type { Page } from '@playwright/test'
import { nip19 } from 'nostr-tools'
import { FrameType, buildFrame, parseFrame } from '../src/lib/frame.js'

const PUBKEYS: Record<string, string> = { daily: 'c'.repeat(64), work: 'e'.repeat(64) }
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value))

/**
 * A simulated signer on the USB cable, locked with a PIN. As the firmware does,
 * it then takes only a few frames and refuses the rest without saying why.
 */
export class UsbSigner {
  static readonly PIN = '4719'
  locked = true
  board = 'tdisplay'
  version = '0.18.0-beta.53'
  /** The identities it holds, in slot order. */
  identities = ['daily']
  /** Frozen, with its cable still in. */
  silent = false
  /** Frame types it refused because it was locked. */
  refused: number[] = []
  private received: number[] = []

  /** Put it on the page's Web Serial. Call before page.goto. */
  async plugInto(page: Page): Promise<void> {
    await page.exposeFunction('__signerHears', (chunk: number[]) => this.hear(chunk))
    await page.addInitScript(() => {
      const signer = window as unknown as { __signerHears: (chunk: number[]) => Promise<number[]> }
      const port = Object.assign(new EventTarget(), {
        connected: true,
        readable: null as ReadableStream<Uint8Array> | null,
        writable: null as WritableStream<Uint8Array> | null,
        getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
        async open() {
          let toSapwood: ReadableStreamDefaultController<Uint8Array>
          port.readable = new ReadableStream({ start: (controller) => { toSapwood = controller } })
          port.writable = new WritableStream({
            write: async (chunk) => {
              const answer = await signer.__signerHears([...chunk])
              if (answer.length) toSapwood.enqueue(new Uint8Array(answer))
            },
          })
        },
        async close() { port.readable = port.writable = null },
        async setSignals() {},
        async getSignals() { return {} },
      })
      Object.defineProperty(navigator, 'serial', {
        configurable: true,
        value: Object.assign(new EventTarget(), { getPorts: async () => [], requestPort: async () => port }),
      })
    })
  }

  private hear(chunk: number[]): number[] {
    if (this.silent) return []
    this.received.push(...chunk)
    const answers: number[] = []
    for (;;) {
      const [, , , high = 0, low = 0] = this.received
      const whole = 9 + (high << 8 | low)
      if (this.received.length < whole) return answers
      const { type, payload } = parseFrame(new Uint8Array(this.received.splice(0, whole)))
      answers.push(...buildFrame(...this.answer(type, payload)))
    }
  }

  private answer(type: number, payload: Uint8Array): [number, Uint8Array] {
    const refusal: [number, Uint8Array] = [FrameType.NACK, bytes('')]
    switch (type) {
      case FrameType.PROVISION_LIST:
        return [FrameType.PROVISION_LIST_RESPONSE, bytes(this.identities.map((label, slot) => ({
          slot, label, mode: 0, npub: nip19.npubEncode(PUBKEYS[label]!), locked: this.locked, ...(this.locked ? {} : { apps: 0 }),
        })))]
      case FrameType.FIRMWARE_INFO:
        return [FrameType.FIRMWARE_INFO_RESPONSE, bytes({ version: this.version, board: this.board, at_rest: 'pin' })]
      case FrameType.SESSION_AUTH:
        return [FrameType.SESSION_ACK, new Uint8Array([0])]
      case FrameType.SESSION_END:
        return [FrameType.ACK, bytes('')]
      case FrameType.PIN_UNLOCK:
        if (!this.locked || new TextDecoder().decode(payload) !== UsbSigner.PIN) return refusal
        this.locked = false
        return [FrameType.ACK, bytes('')]
    }
    if (this.locked) {
      this.refused.push(type)
      return refusal
    }
    switch (type) {
      case FrameType.PROVISION_REMOVE:
        // It answers, then restarts, and hears nothing until it is back.
        this.identities.splice(payload[0]!, 1)
        this.silent = true
        setTimeout(() => { this.silent = false }, 3_000)
        return [FrameType.ACK, bytes('')]
      case FrameType.CONNSLOT_LIST:
        return [FrameType.CONNSLOT_LIST_RESP, bytes([])]
      case FrameType.GET_NET_CONFIG:
        return [FrameType.GET_NET_CONFIG_RESPONSE, bytes({
          version: 1, configured: true, revision: 3, mode: 'wifi', ssid: 'HOMENET', relays: ['wss://relay.example'],
          password_set: true, op_mgmt: 'd'.repeat(64), recovery_ok: true, trial: null,
        })]
      case FrameType.PHONE_UNLOCK_CMD:
        return [FrameType.PHONE_UNLOCK_RESP, bytes({ phones: [], max: 4, announce_operator: true })]
      case FrameType.DISPLAY_FLIP:
        return [FrameType.DISPLAY_FLIP_RESP, new Uint8Array([0])]
    }
    return refusal
  }
}
