import { encodeWebp, makeThumb } from './codec.ts'
import { value, type Db } from './db.ts'
import { baseName, parentOf } from './files.ts'
import { get, isImageName, isVideoName, splitExt, type File } from './images.ts'

// Images smaller than this are their own thumbnail, which also keeps small GIFs moving.
export const THUMB_MIN_BYTES = 256 * 1024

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
