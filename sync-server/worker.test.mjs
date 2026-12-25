import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

const KEY = 'first-device-key'
const sha = (data) => createHash('sha256').update(data).digest('hex')

let mf, bucket
before(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, scriptPath: 'worker.js', compatibilityDate: '2026-12-01', r2Buckets: ['BUCKET'] }))
  bucket = await mf.getR2Bucket('BUCKET')
})
after(() => mf.dispose())
beforeEach(async () => {
  for (;;) {
    const { objects } = await bucket.list()
    if (!objects.length) break
    await bucket.delete(objects.map((o) => o.key))
  }
  await bucket.put(`devices/${sha(KEY)}`, JSON.stringify({ id: 'first', name: 'Desktop' }))
})

const call = (method, path, { key = KEY, body, headers = {} } = {}) =>
  mf.dispatchFetch(`http://sync${path}`, { method, body, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } })
const create = { 'if-none-match': '*' }
const over = (version) => ({ 'if-match': `"${version}"` })
// Its status, with the body read so the connection is freed.
const status = async (...args) => {
  const res = await call(...args)
  await res.arrayBuffer()
  return res.status
}

test('refuses missing, unknown and removed keys', async () => {
  assert.equal(await status('GET', '/v1/books/docs', { key: null }), 401)
  assert.equal(await status('GET', '/v1/books/docs', { key: 'nope' }), 401)
  const added = await call('POST', '/v1/devices')
  assert.equal(added.status, 201)
  const { id, key } = await added.json()
  assert.equal(await status('GET', '/v1/books/docs', { key }), 200)
  assert.equal(await status('DELETE', `/v1/devices/${id}`), 204)
  assert.equal(await status('GET', '/v1/books/docs', { key }), 401)
  assert.equal(await status('DELETE', `/v1/devices/${id}`), 404)
})

test('devices have names', async () => {
  const { key } = await (await call('POST', '/v1/devices')).json()
  assert.equal(await status('PUT', '/v1/devices/me', { key, body: JSON.stringify({ name: 'Laptop' }) }), 204)
  const { devices } = await (await call('GET', '/v1/devices')).json()
  assert.deepEqual(devices.map((d) => [d.name, d.current]).sort(), [['Desktop', true], ['Laptop', false]])
  for (const body of [JSON.stringify({ name: ' ' }), JSON.stringify({ name: 'x'.repeat(41) }), 'not json'])
    assert.equal(await status('PUT', '/v1/devices/me', { body }), 400)
})

test('a stale write is refused', async () => {
  const doc = '/v1/books/docs/one'
  const v1 = (await (await call('PUT', doc, { body: 'a', headers: create })).json()).version
  const replaced = await call('PUT', doc, { body: 'b', headers: over(v1) })
  assert.equal(replaced.status, 200)
  const v2 = (await replaced.json()).version
  assert.notEqual(v1, v2)
  assert.equal(await status('PUT', doc, { body: 'c', headers: over(v1) }), 412)
  assert.equal(await status('PUT', doc, { body: 'c', headers: create }), 412)
  assert.equal(await status('PUT', doc, { body: 'c' }), 428)
  const now = await call('GET', doc)
  assert.equal(now.headers.get('etag'), `"${v2}"`)
  assert.equal(await now.text(), 'b')
  assert.equal(await status('GET', '/v1/books/docs/none'), 404)
})

test('two simultaneous writes', async () => {
  const doc = '/v1/books/docs/one'
  const { version } = await (await call('PUT', doc, { body: 'a', headers: create })).json()
  const both = await Promise.all(['b', 'c'].map((body) => status('PUT', doc, { body, headers: over(version) })))
  assert.deepEqual(both.sort(), [200, 412])
})

test('blobs are checked', async () => {
  const data = Buffer.from([0, 1, 2, 255])
  const right = `/v1/books/blobs/one/${sha(data)}`
  assert.equal(await status('PUT', right, { body: data }), 204)
  assert.deepEqual(Buffer.from(await (await call('GET', right)).arrayBuffer()), data)
  const wrong = `/v1/books/blobs/one/${sha('other')}`
  assert.equal(await status('PUT', wrong, { body: data }), 400)
  assert.equal(await status('GET', wrong), 404)
})

const names = async (id) => (await (await call('GET', `/v1/books/blobs/${id}`)).json()).blobs

test('each document has its own blobs', async () => {
  for (const id of ['one', 'one1']) await status('PUT', `/v1/books/blobs/${id}/${sha('a')}`, { body: 'a' })
  await status('PUT', '/v1/books/docs/one', { body: 'x', headers: create })
  assert.deepEqual(await names('one'), [sha('a')])
  assert.equal(await status('DELETE', '/v1/books/blobs/one'), 204)
  assert.deepEqual([await names('one'), await names('one1')], [[], [sha('a')]])
  assert.equal(await status('GET', '/v1/books/docs/one'), 200)
  assert.equal(await status('DELETE', '/v1/books/blobs/one'), 204, 'none left is fine')
})

test('deletes more blobs than fit a page', async () => {
  for (let i = 0; i < 1001; i += 50) await Promise.all(Array.from({ length: 50 }, (_, j) => bucket.put(`apps/books/blobs/one/${sha(String(i + j))}`, 'x')))
  assert.equal(await status('DELETE', '/v1/books/blobs/one'), 204)
  assert.deepEqual(await names('one'), [])
})

test('blobs from before they were kept by document', async () => {
  await bucket.put(`apps/books/blobs/${sha('old')}`, 'old')
  await bucket.put(`apps/habits/blobs/${sha('old')}`, 'old')
  await status('PUT', `/v1/books/blobs/one/${sha('new')}`, { body: 'new' })
  assert.equal(await (await call('GET', `/v1/books/blobs/one/${sha('old')}`)).text(), 'old')
  assert.equal(await status('DELETE', '/v1/books/blobs'), 204)
  assert.equal(await status('GET', `/v1/books/blobs/one/${sha('old')}`), 404)
  assert.deepEqual(await names('one'), [sha('new')])
  assert.ok(await bucket.head(`apps/habits/blobs/${sha('old')}`))
})

test('names are checked', async () => {
  for (const path of ['/v1/A!/docs/x', '/v1/books/docs/a%2Fb', '/v1/books/docs/a.b', '/v1/books/blobs/a.b', '/v1/books/blobs/one/xyz', '/v1/books/docs/one/two'])
    assert.equal(await status('GET', path), 400, path)
  assert.equal(await status('GET', '/elsewhere'), 404)
})

test('apps are separate', async () => {
  await status('PUT', '/v1/books/docs/one', { body: 'a', headers: create })
  assert.equal(await status('GET', '/v1/habits/docs/one'), 404)
  assert.deepEqual(await (await call('GET', '/v1/habits/docs')).json(), { docs: {} })
})

test('lists every page', async () => {
  const ids = Array.from({ length: 1001 }, (_, i) => `d${i}`)
  for (let i = 0; i < ids.length; i += 50) await Promise.all(ids.slice(i, i + 50).map((id) => bucket.put(`apps/books/docs/${id}`, id)))
  const { docs } = await (await call('GET', '/v1/books/docs')).json()
  assert.deepEqual(Object.keys(docs).sort(), ids.sort())
  assert.equal(docs.d7, (await bucket.head('apps/books/docs/d7')).etag)
})

test('keys are stored hashed', async () => {
  const { key } = await (await call('POST', '/v1/devices')).json()
  const { objects } = await bucket.list()
  assert.equal(objects.length, 2)
  for (const o of objects) assert.ok(!o.key.includes(key) && !(await (await bucket.get(o.key)).text()).includes(key))
})
