// Serial transport buffer processing tests.
//
// Tests the frame extraction logic without needing a real Web Serial port.
// We test processBytes indirectly by checking what events a chunk produces.

import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => vi.unstubAllGlobals())
import { buildFrame, FrameType, MAGIC } from './frame.js'
import { SerialTransport, portOpenFailedMessage } from './serial.js'

// A fake WritableStream that enforces the real "one writer at a time" lock, so
// overlapping getWriter() calls throw exactly like the browser's does.
function makeFakePort(opts: { writeDelayMs?: number; hang?: boolean } = {}) {
  let locked = false
  const writes: Uint8Array[] = []
  let aborted = false
  let closed = false
  let rejectPending: ((e: unknown) => void) | null = null
  const writable = {
    getWriter() {
      if (locked) throw new TypeError('Cannot create writer when WritableStream is locked')
      locked = true
      return {
        write(d: Uint8Array): Promise<void> {
          if (opts.hang) return new Promise<void>((_, reject) => { rejectPending = reject })
          if (opts.writeDelayMs) {
            return new Promise<void>((r) => setTimeout(() => { writes.push(d); r() }, opts.writeDelayMs))
          }
          writes.push(d)
          return Promise.resolve()
        },
        releaseLock() {
          if (!locked) return
          locked = false
        },
        // Mirrors the real WritableStream: abort rejects the pending write.
        async abort() {
          aborted = true
          locked = false
          if (rejectPending) { rejectPending(new DOMException('aborted', 'AbortError')); rejectPending = null }
        },
      }
    },
  }
  return {
    port: {
      writable,
      // The browser's own rule: a port stays open while anyone holds a stream.
      async close() {
        if (locked) throw new TypeError('Cannot close a port with a locked stream')
        closed = true
      },
    } as unknown as SerialPort,
    writes,
    get aborted() { return aborted },
    get closed() { return closed },
  }
}

function transportWith(port: SerialPort): SerialTransport {
  const t = new SerialTransport()
  ;(t as unknown as { port: SerialPort; running: boolean }).port = port
  ;(t as unknown as { running: boolean }).running = true
  return t
}

function emitFrame(t: SerialTransport, type: typeof FrameType.ACK | typeof FrameType.NACK) {
  ;(t as unknown as { emit: (event: unknown) => void }).emit({
    kind: 'frame',
    frame: { type, payload: new Uint8Array(0) },
  })
}

// We can't instantiate SerialTransport in tests (no navigator.serial),
// so we test the buffer processing logic by extracting it into a testable
// helper. For now, test the frame building/parsing that the transport depends on.

describe('serial frame extraction from mixed data', () => {
  it('finds a frame embedded in log output', () => {
    // Simulate: ESP-IDF log line + frame + more log
    const logBefore = new TextEncoder().encode('I (1234) main: booting\n')
    const frame = buildFrame(FrameType.ACK)
    const logAfter = new TextEncoder().encode('I (1235) main: ready\n')

    const mixed = new Uint8Array(logBefore.length + frame.length + logAfter.length)
    mixed.set(logBefore, 0)
    mixed.set(frame, logBefore.length)
    mixed.set(logAfter, logBefore.length + frame.length)

    // Hunt for magic bytes in the mixed buffer.
    let magicIdx = -1
    for (let i = 0; i <= mixed.length - 2; i++) {
      if (mixed[i] === MAGIC[0] && mixed[i + 1] === MAGIC[1]) {
        magicIdx = i
        break
      }
    }

    expect(magicIdx).toBe(logBefore.length)
  })

  it('handles multiple frames in one chunk', () => {
    const frame1 = buildFrame(FrameType.ACK)
    const frame2 = buildFrame(FrameType.NACK)

    const combined = new Uint8Array(frame1.length + frame2.length)
    combined.set(frame1, 0)
    combined.set(frame2, frame1.length)

    // Find all magic positions.
    const positions: number[] = []
    for (let i = 0; i <= combined.length - 2; i++) {
      if (combined[i] === MAGIC[0] && combined[i + 1] === MAGIC[1]) {
        positions.push(i)
      }
    }

    expect(positions).toEqual([0, frame1.length])
  })

  it('does not false-trigger on partial magic byte', () => {
    // Data containing 0x48 but not followed by 0x57.
    const data = new Uint8Array([0x48, 0x00, 0x48, 0x48, 0x57])
    let magicIdx = -1
    for (let i = 0; i <= data.length - 2; i++) {
      if (data[i] === MAGIC[0] && data[i + 1] === MAGIC[1]) {
        magicIdx = i
        break
      }
    }
    // Should find magic at position 3 (0x48 at [3], 0x57 at [4]).
    expect(magicIdx).toBe(3)
  })

  it('handles empty buffer', () => {
    const data = new Uint8Array(0)
    let magicIdx = -1
    for (let i = 0; i <= data.length - 2; i++) {
      if (data[i] === MAGIC[0] && data[i + 1] === MAGIC[1]) {
        magicIdx = i
        break
      }
    }
    expect(magicIdx).toBe(-1)
  })
})

