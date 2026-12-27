// Keeps the books marked for it in step with the sync service. Each is a document there; comparing it, and
// the book here, with what this device last synced tells who changed it. The rules are in `decide`
// and `resolve`: nothing is overwritten that wasn't synced first, and only a document that says so
// deletes a book.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SyncStatus } from '../renderer/api.ts'
import * as bookDoc from './bookDoc.ts'
import type { Content } from './bookDoc.ts'
import * as books from './books.ts'
import { parseJson } from './chats.ts'
import { message, rows, transaction, value, type Db } from './db.ts'
import { parentOf } from './files.ts'
import * as libraryDoc from './libraryDoc.ts'
import type { Library } from './libraryDoc.ts'
import { KEY_REFUSED, OFFLINE, type Remote } from './syncRemote.ts'

const FORMAT = 1
// The id of the arrangement's document; books' ids are 16 hex digits.
const LIBRARY = 'library'
// How often a book is decided again when it changes, here or there, during its sync.
const ATTEMPTS = 3

// What a pass needs from the app.
export interface Host {
  // Claims a book for replacing it: null while it's open in a window, and it can't be opened
  // until the claim is released, by calling what this returns.
  claim(book: string): Promise<(() => void) | null>
  progress(done: number, total: number): void
  cancelled(): boolean
}

// 'send' changes nothing here, for finishing up as the app quits.
export type Mode = 'full' | 'send'

export type Report = {
  // Books that are open here and have a newer version on the service.
  waiting: SyncStatus['waiting']
  // One per book that couldn't be synced.
  errors: string[]
}

// What sync_books and sync_sending have in place of a hash for a book that was deleted, or that was
// taken off syncing and is local-only everywhere.
const DELETED = ''
const STOPPED = 'stopped'

// What a document says of its book: its content, or what became of it.
type Told = Content | 'deleted' | 'stopped'

const hashOf = (told: Told) => (told === 'deleted' ? DELETED : told === 'stopped' ? STOPPED : bookDoc.hash(told))

// The book on this device: marked for syncing with this hash, or not there to sync.
type Here = { hash: string } | 'gone' | 'local-only'

// What to do with a book, before looking at its document. 'forget': there's nothing to sync, here or there.
type Step = 'nothing' | 'forget' | 'send' | 'send-deleted' | 'send-stopped' | 'fetch'

type Base = { version: string; hash: string }

// `base` is the version and hash last synced and `remote` the service's version now.
function decide(here: Here, base: Base | undefined, remote: string | null): Step {
  // A missing document is no reason to delete anything.
  if (remote === null) return typeof here === 'object' ? 'send' : 'forget'
  if (remote !== base?.version) return 'fetch'
  if (typeof here === 'object') return here.hash === base.hash ? 'nothing' : 'send'
  if (base.hash === DELETED || base.hash === STOPPED) return 'nothing'
  // STOPPING: it was made local-only before it was deleted (see books.remove).
  return here === 'local-only' || base.hash === books.STOPPING ? 'send-stopped' : 'send-deleted'
}

// What to do with a book whose document is new to this device. 'record': both sides are the same,
// so just note it. 'copy-and-receive': both changed, so the book here becomes a copy first.
type Fetched = 'record' | 'delete-here' | 'send' | 'receive' | 'copy-and-receive'

// `doc` is the hash of the document's book (null: it says the book was deleted).
function resolve(local: string | null, base: string | null, doc: string | null): Fetched {
  if (doc === local) return 'record'
  if (doc === null) return local === base ? 'delete-here' : 'send'
  return local === null || local === base ? 'receive' : 'copy-and-receive'
}

export const state = (db: Db, key: string) => value<string>(db, 'SELECT value FROM sync_state WHERE key = ?1', key) ?? null
export const setState = (db: Db, key: string, value: string) => void db.prepare('INSERT OR REPLACE INTO sync_state (key, value) VALUES (?1, ?2)').run(key, value)

