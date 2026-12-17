import { decode, encode, toSvg, type ImageLike } from '@forgesworn/qr'

/**
 * Pairing and invite QR codes as inline SVG. Error correction M and a
 * two-module quiet zone, with no background so the white card around the
 * code shows through.
 */
export function qrSvg(text: string): string {
  return toSvg(encode(text, { ecc: 'M' }), { margin: 2, dark: '#000', light: null })
}

/** The longest side, in pixels, a camera frame is drawn at before it is read. */
export const SCAN_MAX_SIDE = 800

/**
 * The size to draw a camera frame at for reading: its own size, shrunk so the
 * longer side is at most `max`. A code held up to a webcam stays many pixels a
 * module at this size, and a frame with no code in it is quick to give up on.
 */
export function scanSize(width: number, height: number, max = SCAN_MAX_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** The text of the QR code in a picture (RGBA, as a canvas gives it), or undefined if none can be read. */
export function readQr(image: ImageLike): string | undefined {
  return decode(image)?.text
}