describe('log line extraction', () => {
  it('splits complete lines', () => {
    const text = 'I (100) main: line one\nI (200) main: line two\npartial'
    const lines = text.split('\n')

    // Complete lines are all but the last.
    const complete = lines.slice(0, -1).map(l => l.trim()).filter(l => l.length > 0)
    const remaining = lines[lines.length - 1]

    expect(complete).toEqual(['I (100) main: line one', 'I (200) main: line two'])
    expect(remaining).toBe('partial')
  })

  it('handles no newlines (all partial)', () => {
    const text = 'partial data without newline'
    const lines = text.split('\n')
    const complete = lines.slice(0, -1)
    expect(complete).toEqual([])
  })

  it('handles trailing newline', () => {
    const text = 'complete line\n'
    const lines = text.split('\n')
    const complete = lines.slice(0, -1).map(l => l.trim()).filter(l => l.length > 0)
    expect(complete).toEqual(['complete line'])
  })
})

describe('buffer accumulation', () => {
  it('concatenates chunks correctly', () => {
    const a = new Uint8Array([1, 2, 3])
    const b = new Uint8Array([4, 5])

    const combined = new Uint8Array(a.length + b.length)
    combined.set(a)
    combined.set(b, a.length)

    expect(Array.from(combined)).toEqual([1, 2, 3, 4, 5])
  })

  it('handles frame split across two chunks', () => {
    const frame = buildFrame(FrameType.POLICY_LIST_RESPONSE, new TextEncoder().encode('[]'))

    // Split the frame in half.
    const half = Math.floor(frame.length / 2)
    const chunk1 = frame.slice(0, half)
    const chunk2 = frame.slice(half)

    // Accumulate.
    const buffer = new Uint8Array(chunk1.length + chunk2.length)
    buffer.set(chunk1)
    buffer.set(chunk2, chunk1.length)

    // Should be identical to the original frame.
    expect(Array.from(buffer)).toEqual(Array.from(frame))
  })
})

