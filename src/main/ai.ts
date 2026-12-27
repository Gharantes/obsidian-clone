import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'
import { promisify } from 'node:util'
import type { ApiConfig, Settings } from '../renderer/api.ts'
import { parseJson } from './chats.ts'
import { naturalCompare } from './files.ts'
import { bearer, reason, send } from './http.ts'

const WIN = process.platform === 'win32'
const EXE = WIN ? 'claude.exe' : 'claude'

// Where npm's claude.cmd leads: Node doesn't start .cmd files, and cmd.exe would mangle the prompt. Null when it isn't an .exe.
export function shimTarget(shim: string): string | null {
  const target = /"%(?:~dp0|dp0%)\\([^"]+\.exe)"/i.exec(readFileSync(shim, 'utf8'))?.[1]
  return target ? join(dirname(shim), target) : null
}

// Claude Code executables worth trying, most likely first: PATH, the native installer, then
// the binary bundled with the VS Code (and fork) extension.
async function candidates(home: string): Promise<string[]> {
  const found = await promisify(execFile)(WIN ? 'where.exe' : 'which', WIN ? ['claude'] : ['-a', 'claude'], { windowsHide: true }).catch(() => ({ stdout: '' }))
  const onPath = found.stdout.split(/\r?\n/).filter(Boolean)
  const paths = WIN ? onPath.filter((p) => /\.exe$/i.test(p)) : onPath
  if (WIN) paths.push(...onPath.filter((p) => /\.cmd$/i.test(p)).flatMap((p) => shimTarget(p) ?? []))
  paths.push(join(home, '.local', 'bin', EXE), join(home, '.claude', 'local', EXE))
  if (!WIN) paths.push('/opt/homebrew/bin/claude', '/usr/local/bin/claude')
  for (const editor of ['.vscode', '.vscode-insiders', '.cursor', '.windsurf']) {
    const dir = join(home, editor, 'extensions')
    const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('anthropic.claude-code-')) : []
    // Newest first.
    names.sort((a, b) => naturalCompare(b, a))
    paths.push(...names.map((n) => join(dir, n, 'resources', 'native-binary', EXE)))
  }
  return paths
}

// The configured Claude Code executable if it exists, else the first one found.
export async function findClaude(configured: string, home: string): Promise<string | null> {
  if (configured) return !existsSync(configured) ? null : WIN && /\.cmd$/i.test(configured) ? shimTarget(configured) : configured
  return (await candidates(home)).find((p) => existsSync(p)) ?? null
}

// Reads one line of `claude --output-format stream-json --include-partial-messages`.
export function parseClaudeLine(line: string): { text?: string; final?: string; error?: string } {
  const ev = parseJson(line)
  if (ev?.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') return { text: ev.event.delta.text }
  if (ev?.type !== 'result') return {}
  if (ev.is_error || ev.subtype !== 'success') {
    const errors = Array.isArray(ev.errors) ? ev.errors.filter((e: unknown) => typeof e === 'string').join('\n') : ''
    return { error: ev.result || errors || ev.subtype || 'Claude Code failed' }
  }
  return { final: ev.result ?? '' }
}

export type Generation = { prompt: string; system: string; onText: (text: string) => void; signal: AbortSignal }

// Runs Claude Code headless with no tools, feeding the prompt on stdin and streaming the reply.
async function claudeCode(path: string, { claudeModel, claudeEffort }: Settings['ai'], workdir: string, { prompt, system, onText, signal }: Generation) {
  mkdirSync(workdir, { recursive: true })
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--system-prompt', system]
  if (claudeModel) args.push('--model', claudeModel)
  if (claudeEffort) args.push('--effort', claudeEffort)
  const { CLAUDECODE: _, ...env } = process.env
  const child = spawn(path, args, { cwd: workdir, env, windowsHide: true })
  const exit = new Promise<string | null>((resolve, reject) => {
    child.on('error', (e) => reject(new Error(`Could not start Claude Code (${path}): ${e.message}`)))
    child.on('close', (code) => resolve(code === 0 ? null : code === null ? 'a signal' : `code ${code}`))
  })
  // Kills the whole tree, as Claude Code may have started processes of its own.
  const stop = () => (WIN && child.pid ? execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}) : child.kill('SIGKILL'))
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()

  // The process may exit before reading everything.
  child.stdin.on('error', () => {})
  child.stdin.end(prompt)
  const stderr = text(child.stderr).catch(() => '')
  let streamed = false
  let error: string | undefined
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (signal.aborted) return
    const ev = parseClaudeLine(line)
    if (ev.text) onText(ev.text)
    // CLI without partial messages.
    else if (ev.final && !streamed) onText(ev.final)
    streamed ||= !!ev.text
    error = ev.error ?? error
  })
  const failed = await exit.finally(() => signal.removeEventListener('abort', stop))
  if (signal.aborted) return
  if (error) throw new Error(error)
  if (failed) throw new Error((await stderr).trim() || `Claude Code exited with ${failed}`)
}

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
// with the signal isn't an error.
export async function generate(ai: Settings['ai'], home: string, workdir: string, what: Generation) {
  if (ai.provider !== 'claude-code') {
    const cfg = ai.apis[ai.provider]
    if (!cfg?.baseUrl) throw new Error("This provider isn't set up yet. Add it in Settings.")
    return openaiCompatible(cfg, what)
  }
  const path = await findClaude(ai.claudePath, home)
  if (!path)
    throw new Error(
      ai.claudePath
        ? `Claude Code not found at ${ai.claudePath}`
        : 'Claude Code not found. Install it (npm i -g @anthropic-ai/claude-code), then run `claude` once to log in, or set its path in Settings.'
    )
  return claudeCode(path, ai, workdir, what)
}
