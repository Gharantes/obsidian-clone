import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import * as books from './books.ts'
import * as files from './files.ts'
import { parseB64, parseCloudflare } from './imageApi.ts'
import { add, createFolder, importImage, importInto, info, isImageName, isVideoName, kind, list, listAll, moveFolder, moveTo, parseRange, RANGE_CHUNK, readRange, remove, removeFolder, rename, resolveNames } from './images.ts'
import { bytes, PNG, tempDir, testDb } from './testing.ts'

const coverOf = (db: books.Book[]) => db[0].cover

test('rename updates embeds and cover', () => {
  const db = testDb()
  add(db, 'b', 'Maps', 'Map.png', PNG)
  add(db, 'b', 'Maps', 'Other.png', PNG)
  add(db, 'b', '', 'Map.png', PNG)
  books.setCover(db, 'b', 'Maps/Map.png')
  files.write(db, 'b', 'Note.md', '![[Maps/Map.png]] and ![[Maps/Map.png|alt]], not ![[Map.png]] or ![[Maps/Map.png.png]]')

  assert.equal(rename(db, 'b', 'Maps/Map.png', 'World'), 'Maps/World.png', 'keeps the extension and folder')
  assert.equal(files.read(db, 'b', 'Note.md'), '![[Maps/World.png]] and ![[Maps/World.png|alt]], not ![[Map.png]] or ![[Maps/Map.png.png]]')
  assert.equal(coverOf(books.list(db)), 'Maps/World.png')
  assert.throws(() => rename(db, 'b', 'Maps/World.png', 'Other.png'), /already exists/)
  assert.equal(rename(db, 'b', 'Map.png', 'World.png'), 'World.png', 'only the same folder clashes')
  assert.throws(() => rename(db, 'b', 'World.png', 'a/b'))
  assert.throws(() => rename(db, 'b', 'gone.png', 'x.png'), /no longer exists/)
})

test("lists every book's images", () => {
  const db = testDb()
  const other = books.create(db, 'Other')
  add(db, 'b', 'Maps', 'a.png', PNG)
  add(db, 'b', '', 'z.png', PNG)
  add(db, other, '', 'Map.png', PNG)
  assert.deepEqual(listAll(db), { b: [['z.png', ''], ['a.png', 'Maps']], [other]: [['Map.png', '']] })
})

test('folders', () => {
  const db = testDb()
  const folders = () => list(db, 'b').folders
  const images = () => list(db, 'b').images.map(([n, f]) => files.joinRel(f, n))

  assert.equal(importImage(db, 'b', '', 'Map.png', PNG), 'Map.png')
  assert.equal(importImage(db, 'b', '', 'Map.png', PNG), 'Map 1.png', 'names stay unique in a folder')
  assert.equal(importImage(db, 'b', '', 'photo', PNG), 'photo.png')
  assert.throws(() => importImage(db, 'b', '', 'notes.png', bytes('hello')), /is not a PNG/, 'checks the bytes')
  assert.throws(() => importImage(db, 'b', 'Nope', 'x.png', PNG), /no longer exists/)

  assert.equal(createFolder(db, 'b', '', 'Maps'), 'Maps')
  assert.equal(createFolder(db, 'b', 'Maps', 'Old'), 'Maps/Old')
  assert.throws(() => createFolder(db, 'b', '', 'maps'), /already exists/)
  assert.throws(() => createFolder(db, 'b', '', 'a/b'))
  assert.equal(importImage(db, 'b', 'Maps/Old', 'Map.png', PNG), 'Maps/Old/Map.png', 'other folders may have the name')
  files.write(db, 'b', 'Note.md', '![[Map.png]] ![[Maps/Old/Map.png|x]]')
  assert.equal(moveTo(db, 'b', 'Map.png', 'Maps/Old'), 'Maps/Old/Map 1.png', 'renamed when the folder has the name')
  assert.equal(files.read(db, 'b', 'Note.md'), '![[Maps/Old/Map 1.png]] ![[Maps/Old/Map.png|x]]')
  assert.throws(() => moveTo(db, 'b', 'Map 1.png', 'Nope'))
  assert.deepEqual(images(), ['Map 1.png', 'Maps/Old/Map 1.png', 'Maps/Old/Map.png', 'photo.png'])

  assert.throws(() => moveFolder(db, 'b', 'Maps', 'Maps/Old', 'Maps'), /inside itself/)
  assert.equal(moveFolder(db, 'b', 'Maps/Old', '', 'Archive'), 'Archive')
  assert.equal(files.read(db, 'b', 'Note.md'), '![[Archive/Map 1.png]] ![[Archive/Map.png|x]]', 'embeds follow the folder')
  assert.equal(moveFolder(db, 'b', 'Maps', 'Archive', 'Maps'), 'Archive/Maps')
  assert.deepEqual(folders(), ['Archive', 'Archive/Maps'])
  assert.deepEqual(images(), ['Map 1.png', 'Archive/Map 1.png', 'Archive/Map.png', 'photo.png'])

  books.setCover(db, 'b', 'Archive/Map.png')
  assert.deepEqual(removeFolder(db, 'b', 'Archive'), ['Archive/Map 1.png', 'Archive/Map.png'])
  assert.deepEqual(folders(), [])
  assert.equal(coverOf(books.list(db)), null, 'the cover went with it')
  remove(db, 'b', 'photo.png')
  assert.deepEqual(images(), ['Map 1.png'])
})

