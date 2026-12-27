import { newId } from './books.ts'
import { rows, value, type Db } from './db.ts'

// `note`: the one open when the chat started. `book`: null for a chat started in the library.
export type Chat = { id: string; title: string; ts: number; note: string | null; book: string | null; bookTitle: string | null }

// A book's AI chats, or every chat when `book` is null; most recent first.
export const list = (db: Db, book: string | null) =>
  rows<Chat>(
    db,
    `SELECT c.id, c.title, c.ts, c.note, c.book, b.title AS bookTitle FROM chats AS c LEFT JOIN books AS b ON b.id = c.book
    WHERE ?1 IS NULL OR c.book = ?1 ORDER BY c.ts DESC`,
    book
  )

export function parseJson(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// The chat's messages as stored by the renderer.
export function get(db: Db, id: string): unknown {
  const turns = value<string>(db, 'SELECT turns FROM chats WHERE id = ?1', id)
  return turns === undefined ? null : parseJson(turns)
}

// Creates a chat, or updates its messages, marking it as the most recent. An existing chat keeps
// its book and note.
export function save(db: Db, book: string | null, id: string, note: string | null, title: string, turns: unknown) {
  db.prepare(
    `INSERT INTO chats (id, book, note, title, ts, turns) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT (id) DO UPDATE SET title = excluded.title, ts = excluded.ts, turns = excluded.turns`
  ).run(id, book, note, title, Date.now(), JSON.stringify(turns))
}

export const remove = (db: Db, id: string) => void db.prepare('DELETE FROM chats WHERE id = ?1').run(id)

// A book's chats as JSON.
export function exportChats(db: Db, book: string): string {
  const all = rows<{ turns: string }>(db, 'SELECT title, ts, note, turns FROM chats WHERE book = ?1 ORDER BY ts', book)
  return JSON.stringify(all.map((c) => ({ ...c, turns: parseJson(c.turns) })))
}

const isText = (v: unknown) => typeof v === 'string'
const isTurn = (t: any) => (t?.role === 'user' || t?.role === 'assistant') && isText(t.text) && (t.notes == null || (Array.isArray(t.notes) && t.notes.every(isText)))
const isExported = (c: any) => isText(c?.title) && Number.isSafeInteger(c.ts) && (c.note == null || isText(c.note)) && Array.isArray(c.turns) && c.turns.every(isTurn)

// Adds exported chats to a book as new ones, skipping any that can't be read.
export function importChats(db: Db, book: string, json: string) {
  const all = parseJson(json)
  if (!Array.isArray(all)) return
  for (const c of all.filter(isExported)) {
    const turns = c.turns.map(({ role, text, notes }: any) => ({ role, text, ...(notes && { notes }) }))
    db.prepare('INSERT INTO chats (id, book, note, title, ts, turns) VALUES (?1, ?2, ?3, ?4, ?5, ?6)').run(newId(), book, c.note ?? null, c.title, c.ts, JSON.stringify(turns))
  }
}
