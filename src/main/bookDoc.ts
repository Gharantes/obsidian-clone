// A book as one document, for syncing: everything in it, with images and videos as the hashes of
// their parts, whose bytes travel apart from it.

import { createHash } from 'node:crypto'
import * as books from './books.ts'
import { parseJson } from './chats.ts'
import { rows, transaction, value, type Db } from './db.ts'
import { badName, check, joinRel } from './files.ts'
import * as images from './images.ts'

// The size images and videos are split at; the service takes at most 100 MB per request. Changing
// it changes every image's hashes. Functions take it as `part` so tests can use a small one.
export const PART = 32 * 1024 * 1024

export type ImageRef = {
  folder: string
  name: string
  size: number
  // The SHA-256 of each part, in order.
  parts: string[]
}

export type ChatDoc = {
  id: string
  // The note open when it started.
  note: string | null
  title: string
  ts: number
  // The JSON as stored, so that it comes back exactly the same.
  turns: string
}

// The book's hash is that of its JSON, and devices with the older app (in Rust) work it out too: the
// order of the fields, here and where they're filled in, must stay.
export type Content = {
  title: string
  color: string
  cover: string | null
  summary: string
  tags: books.Tag[]
  // Path and text (null for a folder), by path.
  entries: [path: string, text: string | null][]
  // Image folders, by path.
  folders: string[]
  // By folder, then name.
  images: ImageRef[]
  // By id.
  chats: ChatDoc[]
}

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
export const hash = (c: Content) => sha256(JSON.stringify(c))

// Works out the parts of the book's images that don't have them yet.
function fillParts(db: Db, book: string, part: number) {
  const fresh = rows<{ folder: string; name: string }>(
    db,
    'SELECT folder, name FROM images AS i WHERE book = ?1 AND NOT EXISTS (SELECT 1 FROM image_parts AS p WHERE p.book = i.book AND p.folder = i.folder AND p.name = i.name)',
    book
  )
  for (const { folder, name } of fresh) {
    const fill = () => {
      const data = images.get(db, book, joinRel(folder, name))
      // Gone meanwhile.
      if (!data) return
      const parts = []
      for (let at = 0; at < data.length; at += part) parts.push(sha256(data.subarray(at, at + part)))
      db.prepare('INSERT OR IGNORE INTO image_parts (book, folder, name, parts) VALUES (?1, ?2, ?3, ?4)').run(book, folder, name, JSON.stringify(parts))
    }
    // Locked from reading to saving, so the hashes can't be saved for another image that took the name.
    if (db.isTransaction) fill()
    else transaction(db, fill, 'IMMEDIATE')
  }
}

// The book's content at one moment, or null when there's no such book.
export function read(db: Db, book: string, part: number): Content | null {
  for (;;) {
    fillParts(db, book, part)
    const content = db.isTransaction ? readNow(db, book) : transaction(db, () => readNow(db, book))
    // An image added since fillParts has no parts yet.
    if (content !== 'unfilled') return content
  }
}

function readNow(db: Db, book: string): Content | null | 'unfilled' {
  const row = db.prepare('SELECT title, color, cover, summary, tags FROM books WHERE id = ?1').get(book) as any
  if (!row) return null
  const refs = rows<any>(db, 'SELECT folder, name, length(data) AS size, parts FROM images LEFT JOIN image_parts USING (book, folder, name) WHERE book = ?1 ORDER BY folder, name', book)
  if (refs.some((i) => i.parts === null)) return 'unfilled'
  return {
    title: row.title,
    color: row.color,
    cover: row.cover,
    summary: row.summary,
    tags: books.parseTags(parseJson(row.tags)),
    entries: rows<any>(db, 'SELECT path, text FROM entries WHERE book = ?1 ORDER BY path', book).map((e) => [e.path, e.text]),
    folders: rows<any>(db, 'SELECT path FROM image_folders WHERE book = ?1 ORDER BY path', book).map((f) => f.path),
    images: refs.map(({ folder, name, size, parts }) => ({ folder, name, size, parts: JSON.parse(parts) })),
    chats: rows<any>(db, 'SELECT id, note, title, ts, turns FROM chats WHERE book = ?1 ORDER BY id', book).map(({ id, note, title, ts, turns }) => ({ id, note, title, ts, turns }))
  }
}

// Reads content that came from the service, refusing what couldn't have come from a book before any
// of it is written. Fields this version doesn't know are dropped.
export function parseContent(json: any): Content {
  const refuse = (what: string): never => {
    throw new Error(`The book's document has an invalid ${what}`)
  }
  const text = (v: unknown, what: string): string => (typeof v === 'string' ? v : refuse(what))
  const maybe = (v: unknown, what: string): string | null => (v == null ? null : text(v, what))
  const whole = (v: unknown, what: string): number => (Number.isSafeInteger(v) ? (v as number) : refuse(what))
  const list = (v: unknown, what: string): any[] => (Array.isArray(v) ? v : refuse(what))
  const path = (v: unknown): string => {
    check(text(v, 'path'))
    return v as string
  }
  const title = text(json?.title, 'title')
  const bad = badName(title)
  if (bad) throw new Error(bad)
  return {
    title,
    color: text(json.color, 'color'),
    cover: maybe(json.cover, 'cover'),
    summary: text(json.summary, 'summary'),
    tags: list(json.tags, 'tag').map((t) => ({ name: text(t?.name, 'tag'), color: text(t?.color, 'tag') })),
    entries: list(json.entries, 'note').map((e) => [path(e?.[0]), maybe(e?.[1], 'note')]),
    folders: list(json.folders, 'folder').map(path),
    images: list(json.images, 'image').map((i) => {
      const ref = { folder: text(i?.folder, 'image'), name: text(i?.name, 'image'), size: whole(i?.size, 'image'), parts: list(i?.parts, 'image') }
      const at = path(joinRel(ref.folder, ref.name))
      if (ref.name.includes('/') || !ref.parts.every((p) => typeof p === 'string' && /^[0-9a-f]{64}$/.test(p)) || ref.size < 0 || ref.size > images.MAX_BYTES) throw new Error(`Invalid image: ${at}`)
      return ref
    }),
    chats: list(json.chats, 'chat').map((c) => ({ id: text(c?.id, 'chat'), note: maybe(c?.note, 'chat'), title: text(c?.title, 'chat'), ts: whole(c?.ts, 'chat'), turns: text(c?.turns, 'chat') }))
  }
}

