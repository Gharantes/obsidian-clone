import { rows, transaction, value, type Db } from './db.ts'
import { baseName, checkName, joinRel, parentOf } from './files.ts'

// Images are known by their path in the Assets folders: "Maps/Map.png", or just "Map.png" at the
// top level. Names are unique within a folder only, and notes embed images by path (![[Maps/Map.png]]).

// The Assets hold videos too (MP4, MOV, WebM): they live in the same table and folders as images,
// are embedded the same way, and are served in ranges so they can stream and seek.

export type Kind = { ext: string; mime: string }

// Extension and MIME type of image or video bytes, or null when they're neither. Only the first
// dozen bytes are looked at.
export function kind(data: Uint8Array): Kind | null {
  const head = Buffer.from(data.subarray(0, 12)).toString('latin1')
  if (head.startsWith('\x89PNG')) return { ext: 'png', mime: 'image/png' }
  if (head.startsWith('\xff\xd8')) return { ext: 'jpg', mime: 'image/jpeg' }
  if (head.startsWith('GIF8')) return { ext: 'gif', mime: 'image/gif' }
  if (/^RIFF[^]{4}WEBP/.test(head)) return { ext: 'webp', mime: 'image/webp' }
  // QuickTime is served as MP4, its close cousin: browsers play H.264 .mov files that way.
  if (head.slice(4) === 'ftypqt  ') return { ext: 'mov', mime: 'video/mp4' }
  if (head.slice(4, 8) === 'ftyp') return { ext: 'mp4', mime: 'video/mp4' }
  if (head.startsWith('\x1a\x45\xdf\xa3')) return { ext: 'webm', mime: 'video/webm' }
  return null
}

export const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp']
const VIDEO_EXTS = ['mp4', 'm4v', 'mov', 'webm']
// Every extension imported into the Assets, for file dialogs.
export const EXTS = [...IMAGE_EXTS, ...VIDEO_EXTS]

// A name's parts around its last dot; `ext` is '' without one.
export function splitExt(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? { stem: name, ext: '' } : { stem: name.slice(0, dot), ext: name.slice(dot + 1) }
}

export const isVideoName = (name: string) => VIDEO_EXTS.includes(splitExt(name).ext.toLowerCase())
// File names imported into the Assets: images and videos.
export const isImageName = (name: string) => EXTS.includes(splitExt(name).ext.toLowerCase())

// SQLite's limit on a value's size; bigger files can't be stored.
export const MAX_BYTES = 1_000_000_000

const AT = 'book = ?1 AND folder = ?2 AND name = ?3'

export const get = (db: Db, book: string, path: string) =>
  value<Uint8Array>(db, `SELECT data FROM images WHERE ${AT}`, book, parentOf(path), baseName(path)) ?? null

// Whether a folder has an image at `path`, without reading its bytes (videos can be big).
export const exists = (db: Db, book: string, path: string) => value(db, `SELECT 1 FROM images WHERE ${AT}`, book, parentOf(path), baseName(path)) !== undefined

// The size and type of an image or video, for reading it in parts with readRange.
export function info(db: Db, book: string, path: string): { len: number; mime: string } | null {
  const row = db.prepare(`SELECT length(data) AS len, substr(data, 1, 16) AS head FROM images WHERE ${AT}`).get(book, parentOf(path), baseName(path)) as { len: number; head: Uint8Array } | undefined
  return row ? { len: row.len, mime: kind(row.head)?.mime ?? 'application/octet-stream' } : null
}

// Bytes start..=end of an image or video, or null when it's gone.
// shortcut: SQLite reads the whole value to cut a part (100 ms for 300 MB), use blob I/O once node:sqlite has it.
export const readRange = (db: Db, book: string, path: string, start: number, end: number) =>
  value<Uint8Array>(db, `SELECT substr(data, ?4, ?5) FROM images WHERE ${AT}`, book, parentOf(path), baseName(path), start + 1, end - start + 1) ?? null

// The most bytes sent for a range that's open-ended ("bytes=1000-"); players ask for more as they go.
export const RANGE_CHUNK = 4 * 1024 * 1024

// The first and last byte asked for by an HTTP Range header ("bytes=0-99", "bytes=100-",
// "bytes=-500") of a value `len` bytes long; null when it can't be served (or asks for several
// ranges, which players don't).
export function parseRange(header: string, len: number): [number, number] | null {
  const m = /^bytes=\s*(\d*)\s*-\s*(\d*)$/.exec(header.trim())
  if (!m || len === 0 || (!m[1] && !m[2])) return null
  const start = m[1] ? Number(m[1]) : Math.max(len - Number(m[2]), 0)
  const end = !m[1] ? len - 1 : Math.min(m[2] ? Number(m[2]) : start + RANGE_CHUNK - 1, len - 1)
  return start <= end && start < len ? [start, end] : null
}

