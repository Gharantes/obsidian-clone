import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import * as books from './books.ts'

export const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'))
export const PNG = bytes('\x89PNG')

// An in-memory database with one empty book "b".
export function testDb() {
  const db = books.openDb(':memory:')
  db.exec("INSERT INTO books (id, title, color, ts) VALUES ('b', 'Book', '#000', 0)")
  return db
}

// A folder that's deleted after the test.
export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'obsidian-clone-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}
