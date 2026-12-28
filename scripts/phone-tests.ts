// Loaded before the tests of src/main to run them on the phone app's SQLite and hashing.

import { registerHooks } from 'node:module'
import initSqlite from '@sqlite.org/sqlite-wasm'

const REPLACED: Record<string, string> = { 'node:sqlite': '../src/phone/node/sqlite.ts', 'node:crypto': '../src/phone/node/crypto.ts' }
registerHooks({
  resolve: (name, context, next) => next(context.parentURL?.includes('/src/main/') && REPLACED[name] ? new URL(REPLACED[name], import.meta.url).href : name, context)
})

const { setSqlite } = await import('../src/phone/node/sqlite.ts')
const sqlite = await initSqlite()
// Files in the WebAssembly module's own memory.
setSqlite(sqlite, (file) => new sqlite.oo1.DB(file.replaceAll('/', '_'), 'c'))
