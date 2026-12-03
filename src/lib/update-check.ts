// Lightweight "is newer firmware bundled?" check for surfacing an update
// prompt outside the Firmware section. The full update UI (OtaUpdate.svelte)
// stays the authority on how to install; this only answers whether to nudge.
import { isUpgrade } from './version'
import type { FirmwareManifest } from './flasher'

export interface UpdateCheck {
  latest: string
  running: string | null
  /** True only when the running version is known and strictly older. */
  upgrade: boolean
}

export function firmwareBoardKey(manifest: FirmwareManifest, reportedBoard: string | null): string | null {
  const board = reportedBoard === 'esp32c6' ? 'c6' : reportedBoard
  const boards = Object.entries(manifest.boards ?? {})
  if (board) return boards.some(([key]) => key === board) ? board : null
  // Older firmware does not report a board. Preserve its OTA-first fallback.
  return (boards.find(([, asset]) => asset.ota !== false) ?? boards[0])?.[0] ?? null
}

export function bundledFirmwareVersion(manifest: FirmwareManifest, board: string | null): string | null {
  const key = firmwareBoardKey(manifest, board)
  if (!key && manifest.boards) return null
  const version = (key ? manifest.boards?.[key]?.version : undefined) ?? manifest.version
  return typeof version === 'string' && version ? version : null
}

export async function checkForUpdate(running: string | null, board: string | null = null): Promise<UpdateCheck | null> {
  try {
    const res = await fetch('/firmware/version.json', { cache: 'no-store' })
    if (!res.ok) return null
    const manifest: FirmwareManifest = await res.json()
    const latest = bundledFirmwareVersion(manifest, board)
    if (!latest) return null
    return { latest, running, upgrade: !!running && isUpgrade(running, latest) }
  } catch {
    return null
  }
}
