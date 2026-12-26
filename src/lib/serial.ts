// Web Serial transport layer for Heartwood ESP32.
//
// Connects to the ESP32 via USB-Serial-JTAG using the Web Serial API.
// Reads incoming bytes, hunts for frame magic, and emits parsed frames.
// Non-frame bytes (ESP-IDF log output) are emitted as log lines.

import { FrameType, type Frame, type FrameTypeValue } from './frame.js'
import { FrameStream } from './frame-stream.js'
import { paceSlices } from './pacing.js'
import { releaseGrantedPorts, releasePortsOnUnload } from './serial-ports.js'

export type SerialEvent =
  | { kind: 'connected'; port: string }
  | { kind: 'disconnected' }
  | { kind: 'frame'; frame: Frame }
  | { kind: 'log'; line: string }
  | { kind: 'error'; message: string }
  /** A resent read ran out of time without a frame of any kind arriving. */
  | { kind: 'silent' }

export type SerialListener = (event: SerialEvent) => void

/** Options for a read that may be resent. See `sendAndReceive`. */
export interface ReadRetryOptions {
  /** Resend the same frame this often until a reply arrives. */
  resendMs: number
}

/** How long a resent read holds the line after its answer, so the replies to
 *  its other copies are absorbed here instead of reaching the next request.
 *  The signer answers buffered copies back to back, well inside this. */
const RESEND_SETTLE_MS = 1_500

interface SerialRequest {
  frameBytes: Uint8Array
  expectedTypes: FrameTypeValue[]
  timeoutMs: number
  resendMs?: number
  resolve: (frame: Frame) => void
  reject: (error: Error) => void
  /** Installed only while this request owns the response listener. */
  cancel?: (error: Error) => void
}

/** Web Serial connection to the ESP32. */
export class SerialTransport {
  private port: SerialPort | null = null
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  private running = false
  private listeners: SerialListener[] = []
  // Writes are serialised through this chain. getWriter() throws if the writable
  // is still locked by a previous (possibly stalled) write, so two overlapping
  // writes — e.g. refreshMasters racing refreshSlots on connect — would otherwise
  // fail with "Cannot create writer when WritableStream is locked".
  private writeChain: Promise<void> = Promise.resolve()
  /** The last session letting go of its port, while it is. */
  private closing: Promise<void> | null = null

  // A frame has no request id, and most mutations share the same ACK/NACK
  // response types. Serialising writes alone is therefore insufficient: two
  // overlapping sendAndReceive calls would both observe one ACK and both report
  // success. Keep exactly one response listener active and queue complete
  // request/response lifecycles behind it.
  private requestQueue: SerialRequest[] = []
  private activeRequest: SerialRequest | null = null
  private requestDraining = false
  /** When a frame was last written or received (ms since epoch). */
  lastActivityAt = 0
  /** When a frame was last received (ms since epoch). */
  lastHeardAt = 0

  // Splits the raw byte stream into frames and log lines.
  private stream = new FrameStream({
    // Frames, not log lines: a WiFi signer logs all the time, and its chatter
    // must not count as someone using the cable.
    onFrame: (frame) => {
      this.lastActivityAt = this.lastHeardAt = Date.now()
      this.emit({ kind: 'frame', frame })
    },
    onLog: (line) => this.emit({ kind: 'log', line }),
  })

  get connected(): boolean {
    return this.port !== null && this.running
  }

  /** True while a request is waiting on the device or queued behind one. */
  get busy(): boolean {
    return this.activeRequest !== null || this.requestQueue.length > 0
  }

