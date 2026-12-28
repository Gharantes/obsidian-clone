import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectNative, open, saveTo } from './native.ts'

// Stands in for NativeBridge.java: `answer` gets each question and what sends answers.
function android(answer: (ask: any, tell: (m: object | Uint8Array) => void) => void) {
  const answers = connectNative((m) => {
    const id = typeof m === 'string' ? JSON.parse(m).id : new DataView(m).getUint32(0, true)
    const tell = (a: object | Uint8Array) => {
      if (!(a instanceof Uint8Array)) return answers(JSON.stringify({ id, ...a }))
      const framed = new Uint8Array(a.length + 4)
      new DataView(framed.buffer).setUint32(0, id, true)
      framed.set(a, 4)
      answers(framed.buffer)
    }
    queueMicrotask(() => answer(typeof m === 'string' ? JSON.parse(m) : new Uint8Array(m, 4), tell))
  })
}
const head = { status: 200, statusText: 'OK', url: 'https://a/', headers: {} }

test('an answer is read as it comes, and fails when the connection does', async () => {
  android((ask, tell) => {
    if (ask.do !== 'http') return
    tell({ head })
    tell(new Uint8Array([1, 2]))
    setTimeout(() => (tell(new Uint8Array([3])), tell(ask.url.endsWith('bad') ? { error: 'reset' } : { end: true })))
  })
  const read = async (url: string) => (await Array.fromAsync((await open({ url, follow: false })).chunks)).map((c) => [...c])
  assert.deepEqual(await read('https://a/'), [[1, 2], [3]])
  await assert.rejects(read('https://a/bad'), /reset/)
})

test('stopping a request cancels it, before or during its answer', async () => {
  const asked: string[] = []
  android((ask, tell) => {
    asked.push(ask.do)
    if (ask.url === 'https://a/slow') tell({ head })
  })
  const stop = new AbortController()
  const waiting = open({ url: 'https://a/', follow: false }, stop.signal)
  stop.abort(new Error('Stopped'))
  await assert.rejects(waiting, /Stopped/)
  const again = new AbortController()
  const { chunks } = await open({ url: 'https://a/slow', follow: false }, again.signal)
  const reading = chunks.next()
  again.abort(new Error('Stopped'))
  await assert.rejects(reading, /Stopped/)
  await new Promise((done) => setTimeout(done))
  assert.deepEqual(asked, ['http', 'cancel', 'http', 'cancel'])
})

test('a file is saved in pieces, and not at all when cancelled', async () => {
  const saved: number[] = []
  let picked = true
  android((ask, tell) => {
    if (ask instanceof Uint8Array) saved.push(ask.length)
    tell({ ack: ask.do !== 'save' || picked })
  })
  const to = (await saveTo('a.zip', 'application/zip'))!.getWriter()
  await to.write(new Uint8Array(2.5 * 1024 * 1024))
  await to.close()
  assert.deepEqual(saved, [1048576, 1048576, 524288])
  picked = false
  assert.equal(await saveTo('a.zip', 'application/zip'), null)
})
