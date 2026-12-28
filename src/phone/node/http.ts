// node:http's and node:https's request, as src/main/http.ts uses it, sent by Android (see native.ts).

import { open } from '../native.ts'

type Options = { method?: string; headers?: Record<string, string>; signal: AbortSignal }

function request(url: string | URL, { method, headers, signal }: Options, answered: (res: unknown) => void) {
  let failed = (_e: Error) => {}
  return {
    setSocketKeepAlive() {},
    on(_event: 'error', cb: (e: Error) => void) {
      failed = cb
    },
    end(body?: string | Uint8Array) {
      const stop = new AbortController()
      open({ url: String(url), method, headers, body, follow: false }, AbortSignal.any([signal, stop.signal])).then(
        ({ status, statusText, headers, chunks }) => answered({ statusCode: status, statusMessage: statusText, headers, destroy: () => stop.abort(), [Symbol.asyncIterator]: () => chunks }),
        (e) => failed(e)
      )
    }
  }
}

export default { request }
