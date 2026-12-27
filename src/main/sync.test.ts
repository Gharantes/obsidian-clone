import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import * as bookDoc from './bookDoc.ts'
import * as books from './books.ts'
import { rows } from './db.ts'
import * as files from './files.ts'
import * as images from './images.ts'
import * as libraryDoc from './libraryDoc.ts'
import { run, type Host, type Mode, type Report } from './sync.ts'
import { OFFLINE, type Remote } from './syncRemote.ts'
import { bytes } from './testing.ts'

const P = 4
const { SNIPPETS } = books

class FakeRemote implements Remote {
  docs = new Map<string, { version: string; body: string }>()
  // By "<book>/<hash>"; those from before they were kept by book have '' for the book.
  stored = new Map<string, Uint8Array>()
  versions = 0
  puts = 0
  gets = 0
  writes = 0
  // Fails putBlob or getBlob once this many have worked.
  putLimit = Infinity
  getLimit = Infinity
  deleteFails = false
  listFails = false
  // The next putDoc works, but its answer doesn't arrive.
  loseAnswer = false
  // Another device's document, which gets in just before the next putDoc.
  race: { id: string; body: unknown } | null = null

  async list() {
    if (this.listFails) throw new Error(OFFLINE)
    return new Map([...this.docs].map(([id, d]) => [id, d.version]))
  }
  async getDoc(id: string) {
    return this.docs.get(id) ?? null
  }
  async putDoc(id: string, body: string, base: string | null) {
    if (this.race) this.setDoc(this.race.id, 'raced', this.race.body)
    this.race = null
    if ((this.docs.get(id)?.version ?? null) !== base) return null
    this.writes++
    const version = `v${++this.versions}`
    this.docs.set(id, { version, body })
    if (this.loseAnswer) {
      this.loseAnswer = false
      throw new Error(OFFLINE)
    }
    return version
  }
  async blobs(id: string) {
    return new Set(this.held(id))
  }
  async deleteBlobs(id: string) {
    if (this.deleteFails) throw new Error(OFFLINE)
    for (const hash of this.held(id)) this.stored.delete(`${id}/${hash}`)
  }
  deleteOldBlobs = () => this.deleteBlobs('')
  async putBlob(id: string, hash: string, data: Uint8Array) {
    if (this.puts === this.putLimit) throw new Error('broken')
    this.puts++
    this.stored.set(`${id}/${hash}`, data)
  }
  async getBlob(id: string, hash: string) {
    if (this.gets === this.getLimit) throw new Error('broken')
    this.gets++
    const data = this.stored.get(`${id}/${hash}`) ?? this.stored.get(`/${hash}`)
    if (!data) throw new Error('no such blob')
    return data
  }

  // The hashes a book has.
  held = (id: string) => [...this.stored.keys()].filter((k) => k.startsWith(`${id}/`)).map((k) => k.slice(id.length + 1))
  calls = () => [this.writes, this.puts, this.gets]
  deleted = (id: string): boolean => JSON.parse(this.docs.get(id)!.body).deleted
  setDoc = (id: string, version: string, body: unknown) => void this.docs.set(id, { version, body: JSON.stringify(body) })
  holds = (text: string) => [...this.docs.values()].some((d) => d.body.includes(text))
}

const temp = mkdtempSync(join(tmpdir(), 'sync-'))
after(() => rmSync(temp, { recursive: true, force: true }))

// A computer: its library and which books are open.
class Device implements Host {
  name: string
  db = books.openDb(':memory:')
  open = new Set<string>()
  // Done to the next book claimed, as if from the library: that's after it was compared, and before
  // anything is downloaded.
  meanwhile: ((book: string) => void) | null = null
  // The app quits when a book is next claimed for the `n`th time.
  quitAtClaim = 0
  quit = false
  cache = mkdtempSync(join(temp, 'cache-'))

