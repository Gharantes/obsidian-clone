// What the backend worker asks of Android (NativeBridge.java), passed on by the shell page: HTTP
// requests, which a page can only send to servers that allow it, and saving files where the user picks.
//
// Asked with JSON, { id, do, … }, and bytes after 4 bytes of id. Answered the same way.

type Answer = { head: Head } | { end: true } | { ack: boolean } | { error: string }
type Head = { status: number; statusText: string; url: string; headers: Record<string, string> }
type Ask = { do: 'http'; url: string; method: string; headers: Record<string, string>; follow: boolean; body: boolean } | { do: 'save'; name: string; mime: string } | { do: 'done' | 'cancel' }

let post: (message: string | ArrayBuffer) => void = () => {}
const waiting = new Map<number, (m: Answer | Uint8Array) => void>()
let lastId = 0

// Connects this to the shell; returns what takes Android's answers.
export function connectNative(send: typeof post) {
  post = send
  return (m: string | ArrayBuffer) => {
    if (typeof m === 'string') {
      const { id, ...answer } = JSON.parse(m)
      waiting.get(id)?.(answer)
    } else waiting.get(new DataView(m).getUint32(0, true))?.(new Uint8Array(m, 4))
  }
}

const ask = (id: number, what: Ask) => post(JSON.stringify({ id, ...what }))
function sendBytes(id: number, data: Uint8Array) {
  const framed = new Uint8Array(data.length + 4)
  new DataView(framed.buffer).setUint32(0, id, true)
  framed.set(data, 4)
  post(framed.buffer)
}

export type Asked = { url: string; method?: string; headers?: Record<string, string>; body?: string | Uint8Array; follow: boolean }
export type Opened = Head & { chunks: AsyncGenerator<Uint8Array> }

// Sends a request; resolves once its answer starts. Stopping it makes this, or reading `chunks`, fail.
export function open({ url, method = 'GET', headers = {}, body, follow }: Asked, signal?: AbortSignal | null): Promise<Opened> {
  const id = ++lastId
  return new Promise((resolve, reject) => {
    const got: Uint8Array[] = []
    let ended = false
    let failed: unknown = null
    let wake = () => {}
    const finish = () => {
      ended = true
      waiting.delete(id)
      signal?.removeEventListener('abort', stop)
      wake()
    }
    const fail = (e: unknown) => {
      if (ended) return
      failed = e
      reject(e)
      finish()
    }
    const stop = () => {
      if (!ended) ask(id, { do: 'cancel' })
      fail(signal!.reason)
    }
    async function* chunks() {
      try {
        for (;;) {
          if (failed) throw failed
          const chunk = got.shift()
          if (chunk) yield chunk
          else if (ended) return
          else await new Promise<void>((done) => (wake = done))
        }
      } finally {
        // Not read to the end.
        if (!ended) ask(id, { do: 'cancel' })
        finish()
      }
    }
    if (signal?.aborted) return reject(signal.reason)
    signal?.addEventListener('abort', stop)
    waiting.set(id, (m) => {
      if (m instanceof Uint8Array) (got.push(m), wake())
      else if ('head' in m) resolve({ ...m.head, chunks: chunks() })
      else if ('error' in m) fail(new Error(m.error))
      else if ('end' in m) finish()
    })
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
    ask(id, { do: 'http', url, method, headers, follow, body: !!bytes })
    if (bytes) sendBytes(id, bytes)
  })
}

// fetch, for what src/main asks of other sites.
export async function nativeFetch(url: string | URL, { method, headers, body, signal }: RequestInit = {}): Promise<Response> {
  // Encodes a form and says what type it is.
  const encoded = body == null ? null : new Response(body)
  const type = encoded?.headers.get('content-type')
  const all = { ...(type && { 'content-type': type }), ...(headers as Record<string, string>) }
  const { status, statusText, url: from, headers: got, chunks } = await open({ url: String(url), method, headers: all, body: encoded ? new Uint8Array(await encoded.arrayBuffer()) : undefined, follow: true }, signal)
  const parts = []
  for await (const chunk of chunks) parts.push(chunk as Uint8Array<ArrayBuffer>)
  const res = new Response([204, 205, 304].includes(status) ? null : new Blob(parts), { status, statusText, headers: got })
  return Object.defineProperty(res, 'url', { value: from })
}

// The most bytes handed over at once.
const PIECE = 1024 * 1024

// Asks where to save a file; resolves to a stream that writes it there, or null when cancelled.
export async function saveTo(name: string, mime: string): Promise<WritableStream<Uint8Array> | null> {
  const id = ++lastId
  // Answered one at a time, so the bytes don't pile up.
  const answered = (send: () => void) =>
    new Promise<boolean>((resolve, reject) => {
      waiting.set(id, (m) => ('ack' in m ? resolve(m.ack) : reject(new Error('error' in m ? m.error : 'Saving failed'))))
      send()
    })
  if (!(await answered(() => ask(id, { do: 'save', name, mime })))) {
    waiting.delete(id)
    return null
  }
  return new WritableStream({
    async write(data) {
      for (let at = 0; at < data.length; at += PIECE) await answered(() => sendBytes(id, data.subarray(at, at + PIECE)))
    },
    async close() {
      await answered(() => ask(id, { do: 'done' }))
      waiting.delete(id)
    },
    abort() {
      ask(id, { do: 'cancel' })
      waiting.delete(id)
    }
  })
}
