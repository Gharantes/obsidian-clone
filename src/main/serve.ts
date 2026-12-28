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
  const headers = { 'content-type': found.mime, 'accept-ranges': 'bytes' }
  if (!range) return answer(images.get(db, book, path), headers)
  const part = images.parseRange(range, found.len)
  if (!part) return answer(null, { ...headers, 'content-range': `bytes */${found.len}` }, 416)
  return answer(images.readRange(db, book, path, ...part), { ...headers, 'content-range': `bytes ${part[0]}-${part[1]}/${found.len}` }, 206)
}