  constructor(name: string) {
    this.name = name
  }
  async claim(book: string) {
    if (this.quitAtClaim && !--this.quitAtClaim) this.quit = true
    this.meanwhile?.(book)
    this.meanwhile = null
    return this.open.has(book) ? null : () => {}
  }
  progress() {}
  cancelled = () => this.quit

  trySync = (remote: FakeRemote, { address = 'one', mode = 'full' as Mode, only = null as string | null } = {}) =>
    run({ db: this.db, remote, host: this, cache: this.cache, address, device: this.name, mode, only, part: P })
  async sync(remote: FakeRemote): Promise<Report> {
    const r = await this.trySync(remote)
    assert.deepEqual(r.errors, [])
    return r
  }
  // A book with a note and an image; its id.
  add(title: string): string {
    const id = books.create(this.db, title)
    files.createNote(this.db, id, 'Note.md', 'start')
    images.add(this.db, id, '', 'a.png', bytes(title))
    this.mark(id, true)
    return id
  }
  write = (id: string, text: string) => files.write(this.db, id, 'Note.md', text)
  text(id: string): string | null {
    return files.exists(this.db, id, 'Note.md') ? files.read(this.db, id, 'Note.md') : null
  }
  hash(id: string) {
    const content = bookDoc.read(this.db, id, P)
    return content && bookDoc.hash(content)
  }
  // Every book's title and note.
  all = () => books.list(this.db).map((b) => [b.title, this.text(b.id)] as const).sort((x, y) => (x[0] < y[0] ? -1 : 1))
  mark = (id: string, on: boolean) => books.setSynced(this.db, id, on)
  marked = (id: string) => books.marked(this.db, id)
  remove = (id: string) => books.remove(this.db, id)
  library = () => libraryDoc.read(this.db)
  snippet(path: string, text: string) {
    books.ensureSnippets(this.db)
    files.write(this.db, SNIPPETS, path, text)
  }
  snippets = () => bookDoc.read(this.db, SNIPPETS, P)?.entries ?? []
}

const offline = { message: OFFLINE }

// Two devices holding the same synced book.
async function pair() {
  const [remote, a, b] = [new FakeRemote(), new Device('A'), new Device('B')]
  const id = a.add('Book')
  await a.sync(remote)
  await b.sync(remote)
  assert.equal(b.text(id), 'start')
  return { remote, a, b, id }
}
const empty = () => ({ remote: new FakeRemote(), a: new Device('A'), b: new Device('B') })

// --- What the version alone tells ---

test('a new book is sent', async () => {
  const { remote, a } = empty()
  const id = a.add('Book')
  await a.sync(remote)
  assert.ok(!remote.deleted(id))
  assert.equal(remote.stored.size, 1)
})

test('a missing document deletes nothing', async () => {
  const { remote, a, id } = await pair()
  remote.docs.clear()
  remote.stored.clear()
  await a.sync(remote)
  assert.ok(a.text(id))
  assert.ok(remote.docs.has(id), 'it is sent again')
  assert.equal(remote.stored.size, 1, 'with its image')
})

test('a book missing on both sides is forgotten', async () => {
  const { remote, a, id } = await pair()
  remote.docs.clear()
  a.remove(id)
  await a.sync(remote)
  assert.ok(!remote.docs.has(id))
  assert.equal(rows(a.db, 'SELECT book FROM sync_books').length, 0)
})

test('second pass does nothing', async () => {
  const { remote, a, b } = await pair()
  const before = remote.calls()
  for (const d of [a, b, a]) await d.sync(remote)
  assert.deepEqual(remote.calls(), before)
})

test('changes travel both ways', async () => {
  const { remote, a, b, id } = await pair()
  a.write(id, 'from a')
  await a.sync(remote)
  await b.sync(remote)
  assert.equal(b.text(id), 'from a')
  b.write(id, 'from b')
  await b.sync(remote)
  await a.sync(remote)
  assert.deepEqual(a.all(), [['Book', 'from b']])
  assert.equal(remote.puts, 1, 'the image went once')
})