// Notes what a book was when this device and the service last agreed, which settles anything sent.
function record(db: Db, book: string, version: string, hash: string) {
  db.prepare('INSERT OR REPLACE INTO sync_books (book, version, hash) VALUES (?1, ?2, ?3)').run(book, version, hash)
  db.prepare('DELETE FROM sync_sending WHERE book = ?1').run(book)
}

// Has the images a book may have on the service looked at by `clean`.
const cleanLater = (db: Db, book: string) => void db.prepare('INSERT OR IGNORE INTO sync_cleanup (book) VALUES (?1)').run(book)

// `record` for what a document says. The snippets' notes are kept too, for mergeSnippets.
function recordTold(db: Db, book: string, version: string, told: Told) {
  if (typeof told === 'object') {
    if (book === books.SNIPPETS) setState(db, books.SNIPPETS, JSON.stringify(told.entries))
    // It's synced, so its images there are in use.
    db.prepare('DELETE FROM sync_cleanup WHERE book = ?1').run(book)
  }
  record(db, book, version, hashOf(told))
}

type Entries = Content['entries']

// The snippets once both devices changed them since `base`. Each snippet changed on one device only
// is taken from there; one changed on both is kept twice, and a change wins over a deletion.
function mergeSnippets(baseList: Entries, mineList: Entries, theirList: Entries, device: string): Entries {
  const [base, mine, theirs] = [new Map(baseList), new Map(mineList), new Map(theirList)]
  const out = new Map(theirs)
  // In these, undefined is a missing entry and null a folder.
  for (const path of [...new Set([...base.keys(), ...mine.keys()])].sort()) {
    const [was, here, there] = [base.get(path), mine.get(path), theirs.get(path)]
    if (here === was || here === there) continue
    if (here === undefined) {
      if (there === was) out.delete(path)
    } else if (there === was || there === undefined) out.set(path, here)
    else if (here !== null) {
      const stem = path.replace(/\.md$/, '')
      let free
      for (let n = 1; !free || out.has(free) || mine.has(free); n++) free = `${stem} (from ${device})${n > 1 ? ` ${n}` : ''}.md`
      out.set(free, here)
    }
  }
  // A folder deleted on one device stays when it still holds something.
  for (const path of [...out.keys()]) for (let dir = parentOf(path); dir; dir = parentOf(dir)) if (!out.has(dir)) out.set(dir, null)
  return [...out]
}

const ids = (db: Db, sql: string) => rows<{ id: string }>(db, sql).map((r) => r.id)

function titleOf(db: Db, id: string): string | null {
  return value<string>(db, 'SELECT title FROM books WHERE id = ?1', id) ?? null
}

// How a try at syncing a book went. 'again': it changed meanwhile, here or there.
type Outcome = 'done' | 'again'

export type Options = {
  db: Db
  remote: Remote
  host: Host
  // A folder that holds downloaded parts until their book is complete, so an interrupted pass can carry on.
  cache: string
  address: string
  device: string
  mode: Mode
  // Syncs just this book, when there is one.
  only: string | null
  // bookDoc.PART, but in tests.
  part: number
}

