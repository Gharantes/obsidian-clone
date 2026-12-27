import { randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import yauzl from 'yauzl'
import yazl from 'yazl'
import { exportChats, importChats, parseJson } from './chats.ts'
import { rows, transaction, value, type Db } from './db.ts'
import { baseName, checkName, joinRel, parentOf } from './files.ts'
import * as images from './images.ts'

// Cover settings file in exported zips; the import reads it back.
const META = '.book.json'
// The book's AI chats in exported zips.
const CHATS = '.chats.json'
// Folder that holds a book's images in exported zips.
const ATTACHMENTS = 'attachments'

export const COVERS = ['#7c4dff', '#e5484d', '#f76b15', '#ffc53d', '#30a46c', '#12a594', '#0090ff', '#3e63dd', '#d6409f', '#6f6e77']

// The book that holds the snippets: notes shared by every book. It's a book so that notes and syncing
// work the same for it, but it isn't listed in the library. Made with the first snippet.
export const SNIPPETS = 'snippets'

// `color` is one of COVERS.
export type Tag = { name: string; color: string }

// `notes` counts them, `cover` is the path of the cover image, `section` is null for the top of the
// library, and books not `synced` stay on this computer.
export type Book = { id: string; title: string; color: string; ts: number; notes: number; cover: string | null; summary: string; tags: Tag[]; section: string | null; synced: boolean }

// A named group of books in the library. Folded: only its header shows, and its covers don't load.
export type Section = { id: string; title: string; folded: boolean }

export const newId = () => randomBytes(8).toString('hex')

// Reads a JSON list of tags. Tags saved before they had colors were plain names; those get the
// palette's colors in turn.
export function parseTags(json: unknown): Tag[] {
  if (!Array.isArray(json)) return []
  return json.flatMap((t, i) => {
    if (typeof t === 'string') return [{ name: t, color: COVERS[i % COVERS.length] }]
    return typeof t?.name === 'string' && typeof t.color === 'string' ? [{ name: t.name, color: t.color }] : []
  })
}

// Opens the database holding every book and note, creating its tables if needed.
export function openDb(file: string): Db {
  // The wait is long because receiving a big book is one long write that a note being saved has to outwait.
  const db = new DatabaseSync(file, { timeout: 60_000 })
  // Syncing has a connection of its own: with a write-ahead log, reading doesn't wait for its writes.
  db.exec(`PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    -- Named groups of books in the library, in \`pos\` order.
    CREATE TABLE IF NOT EXISTS sections (id TEXT PRIMARY KEY, title TEXT NOT NULL, pos INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS books (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, color TEXT NOT NULL, ts INTEGER NOT NULL, open INTEGER NOT NULL DEFAULT 0
    );
    -- Folders are rows without text; every entry's parent folder has a row.
    CREATE TABLE IF NOT EXISTS entries (
      book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, path TEXT NOT NULL, text TEXT, PRIMARY KEY (book, path)
    );
    -- Images embedded in notes as ![[folder/name]], and book covers. \`folder\` is a row of
    -- image_folders, or '' for the top level.
    CREATE TABLE IF NOT EXISTS images (
      book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, name TEXT NOT NULL, folder TEXT NOT NULL DEFAULT '', data BLOB NOT NULL,
      PRIMARY KEY (book, folder, name)
    );
    -- Folders that organize images, apart from the notes' folders; every folder's parent has a row.
    CREATE TABLE IF NOT EXISTS image_folders (
      book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, path TEXT NOT NULL, PRIMARY KEY (book, path)
    );
    -- AI chats; \`turns\` is the JSON list of messages, \`note\` the one open when the chat started.
    -- Chats started in the library have no book.
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, book TEXT REFERENCES books ON DELETE CASCADE, note TEXT, title TEXT NOT NULL, ts INTEGER NOT NULL,
      turns TEXT NOT NULL
    );`)
  const lacks = (table: string, column: string) => value(db, 'SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2', table, column) === undefined
  // Databases made before covers lack the column.
  if (lacks('books', 'cover')) db.exec('ALTER TABLE books ADD COLUMN cover TEXT')
  // And before summaries.
  if (lacks('books', 'summary')) db.exec("ALTER TABLE books ADD COLUMN summary TEXT NOT NULL DEFAULT ''")
  // And before tags (a JSON list; see parseTags).
  if (lacks('books', 'tags')) db.exec("ALTER TABLE books ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'")
  // And before syncing.
  if (lacks('books', 'synced')) db.exec('ALTER TABLE books ADD COLUMN synced INTEGER NOT NULL DEFAULT 0')
  // And before the library's order, which was most recently opened first.
  if (lacks('books', 'pos'))
    db.exec(`ALTER TABLE books ADD COLUMN pos INTEGER NOT NULL DEFAULT 0;
      UPDATE books SET pos = (SELECT COUNT(*) FROM books AS b WHERE b.ts > books.ts OR (b.ts = books.ts AND b.id < books.id));`)
  // And before sections.
  if (lacks('books', 'section')) db.exec('ALTER TABLE books ADD COLUMN section TEXT REFERENCES sections ON DELETE SET NULL')
  // And before sections could be folded.
  if (lacks('sections', 'folded')) db.exec('ALTER TABLE sections ADD COLUMN folded INTEGER NOT NULL DEFAULT 0')
  // And before image folders.
  if (lacks('images', 'folder')) db.exec("ALTER TABLE images ADD COLUMN folder TEXT NOT NULL DEFAULT ''")
  // And before images were known by path: names were unique across folders, and notes and covers
  // named images without their folder.
  if (!value(db, "SELECT pk FROM pragma_table_info('images') WHERE name = 'folder'"))
    transaction(db, () => {
      db.exec(`CREATE TABLE images_by_path (
          book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, name TEXT NOT NULL, folder TEXT NOT NULL DEFAULT '', data BLOB NOT NULL,
          PRIMARY KEY (book, folder, name)
        );
        INSERT INTO images_by_path SELECT book, name, folder, data FROM images;
        DROP TABLE images;
        ALTER TABLE images_by_path RENAME TO images;`)
      for (const { id } of rows<{ id: string }>(db, 'SELECT id FROM books')) images.resolveNames(db, id)
    })
  // Folders used to come with a folder note ("A/A.md") that opened as a page of sections. Now
  // folders only organize notes: the empty folder notes every folder got go, and those with text
  // stay as ordinary notes, without the section marker lines.
  if (value<number>(db, 'PRAGMA user_version')! < 1)
    transaction(db, () => {
      for (const { book, path, text } of rows<{ book: string; path: string; text: string }>(db, 'SELECT book, path, text FROM entries WHERE text IS NOT NULL')) {
        const folder = parentOf(path)
        if (!folder || baseName(path) !== `${baseName(folder)}.md`) continue
        const kept = stripSectionMarkers(text)
        if (kept.trim()) db.prepare('UPDATE entries SET text = ?3 WHERE book = ?1 AND path = ?2').run(book, path, kept)
        else db.prepare('DELETE FROM entries WHERE book = ?1 AND path = ?2').run(book, path)
      }
      db.exec('PRAGMA user_version = 1')
    })
  // Rebuilds chats without a note column; each gets the first note it changed that's still there.
  if (lacks('chats', 'note'))
    transaction(db, () =>
      db.exec(`CREATE TABLE chats_by_id (
          id TEXT PRIMARY KEY, book TEXT REFERENCES books ON DELETE CASCADE, note TEXT, title TEXT NOT NULL, ts INTEGER NOT NULL,
          turns TEXT NOT NULL
        );
        INSERT INTO chats_by_id (id, book, note, title, ts, turns) SELECT c.id, c.book, (
          SELECT n.value FROM json_each(iif(json_valid(c.turns), c.turns, '[]')) AS t, json_each(c.turns, t.fullkey || '.notes') AS n
          WHERE EXISTS (SELECT 1 FROM entries WHERE book = c.book AND path = n.value) ORDER BY t.id, n.id LIMIT 1
        ), c.title, c.ts, c.turns FROM chats AS c;
        DROP TABLE chats;
        ALTER TABLE chats_by_id RENAME TO chats;`)
    )
  // Made after the migrations above, which replace the images table.
  db.exec(`-- Scaled-down copies of images, made when first shown (see pictures.ts); NULL data means the image is shown as it is.
    CREATE TABLE IF NOT EXISTS thumbs (
      book TEXT NOT NULL, folder TEXT NOT NULL, name TEXT NOT NULL, data BLOB, PRIMARY KEY (book, folder, name),
      FOREIGN KEY (book, folder, name) REFERENCES images ON DELETE CASCADE ON UPDATE CASCADE
    );
    -- The hashes of an image's parts, a JSON list (see bookDoc.ts), worked out once since an
    -- image's bytes never change. Not a column of images: setting it would rewrite the bytes.
    CREATE TABLE IF NOT EXISTS image_parts (
      book TEXT NOT NULL, folder TEXT NOT NULL, name TEXT NOT NULL, parts TEXT NOT NULL, PRIMARY KEY (book, folder, name),
      FOREIGN KEY (book, folder, name) REFERENCES images ON DELETE CASCADE ON UPDATE CASCADE
    );
    -- Each book as it was last synced; an empty hash means deleted. Not tied to books, so that
    -- a book deleted here can be told from one never seen.
    CREATE TABLE IF NOT EXISTS sync_books (book TEXT PRIMARY KEY, version TEXT NOT NULL, hash TEXT NOT NULL);
    -- What was last sent of a book when no answer has come yet, as in sync_books. It may have arrived.
    CREATE TABLE IF NOT EXISTS sync_sending (book TEXT PRIMARY KEY, hash TEXT NOT NULL);
    -- Books that may have images on the sync service without being synced; see clean in sync.ts.
    CREATE TABLE IF NOT EXISTS sync_cleanup (book TEXT PRIMARY KEY);
    -- Remembered what was uploaded; the service is asked instead.
    DROP TABLE IF EXISTS sync_parts;
    -- 'address' of the service the above is about, 'library' (the arrangement as last synced),
    -- 'library_version', 'last_synced' and 'images_by_book' (see moveImages in sync.ts).
    CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
  return db
}

// A folder note's text without its "<!-- section: text -->" / "<!-- section: index -->" lines.
const stripSectionMarkers = (text: string) =>
  text
    .split('\n')
    .filter((l) => l !== '<!-- section: text -->' && l !== '<!-- section: index -->')
    .join('\n')
    .replace(/^\n+/, '')

const SELECT_BOOK = 'SELECT id, title, color, ts, (SELECT count(*) FROM entries WHERE book = id AND text IS NOT NULL) AS notes, cover, summary, tags, section, synced FROM books'

const toBook = (r: any): Book => ({ ...r, tags: parseTags(parseJson(r.tags)), synced: !!r.synced })

// Makes the snippets' book if it isn't there. Its title and color are the same on every device, as
// they're part of what syncing compares.
export const ensureSnippets = (db: Db) =>
  void db.prepare("INSERT OR IGNORE INTO books (id, title, color, ts, synced) VALUES (?1, 'Snippets', ?2, ?3, 1)").run(SNIPPETS, COVERS[0], Date.now())

// In the library's order (see reorder); new books come first. Without the snippets.
export const list = (db: Db): Book[] => rows(db, `${SELECT_BOOK} WHERE id <> ?1 ORDER BY pos, ts DESC`, SNIPPETS).map(toBook)

export function get(db: Db, id: string): Book {
  const row = db.prepare(`${SELECT_BOOK} WHERE id = ?1`).get(id)
  if (!row) throw new Error('Book not found')
  return toBook(row)
}

export function title(db: Db, id: string): string {
  const found = value<string>(db, 'SELECT title FROM books WHERE id = ?1', id)
  if (found === undefined) throw new Error('Book not found')
  return found
}

// Whether a book is marked for syncing; undefined when there's no such book.
export function marked(db: Db, id: string): boolean | undefined {
  const synced = value<number>(db, 'SELECT synced FROM books WHERE id = ?1', id)
  return synced === undefined ? undefined : !!synced
}

// Ids of the books that were open in a window when the app last quit.
export const openIds = (db: Db) => rows<{ id: string }>(db, 'SELECT id FROM books WHERE open').map((r) => r.id)

// Marks a book as shown in a window; opening it also makes it the most recent.
export const setOpen = (db: Db, id: string, open: boolean) =>
  void db.prepare('UPDATE books SET open = ?2, ts = CASE WHEN ?2 THEN ?3 ELSE ts END WHERE id = ?1').run(id, Number(open), Date.now())

// Creates an empty book; returns its id.
export function create(db: Db, title: string, color?: string | null): string {
  title = title.trim()
  checkName(title)
  const id = newId()
  db.prepare('INSERT INTO books (id, title, color, ts, pos) VALUES (?1, ?2, ?3, ?4, (SELECT COALESCE(MIN(pos), 0) - 1 FROM books))').run(
    id,
    title,
    color ?? COVERS[Math.floor(Math.random() * COVERS.length)],
    Date.now()
  )
  return id
}

export function rename(db: Db, id: string, title: string) {
  title = title.trim()
  checkName(title)
  db.prepare('UPDATE books SET title = ?2 WHERE id = ?1').run(id, title)
}

export const setColor = (db: Db, id: string, color: string) => void db.prepare('UPDATE books SET color = ?2 WHERE id = ?1').run(id, color)
export const setSummary = (db: Db, id: string, summary: string) => void db.prepare('UPDATE books SET summary = ?2 WHERE id = ?1').run(id, summary)
export const setTags = (db: Db, id: string, tags: Tag[]) => void db.prepare('UPDATE books SET tags = ?2 WHERE id = ?1').run(id, JSON.stringify(parseTags(tags)))
// Sets the cover image (the path of one of the book's images), or null for the plain color cover.
export const setCover = (db: Db, id: string, name: string | null) => void db.prepare('UPDATE books SET cover = ?2 WHERE id = ?1').run(id, name)
// Marks a book for syncing, or makes it local-only; the next sync tells the other devices.
export const setSynced = (db: Db, id: string, on: boolean) => void db.prepare('UPDATE books SET synced = ?2 WHERE id = ?1').run(id, Number(on))

// Puts `ids` in `section` (null: the top of the library) in that order, first to last; other books
// keep their places after them.
export function reorder(db: Db, section: string | null, ids: string[]) {
  transaction(db, () => {
    db.prepare('UPDATE books SET pos = pos + ?1').run(ids.length)
    ids.forEach((id, i) => db.prepare('UPDATE books SET pos = ?2, section = ?3 WHERE id = ?1').run(id, i, section))
  })
}

export const sections = (db: Db): Section[] => rows<any>(db, 'SELECT id, title, folded FROM sections ORDER BY pos').map((s) => ({ ...s, folded: !!s.folded }))

function sectionTitle(title: string): string {
  if (!title.trim()) throw new Error('Give the section a name')
  return title.trim()
}

// Adds an empty section after the others; returns its id.
export function createSection(db: Db, title: string): string {
  const id = newId()
  db.prepare('INSERT INTO sections (id, title, pos) VALUES (?1, ?2, (SELECT COALESCE(MAX(pos), 0) + 1 FROM sections))').run(id, sectionTitle(title))
  return id
}

export const renameSection = (db: Db, id: string, title: string) => void db.prepare('UPDATE sections SET title = ?2 WHERE id = ?1').run(id, sectionTitle(title))
export const foldSection = (db: Db, id: string, folded: boolean) => void db.prepare('UPDATE sections SET folded = ?2 WHERE id = ?1').run(id, Number(folded))

// Puts the sections in this order, first to last; any left out keep their places after them.
export function reorderSections(db: Db, ids: string[]) {
  transaction(db, () => {
    db.prepare('UPDATE sections SET pos = pos + ?1').run(ids.length)
    ids.forEach((id, i) => db.prepare('UPDATE sections SET pos = ?2 WHERE id = ?1').run(id, i))
  })
}

// Deletes a section; its books go back to the top of the library.
export const removeSection = (db: Db, id: string) => void db.prepare('DELETE FROM sections WHERE id = ?1').run(id)

// What sync_books has in place of the hash of a book that was made local-only and then deleted
// before the sync service was told: the other devices must still keep it.
export const STOPPING = 'stopping'

// Deletes a book and all its notes.
export function remove(db: Db, id: string) {
  db.prepare("UPDATE sync_books SET hash = ?2 WHERE book = ?1 AND hash NOT IN ('', 'stopped') AND EXISTS (SELECT 1 FROM books WHERE id = ?1 AND NOT synced)").run(id, STOPPING)
  db.prepare('DELETE FROM books WHERE id = ?1').run(id)
}

// A book's files, read from a folder or .zip. Paths are book-relative; folders have no text.
class Imported {
  entries: { path: string; text: string | null }[] = []
  images: { path: string; data: Uint8Array }[] = []
  meta = ''
  chats = ''

  // Takes folders, .md notes and images; other files are skipped. `read` is only called for those.
  wants = (path: string) => path === META || path === CHATS || (!path.split('/').some((p) => p.startsWith('.')) && (images.isImageName(path) || path.endsWith('.md')))
  add(path: string, data: Uint8Array) {
    if (images.isImageName(path)) return void this.images.push({ path, data })
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
    } catch {
      return
    }
    if (path === META) this.meta = text
    else if (path === CHATS) this.chats = text
    else this.entries.push({ path, text })
  }
}

// The image folder for a folder of the imported files: "attachments/Maps" (as exported) is
// "Maps", "attachments" the top level; null for other folders.
const attachmentsFolder = (dir: string) => (dir === ATTACHMENTS ? '' : dir.startsWith(`${ATTACHMENTS}/`) ? dir.slice(ATTACHMENTS.length + 1) : null)

// Creates a book from imported files, adding any missing parent folders. Returns its id.
// Images keep the folder they were in (see attachmentsFolder), and folders under attachments/
// become image folders rather than notes' folders. Embeds that name an image without its folder
// (as in Obsidian) are pointed at its path.
function importBook(db: Db, title: string, from: Imported): string {
  const meta = parseJson(from.meta)
  const text = (key: string): string | null => (typeof meta?.[key] === 'string' ? meta[key] : null)
  return transaction(db, () => {
    const id = create(db, title, text('color'))
    setSummary(db, id, text('summary') ?? '')
    setTags(db, id, parseTags(meta?.tags))
    const paths = from.images.map(({ path, data }) => {
      const folder = attachmentsFolder(parentOf(path)) ?? parentOf(path)
      images.add(db, id, folder, baseName(path), data)
      return joinRel(folder, baseName(path))
    })
    // Just its name in books exported before images were known by path.
    const cover = text('cover')
    if (cover !== null && paths.some((p) => p === cover || baseName(p) === cover)) setCover(db, id, cover)
    const add = db.prepare('INSERT OR IGNORE INTO entries (book, path, text) VALUES (?1, ?2, ?3)')
    for (const { path, text } of from.entries) {
      const folder = text === null ? attachmentsFolder(path) : null
      if (folder !== null) {
        images.addFolder(db, id, folder)
        continue
      }
      for (let dir = parentOf(path); dir; dir = parentOf(dir)) add.run(id, dir, null)
      add.run(id, path, text)
    }
    images.resolveNames(db, id)
    importChats(db, id, from.chats)
    return id
  })
}

// Copies a folder's notes into a new book named after the folder. Returns its id.
export function importFolder(db: Db, dir: string): string {
  const found = new Imported()
  const walk = (rel: string) => {
    for (const d of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = joinRel(rel, d.name)
      if (d.name.startsWith('.')) continue
      if (d.isDirectory()) {
        found.entries.push({ path, text: null })
        walk(path)
      } else if (found.wants(path)) found.add(path, readFileSync(join(dir, path)))
    }
  }
  walk('')
  for (const name of [META, CHATS]) if (existsSync(join(dir, name))) found.add(name, readFileSync(join(dir, name)))
  return importBook(db, basename(dir) || 'Imported', found)
}

// Same as importFolder for a .zip (e.g. one made by exportZip).
export async function importZip(db: Db, file: string): Promise<string> {
  const found = new Imported()
  // Refuses paths that lead out of the archive.
  const zip = await promisify<string, yauzl.Options, yauzl.ZipFile>(yauzl.open)(file, { lazyEntries: true })
  const open = promisify<yauzl.Entry, Readable>(zip.openReadStream.bind(zip))
  await new Promise<void>((resolve, reject) => {
    zip.on('error', reject)
    zip.on('end', resolve)
    zip.on('entry', async (entry: yauzl.Entry) => {
      try {
        const path = entry.fileName.replace(/\/$/, '')
        if (path !== entry.fileName) {
          if (!path.split('/').some((p) => p.startsWith('.'))) found.entries.push({ path, text: null })
        } else if (found.wants(path)) found.add(path, await buffer(await open(entry)))
        zip.readEntry()
      } catch (e) {
        reject(e)
      }
    })
    zip.readEntry()
  }).finally(() => zip.close())
  return importBook(db, basename(file, extname(file)), found)
}

// Writes a book as a .zip of its folders, .md notes and attachments/ images, plus its cover and
// summary and tags in .book.json and its AI chats in .chats.json.
export async function exportZip(db: Db, id: string, file: string) {
  const { color, cover, summary, tags } = get(db, id)
  const entries = rows<{ path: string; text: string | null }>(db, 'SELECT path, text FROM entries WHERE book = ?1 ORDER BY path', id)
  const { folders, images: all } = images.list(db, id)

  const zip = new yazl.ZipFile()
  zip.addBuffer(Buffer.from(JSON.stringify({ color, cover, summary, tags })), META)
  zip.addBuffer(Buffer.from(exportChats(db, id)), CHATS)
  // Image folders as attachments/ subfolders, so empty ones are kept too.
  for (const folder of folders) zip.addEmptyDirectory(`${ATTACHMENTS}/${folder}`)
  // Read one at a time, so a book with big videos isn't in memory all at once.
  for (const [name, folder] of all) {
    const path = joinRel(folder, name)
    zip.addReadStreamLazy(joinRel(ATTACHMENTS, path), { compress: false }, (done) => {
      const data = images.get(db, id, path)
      if (data) done(null, Readable.from([data]))
      else done(new Error(`"${path}" was removed during the export`), null!)
    })
  }
  for (const { path, text } of entries) {
    if (text === null) zip.addEmptyDirectory(path)
    else zip.addBuffer(Buffer.from(text), path)
  }
  zip.end()
  // The output stream doesn't get the archive's own errors.
  zip.on('error', (e) => (zip.outputStream as Readable).destroy(e as Error))
  await pipeline(zip.outputStream, createWriteStream(file))
}