test('deleting travels', async () => {
  const { remote, a, b, id } = await pair()
  a.remove(id)
  await a.sync(remote)
  assert.ok(remote.deleted(id))
  await b.sync(remote)
  assert.deepEqual(b.all(), [])
  const before = remote.calls()
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(remote.calls(), before, 'and stays deleted')
})

// --- The document is new to this device ---

test('deleted there and never here is noted', async () => {
  const { remote, a, id } = await pair()
  a.remove(id)
  await a.sync(remote)
  const c = new Device('C')
  await c.sync(remote)
  assert.deepEqual(c.all(), [])
  assert.deepEqual(rows<any>(c.db, "SELECT book FROM sync_books WHERE hash = ''").map((r) => r.book), [id])
})

test('deleted there but changed here is sent again', async () => {
  const { remote, a, b, id } = await pair()
  a.remove(id)
  await a.sync(remote)
  b.write(id, 'more')
  await b.sync(remote)
  await a.sync(remote)
  assert.deepEqual(a.all(), [['Book', 'more']])
  assert.deepEqual(b.all(), a.all())
})

test('deleted here but changed there comes back', async () => {
  const { remote, a, b, id } = await pair()
  a.write(id, 'more')
  await a.sync(remote)
  b.remove(id)
  await b.sync(remote)
  assert.deepEqual(b.all(), [['Book', 'more']])
})

test('the same change on both is one book', async () => {
  const { remote, a, b, id } = await pair()
  a.write(id, 'same')
  b.write(id, 'same')
  await a.sync(remote)
  const before = remote.writes
  await b.sync(remote)
  assert.deepEqual(b.all(), [['Book', 'same']])
  assert.equal(remote.writes, before)
})

test('changed on both keeps both', async () => {
  const { remote, a, b, id } = await pair()
  a.write(id, 'from a')
  b.write(id, 'from b')
  await a.sync(remote)
  await b.sync(remote)
  assert.equal(b.text(id), 'from a')
  assert.deepEqual(b.all(), [['Book', 'from a'], ['Book (from B)', 'from b']])
  await b.sync(remote)
  await a.sync(remote)
  assert.deepEqual(a.all(), b.all())
  for (const book of books.list(a.db)) assert.equal(a.hash(book.id), b.hash(book.id))
})

// --- Whole libraries ---

test('empty computer receives everything', async () => {
  const { remote, a, b } = empty()
  const ids = ['One', 'Two', 'Three'].map((t) => a.add(t))
  books.reorder(a.db, books.createSection(a.db, 'Shelf'), ids.slice(0, 2))
  const before = a.library()
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(b.library(), before)
  await a.sync(remote)
  assert.deepEqual(a.library(), before)
  assert.deepEqual(a.all(), b.all())
  assert.equal(a.all().length, 3)
  for (const id of ids) assert.equal(a.hash(id), b.hash(id))
  assert.deepEqual(images.get(b.db, ids[0], 'a.png'), bytes('One'))
  assert.deepEqual(readdirSync(b.cache), [], 'downloads are cleared')
})

test('two libraries are joined', async () => {
  const { remote, a, b } = empty()
  a.add('From a')
  b.add('From b')
  for (const d of [a, b, a]) await d.sync(remote)
  assert.deepEqual(a.all(), [['From a', 'start'], ['From b', 'start']])
  assert.deepEqual(a.all(), b.all())
  assert.deepEqual(a.library(), b.library())
})

test('rearranging travels', async () => {
  const { remote, a, b, id } = await pair()
  const shelf = books.createSection(a.db, 'Shelf')
  books.reorder(a.db, shelf, [id])
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(b.library(), a.library())
  books.removeSection(b.db, shelf)
  await b.sync(remote)
  await a.sync(remote)
  assert.deepEqual(books.sections(a.db), [])
})

// --- Only marked books ---