// Syncs every marked book and then the library's arrangement. Fails when nothing can be synced at all.
export async function run(options: Options): Promise<Report> {
  const { db, remote, host, address, mode, only } = options
  // What was synced with one service says nothing about another.
  if (state(db, 'address') !== address)
    transaction(
      db,
      () => {
        db.exec('DELETE FROM sync_books; DELETE FROM sync_cleanup; DELETE FROM sync_sending; DELETE FROM sync_state;')
        setState(db, 'address', address)
      },
      'IMMEDIATE'
    )
  const versions = await remote.list()
  const all = [...new Set([...versions.keys(), ...ids(db, 'SELECT id FROM books WHERE synced UNION SELECT book FROM sync_books')])]
    // An id is also part of the address the book's images are shown from.
    .filter((id) => id !== LIBRARY && /^[\w-]+$/.test(id) && (only === null || only === id))
    .sort()

  const pass = new Pass(options)
  for (const [i, id] of all.entries()) {
    if (host.cancelled()) return pass.report
    host.progress(i, all.length)
    await pass.attempt(id, () => pass.syncBook(id, versions.get(id) ?? null))
  }
  if (only === null && !host.cancelled()) {
    await pass.attempt(null, () => pass.syncLibrary())
    for (const id of ids(db, 'SELECT book AS id FROM sync_cleanup')) await pass.attempt(id, () => pass.clean(id))
    if (mode === 'full') await pass.attempt(null, () => pass.moveImages())
  }
  host.progress(all.length, all.length)
  return pass.report
}

class Pass {
  report: Report = { waiting: [], errors: [] }
  // Books that weren't here before this pass.
  received = new Set<string>()
  o: Options

  constructor(options: Options) {
    this.o = options
  }

  // Runs a step, noting its error so that the pass goes on, unless everything after it would fail the same way.
  async attempt(book: string | null, step: () => Promise<void>) {
    try {
      await step()
    } catch (e) {
      const error = message(e)
      if (error === OFFLINE || error === KEY_REFUSED) throw e
      // Stopping interrupts a book; that isn't a problem with it.
      if (this.o.host.cancelled()) return
      const title = book && titleOf(this.o.db, book)
      // Some errors name the book themselves.
      this.report.errors.push(title === null || error.startsWith(`"${title}"`) ? error : `"${title}": ${error}`)
    }
  }

