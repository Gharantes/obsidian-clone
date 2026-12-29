import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, win32 } from 'node:path'
import { test } from 'node:test'
import { generate, sseData } from './ai.ts'
import { parseClaudeLine, shimTarget } from './claude.ts'
import { parseSettings } from './settings.ts'
import { tempDir } from './testing.ts'

test('Claude Code stream-json lines', () => {
  const line = (json: unknown) => parseClaudeLine(JSON.stringify(json))
  assert.deepEqual(line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } } }), { text: 'Hi' })
  assert.deepEqual(line({ type: 'result', subtype: 'success', is_error: false, result: 'Hi there' }), { final: 'Hi there' })
  assert.deepEqual(line({ type: 'result', subtype: 'success', is_error: true, result: 'Please run /login' }), { error: 'Please run /login' })
  assert.deepEqual(line({ type: 'system', subtype: 'init' }), {})
  assert.deepEqual(parseClaudeLine('not json'), {})
})

test('server-sent events split across chunks', async () => {
  async function* chunks() {
    for (const c of ['data: {"a":1}\n\nda', 'ta: {"b":2}\r\n', ': comment\ndata: [DONE]\n']) yield Buffer.from(c)
  }
  assert.deepEqual(await Array.fromAsync(sseData(chunks())), ['{"a":1}', '{"b":2}', '[DONE]'])
})

test("npm's claude.cmd leads to the executable", (t) => {
  const file = join(tempDir(t), 'claude.cmd')
  writeFileSync(file, '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
  assert.ok(shimTarget(file)!.endsWith(win32.join('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')))
  writeFileSync(file, '"%_prog%"  "%dp0%\\node_modules\\cli.js" %*')
  assert.equal(shimTarget(file), null)
})

test('streams from an OpenAI-compatible server until stopped', async (t) => {
  let asked: any
  const server = createServer(async (req, res) => {
    asked = { url: req.url, key: req.headers.authorization, body: JSON.parse((await Array.fromAsync(req)).join('')) }
    if (asked.body.model === 'none') return void res.writeHead(404).end('no such model')
    // Never ended: stopping has to.
    for (const text of ['Hel', 'lo']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => (server.closeAllConnections(), server.close()))
  const ask = async (model: string) => {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`
    const { ai } = parseSettings({ ai: { provider: 'x', apis: { x: { baseUrl, model, apiKey: 'k' } } } })
    const stop = new AbortController()
    let got = ''
    await generate(ai, { prompt: 'p', system: 's', signal: stop.signal, onText: (s) => (got += s) === 'Hello' && stop.abort() }, async () => {})
    return got
  }
  assert.equal(await ask('m'), 'Hello')
  assert.deepEqual([asked.url, asked.key, asked.body.messages.length], ['/v1/chat/completions', 'Bearer k', 2])
  await assert.rejects(ask('none'), /404 Not Found: no such model/)
})