test('local-only books stay here', async () => {
  const { remote, a, b } = await pair()
  const own = a.add('Private')
  a.mark(own, false)
  const before = remote.calls()
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(remote.calls(), before)
  assert.ok(!remote.holds('Private') && !remote.holds(own), 'not even in the arrangement')
  assert.deepEqual(b.all(), [['Book', 'start']])
  a.remove(own)
  await a.sync(remote)
  assert.deepEqual(remote.calls(), before)
})

test('a received book is synced', async () => {
  const { b, id } = await pair()
  assert.ok(b.marked(id))
})

test('stopping keeps every copy', async () => {
  const { remote, a, b, id } = await pair()
  a.mark(id, false)
  await a.sync(remote)
  assert.ok(!remote.holds('start') && !remote.holds('Book'))
  b.write(id, 'from b')
  await b.sync(remote)
  assert.deepEqual([a.all(), b.all()], [[['Book', 'start']], [['Book', 'from b']]])
  assert.ok(!a.marked(id) && !b.marked(id))
  const before = remote.calls()
  a.remove(id)
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual([b.all().length, remote.calls()], [1, before])
})

test('stopped then deleted before syncing', async () => {
  const { remote, a, b, id } = await pair()
  a.mark(id, false)
  a.remove(id)
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(a.all(), [])
  assert.deepEqual(b.all(), [['Book', 'start']])
  assert.ok(!b.marked(id))
})

test('stopping first gets what is newer', async () => {
  const { remote, a, b, id } = await pair()
  b.write(id, 'from b')
  await b.sync(remote)
  a.mark(id, false)
  await a.sync(remote)
  assert.deepEqual(a.all(), [['Book', 'from b']])
  assert.ok(!a.marked(id) && !remote.holds('from b'))
  // While it's open there's nothing to replace it with yet, so it isn't stopped either.
  a.mark(id, true)
  await a.sync(remote)
  await b.sync(remote)
  b.write(id, 'more')
  await b.sync(remote)
  a.mark(id, false)
  a.open.add(id)
  assert.equal((await a.sync(remote)).waiting.length, 1)
  assert.ok(remote.holds('more'))
  a.open.clear()
  await a.sync(remote)
  assert.ok(!remote.holds('more'))
  assert.equal(a.text(id), 'more')
})

test('synced again with the same content', async () => {
  const { remote, a, b, id } = await pair()
  a.mark(id, false)
  await a.sync(remote)
  await b.sync(remote)
  a.mark(id, true)
  await a.sync(remote)
  await b.sync(remote)
  assert.ok(b.marked(id))
  assert.deepEqual(b.all(), [['Book', 'start']])
  a.write(id, 'more')
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(b.all(), [['Book', 'more']])
})

test('synced again with other content keeps the local one', async () => {
  const { remote, a, b, id } = await pair()
  a.mark(id, false)
  await a.sync(remote)
  await b.sync(remote)
  b.write(id, 'my own')
  a.mark(id, true)
  for (const d of [a, b, a]) await d.sync(remote)
  assert.deepEqual(b.all(), [['Book', 'start'], ['Book (from B)', 'my own']])
  assert.deepEqual(a.all(), [['Book', 'start']])
  assert.ok(b.marked(id) && !remote.holds('my own'), 'what was local-only stays so')
})

test('deleted there while stopped here', async () => {
  const { remote, a, b, id } = await pair()
  a.remove(id)
  await a.sync(remote)
  b.mark(id, false)
  await b.sync(remote)
  assert.deepEqual(b.all(), [['Book', 'start']])
})

test('stopped during a sync', async () => {
  const one = await pair()
  one.a.write(one.id, 'from a')
  await one.a.sync(one.remote)
  one.b.meanwhile = (book) => one.b.mark(book, false)
  await one.b.sync(one.remote)
  assert.ok(!one.b.marked(one.id))
  await one.b.sync(one.remote)
  assert.ok(!one.remote.holds('from a'))

  const two = await pair()
  two.a.remove(two.id)
  await two.a.sync(two.remote)
  two.b.meanwhile = (book) => two.b.mark(book, false)
  await two.b.sync(two.remote)
  assert.ok(two.b.text(two.id))
})

