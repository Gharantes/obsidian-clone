import type { Db } from './db.ts'
import * as images from './images.ts'
import { thumb } from './pictures.ts'

export type Served = { status: number; headers: Record<string, string>; body: Uint8Array | null }

// The answer to an image or video request (see api.images in the renderer) for `at`, <book id>/<path>:
// the thumbnail with `small`, else the whole file, or the part a Range header asks for (videos
// stream that way).
export async function serveImage(db: Db, at: string, small: boolean, range: string | null): Promise<Served> {
  const slash = at.indexOf('/')
  const [book, path] = [at.slice(0, slash), at.slice(slash + 1)]
  const answer = (body: Uint8Array | null, headers: Record<string, string>, status = 200): Served => ({ status, headers, body })
  const tile = small ? await thumb(db, book, path) : null
  if (tile) return answer(tile, { 'content-type': images.kind(tile)?.mime ?? 'application/octet-stream' })
  const found = images.info(db, book, path)
  if (!found) return answer(null, {}, 404)
  if (!range) return answer(images.get(db, book, path), { 'content-type': found.mime, 'accept-ranges': 'bytes' })
  const { part, ...head } = askedPart(found, range)
  return { ...head, body: part && images.readRange(db, book, path, ...part) }
}

// The part of an image or video that a Range header asks for (its first and last byte, or null when
// it can't be served), and the rest of the answer.
export function askedPart({ len, mime }: { len: number; mime: string }, range: string): Omit<Served, 'body'> & { part: [number, number] | null } {
  const part = images.parseRange(range, len)
  const headers = { 'content-type': mime, 'accept-ranges': 'bytes', 'content-range': `bytes ${part ? part.join('-') : '*'}/${len}` }
  return { status: part ? 206 : 416, headers, part }
}
