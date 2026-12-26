// Lightweight "is newer firmware bundled?" check for surfacing an update
// prompt outside the Firmware section. The full update UI (OtaUpdate.svelte)
// stays the authority on how to install; this only answers whether to nudge.
import { isUpgrade } from './version'
import { fetchFirmwareManifest, type FirmwareManifest } from './firmware-assets'
import type { BridgeSigner } from './http.js'

/** Which board a signer says it is, and the version it says it runs, each null if
 *  it has not said. `usb` is its last answer over the cable. */
export function signerFirmware(
  d: { mode: string; relayStatus: Partial<BridgeSigner> | null; bridgeSigner: BridgeSigner | null },
  usb: Partial<BridgeSigner> | null | undefined,
): { board: string | null; version: string | null } {
  const said = d.mode === 'relay' ? d.relayStatus : d.mode === 'http' ? d.bridgeSigner : d.mode === 'serial' ? usb : null
  return { board: said?.board || null, version: said?.version || null }
}

export interface UpdateCheck {
  latest: string
  running: string | null
  /** True only when the running version is known and strictly older. */
  upgrade: boolean
  /** The bundle's release, when it has no build for this board. */
  releaseWithoutBoard: string | null
  /** See `updatesThroughFirmware`. */
  throughFirmware: boolean
}

/** The board's entry in the bundle. Null for a signer that did not name its
 *  board: another board's firmware could stop it starting, so never guess one. */
export function firmwareBoardKey(manifest: FirmwareManifest, reportedBoard: string | null): string | null {
  const board = reportedBoard === 'esp32c6' ? 'c6' : reportedBoard
  return Object.keys(manifest.boards ?? {}).find((key) => key === board) ?? null
}

export function bundledFirmwareVersion(manifest: FirmwareManifest, board: string | null): string | null {
  const key = firmwareBoardKey(manifest, board)
  if (!key && manifest.boards) return null
  const version = (key ? manifest.boards?.[key]?.version : undefined) ?? manifest.version
  return typeof version === 'string' && version ? version : null
}

/**
 * The bundle's release, when it has no build for this board. A release can leave
 * a board out, and the sync script then keeps the last build that board got.
 */
export function releaseWithoutBoard(manifest: FirmwareManifest, board: string | null): string | null {
  if (!manifest.version) return null
  return isUpgrade(bundledFirmwareVersion(manifest, board), manifest.version) ? manifest.version : null
}

/**
 * Whether this board installs an update through the firmware it is running,
 * which refuses one while the signer is locked. The bundle marks the others
 * `ota: false`: they have one firmware slot, and are rewritten from outside it.
 */
export function updatesThroughFirmware(manifest: FirmwareManifest, board: string | null): boolean {
  const key = firmwareBoardKey(manifest, board)
  return !!key && manifest.boards?.[key]?.ota !== false
}

export async function checkForUpdate(running: string | null, board: string | null = null): Promise<UpdateCheck | null> {
  try {
    const manifest = await fetchFirmwareManifest()
    const latest = bundledFirmwareVersion(manifest, board)
    if (!latest) return null
    return {
      latest,
      running,
      upgrade: !!running && isUpgrade(running, latest),
      releaseWithoutBoard: releaseWithoutBoard(manifest, board),
      throughFirmware: updatesThroughFirmware(manifest, board),
    }
  } catch {
    return null
  }
}

/** Whether the newest release leaves this board out, for a message that would
 *  otherwise tell its owner to update. */
export async function updatesPaused(board: string | null | undefined): Promise<boolean> {
  return !!(await checkForUpdate(null, board ?? null))?.releaseWithoutBoard
}
