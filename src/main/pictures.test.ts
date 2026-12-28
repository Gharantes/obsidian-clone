import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import { encodeWebp, makeThumb } from './codec.ts'
import { value } from './db.ts'
import { add, importImage, kind, moveFolder, remove, rename } from './images.ts'
import { THUMB_MIN_BYTES, thumb, toWebp } from './pictures.ts'
import { bytes, PNG, testDb } from './testing.ts'

// An image whose pixels' channels are worked out by `at`.
function picture(width: number, height: number, channels: 3 | 4, at: (x: number, y: number) => number[]) {
  const data = Buffer.alloc(width * height * channels)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(at(x, y), (y * width + x) * channels)
  return sharp(data, { raw: { width, height, channels } })
}
let seed = 1
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24
const noise = (w: number, h: number) => picture(w, h, 3, () => [random(), random(), random()])
const soft = () => picture(200, 100, 3, (x, y) => [x, y * 2, (x * y) / 100])

test('saves pictures as WebP when smaller', async () => {
  for (const [name, data] of [['a.b.png', await soft().png().toBuffer()], ['a.b.JPG', await soft().jpeg({ quality: 100 }).toBuffer()]] as const) {
    const saved = await toWebp({ name, data })
    assert.equal(saved.name, 'a.b.webp')
    assert.equal(kind(saved.data)!.ext, 'webp')
    assert.ok(saved.data.length < data.length)
    const { width, height } = await sharp(saved.data).metadata()
    assert.deepEqual([width, height], [200, 100])
  }
  assert.equal((await toWebp({ name: 'photo', data: await soft().png().toBuffer() })).name, 'photo.webp', 'a name without an extension')

  const clear = await picture(200, 100, 4, (x, y) => [x, y, 90, x < 100 ? 0 : 255]).png().toBuffer()
  const { data } = await toWebp({ name: 'a.png', data: clear })
  const pixels = await sharp(data).ensureAlpha().raw().toBuffer()
  assert.deepEqual([pixels[(50 * 200 + 10) * 4 + 3], pixels[(50 * 200 + 190) * 4 + 3]], [0, 255], 'stays see-through')

  const sideways = await soft().withMetadata({ orientation: 6 }).jpeg({ quality: 100 }).toBuffer()
  const { width, height } = await sharp((await toWebp({ name: 'a.jpg', data: sideways })).data).metadata()
  assert.deepEqual([width, height], [100, 200], 'turned as the photo says')
})

test('keeps originals WebP would not improve', async () => {
  const same = async (name: string, data: Uint8Array, why: string) => assert.deepEqual(await toWebp({ name, data }), { name, data }, why)
  // Noise at a low JPEG quality: at 90, the WebP keeps far more of it.
  const jpeg = await noise(100, 100).jpeg({ quality: 10 }).toBuffer()
  assert.ok((await encodeWebp(jpeg))!.length > jpeg.length)
  await same('a.jpg', jpeg, 'WebP is bigger')

  // An animated PNG's frame count comes right after the 33 bytes of signature and header.
  const png = await soft().png().toBuffer()
  const frames = bytes('\x00\x00\x00\x08\x61\x63\x54\x4c\x00\x00\x00\x01\x00\x00\x00\x00\xb4\x2d\xe9\xa0')
  await same('a.png', Buffer.concat([png.subarray(0, 33), frames, png.subarray(33)]), 'animated')

  await same('a.png', await soft().withIccProfile('p3').png().toBuffer(), 'its colors would shift')
  assert.equal((await toWebp({ name: 'a.png', data: await soft().withIccProfile('srgb').png().toBuffer() })).name, 'a.webp')

  await same('a.gif', bytes('GIF89a'), 'a GIF')
  await same('a.mp4', bytes('\0\0\0\x18ftypisom'), 'a video')
  await same('a.png', PNG, 'unreadable')
})

test('thumbnails follow their image', async () => {
  const db = testDb()
  // Noise doesn't compress, so it's over THUMB_MIN_BYTES.
  const big = await noise(600, 1000).png().toBuffer()
  assert.ok(big.length > THUMB_MIN_BYTES)
  add(db, 'b', 'Art', 'Big.png', big)
  add(db, 'b', '', 'tiny.png', PNG)
  const thumbs = () => value(db, 'SELECT count(*) FROM thumbs')

  const small = (await thumb(db, 'b', 'Art/Big.png'))!
  const { width, height, format } = await sharp(small).metadata()
  assert.deepEqual([width, height, format], [400, 667, 'jpeg'], 'short side 400, as JPEG')
  assert.deepEqual(Buffer.from((await thumb(db, 'b', 'Art/Big.png'))!), Buffer.from(small), 'saved and reused')
  assert.deepEqual(await thumb(db, 'b', 'tiny.png'), PNG, 'small images are their own thumbnail')
  assert.equal(await thumb(db, 'b', 'gone.png'), null)
  assert.equal(thumbs(), 1)
  importImage(db, 'b', '', 'Clip.mp4', bytes('\0\0\0\x20ftypisom'))
  assert.equal(await thumb(db, 'b', 'Clip.mp4'), null, 'no thumbnail for videos')

  rename(db, 'b', 'Art/Big.png', 'Moved')
  moveFolder(db, 'b', 'Art', '', 'Pictures')
  assert.equal(value(db, "SELECT folder || '/' || name FROM thumbs"), 'Pictures/Moved.png', 'moves with its image')
  remove(db, 'b', 'Pictures/Moved.png')
  assert.equal(thumbs(), 0, 'deleted with its image')

  assert.equal(await makeThumb(bytes('not an image')), null)
  assert.equal(await makeThumb(await noise(300, 300).png().toBuffer()), null, 'already small')
  const clear = await picture(600, 600, 4, (x) => [x % 256, 0, 0, x < 300 ? 0 : 255]).png().toBuffer()
  assert.equal(kind((await makeThumb(clear))!)!.ext, 'png', 'see-through stays so')
})