// Adds an image to a folder ("" = top level; made if missing) unless the folder has one with that name.
export function add(db: Db, book: string, folder: string, name: string, data: Uint8Array) {
  addFolder(db, book, folder)
  db.prepare('INSERT OR IGNORE INTO images (book, name, folder, data) VALUES (?1, ?2, ?3, ?4)').run(book, name, folder, data)
}

// `name`, or "Map 1.png", "Map 2.png"... when the folder already has an image with it.
function freeName(db: Db, book: string, folder: string, name: string): string {
  const { stem, ext } = splitExt(name)
  let candidate = name
  for (let i = 1; exists(db, book, joinRel(folder, candidate)); i++) candidate = `${stem} ${i}${ext && `.${ext}`}`
  return candidate
}

function checkFolder(db: Db, book: string, folder: string) {
  if (folder && value(db, 'SELECT 1 FROM image_folders WHERE book = ?1 AND path = ?2', book, folder) === undefined) throw new Error(`"${folder}" no longer exists`)
}

// Adds an image or video file's bytes to a folder under a name free there; returns its path.
export function importImage(db: Db, book: string, folder: string, fileName: string, data: Uint8Array): string {
  const found = kind(data)
  if (!found) throw new Error(`"${fileName}" is not a PNG, JPEG, GIF or WebP image, or an MP4, MOV or WebM video`)
  if (data.length > MAX_BYTES) throw new Error(`"${fileName}" is bigger than 1 GB`)
  // A name whose extension doesn't match the bytes (a video named .png) gets the right one.
  const video = found.mime.startsWith('video/')
  const named = isImageName(fileName) && isVideoName(fileName) === video ? fileName : `${fileName}.${found.ext}`
  checkFolder(db, book, folder)
  const name = freeName(db, book, folder, named)
  add(db, book, folder, name, data)
  return joinRel(folder, name)
}

export type File = { name: string; data: Uint8Array }

// Adds downloaded images to `folder`/`sub` (made if missing) under their own names, skipping ones
// already there, so importing the same pixiv artwork again doesn't duplicate it, even if it was saved
// before pictures became WebP; returns the images' paths, both new and already present.
export function importInto(db: Db, book: string, folder: string, sub: string, files: File[]): string[] {
  checkFolder(db, book, folder)
  const dest = joinRel(folder, sub)
  addFolder(db, book, dest)
  return files.map(({ name, data }) => {
    const names = [name, ...IMAGE_EXTS.map((ext) => `${splitExt(name).stem}.${ext}`)]
    return names.map((n) => joinRel(dest, n)).find((path) => exists(db, book, path)) ?? importImage(db, book, dest, name, data)
  })
}

// Image folders only organize images (no notes or sections); every folder's parent has a row too.
export function addFolder(db: Db, book: string, path: string) {
  for (let dir = path; dir; dir = parentOf(dir)) db.prepare('INSERT OR IGNORE INTO image_folders (book, path) VALUES (?1, ?2)').run(book, dir)
}

// SQL matching a folder `?2` and everything under it, in column `col`.
const under = (col: string) => `(${col} = ?2 OR substr(${col}, 1, length(?2) + 1) = ?2 || '/')`

type Row = { name: string; folder: string }

// Folder paths ("A/B"), sorted, and the [name, folder] of every image, sorted by name.
export function list(db: Db, book: string): { folders: string[]; images: [string, string][] } {
  const folders = rows<{ path: string }>(db, 'SELECT path FROM image_folders WHERE book = ?1 ORDER BY path COLLATE NOCASE', book)
  const images = rows<Row>(db, 'SELECT name, folder FROM images WHERE book = ?1 ORDER BY name COLLATE NOCASE, folder', book)
  return { folders: folders.map((f) => f.path), images: images.map((i) => [i.name, i.folder]) }
}

// Every book's images and videos as [name, folder] pairs by book id, each book's in folder order.
export function listAll(db: Db): Record<string, [string, string][]> {
  const all: Record<string, [string, string][]> = {}
  for (const i of rows<Row & { book: string }>(db, 'SELECT book, name, folder FROM images ORDER BY folder COLLATE NOCASE, name COLLATE NOCASE')) (all[i.book] ??= []).push([i.name, i.folder])
  return all
}

// Points the book's notes (their embeds, ![[path]] or ![[path|alt]]) and cover at images' new
// paths (old path -> new path), after they moved or were renamed.
function repoint(db: Db, book: string, moves: Map<string, string>) {
  if (!moves.size) return
  for (const { path, text } of rows<{ path: string; text: string }>(db, "SELECT path, text FROM entries WHERE book = ?1 AND instr(text, '![[') > 0", book)) {
    const moved = text.replace(/!\[\[([^]*?)(?=\]\])/g, (embed, body: string) => {
      const target = body.split('|', 1)[0]
      const to = moves.get(target)
      return to === undefined ? embed : `![[${to}${body.slice(target.length)}`
    })
    if (moved !== text) db.prepare('UPDATE entries SET text = ?3 WHERE book = ?1 AND path = ?2').run(book, path, moved)
  }
  const cover = moves.get(value<string | null>(db, 'SELECT cover FROM books WHERE id = ?1', book) ?? '')
  if (cover !== undefined) db.prepare('UPDATE books SET cover = ?2 WHERE id = ?1').run(book, cover)
}

