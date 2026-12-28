import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { exportZip, importFolder, importZip } from './archive.ts'
import * as books from './books.ts'
import * as chats from './chats.ts'
import { rows, value } from './db.ts'
import * as files from './files.ts'
import * as images from './images.ts'
import { bytes, PNG, tempDir, testDb } from './testing.ts'

test('image parts follow images', () => {
  const db = testDb()
  images.add(db, 'b', '', 'a.png', bytes('one'))
  db.exec("INSERT INTO image_parts VALUES ('b', '', 'a.png', '[]'); INSERT INTO sync_books VALUES ('b', 'v1', 'h')")
  const names = () => rows<any>(db, 'SELECT name FROM image_parts').map((r) => r.name)
  images.rename(db, 'b', 'a.png', 'c.png')
  assert.deepEqual(names(), ['c.png'])
  images.remove(db, 'b', 'c.png')
  assert.deepEqual(names(), [])
  books.remove(db, 'b')
  assert.equal(value(db, 'SELECT count(*) FROM sync_books'), 1, 'tells a deleted book from one never seen')
})

test('books', () => {
  const db = testDb()
  const id = books.create(db, '  My Novel ', '#123456')
  assert.throws(() => books.create(db, 'a/b'), /Names cannot/, 'no path separators')
  assert.equal(books.title(db, id), 'My Novel')

  books.rename(db, id, 'Saga')
  books.setColor(db, id, '#abcdef')
  books.setSummary(db, id, 'A long tale.')
  assert.equal(books.get(db, id).summary, 'A long tale.')
  assert.deepEqual(books.get(db, id).tags, [])
  const tags = [{ name: 'Hero', color: '#30a46c' }, { name: 'Villain', color: '#e5484d' }]
  books.setTags(db, id, tags)
  assert.deepEqual(books.get(db, id).tags, tags)
  books.setOpen(db, id, true)
  assert.deepEqual(books.openIds(db), [id])
  files.write(db, id, 'Intro.md', 'hi')
  const first = books.list(db)[0]
  assert.deepEqual([first.title, first.color, first.notes, first.synced], ['Saga', '#abcdef', 1, false])

  const other = books.create(db, 'Sequel')
  const order = () => books.list(db).map((b) => b.id).slice(0, 2)
  assert.deepEqual(order(), [other, id], 'new books come first')
  books.reorder(db, null, [id, other])
  books.setOpen(db, other, true)
  assert.deepEqual(order(), [id, other], 'the order stays when a book is opened')

  assert.throws(() => books.createSection(db, '  '), /name/)
  const shelf = books.createSection(db, 'Shelf')
  const later = books.createSection(db, 'Later')
  books.renameSection(db, shelf, ' Favorites ')
  assert.deepEqual(books.sections(db).map((s) => ({ ...s })), [{ id: shelf, title: 'Favorites', folded: false }, { id: later, title: 'Later', folded: false }])
  books.foldSection(db, later, true)
  books.reorderSections(db, [later, shelf])
  assert.deepEqual(books.sections(db).map((s) => [s.id, s.folded]), [[later, true], [shelf, false]])
  books.reorder(db, shelf, [other])
  assert.equal(books.get(db, other).section, shelf)
  assert.equal(books.get(db, id).section, null, 'other books stay where they are')
  books.removeSection(db, shelf)
  assert.equal(books.get(db, other).section, null, "a deleted section's books go back to the top")

  books.remove(db, id)
  assert.throws(() => books.title(db, id), /Book not found/)
  assert.throws(() => files.read(db, id, 'Intro.md'), /not found/, 'notes go with the book')
})

test('folder notes become ordinary notes', (t) => {
  const file = join(tempDir(t), 'db.sqlite')
  let db = books.openDb(file)
  db.exec("INSERT INTO books (id, title, color, ts) VALUES ('b', 'Book', '#000', 0)")
  for (const [path, text] of [
    ['A', null],
    ['A/A.md', ''],
    ['B', null],
    ['B/B.md', '<!-- section: text -->\nIntro\n<!-- section: index -->'],
    ['B/Scene.md', '<!-- section: text -->'],
    ['C.md', '']
  ])
    db.prepare("INSERT INTO entries (book, path, text) VALUES ('b', ?, ?)").run(path, text)
  db.exec('PRAGMA user_version = 0') // as before the migration
  db.close()
  db = books.openDb(file)
  assert.throws(() => files.read(db, 'b', 'A/A.md'), 'empty folder notes go')
  assert.equal(files.read(db, 'b', 'B/B.md'), 'Intro', 'others lose their section markers')
  assert.equal(files.read(db, 'b', 'B/Scene.md'), '<!-- section: text -->', 'other notes are left alone')
  assert.equal(files.read(db, 'b', 'C.md'), '')
  // It runs once: a note named like its folder made afterwards stays.
  files.write(db, 'b', 'A/A.md', '')
  db.close()
  db = books.openDb(file)
  assert.equal(files.read(db, 'b', 'A/A.md'), '')
  db.close()
})

