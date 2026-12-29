import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseSettings } from './settings.ts'
import { openShared, saveShared } from './shared.ts'
import { tempDir } from './testing.ts'

const own = parseSettings({
  ai: { claudePath: '/own', claudeModel: 'opus', apis: { groq: { baseUrl: 'http://g', model: 'm', apiKey: 'own' } } },
  pixiv: { session: 'p' },
  sync: { address: 'a', key: 'k', device: 'd' }
})

test('without the launcher, nothing is shared', (t) => {
  const file = join(tempDir(t), 'shared.json')
  assert.equal(openShared(file, own), own)
  saveShared(file, own, parseSettings({}))
  assert.ok(!existsSync(file))
  writeFileSync(file, '{broken')
  assert.equal(openShared(file, own), own)
  saveShared(file, own, parseSettings({}))
  assert.equal(readFileSync(file, 'utf8'), '{broken')
})

test('shared settings win, and the missing ones are added', (t) => {
  const file = join(tempDir(t), 'shared.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, '{"claude":{"path":"","key":"habit"},"apis":{"groq":{"apiKey":"new"}},"apps":{"habit-rpg":{"comfyUrl":"c"}}}')
  const s = openShared(file, own, { version: '1.2.3', path: '/app' })
  assert.equal(s.ai.claudePath, '', 'cleared in the launcher')
  assert.deepEqual(s.ai.apis.groq, { baseUrl: 'http://g', model: 'm', apiKey: 'new' })
  assert.equal(s.ai.claudeModel, 'opus')
  assert.equal(s.pixiv.session, 'p')
  assert.deepEqual(s.sync, own.sync)
  assert.equal(read().claude.key, 'habit')
  assert.equal(read().apps['habit-rpg'].comfyUrl, 'c')
  assert.deepEqual(read().apps['obsidian-clone'].installed, { version: '1.2.3', path: '/app' })
  assert.equal(read().sync, undefined)
  assert.deepEqual(openShared(file, parseSettings({})).ai, { ...s.ai, provider: 'claude-code' })
})

test('saving only touches what changed', (t) => {
  const file = join(tempDir(t), 'shared.json')
  writeFileSync(file, '{}')
  const s = openShared(file, own)
  // Changed in the launcher while the app runs.
  const other = JSON.parse(readFileSync(file, 'utf8'))
  other.claude.path = '/launcher'
  writeFileSync(file, JSON.stringify(other))
  const next = structuredClone(s)
  next.ai.apis.groq.apiKey = 'typed'
  saveShared(file, s, next)
  const now = openShared(file, own)
  assert.equal(now.ai.apis.groq.apiKey, 'typed')
  assert.equal(now.ai.claudePath, '/launcher')
})
