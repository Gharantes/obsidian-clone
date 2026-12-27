import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as chats from './chats.ts'
import { availablePath, check, createEntry, createNote, exists, insert, listTree, moveEntry, naturalCompare, read, remove, renameEntry, write } from './files.ts'
import { testDb } from './testing.ts'

test('book files', () => {
  const db = testDb()
  for (const d of ['b', 'a']) insert(db, 'b', d, null)
  for (const f of ['note 10.md', 'note 2.md', 'a/inner.md']) write(db, 'b', f, '')
  assert.throws(() => write(db, 'b', 'missing/x.md', ''), /Folder not found/, 'needs its folder')

  const tree = listTree(db, 'b')
  assert.deepEqual(tree.map((e) => e.path), ['a', 'b', 'note 2.md', 'note 10.md'], 'folders first, numeric order')
  assert.deepEqual(tree[0].children, [{ path: 'a/inner.md', name: 'inner.md', folder: false }])
  assert.deepEqual(tree[1].children, [])

  assert.throws(() => check('../escape.md'))
  assert.throws(() => check(''))

  write(db, 'b', 'Untitled.md', '')
  assert.equal(availablePath(db, 'b', 'Untitled', 'md'), 'Untitled 1.md')
  assert.equal(availablePath(db, 'b', 'a/Untitled', 'md'), 'a/Untitled.md')

  write(db, 'b', 'a/inner.md', 'text')
  assert.equal(renameEntry(db, 'b', 'a/inner.md', 'moved.md'), 'a/moved.md')
  assert.equal(read(db, 'b', 'a/moved.md'), 'text')
  assert.throws(() => renameEntry(db, 'b', 'note 2.md', 'note 10.md'), /already exists/, 'refuses to overwrite')
  assert.throws(() => renameEntry(db, 'b', 'note 2.md', '../x.md'), /Names cannot/, 'refuses path separators')
  assert.throws(() => renameEntry(db, 'b', 'note 2.md', 'what?.md'), /Names cannot/, 'refuses characters Windows forbids')

  remove(db, 'b', 'a')
  assert.throws(() => read(db, 'b', 'a/moved.md'), /not found/, "removes the folder's contents")
  assert.ok(exists(db, 'b', 'note 2.md'))
})

test('folders', () => {
  const db = testDb()
  // New folders are empty; notes go inside them.
  assert.equal(createEntry(db, 'b', '', true), 'Untitled')
  assert.equal(createEntry(db, 'b', 'Untitled', false), 'Untitled/Untitled.md')
  const tree = listTree(db, 'b')
  assert.deepEqual(tree.map((e) => e.path), ['Untitled'])
  assert.deepEqual(tree[0].children!.map((e) => e.path), ['Untitled/Untitled.md'], 'a note named like its folder is an ordinary note')

  // Renaming a folder moves its contents and leaves their names alone.
  assert.equal(renameEntry(db, 'b', 'Untitled', 'Chapter 1'), 'Chapter 1')
  assert.ok(exists(db, 'b', 'Chapter 1/Untitled.md'))

  // Moving.
  insert(db, 'b', 'Chapter 1/Scene', null)
  write(db, 'b', 'Chapter 1/Scene/Scene.md', 'text')
  assert.equal(moveEntry(db, 'b', 'Chapter 1/Scene', ''), 'Scene')
  assert.equal(read(db, 'b', 'Scene/Scene.md'), 'text')
  assert.throws(() => moveEntry(db, 'b', 'Chapter 1', 'Chapter 1'), /into itself/)
  write(db, 'b', 'Scene.md', '')
  assert.throws(() => moveEntry(db, 'b', 'Scene.md', 'Scene'), /already exists/, 'no overwriting')
  assert.throws(() => moveEntry(db, 'b', 'Scene.md', 'Nowhere'), /Folder not found/, 'needs an existing folder')

  // Creating a note makes the folders on its way, and nothing else.
  assert.equal(createNote(db, 'b', 'Part 2/Act 1/Arrival.md', 'text'), 'Part 2')
  assert.equal(read(db, 'b', 'Part 2/Act 1/Arrival.md'), 'text')
  assert.ok(!exists(db, 'b', 'Part 2/Part 2.md'))
  assert.equal(createNote(db, 'b', 'Part 2/Ideas.md', ''), 'Part 2/Ideas.md')
  assert.throws(() => createNote(db, 'b', 'Part 2/Ideas.md', ''), /already exists/, 'no overwriting')
  assert.throws(() => createNote(db, 'b', 'Part 2/Ideas', ''), /Not a note/)
  assert.throws(() => createNote(db, 'b', 'Part 2/Ideas.md/x.md', ''), /not a folder/, 'not inside a note')

  // "Chapter 1x" shares a prefix with "Chapter 1" but isn't inside it.
  insert(db, 'b', 'Chapter 1x', null)
  renameEntry(db, 'b', 'Chapter 1', 'Part')
  assert.ok(exists(db, 'b', 'Chapter 1x'))
})

test('names outside ASCII move whole', () => {
  const db = testDb()
  createNote(db, 'b', 'Capítulo 😀/Ação.md', 'x')
  renameEntry(db, 'b', 'Capítulo 😀', 'Fim')
  assert.equal(read(db, 'b', 'Fim/Ação.md'), 'x')
})

test('chats follow their note', () => {
  const db = testDb()
  for (const [id, note] of [['one', 'Part 1/Scene.md'], ['ten', 'Part 10/Scene.md']]) {
    createNote(db, 'b', note, '')
    chats.save(db, 'b', id, note, '', [])
  }
  const note = (id: string) => chats.list(db, 'b').find((c) => c.id === id)!.note
  renameEntry(db, 'b', 'Part 1', 'Act 1')
  assert.equal(note('one'), 'Act 1/Scene.md')
  assert.equal(note('ten'), 'Part 10/Scene.md')
  remove(db, 'b', 'Act 1')
  assert.equal(note('one'), null)
  assert.equal(note('ten'), 'Part 10/Scene.md')
})

test('versions compare by value', () => {
  assert.ok(naturalCompare('claude-code-2.1.9', 'claude-code-2.1.10') < 0)
})
