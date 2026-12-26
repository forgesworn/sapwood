import { describe, it, expect, vi } from 'vitest'
import { streamOta, OtaStatus, OtaError, OtaRefused, OTA_CHUNK_SIZE, type OtaTransport } from './ota.js'
import { FrameType } from './frame.js'

// A scripted transport: returns the given OTA_STATUS byte per call, in order,
// and records every frame it was asked to send so we can inspect the protocol.
function scripted(statuses: number[]) {
  const calls: Uint8Array[] = []
  let i = 0
  const transport: OtaTransport = {
    async sendAndReceive(frame) {
      calls.push(frame)
      const status = statuses[i++]
      return { type: FrameType.OTA_STATUS, payload: new Uint8Array([status ?? 0xff]) }
    },
  }
  return { transport, calls }
}

// Frame layout: [0x48 0x57][type][len_be16][payload...][crc32]. Payload starts at 5.
const frameType = (f: Uint8Array) => f[2]
const payloadOf = (f: Uint8Array) => f.subarray(5, f.length - 4)
const be32 = (b: Uint8Array, at = 0) => (b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!

function bytes(n: number): Uint8Array {
  const d = new Uint8Array(n)
  for (let i = 0; i < n; i++) d[i] = i & 0xff
  return d
}

describe('streamOta', () => {
  it('begins, streams every chunk in order, and verifies', async () => {
    const data = bytes(10_000) // → 3 chunks: 4096, 4096, 1808
    const nChunks = Math.ceil(data.length / OTA_CHUNK_SIZE)
    const { transport, calls } = scripted([
      OtaStatus.READY,
      ...Array(nChunks).fill(OtaStatus.CHUNK_OK),
      OtaStatus.VERIFIED,
    ])

    const phases: string[] = []
    const progress: number[] = []
    await streamOta(transport, data, {
      onPhase: (p) => phases.push(p),
      onProgress: (pct) => progress.push(pct),
    })

    // BEGIN → nChunks × CHUNK → FINISH.
    expect(calls).toHaveLength(2 + nChunks)
    expect(frameType(calls[0]!)).toBe(FrameType.OTA_BEGIN)
    expect(frameType(calls.at(-1)!)).toBe(FrameType.OTA_FINISH)

    // BEGIN payload carries the byte length + a 32-byte hash.
    const begin = payloadOf(calls[0]!)
    expect(be32(begin)).toBe(data.length)
    expect(begin.length).toBe(4 + 32)

    // Chunks cover the whole image at rising offsets.
    const chunkFrames = calls.slice(1, 1 + nChunks)
    let expectedOffset = 0
    for (const cf of chunkFrames) {
      expect(frameType(cf)).toBe(FrameType.OTA_CHUNK)
      expect(be32(payloadOf(cf))).toBe(expectedOffset)
      expectedOffset += OTA_CHUNK_SIZE
    }

    expect(phases).toEqual(['waiting', 'uploading', 'verifying'])
    expect(progress.at(-1)).toBe(100)
  })

  it('throws a friendly error when the device rejects the begin (too big)', async () => {
    const { transport } = scripted([OtaStatus.ERR_SIZE])
    await expect(streamOta(transport, bytes(4096))).rejects.toMatchObject({
      name: 'OtaError',
      status: OtaStatus.ERR_SIZE,
    })
    await expect(streamOta(scripted([OtaStatus.ERR_SIZE]).transport, bytes(4096)))
      .rejects.toThrow(/too big/i)
  })

  it('treats a non-READY begin as "did you approve on the device?"', async () => {
    const { transport } = scripted([0xff]) // unknown / not ready
    await expect(streamOta(transport, bytes(100))).rejects.toThrow(/hold its button to approve/i)
  })

  it('stops and reports when a chunk is rejected', async () => {
    const { transport, calls } = scripted([OtaStatus.READY, OtaStatus.ERR_WRITE])
    await expect(streamOta(transport, bytes(10_000))).rejects.toBeInstanceOf(OtaError)
    // It must not have sent FINISH after a failed chunk.
    expect(calls.some((f) => frameType(f) === FrameType.OTA_FINISH)).toBe(false)
  })

  it('surfaces a checksum failure at verification as a kept-current-firmware message', async () => {
    const data = bytes(4096)
    const { transport } = scripted([OtaStatus.READY, OtaStatus.CHUNK_OK, OtaStatus.ERR_HASH])
    await expect(streamOta(transport, data)).rejects.toThrow(/checksum|kept its current/i)
  })

  it('reports verifying before it fails', async () => {
    const onPhase = vi.fn()
    const { transport } = scripted([OtaStatus.READY, OtaStatus.CHUNK_OK, OtaStatus.ERR_HASH])
    await expect(streamOta(transport, bytes(4096), { onPhase })).rejects.toThrow()
    expect(onPhase).toHaveBeenCalledWith('verifying')
  })

  it('appends the 64-byte release signature to OTA_BEGIN', async () => {
    const data = bytes(4096)
    const signature = new Uint8Array(64).fill(0xab)
    const { transport, calls } = scripted([OtaStatus.READY, OtaStatus.CHUNK_OK, OtaStatus.VERIFIED])

    await streamOta(transport, data, {}, signature)

    const begin = payloadOf(calls[0]!)
    expect(begin.length).toBe(4 + 32 + 64)
    expect(Array.from(begin.subarray(36))).toEqual(Array.from(signature))
  })

  it('falls back to the legacy unsigned BEGIN when old firmware rejects the signed form', async () => {
    const data = bytes(4096)
    const signature = new Uint8Array(64).fill(0xab)
    // Old firmware: signed BEGIN → ERR_SIZE (bad payload length); legacy BEGIN → READY.
    const { transport, calls } = scripted([
      OtaStatus.ERR_SIZE,
      OtaStatus.READY,
      OtaStatus.CHUNK_OK,
      OtaStatus.VERIFIED,
    ])

    await streamOta(transport, data, {}, signature)

    expect(frameType(calls[0]!)).toBe(FrameType.OTA_BEGIN)
    expect(payloadOf(calls[0]!).length).toBe(100)
    expect(frameType(calls[1]!)).toBe(FrameType.OTA_BEGIN)
    expect(payloadOf(calls[1]!).length).toBe(36)
    expect(frameType(calls.at(-1)!)).toBe(FrameType.OTA_FINISH)
  })

  it('does not retry unsigned when no signature was provided', async () => {
    const { transport, calls } = scripted([OtaStatus.ERR_SIZE])
    await expect(streamOta(transport, bytes(4096))).rejects.toThrow(/too big/i)
    expect(calls).toHaveLength(1)
  })

  it('falls back to the legacy unsigned BEGIN when old firmware drops the signed form silently', async () => {
    // v0.9.7 never replies to the 100-byte signed BEGIN, so the only signal
    // is the round trip timing out (observed live on a Heltec V4).
    const data = bytes(4096)
    const signature = new Uint8Array(64).fill(0xab)
    const inner = scripted([OtaStatus.READY, OtaStatus.CHUNK_OK, OtaStatus.VERIFIED])
    const calls: Uint8Array[] = []
    const transport: OtaTransport = {
      async sendAndReceive(frame, expected, timeoutMs) {
        calls.push(frame)
        if (calls.length === 1) {
          throw new Error('No response from the device. Check it is running Heartwood firmware and not held by another program.')
        }
        return inner.transport.sendAndReceive(frame, expected, timeoutMs)
      },
    }

    await streamOta(transport, data, {}, signature)

    expect(payloadOf(calls[0]!).length).toBe(100)
    expect(frameType(calls[1]!)).toBe(FrameType.OTA_BEGIN)
    expect(payloadOf(calls[1]!).length).toBe(36)
    expect(frameType(calls.at(-1)!)).toBe(FrameType.OTA_FINISH)
  })

  // A locked signer, or one with no identity yet, answers BEGIN with a NACK and
  // never asks for its button. Only the empty one gives a reason.
  it.each([
    ['locked', '', /refused the update without asking for its button, as a locked signer does\. Unlock it, then try again\./],
    ['empty', 'no identity: provision first', /refused the update: no identity: provision first\./],
  ])('gives up at once on the refusal of a signer that is %s', async (_how, reason, message) => {
    for (const signature of [undefined, new Uint8Array(64)]) {
      const asked: number[][] = []
      const transport: OtaTransport = {
        async sendAndReceive(_frame, expectedTypes) {
          asked.push(expectedTypes)
          return { type: FrameType.NACK, payload: new TextEncoder().encode(reason) }
        },
      }
      const failed = await streamOta(transport, bytes(4096), {}, signature).catch((e: unknown) => e)
      expect(failed).toBeInstanceOf(OtaRefused)
      expect(failed).toBeInstanceOf(OtaError)
      expect((failed as Error).message).toMatch(message)
      // One BEGIN, and it was listening for the refusal.
      expect(asked).toEqual([[FrameType.OTA_STATUS, FrameType.NACK]])
    }
  })

  it('does not fall back to unsigned on a disconnect', async () => {
    const signature = new Uint8Array(64).fill(0xab)
    const calls: Uint8Array[] = []
    const transport: OtaTransport = {
      async sendAndReceive(frame) {
        calls.push(frame)
        throw new Error('Device disconnected')
      },
    }
    await expect(streamOta(transport, bytes(4096), {}, signature)).rejects.toThrow('Device disconnected')
    expect(calls).toHaveLength(1) // the retry would go to a dead port
  })

  it('explains a signature rejection in plain language', async () => {
    const signature = new Uint8Array(64).fill(0xab)
    const { transport } = scripted([OtaStatus.ERR_SIG])
    await expect(streamOta(transport, bytes(4096), {}, signature))
      .rejects.toThrow(/genuine release/i)
  })

  it('surfaces a signature failure at verification as kept-current-firmware', async () => {
    const signature = new Uint8Array(64).fill(0xab)
    const { transport } = scripted([OtaStatus.READY, OtaStatus.CHUNK_OK, OtaStatus.ERR_SIG])
    await expect(streamOta(transport, bytes(4096), {}, signature))
      .rejects.toThrow(/kept its current firmware/i)
  })

  it('rejects a malformed signature before touching the device', async () => {
    const { transport, calls } = scripted([OtaStatus.READY])
    await expect(streamOta(transport, bytes(4096), {}, new Uint8Array(32)))
      .rejects.toThrow(/malformed/i)
    expect(calls).toHaveLength(0)
  })
})
