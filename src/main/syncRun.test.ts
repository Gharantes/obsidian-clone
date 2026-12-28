import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { Syncer } from './syncRun.ts'
import { testDb } from './testing.ts'

function syncer(address = 'http://service') {
  const s = new Syncer({ run: async () => null, dir: '', db: testDb(), connection: () => ({ address, key: 'k', device: 'A' }), isOpen: () => false, claimed: new Set(), released() {}, tellStatus() {} })
  // Passes end when told to.
  const passes: { only: string | null; end: (r: unknown) => void }[] = []
  s.work = (_, only) => new Promise((resolve) => passes.push({ only, end: resolve as (r: unknown) => void }))
  return { s, passes }
}
const DONE = { waiting: [], errors: [] }

test('one pass runs at a time, and one more after it when asked for meanwhile', async () => {
  const { s, passes } = syncer()
  s.request()
  await tick()
  s.request()
  s.request()
  await tick()
  assert.equal(passes.length, 1)
  passes[0]!.end(DONE)
  await tick()
  assert.equal(passes.length, 2)
  passes[1]!.end(DONE)
  await tick()
  assert.equal(passes.length, 2)
  assert.equal(s.getStatus().running, false)
  assert.ok(s.getStatus().lastSynced)
  s.request()
  await tick()
  assert.equal(passes.length, 3)
})

test('updating a book waits for the running pass, and is followed by a full one', async () => {
  const { s, passes } = syncer()
  s.status.waiting = [{ book: 'b', device: 'B', changed: false }]
  s.request()
  await tick()
  const updated = s.updateBook('b')
  await tick()
  assert.equal(passes.length, 1)
  assert.equal(s.stop[1], 1)
  // Stopped, so it reports nothing and what was known stays.
  passes[0]!.end(null)
  await tick()
  assert.equal(passes[1]!.only, 'b')
  assert.equal(s.getStatus().waiting.length, 1)
  passes[1]!.end(DONE)
  await updated
  assert.equal(s.stop[1], 0)
  assert.deepEqual(s.getStatus().waiting, [])
  await tick()
  assert.equal(passes[2]!.only, null)
})

test('nothing runs when not connected', async () => {
  const { s, passes } = syncer('')
  await s.request()
  await s.finish()
  assert.equal(passes.length, 0)
  assert.equal(s.getStatus().connected, false)
})
