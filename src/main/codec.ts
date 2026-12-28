// Scaling and converting pictures, with sharp. The phone app has its own in src/phone/codec.ts.

import sharp from 'sharp'
import { kind } from './images.ts'
import { shrunk } from './thumbSize.ts'

// A thumbnail of image bytes (JPEG, or PNG when it has
// see-through pixels); null when it can't be read or is already that small.
export async function makeThumb(data: Uint8Array): Promise<Uint8Array | null> {
  try {
    const { width, height, hasAlpha } = await sharp(data).metadata()
    const size = shrunk(width, height)
    if (!size) return null
    const small = sharp(data).resize(...size, { fit: 'fill' })
    if (hasAlpha) {
      const png = await small.clone().png().toBuffer()
      if (!(await sharp(png).stats()).isOpaque) return png
    }
    return await small.jpeg({ quality: 85 }).toBuffer()
  } catch {
    return null
  }
}

// A PNG or JPEG as WebP; null when it can't be read or WebP would lose more than a little detail.
export async function encodeWebp(data: Uint8Array): Promise<Uint8Array | null> {
  const { ext } = kind(data) ?? {}
  if (ext !== 'png' && ext !== 'jpg') return null
  // Only an animated PNG's first frame would be kept. The chunk that marks one comes before the image data.
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.length)
  const animation = ext === 'png' ? bytes.indexOf('acTL') : -1
  if (animation >= 0 && animation < bytes.indexOf('IDAT')) return null
  try {
    const { icc } = await sharp(data).metadata()
    // The WebP has no color profile, so colors would shift unless it's sRGB, the default. Profiles
    // name themselves in ASCII or UTF-16.
    if (icc && !icc.includes('sRGB') && !icc.includes('s\0R\0G\0B')) return null
    // Photos can be stored sideways with a note to turn them, which the WebP doesn't have either.
    // Fails when a side is over WebP's limit of 16383 pixels.
    return await sharp(data).autoOrient().webp({ quality: 90 }).toBuffer()
  } catch {
    return null
  }
}