test('a lost answer to stopping', async () => {
  const { remote, a, b, id } = await pair()
  a.mark(id, false)
  remote.loseAnswer = true
  await assert.rejects(a.trySync(remote), offline)
  a.mark(id, true)
  await a.sync(remote)
  await b.sync(remote)
  assert.ok(a.marked(id) && b.marked(id) && !remote.deleted(id))
  assert.deepEqual(b.all(), [['Book', 'start']])
})

test('quitting sends that it stopped and changes nothing here', async () => {
  const { remote, a, b, id } = await pair()
  a.mark(id, false)
  await a.trySync(remote, { mode: 'send' })
  assert.ok(!remote.holds('start'))
  await b.trySync(remote, { mode: 'send' })
  assert.ok(b.marked(id))
  await b.sync(remote)
  assert.ok(!b.marked(id))
})

// --- Images on the service ---

for (const how of ['stopping', 'deleting'])
  test(`${how} deletes its images only`, async () => {
    const { remote, a, b, id } = await pair()
    // Another book with the very same image.
    const other = a.add('Book')
    await a.sync(remote)
    assert.equal(remote.stored.size, 2)
    if (how === 'deleting') a.remove(id)
    else a.mark(id, false)
    await a.sync(remote)
    assert.equal(remote.held(id).length, 0)
    assert.equal(remote.held(other).length, 1)
    await b.sync(remote)
    assert.equal(b.hash(other), a.hash(other))
    assert.equal(b.hash(id) === null, how === 'deleting', 'a stopped book keeps its images here')
  })

test('synced again sends its images again', async () => {
  const { remote, a, id } = await pair()
  a.mark(id, false)
  await a.sync(remote)
  a.mark(id, true)
  await a.sync(remote)
  const c = new Device('C')
  await c.sync(remote)
  assert.ok(c.hash(id))
  assert.equal(c.hash(id), a.hash(id))
})

test('interrupted deletion of images is tried again', async () => {
  const { remote, a, id } = await pair()
  a.remove(id)
  remote.deleteFails = true
  await assert.rejects(a.trySync(remote), offline)
  assert.ok(remote.deleted(id) && remote.held(id).length)
  remote.deleteFails = false
  await a.sync(remote)
  assert.equal(remote.held(id).length, 0)
})

for (const how of ['stopped', 'deleted'])
  test(`${how} before it was all sent`, async () => {
    const { remote, a } = empty()
    const id = a.add('Book')
    images.add(a.db, id, '', 'b.png', bytes('more'))
    remote.putLimit = 1
    await a.trySync(remote)
    assert.equal(remote.held(id).length, 1)
    if (how === 'deleted') a.remove(id)
    else a.mark(id, false)
    await a.sync(remote)
    assert.equal(remote.held(id).length, 0)
  })

test("shared images become each book's own", async () => {
  const { remote, a, b, id } = await pair()
  const [hash] = remote.held(id)
  // As it was before, with an image left by a book that's gone.
  const share = () => {
    remote.stored.set(`/${hash}`, remote.stored.get(`${id}/${hash}`)!).set('/left', bytes('x'))
    remote.stored.delete(`${id}/${hash}`)
  }
  share()
  a.db.exec("DELETE FROM sync_state WHERE key = 'images_by_book'")
  // One document that can't be read: its images may be among them.
  remote.setDoc('0new', 'x', { format: 2 })
  await a.trySync(remote)
  assert.equal(remote.held('').length, 2)
  remote.docs.delete('0new')
  await a.sync(remote)
  assert.deepEqual([remote.held('').length, remote.held(id).length], [0, 1])
  // By a device without the book, which gets it from the shared ones.
  share()
  const c = new Device('C')
  await c.sync(remote)
  assert.equal(c.hash(id), b.hash(id))
  assert.deepEqual([remote.held('').length, remote.held(id).length], [0, 1])
})

