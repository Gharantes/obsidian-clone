import { sha256 } from '@noble/hashes/sha2.js'
import { Buffer } from 'buffer'

export const randomBytes = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n)))

// Only SHA-256, the one src/main uses.
export function createHash(_name: 'sha256') {
  const hash = sha256.create()
  const self = {
    update: (data: string | Uint8Array) => (hash.update(typeof data === 'string' ? new TextEncoder().encode(data) : data), self),
    digest: (_encoding: 'hex') => Buffer.from(hash.digest()).toString('hex')
  }
  return self
}
