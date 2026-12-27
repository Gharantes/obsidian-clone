import assert from 'node:assert/strict'
import { test } from 'node:test'
import { copy, hash, localPart, missing, parseContent, read, replace, sha256, type Content } from './bookDoc.ts'
import * as books from './books.ts'
import * as chats from './chats.ts'
import { value, type Db } from './db.ts'
import * as files from './files.ts'
import * as images from './images.ts'
import { bytes, testDb } from './testing.ts'

const P = 4

// Book "b" with some of everything.
function fullDb(): Db {
  const db = testDb()
  files.createNote(db, 'b', 'Part 1/One.md', 'first')
  files.createNote(db, 'b', 'Two.md', '![[Maps/a.png]]')
  files.createEntry(db, 'b', '', true)
  books.setTags(db, 'b', [{ name: 'Hero', color: '#30a46c' }])
  images.add(db, 'b', 'Maps', 'a.png', bytes('0123456789'))
  images.addFolder(db, 'b', 'Empty')
  books.setCover(db, 'b', 'Maps/a.png')
  chats.save(db, 'b', 'c1', 'Two.md', 'Chat', [{ role: 'user', text: 'hi' }])
  return db
}
const content = (db: Db) => read(db, 'b', P)!
const text = (data: Uint8Array | null) => data && Buffer.from(data).toString()

// Serves parts of these files.
const partsOf = (...all: string[]) => (hash: string) => {
  const part = all.flatMap((f) => f.match(/[^]{1,4}/g)!).find((c) => sha256(c) === hash)
  if (part === undefined) throw new Error('no such part')
  return bytes(part)
}

test('round trip', () => {
  const [from, to] = [fullDb(), testDb()]
  const c = content(from)
  assert.equal(c.images[0].parts.length, 3)
  assert.equal(c.entries.length, 4)
  assert.deepEqual(parseContent(JSON.parse(JSON.stringify(c))), c)
  assert.equal(missing(to, 'b', c).length, 3)
  replace(to, 'b', c, partsOf('0123456789'))
  assert.deepEqual(content(to), c)
  assert.equal(hash(content(to)), hash(c))
  assert.equal(text(images.get(to, 'b', 'Maps/a.png')), '0123456789')
  books.remove(to, 'b')
  replace(to, 'b', c, partsOf('0123456789'))
  assert.deepEqual(content(to), c, "a book that isn't here is made")
  assert.equal(chats.list(to, 'b')[0].note, 'Two.md')
  assert.equal(read(to, 'nope', P), null)
  assert.equal(text(localPart(to, sha256('89'), P)), '89')
  assert.equal(localPart(to, sha256('xx'), P), null)
})

test('hashes stay those of the older app', () => {
  const c = {
    title: 'Ação 😀', color: '#123456', cover: null, summary: '\x01\b\f\n\r\t\x1f"\\/\x7f\u2028', tags: [{ name: 'Hero', color: '#30a46c' }], entries: [['A', null], ['A/b.md', 'x']],
    folders: ['Maps'], images: [{ folder: 'Maps', name: 'a.png', size: 3, parts: [sha256('abc')] }], chats: [{ id: 'c', note: null, title: 'T', ts: 5, turns: '[]' }]
  }
  // What the Rust version made of it. Another hash here would make every synced book look changed.
  assert.equal(hash(parseContent(Object.fromEntries(Object.entries({ ...c, unknown: 1 }).reverse()))), '2f934bd39a029b8ea1832bda6608d11748f640726c317d10fb06e59f000081fc')
})

test('opening is not a change', () => {
  const db = fullDb()
  const before = hash(content(db))
  books.setOpen(db, 'b', true)
  books.reorder(db, books.createSection(db, 'Shelf'), ['b'])
  assert.equal(hash(content(db)), before)
  const seen = new Set([before])
  books.rename(db, 'b', 'Other')
  seen.add(hash(content(db)))
  files.write(db, 'b', 'Two.md', 'changed')
  seen.add(hash(content(db)))
  chats.save(db, 'b', 'c2', null, 'New', [])
  seen.add(hash(content(db)))
  assert.equal(seen.size, 4)
})

test('swapped names', () => {
  const db = testDb()
  images.add(db, 'b', '', 'a.png', bytes('aaaaaa'))
  images.add(db, 'b', '', 'b.png', bytes('bbbbbb'))
  db.exec("INSERT INTO thumbs VALUES ('b', '', 'a.png', NULL), ('b', '', 'b.png', NULL)")
  const c = content(db)
  c.images[0].name = 'b.png'
  c.images[1].name = 'a.png'
  c.images.reverse()
  replace(db, 'b', c, partsOf('aaaaaa', 'bbbbbb'))
  assert.equal(text(images.get(db, 'b', 'a.png')), 'bbbbbb')
  assert.equal(text(images.get(db, 'b', 'b.png')), 'aaaaaa')
  assert.equal(value(db, 'SELECT count(*) FROM thumbs'), 0)
  assert.deepEqual(content(db), c)
})

test('readded name', () => {
  const db = fullDb()
  const before = content(db)
  images.remove(db, 'b', 'Maps/a.png')
  images.add(db, 'b', 'Maps', 'a.png', bytes('other'))
  assert.notDeepEqual(content(db).images[0].parts, before.images[0].parts)
})

test('unchanged images are kept', () => {
  const db = fullDb()
  const c = { ...content(db), summary: 'New' }
  assert.deepEqual(missing(db, 'b', c), [])
  replace(db, 'b', c, () => assert.fail('asked for a part it has'))
  assert.deepEqual(content(db), c)
})

test('bad documents are refused', () => {
  const good = content(fullDb())
  const bad = (change: (c: any) => void) => {
    const c = structuredClone(good)
    change(c)
    assert.throws(() => parseContent(c), change.toString())
  }
  bad((c) => (c.title = 'a/b'))
  bad((c) => (c.entries[0][0] = '../x'))
  bad((c) => (c.entries[0][1] = 5))
  bad((c) => (c.folders[0] = 'a//b'))
  bad((c) => (c.images[0].folder = 'a//b'))
  bad((c) => (c.images[0].name = 'x/y.png'))
  bad((c) => (c.images[0].parts[0] = '../../secret'))
  bad((c) => (c.images[0].size = 1_000_000_001))
  bad((c) => delete c.chats)
  bad((c) => (c.chats[0].ts = '1'))
})

test('short parts fail', () => {
  for (const size of [9, 11]) {
    const c: Content = content(fullDb())
    c.images[0].size = size
    assert.throws(() => replace(testDb(), 'b', c, partsOf('0123456789')), /complete/)
  }
})

test('copy has everything', () => {
  const db = fullDb()
  const before = content(db)
  const id = copy(db, 'b', 'Book (from Desktop)')
  const c = read(db, id, P)!
  assert.equal(c.title, 'Book (from Desktop)')
  assert.notEqual(c.chats[0].id, before.chats[0].id, 'ids are unique across the library')
  assert.deepEqual({ ...c, title: before.title, chats: [{ ...c.chats[0], id: 'c1' }] }, before)
  assert.equal(text(images.get(db, id, 'Maps/a.png')), '0123456789')
  assert.deepEqual(content(db), before)
})
