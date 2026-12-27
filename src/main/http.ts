import http from 'node:http'
import https from 'node:https'

export type Request = { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal; timeout?: number }

// Sends a request and resolves to the response, whose body is still to be read. Unlike fetch it has
// no time limits of its own (fetch gives up when an answer takes 5 minutes to start, which a slow
// upload or a local AI model can take), and doesn't follow redirects. `timeout` is for the whole exchange, in ms.
export function send(url: string | URL, { method, headers, body, signal, timeout }: Request = {}): Promise<http.IncomingMessage> {
  const signals = [signal, timeout && AbortSignal.timeout(timeout)].filter((s) => !!s)
  return new Promise((resolve, reject) => {
    const { request } = new URL(url).protocol === 'https:' ? https : http
    const req = request(url, { method, headers: { ...headers, ...(body !== undefined && { 'content-length': Buffer.byteLength(body) }) }, signal: AbortSignal.any(signals) }, resolve)
    // Notices a connection that died.
    req.setSocketKeepAlive(true, 30_000)
    req.on('error', reject)
    req.end(body)
  })
}

export const bearer = (key: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {})

// Why a request failed: fetch only says so in the error's cause.
export function reason(e: any): string {
  const cause = e?.cause ?? e
  return cause?.message || cause?.code || String(cause)
}