// --- Interruptions and changes meanwhile ---

test('interrupted send resumes', async () => {
  const { remote, a } = empty()
  const id = books.create(a.db, 'Book')
  a.mark(id, true)
  for (const n of ['1', '2', '3', '4', '5']) images.add(a.db, id, '', `${n}.png`, bytes(n))
  remote.putLimit = 2
  assert.deepEqual((await a.trySync(remote)).errors, ['"Book": broken'])
  assert.ok(!remote.docs.has(id))
  remote.putLimit = Infinity
  await a.sync(remote)
  assert.equal(remote.puts, 5, "the first two weren't sent again")
  assert.ok(remote.docs.has(id))
})

test('interrupted receive changes nothing', async () => {
  const { remote, a, b, id } = await pair()
  images.add(a.db, id, '', 'b.png', bytes('12345678abcd'))
  a.write(id, 'more')
  await a.sync(remote)
  const before = b.hash(id)
  remote.gets = 0
  remote.getLimit = 1
  assert.equal((await b.trySync(remote)).errors.length, 1)
  assert.equal(b.hash(id), before)
  remote.getLimit = Infinity
  await b.sync(remote)
  assert.equal(remote.gets, 3, "the first part wasn't fetched again")
  assert.equal(b.hash(id), a.hash(id))
})

test('edited while downloading', async () => {
  const { remote, a, b, id } = await pair()
  images.add(a.db, id, '', 'b.png', bytes('new'))
  await a.sync(remote)
  b.meanwhile = (book) => books.rename(b.db, book, 'Renamed')
  await b.sync(remote)
  assert.deepEqual(b.all(), [['Book', 'start'], ['Renamed (from B)', 'start']])
  assert.ok(images.get(b.db, id, 'b.png'))
  assert.deepEqual(readdirSync(b.cache), [])
})

test('refused write is decided again', async () => {
  const { remote, a, b, id } = await pair()
  a.write(id, 'from a')
  // What `a` sends, put in place just before `b` writes.
  remote.race = { id, body: { format: 1, device: 'A', deleted: false, stopped: false, book: bookDoc.read(a.db, id, P) } }
  b.write(id, 'from b')
  await b.sync(remote)
  assert.deepEqual(b.all(), [['Book', 'from a'], ['Book (from B)', 'from b']])
})

test('open book waits', async () => {
  const { remote, a, b, id } = await pair()
  images.add(a.db, id, '', 'b.png', bytes('new'))
  a.write(id, 'from a')
  await a.sync(remote)
  b.open.add(id)
  const { gets } = remote
  assert.deepEqual((await b.sync(remote)).waiting, [{ book: id, device: 'A', changed: false }])
  assert.deepEqual([b.text(id), remote.gets], ['start', gets])
  b.write(id, 'from b')
  assert.ok((await b.sync(remote)).waiting[0].changed)
  b.write(id, 'start')
  b.open.clear()
  assert.deepEqual((await b.sync(remote)).waiting, [])
  assert.deepEqual(b.all(), [['Book', 'from a']])
})

test('an open book is sent', async () => {
  const { remote, a, b, id } = await pair()
  a.open.add(id)
  a.write(id, 'typing')
  await a.sync(remote)
  await b.sync(remote)
  assert.equal(b.text(id), 'typing')
})

test('a book deleted there stays while open', async () => {
  const { remote, a, b, id } = await pair()
  a.remove(id)
  await a.sync(remote)
  b.open.add(id)
  await b.sync(remote)
  assert.ok(b.text(id))
  b.open.clear()
  await b.sync(remote)
  assert.equal(b.text(id), null)
})

