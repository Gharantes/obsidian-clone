import assert from 'node:assert/strict'
import { test } from 'node:test'
import { holdable } from './hold.ts'

test('held calls wait, and go on in order when released', async () => {
  const sent: string[] = []
  const { invoke, hold } = holdable(async (cmd: string) => (sent.push(cmd), cmd))
  await invoke('a')
  const release = hold('update')
  const late = [invoke('b'), invoke('c')]
  assert.equal(await invoke('update'), 'update')
  await new Promise((r) => setTimeout(r))
  assert.deepEqual(sent, ['a', 'update'])
  release()
  assert.deepEqual(await Promise.all(late), ['b', 'c'])
  assert.deepEqual(sent, ['a', 'update', 'b', 'c'])
  // At once, not a moment later: the page may be going away.
  invoke('d')
  assert.equal(sent.at(-1), 'd')
})
