import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as desktop from '../main/archive.ts'
import * as bookDoc from '../main/bookDoc.ts'
import * as books from '../main/books.ts'
import * as files from '../main/files.ts'
import * as images from '../main/images.ts'
import { bytes, tempDir, testDb } from '../main/testing.ts'
import * as phone from './archive.ts'

test("the phone's and the desktop's .zip files hold the same book, for either to import", async (t) => {
  const db = testDb()
  const text = 'Ação 😀\n'.repeat(500)
  files.createNote(db, 'b', 'Part 1/Capítulo.md', text)
  files.createEntry(db, 'b', '', true)
  // With a zip data descriptor's mark inside.
  images.add(db, 'b', 'Maps', 'Map.png', bytes('\x89PNG PK\x07\x08 PK\x03\x04'))
  images.addFolder(db, 'b', 'Empty')
  books.setCover(db, 'b', 'Maps/Map.png')

  const file = join(tempDir(t), 'Book.zip')
  await desktop.exportZip(db, 'b', file)
  const fromDesktop = await phone.importZip(db, new Blob([readFileSync(file)]), 'Book.zip')

  const parts: Uint8Array<ArrayBuffer>[] = []
  await phone.exportZip(db, 'b', new WritableStream({ write: (chunk) => void parts.push(chunk.slice()) }))
  writeFileSync(file, await new Blob(parts).bytes())
  const fromPhone = await desktop.importZip(db, file)

  const [was, one, other] = ['b', fromDesktop, fromPhone].map((id) => bookDoc.read(db, id, bookDoc.PART))
  assert.deepEqual(one, was)
  assert.deepEqual(other, was)
  assert.equal(files.read(db, fromPhone, 'Part 1/Capítulo.md'), text)
})