// The bytes of a part, or null when no book here has an image with it.
export function localPart(db: Db, hash: string, part: number): Uint8Array | null {
  const found = db.prepare('SELECT book, folder, name, parts FROM image_parts WHERE instr(parts, ?1) LIMIT 1').get(hash) as any
  const i = found ? JSON.parse(found.parts).indexOf(hash) : -1
  if (i < 0) return null
  const data = images.readRange(db, found.book, joinRel(found.folder, found.name), i * part, (i + 1) * part - 1)
  // The image may have been replaced between the two reads.
  return data && sha256(data) === hash ? data : null
}

// Whether the book has the image already, at its path and with its bytes.
const hasImage = (db: Db, book: string, i: ImageRef) =>
  value<string>(db, 'SELECT parts FROM image_parts WHERE book = ?1 AND folder = ?2 AND name = ?3', book, i.folder, i.name) === JSON.stringify(i.parts)

// The parts `replace` will ask for, each once.
export const missing = (db: Db, book: string, c: Content): string[] => [...new Set(c.images.filter((i) => !hasImage(db, book, i)).flatMap((i) => i.parts))].sort()

// Makes the book's content exactly `c`, creating the book if it isn't here. Where it is in the
// library and whether it's open aren't content, and stay. Runs inside the caller's transaction.
export function replace(db: Db, book: string, c: Content, part: (hash: string) => Uint8Array) {
  db.prepare('INSERT INTO books (id, title, color, ts, pos) VALUES (?1, ?2, ?3, ?4, (SELECT COALESCE(MIN(pos), 0) - 1 FROM books)) ON CONFLICT (id) DO NOTHING').run(book, c.title, c.color, Date.now())
  db.prepare('UPDATE books SET title = ?2, color = ?3, cover = ?4, summary = ?5, tags = ?6 WHERE id = ?1').run(book, c.title, c.color, c.cover, c.summary, JSON.stringify(c.tags))

  for (const table of ['entries', 'image_folders', 'chats']) db.prepare(`DELETE FROM ${table} WHERE book = ?1`).run(book)
  const addEntry = db.prepare('INSERT INTO entries (book, path, text) VALUES (?1, ?2, ?3)')
  for (const [path, text] of c.entries) addEntry.run(book, path, text)
  const addFolder = db.prepare('INSERT INTO image_folders (book, path) VALUES (?1, ?2)')
  for (const path of c.folders) addFolder.run(book, path)
  const addChat = db.prepare('INSERT INTO chats (book, id, note, title, ts, turns) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
  for (const chat of c.chats) addChat.run(book, chat.id, chat.note, chat.title, chat.ts, chat.turns)

  const fresh = c.images.filter((i) => !hasImage(db, book, i))
  const keep = new Set(c.images.filter((i) => !fresh.includes(i)).map((i) => joinRel(i.folder, i.name)))
  // All the others go first, so an image can take the name another had.
  for (const { folder, name } of rows<{ folder: string; name: string }>(db, 'SELECT folder, name FROM images WHERE book = ?1', book))
    if (!keep.has(joinRel(folder, name))) db.prepare('DELETE FROM images WHERE book = ?1 AND folder = ?2 AND name = ?3').run(book, folder, name)
  for (const i of fresh) addImage(db, book, i, part)
}

function addImage(db: Db, book: string, i: ImageRef, part: (hash: string) => Uint8Array) {
  // shortcut: the whole image or video is in memory, up to MAX_BYTES; use blob I/O once node:sqlite has it.
  const data = Buffer.concat(i.parts.map(part))
  if (data.length !== i.size) throw new Error(`"${i.name}" didn't arrive complete`)
  db.prepare('INSERT INTO images (book, folder, name, data) VALUES (?1, ?2, ?3, ?4)').run(book, i.folder, i.name, data)
  db.prepare('INSERT INTO image_parts (book, folder, name, parts) VALUES (?1, ?2, ?3, ?4)').run(book, i.folder, i.name, JSON.stringify(i.parts))
}

// Duplicates a book under another title, beside the original's section; returns the copy's id.
// Runs inside the caller's transaction.
export function copy(db: Db, book: string, title: string): string {
  const id = books.create(db, title)
  db.prepare('UPDATE books SET (color, cover, summary, tags, section, synced) = (SELECT color, cover, summary, tags, section, synced FROM books WHERE id = ?2) WHERE id = ?1').run(id, book)
  // In this order, since the parts refer to the images.
  for (const [table, columns] of [['entries', 'path, text'], ['image_folders', 'path'], ['images', 'folder, name, data'], ['image_parts', 'folder, name, parts']])
    db.prepare(`INSERT INTO ${table} (book, ${columns}) SELECT ?1, ${columns} FROM ${table} WHERE book = ?2`).run(id, book)
  // A chat's id is unique across the library.
  db.prepare('INSERT INTO chats (id, book, note, title, ts, turns) SELECT lower(hex(randomblob(16))), ?1, note, title, ts, turns FROM chats WHERE book = ?2').run(id, book)
  return id
}
