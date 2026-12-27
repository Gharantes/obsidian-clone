import { rows, value, type Db } from './db.ts'

// Folders only organize notes: they carry `children` and have no text of their own.
export type Entry = { path: string; name: string; folder: boolean; children?: Entry[] }

// Case-insensitive name order with numbers compared by value ("note 2" before "note 10").
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
export const naturalCompare = (a: string, b: string) => natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)

export const baseName = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1)
export const parentOf = (rel: string) => rel.slice(0, Math.max(rel.lastIndexOf('/'), 0))
export const joinRel = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

// Matches an entry (?2) and everything under it, in book ?1.
const SUBTREE = "book = ?1 AND (path = ?2 OR substr(path, 1, length(?2) + 1) = ?2 || '/')"
// Matches the chats started in those notes.
const CHATS_UNDER = "book = ?1 AND (note = ?2 OR substr(note, 1, length(?2) + 1) = ?2 || '/')"

// Lists a book's entries as a tree; paths are book-relative with '/'.
export function listTree(db: Db, book: string): Entry[] {
  const all = rows<{ path: string; folder: number }>(db, 'SELECT path, text IS NULL AS folder FROM entries WHERE book = ?1', book)
  const byParent = Map.groupBy(all, (r) => parentOf(r.path))
  const tree = (dir: string): Entry[] =>
    (byParent.get(dir) ?? [])
      .map(({ path, folder }) => ({ path, name: baseName(path), folder: !!folder, ...(folder && { children: tree(path) }) }))
      .sort((a, b) => Number(b.folder) - Number(a.folder) || naturalCompare(a.name, b.name))
  return tree('')
}

// Refuses the book root and paths with empty, "." or ".." parts.
export function check(rel: string) {
  if (rel.split('/').some((p) => !p || p === '.' || p === '..')) throw new Error(`Invalid path: ${rel}`)
}

function kind(db: Db, book: string, rel: string): 'folder' | 'note' | null {
  const folder = value<number>(db, 'SELECT text IS NULL FROM entries WHERE book = ?1 AND path = ?2', book, rel)
  return folder === undefined ? null : folder ? 'folder' : 'note'
}

export const exists = (db: Db, book: string, rel: string) => kind(db, book, rel) !== null
const isFolder = (db: Db, book: string, rel: string) => !rel || kind(db, book, rel) === 'folder'

// Adds a note (or a folder when `text` is null) inside an existing folder.
export function insert(db: Db, book: string, rel: string, text: string | null) {
  check(rel)
  if (!isFolder(db, book, parentOf(rel))) throw new Error(`Folder not found: ${parentOf(rel)}`)
  db.prepare('INSERT INTO entries (book, path, text) VALUES (?1, ?2, ?3)').run(book, rel, text)
}

// Moves an entry and everything under it; chats started in those notes follow.
function relocate(db: Db, book: string, from: string, to: string) {
  db.prepare(`UPDATE entries SET path = ?3 || substr(path, length(?2) + 1) WHERE ${SUBTREE}`).run(book, from, to)
  db.prepare(`UPDATE chats SET note = ?3 || substr(note, length(?2) + 1) WHERE ${CHATS_UNDER}`).run(book, from, to)
}

export function read(db: Db, book: string, rel: string): string {
  const text = value<string>(db, 'SELECT text FROM entries WHERE book = ?1 AND path = ?2 AND text IS NOT NULL', book, rel)
  if (text === undefined) throw new Error(`Note not found: ${rel}`)
  return text
}

// Saves a note, creating it if its folder exists.
export function write(db: Db, book: string, rel: string, text: string) {
  const { changes } = db.prepare('UPDATE entries SET text = ?3 WHERE book = ?1 AND path = ?2 AND text IS NOT NULL').run(book, rel, text)
  if (!changes) insert(db, book, rel, text)
}

// Deletes an entry and everything under it.
export function remove(db: Db, book: string, rel: string) {
  check(rel)
  db.prepare(`DELETE FROM entries WHERE ${SUBTREE}`).run(book, rel)
  db.prepare(`UPDATE chats SET note = NULL WHERE ${CHATS_UNDER}`).run(book, rel)
}

// First free "base.ext", "base 1.ext", ... (ext "" for folders), as a book-relative path.
export function availablePath(db: Db, book: string, base: string, ext: string): string {
  for (let n = 0; ; n++) {
    const path = (n ? `${base} ${n}` : base) + (ext && `.${ext}`)
    if (!exists(db, book, path)) return path
  }
}

// Error message for a file or folder name that can't be used, or null.
export const badName = (name: string): string | null =>
  !name || name.startsWith('.') || /[\\/:*?"<>|]/.test(name) ? 'Names cannot be empty, start with "." or contain \\ / : * ? " < > |' : null

export function checkName(name: string) {
  const bad = badName(name)
  if (bad) throw new Error(bad)
}

// Creates "Untitled" in `parent` ("" = root). Returns the new path.
export function createEntry(db: Db, book: string, parent: string, folder: boolean): string {
  const path = availablePath(db, book, joinRel(parent, 'Untitled'), folder ? '' : 'md')
  insert(db, book, path, folder ? null : '')
  return path
}

// Creates note `rel` with `text`, adding any missing folders in its path.
// Returns the topmost entry created, so removing it undoes this.
export function createNote(db: Db, book: string, rel: string, text: string): string {
  check(rel)
  if (!rel.endsWith('.md')) throw new Error(`Not a note: ${rel}`)
  rel.split('/').forEach(checkName)
  let top: string | null = null
  let dir = ''
  for (const part of parentOf(rel).split('/').filter(Boolean)) {
    dir = joinRel(dir, part)
    const found = kind(db, book, dir)
    if (found === 'note') throw new Error(`"${dir}" is a file, not a folder`)
    if (found) continue
    insert(db, book, dir, null)
    top ??= dir
  }
  if (exists(db, book, rel)) throw new Error(`"${rel}" already exists`)
  insert(db, book, rel, text)
  return top ?? rel
}

// Renames an entry inside its folder; returns the new book-relative path.
export function renameEntry(db: Db, book: string, rel: string, newName: string): string {
  newName = newName.trim()
  checkName(newName)
  check(rel)
  const path = joinRel(parentOf(rel), newName)
  if (path === rel) return path
  if (exists(db, book, path)) throw new Error(`"${newName}" already exists`)
  relocate(db, book, rel, path)
  return path
}

// Moves an entry into `dest` ("" = root). Returns the new path.
export function moveEntry(db: Db, book: string, rel: string, dest: string): string {
  if (dest === rel || dest.startsWith(`${rel}/`)) throw new Error('Cannot move a folder into itself')
  check(rel)
  if (!isFolder(db, book, dest)) throw new Error(`Folder not found: ${dest}`)
  const path = joinRel(dest, baseName(rel))
  if (path === rel) return path
  if (exists(db, book, path)) throw new Error(`"${baseName(rel)}" already exists there`)
  relocate(db, book, rel, path)
  return path
}
