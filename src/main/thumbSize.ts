// Thumbnails' short side, in pixels: covers and tiles show images a few hundred pixels across.
const THUMB_SIDE = 400

// The width and height of an image's thumbnail, or null when the image is already that small.
export function shrunk(width: number, height: number): [number, number] | null {
  // The long side stops at 4x, so a very long strip doesn't make a huge thumbnail.
  const scale = Math.min(THUMB_SIDE / Math.min(width, height), (4 * THUMB_SIDE) / Math.max(width, height))
  const side = (n: number) => Math.max(Math.round(n * scale), 1)
  return scale >= 1 ? null : [side(width), side(height)]
}
