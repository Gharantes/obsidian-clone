// Writing with the Claude Code installed on this computer.

import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'
import { promisify } from 'node:util'
import type { Settings } from '../renderer/api.ts'
import type { Generation } from './ai.ts'
import { parseJson } from './chats.ts'
import { naturalCompare } from './files.ts'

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

// Runs Claude Code headless with no tools, feeding the prompt on stdin and streaming the reply.
async function run(path: string, { claudeModel, claudeEffort }: Settings['ai'], workdir: string, { prompt, system, onText, signal }: Generation) {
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

// Generates with the configured Claude Code, or the one found.
export async function claudeCode(ai: Settings['ai'], home: string, workdir: string, what: Generation) {
  const path = await findClaude(ai.claudePath, home)
  if (!path)
    throw new Error(
      ai.claudePath
        ? `Claude Code not found at ${ai.claudePath}`
        : 'Claude Code not found. Install it (npm i -g @anthropic-ai/claude-code), then run `claude` once to log in, or set its path in Settings.'
    )
  return run(path, ai, workdir, what)
}