describe('write serialisation', () => {
  it('does not throw "locked" when two writes overlap, and preserves order', async () => {
    const fake = makeFakePort({ writeDelayMs: 15 })
    const t = transportWith(fake.port)
    const a = new Uint8Array([1])
    const b = new Uint8Array([2])

    // Fire both before the first resolves — the bug case. Must not throw.
    await Promise.all([t.write(a), t.write(b)])

    expect(fake.writes.map((w) => w[0])).toEqual([1, 2])
  })

  it('a third write still works after two overlapping ones', async () => {
    const fake = makeFakePort({ writeDelayMs: 5 })
    const t = transportWith(fake.port)
    await Promise.all([t.write(new Uint8Array([1])), t.write(new Uint8Array([2]))])
    await t.write(new Uint8Array([3]))
    expect(fake.writes.map((w) => w[0])).toEqual([1, 2, 3])
  })

  it('times out a stalled write, aborts the writer, and reports a recovery hint', async () => {
    const fake = makeFakePort({ hang: true })
    const t = transportWith(fake.port)

    await expect(t.write(new Uint8Array([1]), 20)).rejects.toThrow(/isn't responding|RESET/i)
    expect(fake.aborted).toBe(true)
  })

  it('recovers: a write after a timed-out one is not wedged by the dead chain', async () => {
    const hung = makeFakePort({ hang: true })
    const t = transportWith(hung.port)
    await expect(t.write(new Uint8Array([1]), 20)).rejects.toThrow()

    // Swap in a healthy port (as a reconnect would) and write again.
    const good = makeFakePort()
    ;(t as unknown as { port: SerialPort }).port = good.port
    await t.write(new Uint8Array([9]))
    expect(good.writes.map((w) => w[0])).toEqual([9])
  })
})

describe('request/response serialisation', () => {
  it('keeps a generic ACK/NACK response bound to exactly one request', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)

    const first = t.sendAndReceive(
      new Uint8Array([1]),
      [FrameType.ACK, FrameType.NACK],
      1_000,
    )
    const second = t.sendAndReceive(
      new Uint8Array([2]),
      [FrameType.ACK, FrameType.NACK],
      1_000,
    )

    await vi.waitFor(() => expect(fake.writes.map((write) => write[0])).toEqual([1]))
    emitFrame(t, FrameType.NACK)
    await expect(first).resolves.toMatchObject({ type: FrameType.NACK })

    // The second frame is written only after the first response listener has
    // been removed; the first NACK therefore cannot resolve both callers.
    await vi.waitFor(() => expect(fake.writes.map((write) => write[0])).toEqual([1, 2]))
    emitFrame(t, FrameType.ACK)
    await expect(second).resolves.toMatchObject({ type: FrameType.ACK })
  })

  it('closes the ambiguous session and does not write queued work after a timeout', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    const first = t.sendAndReceive(new Uint8Array([1]), [FrameType.ACK], 20)
    const second = t.sendAndReceive(new Uint8Array([2]), [FrameType.ACK], 1_000)

    const firstRejection = expect(first).rejects.toThrow(/session was closed/i)
    const secondRejection = expect(second).rejects.toThrow(/session lost/i)
    await Promise.all([firstRejection, secondRejection])

    expect(fake.writes.map((write) => write[0])).toEqual([1])
    expect(fake.closed).toBe(true)
    expect(t.connected).toBe(false)

    // A late generic ACK from the timed-out operation has no active request
    // to satisfy, and the next operation was never sent on the poisoned link.
    emitFrame(t, FrameType.ACK)
    expect(fake.writes.map((write) => write[0])).toEqual([1])
  })

  it('disconnect rejects the active and queued requests without writing queued work later', async () => {
    const firstPort = makeFakePort()
    const t = transportWith(firstPort.port)
    const first = t.sendAndReceive(new Uint8Array([1]), [FrameType.ACK], 30_000)
    const queued = t.sendAndReceive(new Uint8Array([2]), [FrameType.ACK], 30_000)

    await vi.waitFor(() => expect(firstPort.writes.map((write) => write[0])).toEqual([1]))
    const firstRejected = expect(first).rejects.toThrow('Disconnected')
    const queuedRejected = expect(queued).rejects.toThrow('Disconnected')
    await t.disconnect()
    await Promise.all([firstRejected, queuedRejected])
    expect(firstPort.writes.map((write) => write[0])).toEqual([1])

    // Simulate a fresh connection. The cancelled second frame must not leak
    // into it; only a newly submitted request may write to the new port.
    const nextPort = makeFakePort()
    ;(t as unknown as { port: SerialPort; running: boolean }).port = nextPort.port
    ;(t as unknown as { running: boolean }).running = true
    const fresh = t.sendAndReceive(new Uint8Array([3]), [FrameType.ACK], 1_000)
    await vi.waitFor(() => expect(nextPort.writes.map((write) => write[0])).toEqual([3]))
    emitFrame(t, FrameType.ACK)
    await expect(fresh).resolves.toMatchObject({ type: FrameType.ACK })
  })
})

