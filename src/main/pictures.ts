import sharp from 'sharp'
import { value, type Db } from './db.ts'
import { baseName, parentOf } from './files.ts'
import { get, isImageName, isVideoName, kind, splitExt, type File } from './images.ts'

// Thumbnails' short side, in pixels: covers and tiles show images a few hundred pixels across.
const THUMB_SIDE = 400
// Images smaller than this are their own thumbnail, which also keeps small GIFs moving.
export const THUMB_MIN_BYTES = 256 * 1024

// A copy of image bytes scaled down to THUMB_SIDE on the short side (JPEG, or PNG when it has
// see-through pixels); null when it can't be read or is already that small.
export async function makeThumb(data: Uint8Array): Promise<Uint8Array | null> {
  try {
    const { width, height, hasAlpha } = await sharp(data).metadata()
    // The long side stops at 4x, so a very long strip doesn't make a huge thumbnail.
    const scale = Math.min(THUMB_SIDE / Math.min(width, height), (4 * THUMB_SIDE) / Math.max(width, height))
    if (scale >= 1) return null
    const side = (n: number) => Math.max(Math.round(n * scale), 1)
    const small = sharp(data).resize(side(width), side(height), { fit: 'fill' })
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

// The file to save for a new one: a PNG or JPEG becomes a WebP, unless that would be no smaller.
// Anything else stays as it is.
export async function toWebp(file: File): Promise<File> {
  const webp = await encodeWebp(file.data)
  if (!webp || webp.length >= file.data.length) return file
  return { name: `${isImageName(file.name) ? splitExt(file.name).stem : file.name}.webp`, data: webp }
}

// The bytes to show for an image in a small tile (library covers, the Assets page): a scaled-down
// copy, made and saved in `thumbs` the first time it's asked for. The row follows the image when
// it's moved or renamed and goes when it's deleted (see openDb).
export async function thumb(db: Db, book: string, path: string): Promise<Uint8Array | null> {
  const at = [book, parentOf(path), baseName(path)] as const
  const saved = value<Uint8Array | null>(db, 'SELECT data FROM thumbs WHERE book = ?1 AND folder = ?2 AND name = ?3', ...at)
  if (saved) return saved
  // Videos have no thumbnail: tiles show their first frame (see the renderer's assets.ts).
  if (isVideoName(path)) return null
  const data = get(db, book, path)
  // A saved null: too small, or unreadable, so it's shown as it is.
  if (!data || saved === null || data.length < THUMB_MIN_BYTES) return data
  const small = await makeThumb(data)
  try {
    db.prepare('INSERT OR REPLACE INTO thumbs (book, folder, name, data) VALUES (?1, ?2, ?3, ?4)').run(...at, small)
  } catch {
    // The image went in the meantime.
  }
  return small ?? data
}
