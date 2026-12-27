import assert from 'node:assert/strict'
import { createServer, type OutgoingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { Http, KEY_REFUSED, OFFLINE } from './syncRemote.ts'

// A server that gives one answer, and the requests it got.
async function serve(t: TestContext, status: number, body = '', headers: OutgoingHttpHeaders = {}) {
  const got: { line: string; headers: Record<string, unknown>; body: string }[] = []
  const server = createServer(async (req, res) => {
    got.push({ line: `${req.method} ${req.url}`, headers: req.headers, body: (await Array.fromAsync(req)).join('') })
    res.writeHead(status, headers).end(status === 204 ? undefined : body)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => (server.closeAllConnections(), server.close()))
  return { http: new Http(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'secret'), got }
}

test('sends key and condition', async (t) => {
  const { http, got } = await serve(t, 200, '{"version":"v2"}')
  assert.equal(await http.putDoc('one', 'body', 'v1'), 'v2')
  assert.deepEqual([got[0].line, got[0].body, got[0].headers.authorization, got[0].headers['if-match']], ['PUT /v1/books/docs/one', 'body', 'Bearer secret', '"v1"'])
  await http.putDoc('one', 'body', null)
  assert.equal(got[1].headers['if-none-match'], '*')
})

test('refused write is null', async (t) => assert.equal(await (await serve(t, 412, '{}')).http.putDoc('one', 'body', 'v1'), null))

test('reads a document and its version', async (t) => {
  for (const etag of ['"v1"', 'W/"v1"']) assert.deepEqual(await (await serve(t, 200, 'body', { etag })).http.getDoc('one'), { version: 'v1', body: 'body' })
})

test('missing is not an error only for 404', async (t) => {
  assert.equal(await (await serve(t, 404, '{}')).http.getDoc('one'), null)
  const { http } = await serve(t, 500)
  await assert.rejects(http.getDoc('one'), /had a problem \(500/)
  await assert.rejects(http.blobs('one'), /had a problem \(500/)
})

test('blobs are asked for by book', async (t) => {
  const some = await serve(t, 200, '{"blobs":["abc"]}')
  assert.deepEqual(await some.http.blobs('one'), new Set(['abc']))
  const none = await serve(t, 204)
  await none.http.putBlob('one', 'abc', Buffer.from('data'))
  await none.http.deleteBlobs('one')
  await none.http.deleteOldBlobs()
  assert.deepEqual([...some.got, ...none.got].map((r) => r.line), ['GET /v1/books/blobs/one', 'PUT /v1/books/blobs/one/abc', 'DELETE /v1/books/blobs/one', 'DELETE /v1/books/blobs'])
  assert.equal(none.got[0].body, 'data')
  await assert.rejects((await serve(t, 400, '{}')).http.blobs('one'), /needs an update/)
})

test('a web page is not a list', async (t) => {
  const page = await serve(t, 200, '<html>Welcome</html>')
  await assert.rejects(page.http.list(), /doesn't answer like/)
  await assert.rejects(page.http.nameDevice('Desktop'), /doesn't answer like/, 'connecting notices too')
  await assert.rejects((await serve(t, 200, '{}')).http.list(), /doesn't answer like/)
  // Followed, a redirect could end anywhere.
  await assert.rejects((await serve(t, 302, '', { location: 'https://example.com/' })).http.list(), /doesn't answer like/)
})

test('refused key', async (t) => assert.rejects((await serve(t, 401, '{}')).http.list(), { message: KEY_REFUSED }))

test('nothing listening is offline', async () => {
  const server = createServer()
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  await new Promise((done) => server.close(done))
  await assert.rejects(new Http(`http://127.0.0.1:${port}`, 'k').list(), { message: OFFLINE })
})

test('addresses', () => {
  for (const bad of ['http://example.com', 'nonsense', '', 'http://127.0.0.1.evil.com', 'http://localhost@evil.com']) assert.throws(() => new Http(bad, 'k'), bad)
  for (const good of ['https://x.workers.dev/', 'https://x.workers.dev', 'http://127.0.0.1:8787', 'http://localhost:8787']) assert.ok(new Http(good, 'k'), good)
  assert.throws(() => new Http('https://x.workers.dev', 'bad\nkey'))
})