test('quitting only sends', async () => {
  const { remote, a, b, id } = await pair()
  const other = a.add('Other')
  a.write(id, 'from a')
  await a.sync(remote)
  const fresh = b.add('New')
  const before = b.library()
  await b.trySync(remote, { mode: 'send' })
  assert.deepEqual([b.text(id), b.text(other)], ['start', null])
  assert.deepEqual(b.library(), before)
  assert.ok(remote.docs.has(fresh))
  await b.sync(remote)
  await a.sync(remote)
  assert.deepEqual(a.all(), [['Book', 'from a'], ['New', 'start'], ['Other', 'start']])
  assert.deepEqual(a.all(), b.all())
})

test('only one book', async () => {
  const { remote, a, b, id } = await pair()
  const other = a.add('Other')
  a.write(id, 'from a')
  await a.sync(remote)
  const before = remote.calls()
  b.add('Unsent')
  await b.trySync(remote, { only: id })
  assert.deepEqual([b.text(id), b.text(other)], ['from a', null])
  assert.deepEqual(remote.calls(), before)
})

test('quitting stops a book about to be replaced', async () => {
  const { remote, a, b, id } = await pair()
  a.write(id, 'from a')
  await a.sync(remote)
  // The second claim is the one after downloading.
  b.quitAtClaim = 2
  await b.trySync(remote)
  assert.equal(b.text(id), 'start', 'the app may be open again by now, showing it')
  b.quit = false
  await b.sync(remote)
  assert.equal(b.text(id), 'from a')
})

test('quitting stops a book about to be deleted', async () => {
  const { remote, a, b, id } = await pair()
  a.remove(id)
  await a.sync(remote)
  b.quitAtClaim = 1
  await b.trySync(remote)
  assert.ok(b.text(id))
})

test('a lost answer is not a conflict', async () => {
  const { remote, a, b, id } = await pair()
  a.write(id, 'one')
  remote.loseAnswer = true
  await assert.rejects(a.trySync(remote), offline)
  a.write(id, 'one two')
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(a.all(), [['Book', 'one two']])
  assert.deepEqual(b.all(), a.all())
  // Deleting after one, too.
  a.write(id, 'three')
  remote.loseAnswer = true
  await assert.rejects(a.trySync(remote), offline)
  a.remove(id)
  await a.sync(remote)
  assert.ok(remote.deleted(id))
})

test("someone else's change after a lost answer is a conflict", async () => {
  const { remote, a, b, id } = await pair()
  a.write(id, 'one')
  remote.loseAnswer = true
  await assert.rejects(a.trySync(remote), offline)
  await b.sync(remote)
  b.write(id, 'from b')
  await b.sync(remote)
  a.write(id, 'one two')
  await a.sync(remote)
  assert.deepEqual(a.all(), [['Book', 'from b'], ['Book (from A)', 'one two']])
})

// --- Things that must stop it ---

test('newer format is left alone', async () => {
  const { remote, b, id } = await pair()
  remote.setDoc(id, 'x', { format: 2, book: { title: 'Book' } })
  b.write(id, 'mine')
  assert.deepEqual((await b.trySync(remote)).errors, ['"Book" was saved by a newer version of the app. Update the app to sync it.'])
  assert.equal(remote.docs.get(id)!.version, 'x')
  assert.deepEqual(b.all(), [['Book', 'mine']])
})

test('one bad book does not stop the rest', async () => {
  const { remote, a, b } = await pair()
  remote.setDoc('0bad', 'x', { format: 1, device: 'A', deleted: false, book: null })
  a.add('Other')
  assert.equal((await a.trySync(remote)).errors.length, 1)
  assert.equal((await b.trySync(remote)).errors.length, 1)
  assert.equal(b.all().length, 2)
})

test('a damaged image is refused', async () => {
  const { remote, a, b } = empty()
  a.add('Book')
  await a.sync(remote)
  for (const key of remote.stored.keys()) remote.stored.set(key, bytes('evil'))
  assert.equal((await b.trySync(remote)).errors.length, 1)
  assert.deepEqual(b.all(), [])
})