// Points embeds and the cover that name an image without its folder (in books made before images
// were known by path, or imported from Obsidian) at the image's path. When several folders have an
// image with that name, the first folder in alphabetical order wins.
export function resolveNames(db: Db, book: string) {
  const images = rows<Row>(db, 'SELECT name, folder FROM images WHERE book = ?1 ORDER BY folder DESC', book)
  const paths = new Set(images.map((i) => joinRel(i.folder, i.name)))
  const byName = new Map(images.map((i) => [i.name, joinRel(i.folder, i.name)]))
  repoint(db, book, new Map([...byName].filter(([name]) => !paths.has(name))))
}

// Deletes an image, and the book cover if it was that image.
export function remove(db: Db, book: string, path: string) {
  db.prepare(`DELETE FROM images WHERE ${AT}`).run(book, parentOf(path), baseName(path))
  db.prepare('UPDATE books SET cover = NULL WHERE id = ?1 AND cover = ?2').run(book, path)
}

// Gives an image another folder and name, and points notes and the cover at it.
function relocate(db: Db, book: string, path: string, folder: string, name: string): string {
  const to = joinRel(folder, name)
  transaction(db, () => {
    const { changes } = db.prepare(`UPDATE images SET folder = ?4, name = ?5 WHERE ${AT}`).run(book, parentOf(path), baseName(path), folder, name)
    if (!changes) throw new Error(`"${path}" no longer exists`)
    repoint(db, book, new Map([[path, to]]))
  })
  return to
}

// Moves an image into an existing folder ("" = top level), renamed "Map 1.png"... when the folder
// has an image with its name; returns its new path.
export function moveTo(db: Db, book: string, path: string, folder: string): string {
  checkFolder(db, book, folder)
  return parentOf(path) === folder ? path : relocate(db, book, path, folder, freeName(db, book, folder, baseName(path)))
}

// Renames an image within its folder, keeping its extension when the new name has none; returns
// its new path.
export function rename(db: Db, book: string, path: string, newName: string): string {
  newName = newName.trim()
  checkName(newName)
  const { ext } = splitExt(baseName(path))
  if (!isImageName(newName) && ext) newName += `.${ext}`
  if (newName === baseName(path)) return path
  if (exists(db, book, joinRel(parentOf(path), newName))) throw new Error(`"${newName}" already exists in this folder`)
  return relocate(db, book, path, parentOf(path), newName)
}

// Makes folder `name` in `parent`; returns its path.
export const createFolder = (db: Db, book: string, parent: string, name: string) => moveFolder(db, book, null, parent, name)

// Moves and/or renames folder `path` (with everything in it) to `parent`/`name`, pointing notes
// and the cover at its images' new paths, or with `path` null makes a new folder there. Returns
// the folder's new path.
export function moveFolder(db: Db, book: string, path: string | null, parent: string, name: string): string {
  name = name.trim()
  checkName(name)
  const to = joinRel(parent, name)
  if (path === to) return to
  if (path !== null && (parent === path || parent.startsWith(`${path}/`))) throw new Error("A folder can't go inside itself")
  checkFolder(db, book, parent)
  // Case-insensitive, since exported folders land on disk (renaming "maps" to "Maps" is fine).
  const taken = value(db, 'SELECT 1 FROM image_folders WHERE book = ?1 AND path = ?2 COLLATE NOCASE AND path != ?3', book, to, path ?? '')
  if (taken !== undefined) throw new Error(`"${name}" already exists`)
  if (path === null) {
    addFolder(db, book, to)
    return to
  }
  transaction(db, () => {
    const images = rows<Row>(db, `SELECT folder, name FROM images WHERE book = ?1 AND ${under('folder')}`, book, path)
    const moves = new Map(images.map((i) => [joinRel(i.folder, i.name), joinRel(to + i.folder.slice(path.length), i.name)]))
    for (const [table, col] of [['image_folders', 'path'], ['images', 'folder']])
      db.prepare(`UPDATE ${table} SET ${col} = ?3 || substr(${col}, length(?2) + 1) WHERE book = ?1 AND ${under(col)}`).run(book, path, to)
    repoint(db, book, moves)
  })
  return to
}

// Deletes a folder, its subfolders and their images; returns the deleted images' paths.
export function removeFolder(db: Db, book: string, path: string): string[] {
  return transaction(db, () => {
    const paths = rows<Row>(db, `SELECT folder, name FROM images WHERE book = ?1 AND ${under('folder')} ORDER BY folder, name`, book, path).map((i) => joinRel(i.folder, i.name))
    for (const p of paths) remove(db, book, p)
    db.prepare(`DELETE FROM image_folders WHERE book = ?1 AND ${under('path')}`).run(book, path)
    return paths
  })
}
