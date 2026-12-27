// The sync service (sync-server/worker.js) as the app talks to it.

import { buffer } from 'node:stream/consumers'
import { parseJson } from './chats.ts'
import { bearer, send, type Request } from './http.ts'

export const OFFLINE = "Couldn't reach the sync service. Your changes are safe here and will sync later."
export const KEY_REFUSED = "The sync service refused this device's access key. Paste a new one in Settings → Sync."
const OUTDATED = 'The sync service needs an update to keep images by book. Run "npm run setup" in the sync-server folder.'
const NOT_THE_SERVICE = "That address doesn't answer like the sync service. Check it in Settings → Sync."

export type RemoteDoc = { version: string; body: string }

// The sync service, as sync.ts uses it.
export interface Remote {
  // Every document's version, by id.
  list(): Promise<Map<string, string>>
  getDoc(id: string): Promise<RemoteDoc | null>
  // Replaces version `base` (null: there must be no document yet); returns the new version, or
  // null when someone else wrote first.
  putDoc(id: string, body: string, base: string | null): Promise<string | null>
  // The hashes of the blobs a document has. Each document has its own.
  blobs(id: string): Promise<Set<string>>
  putBlob(id: string, hash: string, data: Uint8Array): Promise<void>
  getBlob(id: string, hash: string): Promise<Uint8Array>
  // Deletes all of a document's blobs; having none is fine.
  deleteBlobs(id: string): Promise<void>
  // Deletes the blobs from before they were kept by document.
  deleteOldBlobs(): Promise<void>
}

// `current`: the one asking.
export type Device = { id: string; name: string; current: boolean }

const isText = (v: unknown): v is string => typeof v === 'string'

// Reads an answer's JSON, which must pass `valid`.
function parse<T>(body: Uint8Array, valid: (json: any) => boolean): T {
  const json = parseJson(Buffer.from(body).toString())
  if (!valid(json)) throw new Error(NOT_THE_SERVICE)
  return json
}

// The service over HTTP.
export class Http implements Remote {
  address: URL
  key: string

  constructor(address: string, key: string) {
    const url = URL.parse(address.trim())
    if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))))
      throw new Error('The address has to start with https://, like https://personal-sync.example.workers.dev')
    if (!/^[\x21-\x7e]+$/.test(key.trim())) throw new Error("That isn't an access key. Paste the whole key, without spaces.")
    this.address = url
    this.key = key.trim()
  }

  // The answer's status, version and body, when the status is one of `expected`. A redirect isn't
  // followed: that could hand the key to another site.
  async send(method: string, path: string, expected: number[], { headers, body }: Request = {}) {
    // The whole exchange, sending included: a 32 MB part gets time to go up a slow connection.
    const timeout = (/\/(blobs|docs)\//.test(path) ? 30 * 60 : 60) * 1000
    const offline = () => {
      throw new Error(OFFLINE)
    }
    const res = await send(new URL(path, this.address), { method, headers: { ...headers, ...bearer(this.key) }, body, timeout }).catch(offline)
    const status = res.statusCode!
    if (status === 401 || !expected.includes(status)) {
      res.destroy()
      if (status === 401) throw new Error(KEY_REFUSED)
      throw new Error(status >= 500 ? `The sync service had a problem (${status} ${res.statusMessage}). It will be tried again next time.` : NOT_THE_SERVICE)
    }
    // Proxies that compress an answer mark its version as weak (W/).
    const version = res.headers.etag?.replace(/^W\//, '').replaceAll('"', '')
    return { status, version, body: await buffer(res).catch(offline) }
  }

  // A request about blobs, which a service from before they were kept by document refuses with a 400.
  async sendBlobs(method: string, path: string, expected: number[]) {
    const answer = await this.send(method, `/v1/books/blobs${path}`, [...expected, 400])
    if (answer.status === 400) throw new Error(OUTDATED)
    return answer
  }

  async nameDevice(name: string) {
    await this.send('PUT', '/v1/devices/me', [204], { body: JSON.stringify({ name }) })
  }

  async devices(): Promise<Device[]> {
    const { body } = await this.send('GET', '/v1/devices', [200])
    const valid = (d: any) => isText(d?.id) && isText(d.name) && typeof d.current === 'boolean'
    return parse<{ devices: Device[] }>(body, (j) => Array.isArray(j?.devices) && j.devices.every(valid)).devices
  }

  // Lets another device in; returns its key, which can't be read again.
  async addDevice(): Promise<string> {
    return parse<{ key: string }>((await this.send('POST', '/v1/devices', [201])).body, (j) => isText(j?.key)).key
  }

  // One already gone is fine.
  async removeDevice(id: string) {
    await this.send('DELETE', `/v1/devices/${encodeURIComponent(id)}`, [204, 404])
  }

  async list() {
    const { body } = await this.send('GET', '/v1/books/docs', [200])
    const { docs } = parse<{ docs: Record<string, string> }>(body, (j) => !!j?.docs && typeof j.docs === 'object' && Object.values(j.docs).every(isText))
    return new Map(Object.entries(docs))
  }

  async getDoc(id: string) {
    const { status, version, body } = await this.send('GET', `/v1/books/docs/${id}`, [200, 404])
    if (status === 404) return null
    if (!version) throw new Error(NOT_THE_SERVICE)
    return { version, body: body.toString() }
  }

  async putDoc(id: string, body: string, base: string | null) {
    const headers: Record<string, string> = base === null ? { 'if-none-match': '*' } : { 'if-match': `"${base}"` }
    const answer = await this.send('PUT', `/v1/books/docs/${id}`, [200, 412], { headers, body })
    return answer.status === 412 ? null : parse<{ version: string }>(answer.body, (j) => isText(j?.version)).version
  }

  async blobs(id: string) {
    const { body } = await this.sendBlobs('GET', `/${id}`, [200])
    return new Set(parse<{ blobs: string[] }>(body, (j) => Array.isArray(j?.blobs) && j.blobs.every(isText)).blobs)
  }

  async putBlob(id: string, hash: string, data: Uint8Array) {
    await this.send('PUT', `/v1/books/blobs/${id}/${hash}`, [204], { body: data })
  }

  async getBlob(id: string, hash: string) {
    const { status, body } = await this.sendBlobs('GET', `/${id}/${hash}`, [200, 404])
    if (status === 404) throw new Error('One of its images is missing from the sync service.')
    return body
  }

  async deleteBlobs(id: string) {
    await this.sendBlobs('DELETE', `/${id}`, [204])
  }

  async deleteOldBlobs() {
    await this.sendBlobs('DELETE', '', [204])
  }
}