test('imports into a subfolder once', () => {
  const db = testDb()
  const downloaded = [{ name: '1_p0.png', data: PNG }, { name: '1_p1.jpg', data: bytes('\xff\xd8') }]
  assert.deepEqual(importInto(db, 'b', '', '1', downloaded), ['1/1_p0.png', '1/1_p1.jpg'])
  assert.deepEqual(importInto(db, 'b', '', '1', downloaded), ['1/1_p0.png', '1/1_p1.jpg'], 'no duplicates the second time')
  assert.equal(list(db, 'b').images.length, 2)
  createFolder(db, 'b', '', 'Art')
  assert.deepEqual(importInto(db, 'b', 'Art', '1', downloaded.slice(0, 1)), ['Art/1/1_p0.png'])
  assert.throws(() => importInto(db, 'b', 'Nope', '1', downloaded))
  assert.deepEqual(importInto(db, 'b', '', '1', [{ name: '1_p0.webp', data: bytes('RIFF1234WEBP') }]), ['1/1_p0.png'], 'saved before as a PNG')
})

test('points names at paths', () => {
  const db = testDb()
  add(db, 'b', 'Naruto', 'page1.PNG', PNG)
  add(db, 'b', 'B', 'same.png', PNG)
  add(db, 'b', 'A', 'same.png', PNG)
  add(db, 'b', '', 'top.png', PNG)
  books.setCover(db, 'b', 'page1.PNG')
  files.write(db, 'b', 'Note.md', '![[page1.PNG]] ![[page1.PNG|alt]] ![[same.png]] ![[top.png]] ![[gone.png]] ![[unclosed')
  resolveNames(db, 'b')
  assert.equal(files.read(db, 'b', 'Note.md'), '![[Naruto/page1.PNG]] ![[Naruto/page1.PNG|alt]] ![[A/same.png]] ![[top.png]] ![[gone.png]] ![[unclosed')
  assert.equal(coverOf(books.list(db)), 'Naruto/page1.PNG')
})