test('old chats get a note', (t) => {
  const file = join(tempDir(t), 'db.sqlite')
  const turns = [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok', notes: ['Gone.md', 'Here.md'] }]
  const asked = [{ role: 'user', text: 'hi' }]
  let db = books.openDb(file)
  db.exec(`DROP TABLE chats;
    CREATE TABLE chats (
      book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, id TEXT NOT NULL, title TEXT NOT NULL, ts INTEGER NOT NULL,
      turns TEXT NOT NULL, PRIMARY KEY (book, id)
    );
    INSERT INTO books (id, title, color, ts) VALUES ('b', 'Book', '#000', 0);
    INSERT INTO entries (book, path, text) VALUES ('b', 'Here.md', '');`)
  for (const [id, ts, text] of [['c1', 3, JSON.stringify(turns)], ['c2', 2, JSON.stringify(asked)], ['bad', 1, '']])
    db.prepare("INSERT INTO chats (book, id, title, ts, turns) VALUES ('b', ?, 'T', ?, ?)").run(id, ts, text)
  db.close()
  for (let i = 0; i < 2; i++) {
    db = books.openDb(file)
    const all = chats.list(db, null).map((c) => [c.id, c.ts, c.book, c.note])
    assert.deepEqual(all, [['c1', 3, 'b', 'Here.md'], ['c2', 2, 'b', null], ['bad', 1, 'b', null]], "the first changed note that's still there")
    assert.deepEqual(chats.get(db, 'c1'), turns)
    assert.deepEqual(chats.get(db, 'c2'), asked)
    db.close()
  }
})

test('import and export', async (t) => {
  const db = testDb()
  const dir = join(tempDir(t), 'Old Book')
  mkdirSync(join(dir, 'Part 1/Scenes'), { recursive: true })
  writeFileSync(join(dir, '.book.json'), '{"color":"#123456","cover":"Map.png","summary":"Old tale.","tags":["Magic",{"name":"War","color":"#0090ff"}]}')
  for (const f of ['Part 1/Part 1.md', 'Part 1/Scenes/Scene.md', 'notes.txt', '.hidden.md']) writeFileSync(join(dir, f), f)
  writeFileSync(join(dir, 'Part 1/Map.png'), PNG)
  writeFileSync(join(dir, 'Intro.md'), '![[Map.png]]')
  writeFileSync(join(dir, 'Broken.md'), bytes('\xff\xfe'))

  const id = importFolder(db, dir)
  const book = books.get(db, id)
  assert.deepEqual([book.title, book.color, book.notes, book.summary], ['Old Book', '#123456', 3, 'Old tale.'], 'skips other files, dot-files and what is not text')
  const tags = [{ name: 'Magic', color: books.COVERS[0] }, { name: 'War', color: '#0090ff' }]
  assert.deepEqual(book.tags, tags, 'plain names (tags saved before colors) get a palette color')
  assert.equal(book.cover, 'Part 1/Map.png', 'a cover named without its folder is pointed at its path')
  assert.deepEqual(images.get(db, id, 'Part 1/Map.png'), PNG, 'images are known by path')
  assert.deepEqual(images.list(db, id).images, [['Map.png', 'Part 1']], "keeps the image's folder")
  images.createFolder(db, id, 'Part 1', 'Empty')

  const zip = `${dir}.zip`
  await exportZip(db, id, zip)
  const copy = await importZip(db, zip)
  assert.deepEqual(files.listTree(db, copy), files.listTree(db, id), 'round-trips the tree')
  assert.equal(files.read(db, copy, 'Part 1/Scenes/Scene.md'), 'Part 1/Scenes/Scene.md')
  assert.equal(files.read(db, id, 'Intro.md'), '![[Part 1/Map.png]]', 'Obsidian-style embeds get the folder')
  assert.equal(files.read(db, copy, 'Intro.md'), '![[Part 1/Map.png]]')
  const { title, summary, tags: copied, cover } = books.get(db, copy)
  assert.deepEqual([title, summary, copied, cover], ['Old Book', 'Old tale.', tags, 'Part 1/Map.png'])
  assert.deepEqual(images.get(db, copy, 'Part 1/Map.png'), PNG, 'round-trips images')
  assert.deepEqual(images.list(db, copy), images.list(db, id), 'and their folders')
})

test('chats are exported', async (t) => {
  const db = testDb()
  const turns = [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok', notes: ['A.md'] }]
  files.write(db, 'b', 'A.md', '')
  chats.save(db, 'b', 'c', 'A.md', 'Hi', turns)
  chats.save(db, null, 'free', null, 'Ideas', turns)
  chats.save(db, 'b', 'odd', null, 'Odd', [{ role: 'robot' }])
  const zip = join(tempDir(t), 'Book.zip')
  await exportZip(db, 'b', zip)
  const was = chats.list(db, 'b').find((c) => c.id === 'c')!
  for (let i = 0; i < 2; i++) {
    const got = chats.list(db, await importZip(db, zip))
    assert.equal(got.length, 1, "only the book's readable chats")
    assert.deepEqual([got[0].title, got[0].ts, got[0].note], [was.title, was.ts, was.note])
    assert.notEqual(got[0].id, was.id)
    assert.deepEqual(chats.get(db, got[0].id), turns)
  }
  assert.equal(chats.list(db, 'b').length, 2, 'the original keeps its chats')
})

test('damaged chats are skipped', (t) => {
  const db = testDb()
  const dir = tempDir(t)
  const chatsIn = (json: string) => {
    writeFileSync(join(dir, '.chats.json'), json)
    return chats.list(db, importFolder(db, dir)).length
  }
  assert.equal(chatsIn('not json'), 0)
  const good = { title: 'Good', ts: 1, note: null, turns: [{ role: 'user', text: 'hi' }] }
  assert.equal(chatsIn(JSON.stringify([good, { title: 'No turns', ts: 1 }, { title: 'Bad', ts: 1, turns: [{ role: 'robot' }] }])), 1)
})

test('a zip that is not one leaves no book', async (t) => {
  const db = testDb()
  const file = join(tempDir(t), 'x.zip')
  writeFileSync(file, 'hello')
  await assert.rejects(importZip(db, file))
  assert.equal(books.list(db).length, 1)
})