test('failed list changes nothing', async () => {
  const { remote, a, id } = await pair()
  remote.listFails = true
  a.write(id, 'more')
  await assert.rejects(a.trySync(remote), offline)
  assert.deepEqual(a.all(), [['Book', 'more']])
  remote.listFails = false
  await a.sync(remote)
  assert.ok(!remote.deleted(id))
})

test('another address starts over', async () => {
  const { a, id } = await pair()
  const other = new FakeRemote()
  await a.trySync(other, { address: 'two' })
  assert.ok(a.text(id))
  assert.ok(!other.deleted(id))
  assert.equal(other.stored.size, 1)
})

test('a document from the older app, without `stopped`, is read', async () => {
  const { remote, b, id } = await pair()
  const { stopped: _, ...doc } = JSON.parse(remote.docs.get(id)!.body)
  doc.book.entries = [['Note.md', 'older']]
  remote.setDoc(id, 'old-app', doc)
  await b.sync(remote)
  assert.equal(b.text(id), 'older')
})

// --- Snippets ---

test('snippets sync unlisted', async () => {
  const { remote, a, b } = empty()
  a.snippet('Oath.md', 'I swear')
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(b.snippets(), [['Oath.md', 'I swear']])
  assert.deepEqual(b.all(), [])
  const before = remote.calls()
  await a.sync(remote)
  await b.sync(remote)
  assert.deepEqual(remote.calls(), before)
})

test('snippets made on both are joined', async () => {
  const { remote, a, b } = empty()
  a.snippet('One.md', '1')
  b.snippet('Two.md', '2')
  for (const d of [a, b, a]) await d.sync(remote)
  assert.deepEqual(a.snippets(), [['One.md', '1'], ['Two.md', '2']])
  assert.deepEqual(b.snippets(), a.snippets())
  assert.deepEqual(b.all(), [], 'no copy of the book')
})

test('snippets changed on both are merged', async () => {
  const { remote, a, b } = empty()
  for (const name of ['Both.md', 'Gone.md', 'Here.md', 'Kept.md', 'There.md']) a.snippet(name, 'old')
  await a.sync(remote)
  await b.sync(remote)
  for (const name of ['Both.md', 'There.md', 'Kept.md']) a.snippet(name, 'from a')
  for (const name of ['Both.md', 'Here.md']) b.snippet(name, 'from b')
  files.remove(b.db, SNIPPETS, 'Gone.md')
  files.remove(b.db, SNIPPETS, 'Kept.md')
  for (const d of [a, b, a]) await d.sync(remote)
  const all = [['Both (from B).md', 'from b'], ['Both.md', 'from a'], ['Here.md', 'from b'], ['Kept.md', 'from a'], ['There.md', 'from a']]
  assert.deepEqual(b.snippets(), all)
  assert.deepEqual(a.snippets(), all)
})

test('a snippet added to a folder deleted elsewhere keeps it', async () => {
  const { remote, a, b } = empty()
  books.ensureSnippets(a.db)
  files.createNote(a.db, SNIPPETS, 'F/Old.md', 'old')
  await a.sync(remote)
  await b.sync(remote)
  files.remove(a.db, SNIPPETS, 'F')
  b.snippet('F/New.md', 'new')
  for (const d of [a, b, a]) await d.sync(remote)
  assert.deepEqual(a.snippets(), [['F', null], ['F/New.md', 'new']])
  assert.deepEqual(b.snippets(), a.snippets())
})

test('snippets deleted as a book elsewhere are sent again', async () => {
  const { remote, a } = empty()
  a.snippet('One.md', '1')
  await a.sync(remote)
  remote.setDoc(SNIPPETS, 'old-app', { format: 1, device: 'Old', deleted: true, book: null })
  await a.sync(remote)
  assert.deepEqual(a.snippets(), [['One.md', '1']])
  assert.ok(!remote.deleted(SNIPPETS))
  assert.ok(existsSync(a.cache))
})