  async syncBook(id: string, version: string | null) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt > 0) version = (await this.o.remote.getDoc(id))?.version ?? null
      if ((await this.tryBook(id, version)) === 'done') return
    }
    throw new Error('It kept changing while it synced. It will be tried again next time.')
  }

  async tryBook(id: string, version: string | null): Promise<Outcome> {
    const { db, remote, host, mode, part } = this.o
    const marked = books.marked(db, id)
    let content = marked ? bookDoc.read(db, id, part) : null
    let local = content && bookDoc.hash(content)
    const base = db.prepare('SELECT version, hash FROM sync_books WHERE book = ?1').get(id) as Base | undefined
    switch (decide(local !== null ? { hash: local } : marked === false ? 'local-only' : 'gone', base, version)) {
      case 'nothing':
        return 'done'
      case 'forget':
        db.prepare('DELETE FROM sync_books WHERE book = ?1').run(id)
        return 'done'
      case 'send':
        return this.send(id, content!, version)
      case 'send-deleted':
        return this.send(id, 'deleted', version)
      case 'send-stopped':
        return this.send(id, 'stopped', version)
    }

    const doc = await remote.getDoc(id)
    if (!doc) return 'again'
    const { device, told } = parseDoc(id, doc.body)
    const theirs = hashOf(told)
    // Whoever wrote that may not have got to it.
    if (typeof told !== 'object') cleanLater(db, id)
    // It's what this device sent last, though the answer didn't arrive: nobody else's change.
    if (value(db, 'SELECT hash FROM sync_sending WHERE book = ?1', id) === theirs) {
      recordTold(db, id, doc.version, told)
      return 'again'
    }
    const known = base && ![DELETED, STOPPED, books.STOPPING].includes(base.hash) ? base.hash : null
    // It was synced until it was made local-only here, which the service hasn't been told.
    const stopping = marked === false && known !== null
    if (typeof told !== 'object') {
      // Snippets always sync. Only a version of the app that shows them as a book could say otherwise.
      if (id === books.SNIPPETS && content) return this.send(id, content, doc.version)
      if (told === 'stopped' && marked) {
        // Marked here after it was stopped.
        if (known === null) return this.send(id, content ?? 'deleted', doc.version)
        if (mode === 'full')
          transaction(
            db,
            () => {
              books.setSynced(db, id, false)
              record(db, id, doc.version, STOPPED)
            },
            'IMMEDIATE'
          )
        return 'done'
      }
      // Local-only books aren't deleted from elsewhere.
      if (told === 'stopped' || marked === false) {
        record(db, id, doc.version, theirs)
        return 'done'
      }
    }
    if (marked === false) {
      content = bookDoc.read(db, id, part)
      local = content && bookDoc.hash(content)
    }
    const what = resolve(local, known, told === 'deleted' ? null : theirs)
    if (what === 'record' && stopping) {
      record(db, id, doc.version, theirs)
      return 'again'
    }
    // Local-only here and synced again elsewhere, or simply the same.
    if (what === 'record' && (marked !== false || mode === 'full')) {
      transaction(
        db,
        () => {
          // Only then: it may have been made local-only since this began.
          if (marked === false) books.setSynced(db, id, true)
          recordTold(db, id, doc.version, told)
        },
        'IMMEDIATE'
      )
      return 'done'
    }
    if (what === 'send') return this.send(id, content ?? 'deleted', doc.version)
    if (mode === 'send') return 'done'
    if (what === 'delete-here') {
      const release = await host.claim(id)
      // Open: it's deleted by the sync after it's closed.
      if (!release) return 'done'
      try {
        return transaction(
          db,
          (): Outcome => {
            if (this.hashNow(id) !== local || !books.marked(db, id)) return 'again'
            books.remove(db, id)
            record(db, id, doc.version, DELETED)
            this.checkRunning()
            return 'done'
          },
          'IMMEDIATE'
        )
      } finally {
        release()
      }
    }
    if (typeof told !== 'object') throw new Error("A deleted book isn't received")
    const waiting = this.report.waiting.length
    const outcome = await this.receive(id, told, { version: doc.version, device, local, copy: what === 'copy-and-receive', mark: !marked && !stopping })
    // The newest version is safe here now, so it can be taken off the service.
    return stopping && this.report.waiting.length === waiting ? 'again' : outcome
  }

  hashNow(id: string): string | null {
    const content = bookDoc.read(this.o.db, id, this.o.part)
    return content && bookDoc.hash(content)
  }

  // Sends the book, or what became of it, replacing version `over` (null: there's no document). Its
  // parts go first, so that a document never names parts the service doesn't have.
  async send(id: string, told: Told, over: string | null): Promise<Outcome> {
    const { db, remote, device, part } = this.o
    const content = typeof told === 'object' ? told : null
    const absent = content ? await this.absent(id, content) : []
    // First, in case this is interrupted: by the time it goes on, the book may be local-only or gone.
    if (!content || absent.length) cleanLater(db, id)
    for (const hash of absent) {
      this.checkRunning()
      const data = bookDoc.localPart(db, hash, part)
      if (!data) return 'again'
      await remote.putBlob(id, hash, data)
    }
    db.prepare('INSERT OR REPLACE INTO sync_sending (book, hash) VALUES (?1, ?2)').run(id, hashOf(told))
    const doc = { format: FORMAT, device, deleted: told === 'deleted', stopped: told === 'stopped', book: content }
    const version = await remote.putDoc(id, JSON.stringify(doc), over)
    if (version !== null) {
      recordTold(db, id, version, told)
      return 'done'
    }
    db.prepare('DELETE FROM sync_sending WHERE book = ?1').run(id)
    return 'again'
  }

  // The parts of the book's images that the service doesn't have, each once.
  async absent(id: string, content: Content): Promise<string[]> {
    const parts = new Set(content.images.flatMap((i) => i.parts))
    return parts.size ? [...parts.difference(await this.o.remote.blobs(id))].sort() : []
  }

  // Deletes a book's images from the service if it isn't synced anymore.
  async clean(id: string) {
    const { db, remote } = this.o
    this.checkRunning()
    // Still being sent, or what became of it elsewhere has yet to be applied here.
    if (books.marked(db, id)) return
    const doc = await remote.getDoc(id)
    let told: Told | null = null
    try {
      if (doc) ({ told } = parseDoc(id, doc.body))
    } catch {
      // It may name them; its own sync says what's wrong.
      return
    }
    if (typeof told !== 'object' || told === null) await remote.deleteBlobs(id)
    db.prepare('DELETE FROM sync_cleanup WHERE book = ?1').run(id)
  }

  // Books used to share their images on the service. Gives each synced book its own, once, and
  // then deletes the shared ones, among them those of books no longer synced.
  async moveImages() {
    const { db, remote, cache } = this.o
    if (state(db, 'images_by_book') !== null) return
    const versions = await remote.list()
    for (const id of versions.keys()) {
      if (id === LIBRARY) continue
      const doc = await remote.getDoc(id)
      if (!doc) return
      let told
      try {
        ;({ told } = parseDoc(id, doc.body))
      } catch {
        // Its images can't be known, so nothing may be deleted; its own sync says what's wrong.
        return
      }
      if (typeof told !== 'object') continue
      for (const part of await this.absent(id, told)) {
        await this.fetchPart(id, part)
        await remote.putBlob(id, part, readFileSync(join(cache, part)))
        rmSync(join(cache, part), { force: true })
      }
    }
    this.checkRunning()
    // Something changed meanwhile: it's looked at again next time.
    if (!libraryDoc.same([...(await remote.list())].sort(), [...versions].sort())) return
    await remote.deleteOldBlobs()
    setState(db, 'images_by_book', '1')
  }

  // Once the app quits, another copy of it may have been started and be showing the book, which
  // this one's claims don't cover: nothing may be changed here anymore.
  checkRunning() {
    if (this.o.host.cancelled()) throw new Error('Stopped')
  }

  // Replaces the book here, which was `local` when that was decided, by `theirs`; with `copy`,
  // what it was is kept as another book, synced if it was (snippets are merged instead). With `mark` the book is synced from now on.
  async receive(id: string, theirs: Content, how: { version: string; device: string; local: string | null; copy: boolean; mark: boolean }): Promise<Outcome> {
    const { db, host, cache, device, part } = this.o
    const { version, local, copy, mark } = how
    const wait = (): Outcome => {
      this.report.waiting.push({ book: id, device: how.device, changed: copy })
      return 'done'
    }
    // Don't download for a book that's open; it's claimed only once everything is here.
    const free = await host.claim(id)
    if (!free) return wait()
    free()
    const parts = bookDoc.missing(db, id, theirs)
    for (const hash of parts) await this.fetchPart(id, hash)

    const release = await host.claim(id)
    if (!release) return wait()
    let outcome: Outcome
    try {
      outcome = transaction(
        db,
        (): Outcome => {
          if (this.hashNow(id) !== local) return 'again'
          const merged =
            copy && id === books.SNIPPETS
              ? mergeSnippets(parseJson(state(db, id) ?? '[]') ?? [], bookDoc.read(db, id, part)?.entries ?? [], theirs.entries, device)
              : null
          if (copy && !merged) bookDoc.copy(db, id, `${books.title(db, id)} (from ${device})`)
          const cached = (hash: string) => readFileSync(join(cache, hash))
          bookDoc.replace(db, id, theirs, cached)
          if (mark) books.setSynced(db, id, true)
          if (this.hashNow(id) !== bookDoc.hash(theirs)) throw new Error("It didn't arrive intact, so it was left as it was.")
          recordTold(db, id, version, theirs)
          // It differs from what was just noted, so the next try sends it.
          if (merged) bookDoc.replace(db, id, { ...theirs, entries: merged }, cached)
          // Last, as writing a big book takes a while.
          this.checkRunning()
          if (local === null) this.received.add(id)
          return merged ? 'again' : 'done'
        },
        'IMMEDIATE'
      )
    } finally {
      release()
    }
    // A book that changed meanwhile still needs them; the next try finds them there.
    if (outcome === 'done' || value(db, 'SELECT version FROM sync_books WHERE book = ?1', id) === version) for (const hash of parts) rmSync(join(cache, hash), { force: true })
    return outcome
  }

  // Puts a part in the cache, from an image here if one has it.
  async fetchPart(id: string, hash: string) {
    const { db, remote, cache, part } = this.o
    const file = join(cache, hash)
    try {
      if (bookDoc.sha256(readFileSync(file)) === hash) return
    } catch {
      // Not there yet.
    }
    this.checkRunning()
    const data = bookDoc.localPart(db, hash, part) ?? (await remote.getBlob(id, hash))
    if (bookDoc.sha256(data) !== hash) throw new Error('An image arrived damaged. It will be tried again next time.')
    mkdirSync(cache, { recursive: true })
    writeFileSync(file, data)
  }

  async syncLibrary() {
    const { db, remote, mode } = this.o
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const doc = await remote.getDoc(LIBRARY)
      const theirs = doc && parseLibrary(doc.body)
      const merged = transaction(
        db,
        () => {
          const saved = state(db, LIBRARY)
          // Without a document there is nothing to compare the last sync with.
          const base: Library | null = theirs && saved ? parseJson(saved) : null
          const gone = new Set(ids(db, "SELECT book AS id FROM sync_books WHERE hash IN ('', 'stopped')"))
          const merged = libraryDoc.combine(base, libraryDoc.read(db), theirs ?? { sections: [], books: [] }, this.received, gone)
          if (mode === 'full') {
            libraryDoc.apply(db, merged)
            if (libraryDoc.same(theirs, merged)) setState(db, LIBRARY, JSON.stringify(merged))
            this.checkRunning()
          }
          return merged
        },
        'IMMEDIATE'
      )
      if (libraryDoc.same(theirs, merged)) return
      if ((await remote.putDoc(LIBRARY, JSON.stringify({ format: FORMAT, library: merged }), doc?.version ?? null)) !== null) {
        // When only sending, `merged` wasn't applied here, so it isn't what this device has.
        if (mode === 'full') setState(db, LIBRARY, JSON.stringify(merged))
        return
      }
    }
    throw new Error("The library's arrangement kept changing while it synced. It will be tried again next time.")
  }
}

