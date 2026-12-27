// How the library is arranged, as one document for syncing: the sections, and the synced books' order
// and sections. Which books there are, and what's in them, is synced apart from it (see sync.ts).

import * as books from './books.ts'
import type { Db } from './db.ts'

type Section = [id: string, title: string]
// `section` is null for the top of the library.
type Place = [book: string, section: string | null]
// Both in order.
export type Library = { sections: Section[]; books: Place[] }

export const read = (db: Db): Library => ({
  sections: books.sections(db).map((s) => [s.id, s.title]),
  books: books.list(db).filter((b) => b.synced).map((b) => [b.id, b.section])
})

const has = (list: [string, unknown][], id: string) => list.some((x) => x[0] === id)
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// Puts the books only `other` has into `books`, each after the one it follows there, or first.
function weave(books: Place[], other: Place[]) {
  let at = 0
  for (const b of other) {
    const i = books.findIndex((o) => o[0] === b[0])
    if (i < 0) books.splice(at++, 0, b)
    else at = i + 1
  }
}

// Arranges the library this way. Books not here are skipped, local-only ones stay by their neighbours, and sections not in `l` are deleted.
// Runs inside the caller's transaction.
export function apply(db: Db, l: Library) {
  for (const s of books.sections(db)) if (!has(l.sections, s.id)) books.removeSection(db, s.id)
  l.sections.forEach(([id, title], i) =>
    db.prepare('INSERT INTO sections (id, title, pos) VALUES (?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET title = excluded.title, pos = excluded.pos').run(id, title, i)
  )
  const all = [...l.books]
  weave(all, books.list(db).map((b) => [b.id, b.section]))
  all.forEach(([id, section], i) => db.prepare('UPDATE books SET pos = ?2, section = ?3 WHERE id = ?1').run(id, i, section))
}

// The arrangement to use here, and to send when it isn't `remote`. `base` is what this device last
// synced (null: never), `received` the books that weren't here before this sync, and `gone` the
// deleted ones. When both devices rearranged the library, this one's order wins.
export function combine(base: Library | null, local: Library, remote: Library, received: Set<string>, gone: Set<string>): Library {
  // Books only one of them knows were added or deleted, which isn't rearranging.
  const common = (l: Library, other: Library) => l.books.filter(([id]) => has(other.books, id) && !received.has(id))
  const rearranged = !!base && (!same(base.sections, local.sections) || !same(common(base, local), common(local, base)))
  const [start, other] = rearranged ? [local, remote] : [remote, local]

  // A section the last sync had was deleted on the start's side.
  const sections = [...start.sections, ...other.sections.filter(([id]) => !has(start.sections, id) && !(base && has(base.sections, id)))]
  // Received books were only just added at the top here, so their place is the remote one.
  const all = start.books.filter(([id]) => !(rearranged && received.has(id) && has(remote.books, id)))
  weave(all, other.books)
  return {
    sections,
    books: all.filter(([id]) => !gone.has(id)).map(([id, section]) => [id, section !== null && has(sections, section) ? section : null])
  }
}