  /** Subscribe to transport events. Returns an unsubscribe function. */
  on(listener: SerialListener): () => void {
    this.listeners.push(listener)
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener)
    }
  }

  private emit(event: SerialEvent) {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* listener errors must not break the read loop */ }
    }
  }

  /** Connect to a serial port — asking the user to pick one, or using a
   *  specific already-granted port (e.g. detected on the cable) when given. */
  async connect(baudRate = 115200, existingPort?: SerialPort): Promise<void> {
    try {
      // requestPort FIRST. Any teardown of a previous session must happen AFTER
      // this — its awaits would otherwise consume the click's user gesture and
      // Chrome would reject requestPort. This is also what lets the error
      // banner's "Reconnect" work in a single click while still "connected".
      // (A provided port needs no gesture, so it skips the chooser entirely.)
      const port = existingPort ?? await navigator.serial.requestPort({
        filters: [
          // ESP32-S3 USB-Serial-JTAG
          { usbVendorId: 0x303a, usbProductId: 0x1001 },
          // USB-UART bridges used by the tethered ESP8266 (and CH9102 boards like
          // the T-Display): WCH CH34x, Silicon Labs CP210x, FTDI. Vendor-only so
          // any product id from them appears in the picker.
          { usbVendorId: 0x1a86 },
          { usbVendorId: 0x10c4 },
          { usbVendorId: 0x0403 },
        ],
      })

      // One that is closing must be done first, or it would close this one.
      if (this.closing) await this.closing

      // Tear down a previous session now (gesture already captured). Quiet — no
      // 'disconnected' emit, so the UI transitions straight into the new session
      // instead of flashing back to the picker.
      if (this.port) {
        this.cancelRequests(new Error('Disconnected'))
        this.running = false
        try { await this.reader?.cancel() } catch { /* ignore */ }
        try { this.reader?.releaseLock() } catch { /* ignore */ }
        this.reader = null
        if (this.port !== port) {
          try { await this.port.close() } catch { /* ignore */ }
        }
        this.port = null
      }

      // Close any port left open by a previous flash/connect (or an ESP32-S3 USB
      // re-enumeration) so open() below doesn't fail with "port in use". Done
      // AFTER requestPort so its awaits don't consume the click's user gesture.
      await releaseGrantedPorts()

      // If the port still reports open, reuse it; otherwise open it fresh.
      if (!port.readable) {
        try {
          await port.open({ baudRate, bufferSize: 4096 })
        } catch (openErr) {
          const msg = openErr instanceof Error ? openErr.message : String(openErr)
          if (msg.includes('Failed to open')) throw new Error(portOpenFailedMessage(navigator.userAgent))
          throw openErr
        }
      }
      this.port = port
      this.running = true
      this.stream.reset()
      this.writeChain = Promise.resolve() // fresh write queue for this session

      const info = port.getInfo()
      this.emit({
        kind: 'connected',
        port: `USB ${info.usbVendorId?.toString(16) ?? '?'}:${info.usbProductId?.toString(16) ?? '?'}`,
      })

      // Start the read loop (fire and forget -- errors handled internally).
      this.readLoop()
    } catch (e) {
      this.emit({ kind: 'error', message: e instanceof Error ? e.message : 'Connection failed' })
      // A failed reconnect may have already torn down the old session, leaving us
      // portless. Reflect that so the UI drops to a clean "connect" state rather
      // than appearing connected with no working port.
      if (!this.port) {
        this.cancelRequests(new Error('Disconnected'))
        this.running = false
        this.emit({ kind: 'disconnected' })
      }
    }
  }

  /** Tear down one serial session and reject everything that still belongs to
   *  it. `error` distinguishes an ordinary disconnect from a protocol timeout,
   *  where the late reply makes this no-request-ID stream unsafe to reuse. */
  private closeSession(error: Error): Promise<void> {
    return this.closing ??= this.tearDown(error).finally(() => { this.closing = null })
  }

  private async tearDown(error: Error): Promise<void> {
    this.cancelRequests(error)
    this.running = false
    if (this.reader) {
      try { await this.reader.cancel() } catch { /* ignore */ }
      try { this.reader.releaseLock() } catch { /* ignore */ }
    }
    this.reader = null
    this.stream.reset()
    this.emit({ kind: 'disconnected' })
    if (this.port) {
      // The browser keeps a port open while a write holds it, and a frame cut
      // short leaves the signer waiting for the rest. No other write starts.
      await this.writeChain
      try { await this.port.close() } catch { /* ignore — port may be re-grabbed on reconnect */ }
    }
    this.port = null
    this.writeChain = Promise.resolve()
  }

  /** Disconnect from the serial port. Always resets state — even if close()
   *  throws (e.g. a stream still locked) — so a fresh connect can recover. */
  async disconnect(): Promise<void> {
    // Reject the active round trip and every queued caller immediately. Merely
    // resetting a promise chain would leave queued operations alive, allowing
    // them to write to a later connection after this disconnect completes.
    await this.closeSession(new Error('Disconnected'))
  }

  /** Send raw bytes to the ESP32. Serialised so writes never overlap (a second
   *  getWriter() while the first writer holds the lock throws "WritableStream is
   *  locked"). A stalled write is bounded by a timeout and the writer aborted, so
   *  a non-responding device (e.g. one still in the bootloader after a flash that
   *  didn't reboot) can't lock the stream forever. */
  async write(data: Uint8Array, timeoutMs = 5_000): Promise<void> {
    this.lastActivityAt = Date.now()
    const run = this.writeChain.then(() => this.writeOne(data, timeoutMs))
    // Keep the chain alive even if this write rejects, so one failure doesn't
    // wedge every subsequent write.
    this.writeChain = run.then(() => {}, () => {})
    return run
  }

  private async writeOne(data: Uint8Array, timeoutMs: number): Promise<void> {
    if (!this.running || !this.port?.writable) {
      throw new Error('Not connected')
    }
    const writer = this.port.writable.getWriter()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      // Abort unsticks a write blocked on backpressure and releases the lock
      // (a plain releaseLock() throws while a write is still pending). The
      // pending write() then rejects, which we map to the friendly error below.
      writer.abort().catch(() => { /* ignore */ })
    }, timeoutMs)
    let writeErr: unknown
    try {
      // Pace large frames: the UART-bridge boards (T-Display, Heltec V3,
      // ESP8266) have a 4KB driver ring the firmware may be slow to drain,
      // so a burst bigger than the ring silently loses bytes and the frame
      // dies on CRC. Head slices drip, the rest cruise once the firmware is
      // committed to reading the frame (cadence in pacing.ts).
      for (const { bytes, gapMs } of paceSlices(data)) {
        await writer.write(bytes)
        if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs))
      }
    } catch (e) {
      writeErr = e
    } finally {
      clearTimeout(timer)
      try { writer.releaseLock() } catch { /* already released by abort */ }
    }
    if (timedOut) {
      throw new Error("The device isn't responding. If you just flashed it, press the RESET button on the board so it starts the new firmware, then reconnect.")
    }
    if (writeErr) throw writeErr
  }

  /** Send a frame and wait for a response with one of the expected types.
   *
   *  By default an overdue reply closes the session (see runRequest). A
   *  read-only frame can pass `retry` instead: it is resent every
   *  `retry.resendMs` until answered, and running out of time rejects without
   *  closing anything. A WiFi signer reads the cable only between its WiFi
   *  join attempts, each of which can block for several seconds, so a single
   *  short wait can land wholly inside one and look like a dead board. Only
   *  for frames whose answer cannot be mistaken for another operation's: a
   *  request that accepts ACK is refused. */
  async sendAndReceive(
    frameBytes: Uint8Array,
    expectedTypes: FrameTypeValue[],
    timeoutMs = 30_000,
    retry?: ReadRetryOptions,
  ): Promise<Frame> {
    if (!this.connected) return Promise.reject(new Error('Not connected'))
    if (retry && expectedTypes.includes(FrameType.ACK)) {
      return Promise.reject(new Error('A resent request must not accept ACK'))
    }
    return new Promise<Frame>((resolve, reject) => {
      this.requestQueue.push({
        frameBytes,
        expectedTypes: [...expectedTypes],
        timeoutMs,
        resendMs: retry?.resendMs,
        resolve,
        reject: (error) => reject(error),
      })
      void this.drainRequests()
    })
  }

  /** Run queued round trips in FIFO order, with only one response listener. */
  private async drainRequests(): Promise<void> {
    if (this.requestDraining) return
    this.requestDraining = true
    try {
      while (this.requestQueue.length > 0) {
        const request = this.requestQueue.shift()!
        if (!this.connected) {
          request.reject(new Error('Disconnected'))
          continue
        }
        this.activeRequest = request
        try {
          request.resolve(await this.runRequest(request))
        } catch (error) {
          request.reject(error instanceof Error ? error : new Error(String(error)))
        } finally {
          request.cancel = undefined
          if (this.activeRequest === request) this.activeRequest = null
        }
      }
    } finally {
      this.requestDraining = false
      // A request can be added after the while condition but before the guard
      // drops. Ensure it cannot be stranded waiting for another enqueue.
      if (this.requestQueue.length > 0) void this.drainRequests()
    }
  }

  /** Execute one request after it reaches the head of the FIFO. */
  private runRequest(request: SerialRequest): Promise<Frame> {
    if (request.resendMs !== undefined) return this.runResentRead(request)
    return new Promise<Frame>((resolve, reject) => {
      let settled = false
      let unsub = () => {}
      const finish = (result: { frame: Frame } | { error: Error }) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        unsub()
        request.cancel = undefined
        if ('frame' in result) resolve(result.frame)
        else reject(result.error)
      }

      const timeout = setTimeout(() => {
        if (settled) return

        // Frames have no request IDs and most operations answer with the same
        // ACK/NACK types. Once this response is overdue, a late ACK cannot be
        // distinguished from the next queued operation's ACK. Claim the active
        // request before the asynchronous teardown, reject all queued work, and
        // require a fresh connection before another frame can be written.
        settled = true
        unsub()
        request.cancel = undefined
        if (this.activeRequest === request) this.activeRequest = null

        const timeoutError = new Error("No response from the device. The serial session was closed so a late reply cannot be mistaken for another operation. Reconnect before trying again.")
        const queuedError = new Error('Serial session lost after a device timeout. Reconnect before trying again.')
        void this.closeSession(queuedError).then(() => reject(timeoutError))
      }, request.timeoutMs)

      unsub = this.on((event) => {
        if (event.kind === 'frame' && request.expectedTypes.includes(event.frame.type)) {
          finish({ frame: event.frame })
        } else if (event.kind === 'disconnected') {
          finish({ error: new Error('Disconnected') })
        }
      })
      request.cancel = (error) => finish({ error })

      this.write(request.frameBytes).catch((error) => {
        finish({ error: error instanceof Error ? error : new Error(String(error)) })
      })
    })
  }

  /** A read-only request that is resent until answered (see sendAndReceive).
   *  The caller is answered by the first reply; the line stays held until every
   *  other copy has been answered or RESEND_SETTLE_MS pass, so those replies
   *  are absorbed here. Running out of time rejects and leaves the session
   *  open: the replies it might still draw are of a read's own type, never an
   *  ACK. */
  private runResentRead(request: SerialRequest): Promise<Frame> {
    const askedAt = Date.now()
    return new Promise<Frame>((resolve, reject) => {
      let copies = 0
      let answer: Frame | null = null
      let done = false
      let settleTimer: ReturnType<typeof setTimeout> | undefined
      let unsub = () => {}

      const end = (result: { frame: Frame } | { error: Error }) => {
        if (done) return
        done = true
        clearTimeout(deadline)
        clearInterval(resend)
        clearTimeout(settleTimer)
        unsub()
        request.cancel = undefined
        if ('frame' in result) resolve(result.frame)
        else reject(result.error)
      }

      const send = () => {
        copies += 1
        this.write(request.frameBytes).catch((error) => {
          if (!answer) end({ error: error instanceof Error ? error : new Error(String(error)) })
        })
      }

      const deadline = setTimeout(() => {
        if (answer) return
        end({ error: new Error('No response from the device.') })
        // Older firmware ignores some reads, but answers the others.
        if (this.lastHeardAt < askedAt) this.emit({ kind: 'silent' })
      }, request.timeoutMs)
      const resend = setInterval(() => {
        if (!answer) send()
      }, request.resendMs)

      let replies = 0
      unsub = this.on((event) => {
        if (event.kind === 'disconnected') {
          if (answer) end({ frame: answer })
          else end({ error: new Error('Disconnected') })
          return
        }
        if (event.kind !== 'frame' || !request.expectedTypes.includes(event.frame.type)) return
        replies += 1
        if (!answer) {
          answer = event.frame
          clearInterval(resend)
          clearTimeout(deadline)
          request.resolve(answer) // answer the caller now; the line is held below
          settleTimer = setTimeout(() => end({ frame: answer! }), RESEND_SETTLE_MS)
        }
        if (replies >= copies) end({ frame: answer })
      })
      request.cancel = (error) => {
        if (answer) end({ frame: answer })
        else end({ error })
      }

      send()
    })
  }

  /** Cancel the active owner and reject/remove every request not yet written. */
  private cancelRequests(error: Error): void {
    this.activeRequest?.cancel?.(error)
    const queued = this.requestQueue.splice(0)
    for (const request of queued) request.reject(error)
  }

  // --- Internal read loop ---

  private async readLoop() {
    if (!this.port?.readable) return

    while (this.running && this.port?.readable) {
      try {
        this.reader = this.port.readable.getReader()
        while (this.running) {
          const { value, done } = await this.reader.read()
          if (done || !value) break
          this.processBytes(value)
        }
      } catch (e) {
        if (this.running) {
          this.emit({ kind: 'error', message: e instanceof Error ? e.message : 'Read error' })
        }
      } finally {
        this.reader?.releaseLock()
        this.reader = null
      }
    }

    if (this.running) {
      // Port closed unexpectedly.
      this.cancelRequests(new Error('Disconnected'))
      this.running = false
      this.port = null
      this.emit({ kind: 'disconnected' })
    }
  }

  private processBytes(chunk: Uint8Array) {
    this.stream.feed(chunk)
  }
}

/** Singleton transport instance shared across the app. */
export const transport = new SerialTransport()

// Release the port when the page goes away. Closing the tab or navigating off
// otherwise leaves it open and claimed by the browser process, and every later
// attempt — a new tab, the CLI, esptool — fails with "port is busy" until the
// device is physically unplugged.
releasePortsOnUnload()

/**
 * Chrome reports a port another program holds and a port the operating system
 * will not let this user open with the same "Failed to open serial port", so
 * the message names both. On Linux the second is common: the port belongs to
 * the `dialout` group, and unplugging never fixes that.
 */
export function portOpenFailedMessage(userAgent: string): string {
  const busy = 'Could not open the signer\'s port. Another program may be using it: close other Sapwood tabs, the CLI or a bridge, or unplug the signer and plug it back in.'
  if (/Linux/i.test(userAgent) && !/Android/i.test(userAgent)) {
    return busy + ' On Linux your user may also lack permission: run "sudo usermod -aG dialout $USER", then log out and back in.'
  }
  return busy
}
