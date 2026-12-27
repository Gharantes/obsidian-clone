import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadSettings, maskSecrets, parseSettings, saveSettings, unmaskSecrets } from './settings.ts'
import { tempDir } from './testing.ts'

test('missing settings take their defaults', (t) => {
  const file = join(tempDir(t), 'settings.json')
  for (const text of [null, '{}', 'broken']) {
    if (text !== null) writeFileSync(file, text)
    const s = loadSettings(file)
    assert.deepEqual([s.sync.address, s.ai.provider, s.image.provider], ['', 'claude-code', 'pollinations'])
  }
  writeFileSync(file, '{"ai":{"openai":{"baseUrl":"http://x","apiKey":"k"}}}')
  const s = loadSettings(file)
  assert.deepEqual(s.ai.apis, { openai: { baseUrl: 'http://x', model: '', apiKey: 'k' } }, 'the single API of older settings')
  saveSettings(file, s)
  assert.deepEqual(loadSettings(file), s)
})

test('the renderer never holds the secrets, nor erases them', () => {
  const s = parseSettings({ ai: { apis: { groq: { apiKey: 'one' } } }, image: { openai: { apiKey: 'two' } }, pixiv: { session: 'three' }, reddit: { session: 'four' }, sync: { address: 'a', key: 'five' } })
  const shown = maskSecrets(s)
  for (const secret of ['one', 'two', 'three', 'four', 'five']) assert.ok(!JSON.stringify(shown).includes(secret), secret)
  assert.deepEqual(unmaskSecrets(shown, s), s)
  shown.pixiv.session = 'new'
  shown.reddit.session = ''
  const changed = unmaskSecrets(shown, s)
  assert.deepEqual([changed.pixiv.session, changed.reddit.session], ['new', ''])
})
