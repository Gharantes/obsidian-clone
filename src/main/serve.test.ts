import assert from 'node:assert/strict'
import { test } from 'node:test'
import { add } from './images.ts'
import { serveImage } from './serve.ts'
import { bytes, testDb } from './testing.ts'

test('serves an image whole or in the part asked for', async () => {
  const db = testDb()
  const data = bytes('\x89PNG rest')
  add(db, 'b', 'Maps', 'Map.png', data)
  const get = (range: string | null, at = 'b/Maps/Map.png') => serveImage(db, at, false, range)
  assert.deepEqual(await get(null), { status: 200, headers: { 'content-type': 'image/png', 'accept-ranges': 'bytes' }, body: data })
  const part = await get('bytes=1-3')
  assert.deepEqual([part.status, part.headers['content-range'], part.body], [206, 'bytes 1-3/9', bytes('PNG')])
  const past = await get('bytes=9-')
  assert.deepEqual([past.status, past.headers['content-range'], past.body], [416, 'bytes */9', null])
  assert.equal((await get(null, 'b/Map.png')).status, 404)
})