describe('resent reads (a WiFi signer between join attempts)', () => {
  const LIST = FrameType.PROVISION_LIST_RESPONSE
  const emitType = (t: SerialTransport, type: number, tag = 0) =>
    (t as unknown as { emit: (event: unknown) => void }).emit({
      kind: 'frame',
      frame: { type, payload: new Uint8Array([tag]) },
    })

  it('keeps resending through a silent spell and answers when the board wakes, session intact', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    const read = t.sendAndReceive(new Uint8Array([7]), [LIST, FrameType.NACK], 5_000, { resendMs: 20 })

    // The board is blocked in a WiFi join: nothing comes back, copies pile up.
    await vi.waitFor(() => expect(fake.writes.length).toBeGreaterThanOrEqual(3))
    emitType(t, LIST)
    await expect(read).resolves.toMatchObject({ type: LIST })
    expect(fake.closed).toBe(false)
    expect(t.connected).toBe(true)
  })

  it('absorbs the replies to its other copies before the next request runs', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    const read = t.sendAndReceive(new Uint8Array([7]), [LIST, FrameType.NACK], 5_000, { resendMs: 20 })
    await vi.waitFor(() => expect(fake.writes.length).toBeGreaterThanOrEqual(2))
    const next = t.sendAndReceive(new Uint8Array([8]), [FrameType.NACK], 1_000)

    // The board wakes and answers every buffered copy back to back. The first
    // answers the read; the rest, including a NACK, must not reach `next`.
    emitType(t, LIST)
    await expect(read).resolves.toMatchObject({ type: LIST })
    const copies = fake.writes.filter((w) => w[0] === 7).length
    for (let i = 1; i < copies; i++) emitType(t, FrameType.NACK, 0xee) // stale

    await vi.waitFor(() => expect(fake.writes.at(-1)?.[0]).toBe(8))
    emitType(t, FrameType.NACK, 0x01) // next's own answer
    const answer = await next
    expect(answer.payload[0]).toBe(0x01)
    expect(fake.writes.filter((w) => w[0] === 7).length).toBe(copies) // no copy sent after the answer
  })

  it('runs out of time without closing the session', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    const read = t.sendAndReceive(new Uint8Array([7]), [LIST], 60, { resendMs: 20 })
    await expect(read).rejects.toThrow(/no response/i)
    expect(fake.closed).toBe(false)
    expect(t.connected).toBe(true)

    const next = t.sendAndReceive(new Uint8Array([8]), [FrameType.ACK], 1_000)
    await vi.waitFor(() => expect(fake.writes.at(-1)?.[0]).toBe(8))
    emitFrame(t, FrameType.ACK)
    await expect(next).resolves.toMatchObject({ type: FrameType.ACK })
  })

  it.each([
    ['nothing', 1],
    ['something else', 0],
  ])('says the signer is silent if it ran out of time and %s came back', async (what, times) => {
    const t = transportWith(makeFakePort().port)
    const silent = vi.fn()
    t.on((event) => { if (event.kind === 'silent') silent() })
    const read = t.sendAndReceive(new Uint8Array([7]), [LIST], 60, { resendMs: 20 })
    if (what === 'something else') {
      (t as unknown as { processBytes: (bytes: Uint8Array) => void }).processBytes(buildFrame(FrameType.NACK))
    }
    await expect(read).rejects.toThrow(/no response/i)
    expect(silent).toHaveBeenCalledTimes(times)
  })

  it('refuses to resend a request that accepts ACK', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    await expect(
      t.sendAndReceive(new Uint8Array([1]), [FrameType.ACK, FrameType.NACK], 1_000, { resendMs: 20 }),
    ).rejects.toThrow(/must not accept ACK/)
    expect(fake.writes).toEqual([])
  })
})

describe('reconnect is user-gesture safe', () => {
  it('calls requestPort BEFORE closing the previous port', async () => {
    const order: string[] = []
    const oldClose = vi.fn(async () => { order.push('close-old') })
    const oldPort = { readable: {}, writable: {}, close: oldClose } as unknown as SerialPort
    const newPort = {
      readable: { getReader: () => ({ read: () => new Promise(() => {}), releaseLock() {}, async cancel() {} }) },
      writable: {},
      getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
    } as unknown as SerialPort

    const requestPort = vi.fn(async () => { order.push('requestPort'); return newPort })
    vi.stubGlobal('navigator', { serial: { requestPort, getPorts: async () => [] } })

    const t = new SerialTransport()
    ;(t as unknown as { port: SerialPort; running: boolean }).port = oldPort
    ;(t as unknown as { running: boolean }).running = true

    await t.connect()

    // The gesture-critical ordering: requestPort must run before any teardown
    // await (closing the old port), or Chrome rejects it as gesture-less.
    expect(order).toEqual(['requestPort', 'close-old'])
  })

  it('connects to a provided already-granted port without the chooser', async () => {
    const granted = {
      readable: { getReader: () => ({ read: () => new Promise(() => {}), releaseLock() {}, async cancel() {} }) },
      writable: {},
      getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
    } as unknown as SerialPort

    const requestPort = vi.fn(async () => granted)
    vi.stubGlobal('navigator', { serial: { requestPort, getPorts: async () => [] } })

    const t = new SerialTransport()
    await t.connect(115200, granted)

    // The smart-connect path: no user gesture needed, no port chooser shown.
    expect(requestPort).not.toHaveBeenCalled()
  })
})

