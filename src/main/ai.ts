import { text } from 'node:stream/consumers'
import type { ApiConfig, Settings } from '../renderer/api.ts'
import { parseJson } from './chats.ts'
import { bearer, reason, send } from './http.ts'

export type Generation = { prompt: string; system: string; onText: (text: string) => void; signal: AbortSignal }

// The payloads of a Server-Sent Events stream's `data:` lines.
export async function* sseData(chunks: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder()
  let rest = ''
  for await (const chunk of chunks) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n')
    rest = lines.pop()!
    for (const line of lines) if (line.startsWith('data:')) yield line.slice(5).trim()
  }
}

// Streams from any OpenAI-compatible /chat/completions endpoint.
async function openaiCompatible(cfg: ApiConfig, { prompt, system, onText, signal }: Generation) {
  const body = JSON.stringify({ model: cfg.model, stream: true, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] })
  try {
    const res = await send(`${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...bearer(cfg.apiKey) }, body, signal }).catch((e) => {
      throw new Error(`Could not reach ${cfg.baseUrl} (${reason(e)}). Is the server running and the URL right?`)
    })
    if (res.statusCode! < 200 || res.statusCode! > 299) throw new Error(`${res.statusCode} ${res.statusMessage}: ${(await text(res)).slice(0, 500)}`)
    for await (const data of sseData(res)) {
      const json = parseJson(data)
      if (json?.error) throw new Error(json.error.message ?? JSON.stringify(json.error))
      const piece = json?.choices?.[0]?.delta?.content
      if (piece) onText(piece)
    }
  } catch (e) {
    if (!signal.aborted) throw e
  }
}

// The model ids an OpenAI-compatible server offers (GET /models), e.g. what's pulled in Ollama.
export async function listModels(cfg: ApiConfig): Promise<string[]> {
  const res = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/models`, { headers: bearer(cfg.apiKey), signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
  const { data } = (await res.json()) as any
  return (Array.isArray(data) ? data : []).map((m) => m?.id).filter((id) => typeof id === 'string').sort()
}

// Generates with the configured provider, calling onText for each piece of the reply. Stopping it
// with the signal isn't an error. `claudeCode` runs that provider, which is a program on the computer.
export async function generate(ai: Settings['ai'], what: Generation, claudeCode: (ai: Settings['ai'], what: Generation) => Promise<void>) {
  if (ai.provider === 'claude-code') return claudeCode(ai, what)
  const cfg = ai.apis[ai.provider]
  if (!cfg?.baseUrl) throw new Error("This provider isn't set up yet. Add it in Settings.")
  return openaiCompatible(cfg, what)
}
