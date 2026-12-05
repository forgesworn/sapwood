// The app uses hash routes, so these resolve beside index.html on either a
// root install or a subpath such as the GitHub Pages mirror.
export const FIRMWARE_ASSETS = './firmware'

const MANIFEST_URL = `${FIRMWARE_ASSETS}/version.json`

// Written by the firmware sync script. The app digest and release signature
// authenticate the bundled image before flashing.
export interface FirmwareManifest {
  version?: string
  builtAt?: string
  boards?: Record<string, { version?: string; app?: string; sha256?: string; bytes?: number; ota?: boolean; signature?: string }>
}

export async function fetchFirmwareManifest(): Promise<FirmwareManifest> {
  const res = await fetch(MANIFEST_URL, { cache: 'no-store' })
  if (!res.ok) throw new Error(`fetch ${MANIFEST_URL} failed: ${res.status}`)
  return res.json()
}