describe('letting go of the port', () => {
  const bytes = (writes: Uint8Array[]) => writes.reduce((n, w) => n + w.length, 0)
  /** A frame big enough to be paced, so its writer holds the port between slices. */
  const picture = new Uint8Array(1024).fill(7)
  const begun = (fake: ReturnType<typeof makeFakePort>) => vi.waitFor(() => expect(fake.writes.length).toBeGreaterThan(1))

  it('lets the frame being written finish, starts no other, and closes', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    const writing = t.write(picture)
    const queued = t.write(new Uint8Array([1])).then(() => 'written', (e: Error) => e.message)
    let sentWhenTold = 0
    t.on((e) => { if (e.kind === 'disconnected') sentWhenTold = bytes(fake.writes) })
    await begun(fake)
    await t.disconnect()
    expect(fake.closed).toBe(true)
    expect(sentWhenTold).toBeLessThan(picture.length) // the screen does not wait for the rest
    await writing
    expect(bytes(fake.writes)).toBe(picture.length)
    expect(await queued).toBe('Not connected')
  })

  it('makes a new connection wait until it is closed', async () => {
    vi.stubGlobal('navigator', { serial: { getPorts: vi.fn().mockResolvedValue([]) } })
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    const events: string[] = []
    t.on((e) => { if (e.kind !== 'log') events.push(e.kind) })
    const next = {
      readable: null, getInfo: () => ({}),
      open: vi.fn(async () => { events.push(`opened, the old one ${fake.closed ? 'closed' : 'still open'}`) }),
    }
    void t.write(picture)
    await begun(fake)
    void t.disconnect()
    await t.connect(115200, next as unknown as SerialPort)
    expect(events).toEqual(['disconnected', 'opened, the old one closed', 'connected'])
  })
})

describe('write pacing for large frames', () => {
  // UART boards have a 4KB driver ring the firmware may drain slowly (e.g.
  // between relay reads in wifi mode). Large frames (avatar ~8KB, OTA 4KB)
  // must go out in 64-byte slices, mirroring heartwood-bridge's paced writes.

  it('sends a small frame in a single write', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    const data = new Uint8Array(512).fill(7)
    await t.write(data)
    expect(fake.writes.length).toBe(1)
    expect(fake.writes[0]!.length).toBe(512)
  })

  it('slices a large frame into 64-byte chunks that reassemble byte-for-byte', async () => {
    const fake = makeFakePort()
    const t = transportWith(fake.port)
    const data = new Uint8Array(700)
    for (let i = 0; i < data.length; i++) data[i] = i % 251
    await t.write(data)

    expect(fake.writes.length).toBe(Math.ceil(700 / 64))
    for (const w of fake.writes) expect(w.length).toBeLessThanOrEqual(64)
    const rejoined = new Uint8Array(700)
    let o = 0
    for (const w of fake.writes) { rejoined.set(w, o); o += w.length }
    expect(o).toBe(700)
    expect(rejoined).toEqual(data)
  })

  it('a stalled paced write still times out and aborts', async () => {
    const fake = makeFakePort({ hang: true })
    const t = transportWith(fake.port)
    await expect(t.write(new Uint8Array(4096), 30)).rejects.toThrow(/isn't responding|RESET/i)
    expect(fake.aborted).toBe(true)
  })
})

describe('portOpenFailedMessage', () => {
  it('names another program and, on Linux, the dialout permission', () => {
    const msg = portOpenFailedMessage('Mozilla/5.0 (X11; Linux x86_64) Chrome/140')
    expect(msg).toMatch(/Another program may be using it/)
    expect(msg).toMatch(/dialout/)
  })

  it('leaves out the Linux advice elsewhere, including Android', () => {
    expect(portOpenFailedMessage('Mozilla/5.0 (Windows NT 10.0) Chrome/140')).not.toMatch(/dialout/)
    expect(portOpenFailedMessage('Mozilla/5.0 (Linux; Android 14) Chrome/140')).not.toMatch(/dialout/)
  })
})
