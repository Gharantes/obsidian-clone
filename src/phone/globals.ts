// What src/main expects of Node's globals; imported before anything of it.

import { Buffer } from 'buffer'

Object.assign(globalThis, { Buffer })
// The sync flags are only read on the thread that sets them here, so they needn't be shared.
globalThis.SharedArrayBuffer ??= ArrayBuffer as unknown as SharedArrayBufferConstructor