// Parses a document, refusing those this version may not understand. `name` is used when they don't have a title.
function parseFormat(name: string, body: string): any {
  const json = parseJson(body)
  if (json?.format === FORMAT) return json
  if (json?.format > FORMAT) throw new Error(`"${json.book?.title ?? name}" was saved by a newer version of the app. Update the app to sync it.`)
  throw new Error(`"${name}" isn't something this app saved.`)
}

function parseLibrary(body: string): Library {
  const library = parseFormat("The library's arrangement", body).library
  const pairs = (list: unknown, second: (v: unknown) => boolean) => Array.isArray(list) && list.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && second(p[1]))
  const isText = (v: unknown) => typeof v === 'string'
  if (!pairs(library?.sections, isText) || !pairs(library.books, (v) => v === null || isText(v))) throw new Error('"The library\'s arrangement" isn\'t something this app saved.')
  return { sections: library.sections, books: library.books }
}

// The device that wrote the document, and what it says.
function parseDoc(id: string, body: string): { device: string; told: Told } {
  const { device, deleted, stopped = false, book } = parseFormat(id, body)
  const told = book && deleted === false && stopped === false ? bookDoc.parseContent(book) : !book && deleted === true && stopped === false ? 'deleted' : !book && deleted === false && stopped === true ? 'stopped' : null
  if (typeof device !== 'string' || !told) throw new Error(`"${id}" isn't something this app saved.`)
  return { device, told }
}
