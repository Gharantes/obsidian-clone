import assert from 'node:assert/strict'
import { test } from 'node:test'
import { get, list, remove, save } from './chats.ts'
import { testDb } from './testing.ts'

test('chats', () => {
  const db = testDb()
  const turns = [{ role: 'user', text: 'hi' }]
  save(db, 'b', 'c1', null, 'First', turns)
  save(db, 'b', 'c2', null, 'Second', [])
  assert.deepEqual(get(db, 'c1'), turns)
  assert.equal(get(db, 'nope'), null)
  assert.deepEqual(list(db, 'b').map((c) => c.id).sort(), ['c1', 'c2'])
  save(db, 'b', 'c1', null, 'First again', [])
  assert.equal(list(db, 'b').length, 2, 'saving again replaces')
  assert.deepEqual(get(db, 'c1'), [])
  remove(db, 'c1')
  assert.deepEqual(list(db, 'b').map((c) => c.title), ['Second'])
  save(db, null, 'free', null, 'Ideas', [])
  db.exec("DELETE FROM books WHERE id = 'b'")
  assert.deepEqual(list(db, null).map((c) => c.id), ['free'], 'deleting the book deletes its chats only')
})

test('chats without a book and their notes', () => {
  const db = testDb()
  save(db, null, 'free', null, 'Ideas', [])
  save(db, 'b', 'c', 'Old.md', 'Scene', [])
  save(db, null, 'free', null, 'Ideas again', [])
  const all = list(db, null)
  assert.equal(all.length, 2, 'saving a chat without a book again replaces it')
  const c = all.find((c) => c.id === 'c')!
  assert.deepEqual([c.bookTitle, c.note], ['Book', 'Old.md'])
  assert.equal(all.find((c) => c.id === 'free')!.book, null)
  assert.equal(list(db, 'b').length, 1, 'a book lists only its own')
  save(db, 'b', 'c', 'Other.md', 'Scene', [])
  assert.equal(list(db, 'b')[0].note, 'Old.md', 'keeps the note it started in')
})
