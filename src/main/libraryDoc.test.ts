import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as books from './books.ts'
import { apply, combine, read, type Library } from './libraryDoc.ts'
import { testDb } from './testing.ts'

// "A:1 2, B:3, :4" is sections A and B, with books 1 and 2 in A, 3 in B and 4 in none.
function lib(s: string): Library {
  const l: Library = { sections: [], books: [] }
  for (const group of s.split(',').map((g) => g.trim()).filter(Boolean)) {
    const [section, ids] = group.split(':')
    if (section) l.sections.push([section, section])
    l.books.push(...ids.split(' ').filter(Boolean).map((b): [string, string | null] => [b, section || null]))
  }
  return l
}
const set = (ids: string) => new Set(ids.split(' ').filter(Boolean))
const combined = (base: string | null, local: string, remote: string, received = '', gone = '') => combine(base === null ? null : lib(base), lib(local), lib(remote), set(received), set(gone))

test('empty computer takes the arrangement', () => {
  assert.deepEqual(combined(null, '', 'A:1 2, B:3'), lib('A:1 2, B:3'))
  // The books arrive before the arrangement, at the top of the library.
  assert.deepEqual(combined(null, ':3 2 1', 'A:1 2, B:3', '1 2 3'), lib('A:1 2, B:3'))
})

test('first sync keeps both', () => {
  const l = combined(null, 'L:1, :2', 'R:3, :4')
  assert.equal(l.sections.length, 2)
  assert.deepEqual([...l.books].sort(), [['1', 'L'], ['2', null], ['3', 'R'], ['4', null]])
})

test('one side changed', () => {
  assert.deepEqual(combined('A:1 2, :3', 'A:1 2, :3', 'A:1, :2 3'), lib('A:1, :2 3'))
  assert.deepEqual(combined('A:1 2, :3', 'A:1, :2 3', 'A:1 2, :3'), lib('A:1, :2 3'))
})

test('a new book is not a rearrangement', () => assert.deepEqual(combined(':1 2 3', ':new 1 2 3', ':3 2 1'), lib(':new 3 2 1')))

test('both changed', () => {
  const l = combined(':1 2 3', ':2 1 3', 'N:3, :1 2')
  assert.deepEqual(l.books, lib(':2 1 3').books)
  assert.deepEqual(l.sections, lib('N:').sections)
})

test('deleted section stays deleted', () => {
  assert.deepEqual(combined('A:1, B:2', 'B:2, :1', 'A:1, B:2'), lib('B:2, :1'))
  assert.deepEqual(combined('A:1, B:2', 'A:1, B:2', 'B:2, :1'), lib('B:2, :1'))
})

test('a book not received yet keeps its place', () => {
  assert.deepEqual(combined('A:1 2 3', 'A:1 3', 'A:1 2 3'), lib('A:1 2 3'))
  assert.deepEqual(combined('A:1 2 3', 'A:3 1', 'A:1 2 3'), lib('A:3 1 2'), 'also when this side rearranged')
  // It arrives in a later sync, at the top.
  assert.deepEqual(combined('A:1 2 3', ':2, A:1 3', 'A:1 2 3', '2'), lib('A:1 2 3'))
})

test('gone books are dropped', () => assert.deepEqual(combined(':1 2', ':1', ':1 2', '', '2'), lib(':1')))

test('local-only books keep their place', () => {
  const db = testDb()
  books.remove(db, 'b')
  const ids = ['1', 'own', '2', '3'].map((t) => books.create(db, t))
  const shelf = books.createSection(db, 'Shelf')
  books.reorder(db, null, ids)
  for (const i of [0, 2, 3]) books.setSynced(db, ids[i], true)
  const l = read(db)
  assert.deepEqual(l.books.map((b) => b[0]), [ids[0], ids[2], ids[3]])
  // 3 1 2 there: here, "own" still follows 1.
  l.books.unshift(l.books.pop()!)
  l.books[0][1] = shelf
  apply(db, l)
  assert.deepEqual(books.list(db).map((b) => b.id), [ids[3], ...ids.slice(0, 3)])
})

test('apply keeps folded', () => {
  const db = testDb()
  books.setSynced(db, 'b', true)
  const a = books.createSection(db, 'A')
  const old = books.createSection(db, 'Old')
  books.foldSection(db, a, true)
  const other = books.create(db, 'Other')
  books.setSynced(db, other, true)
  books.reorder(db, old, [other])
  const l: Library = { sections: [['n', 'New'], [a, 'Renamed']], books: [['b', a], ['missing', null], [other, null]] }
  apply(db, l)
  assert.deepEqual(books.sections(db).map((s) => [s.title, s.folded]), [['New', false], ['Renamed', true]])
  assert.deepEqual(read(db), { sections: l.sections, books: [l.books[0], [other, null]] })
})