test('migrates name-keyed images', (t) => {
  const file = join(tempDir(t), 'old.db')
  const old = new DatabaseSync(file)
  old.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT NOT NULL, color TEXT NOT NULL, ts INTEGER NOT NULL, open INTEGER NOT NULL DEFAULT 0, cover TEXT, summary TEXT NOT NULL DEFAULT '');
    CREATE TABLE entries (book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, path TEXT NOT NULL, text TEXT, PRIMARY KEY (book, path));
    CREATE TABLE images (book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, name TEXT NOT NULL, folder TEXT NOT NULL DEFAULT '', data BLOB NOT NULL, PRIMARY KEY (book, name));
    INSERT INTO books VALUES ('b', 'Saga', '#fff', 0, 0, 'page1.PNG', '');
    INSERT INTO entries VALUES ('b', 'Note.md', '![[page1.PNG]]');
    INSERT INTO images VALUES ('b', 'page1.PNG', 'Naruto', X'89504E47');`)
  old.close()
  const db = books.openDb(file)
  assert.equal(files.read(db, 'b', 'Note.md'), '![[Naruto/page1.PNG]]')
  assert.equal(coverOf(books.list(db)), 'Naruto/page1.PNG')
  add(db, 'b', '', 'page1.PNG', PNG)
  assert.equal(list(db, 'b').images.length, 2, 'names now repeat across folders')
  db.close()
  books.openDb(file).close()
})

test('detects images and videos', () => {
  assert.equal(kind(bytes('\x89PNG\r\n\x1a\n'))!.ext, 'png')
  assert.equal(kind(bytes('RIFF1234WEBPVP8 '))!.mime, 'image/webp')
  assert.equal(kind(bytes('<html>')), null)
  assert.ok(isImageName('Map.JPG') && !isImageName('png') && !isImageName('note.md'))
  assert.deepEqual(kind(bytes('\0\0\0\x20ftypisom\0\0')), { ext: 'mp4', mime: 'video/mp4' })
  assert.deepEqual(kind(bytes('\0\0\0\x14ftypqt  \0\0')), { ext: 'mov', mime: 'video/mp4' })
  assert.deepEqual(kind(bytes('\x1a\x45\xdf\xa3\x9f')), { ext: 'webm', mime: 'video/webm' })
  assert.ok(isImageName('Clip.MP4') && isVideoName('clip.webm') && !isVideoName('anim.gif'))
})

test('videos import and stream in ranges', () => {
  const db = testDb()
  const mp4 = bytes('\0\0\0\x20ftypisom' + '\x07'.repeat(100))
  assert.equal(importImage(db, 'b', '', 'Clip.mp4', mp4), 'Clip.mp4')
  assert.equal(importImage(db, 'b', '', 'clip.png', mp4), 'clip.png.mp4', 'named after what it is')
  assert.deepEqual(info(db, 'b', 'Clip.mp4'), { len: 112, mime: 'video/mp4' })
  assert.deepEqual(readRange(db, 'b', 'Clip.mp4', 4, 11), bytes('ftypisom'))
  assert.equal(info(db, 'b', 'gone.mp4'), null)

  const range = (header: string, len = 1000) => parseRange(header, len)
  assert.deepEqual(range('bytes=0-99'), [0, 99])
  assert.deepEqual(range('bytes=900-'), [900, 999])
  assert.deepEqual(range('bytes=0-', 100 * RANGE_CHUNK), [0, RANGE_CHUNK - 1], 'open ranges come in chunks')
  assert.deepEqual(range('bytes=-100'), [900, 999])
  assert.deepEqual(range('bytes=500-5000'), [500, 999])
  for (const bad of ['bytes=1000-', 'bytes=0-1,5-6', 'items=0-1', 'bytes=-', 'bytes=-0', 'bytes=5-2']) assert.equal(range(bad), null, bad)
})

test("reads image servers' answers", () => {
  const png = Buffer.from(PNG)
  assert.deepEqual(parseB64(JSON.stringify({ data: [{ b64_json: 'iVBORw==' }] })), png)
  assert.throws(() => parseB64(JSON.stringify({ error: { message: 'no model loaded' } })), /^Error: no model loaded$/)
  assert.deepEqual(parseCloudflare(JSON.stringify({ result: { image: 'iVBORw==' }, success: true, errors: [] })), png)
})
