import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ApiConfig, Settings } from '../renderer/api.ts'

const text = (v: unknown, or = '') => (typeof v === 'string' ? v : or)
const api = (v: any, baseUrl = ''): ApiConfig => ({ baseUrl: text(v?.baseUrl, baseUrl), model: text(v?.model), apiKey: text(v?.apiKey) })

// Settings from JSON (see the renderer's type for what they are), with defaults for what's missing.
export function parseSettings(s: any): Settings {
  const apis = Object.fromEntries(Object.entries(s?.ai?.apis ?? {}).map(([id, a]) => [id, api(a)]))
  // The single API of older settings.
  if (s?.ai?.openai) apis.openai ??= api(s.ai.openai)
  return {
    ai: {
      provider: text(s?.ai?.provider, 'claude-code'),
      claudePath: text(s?.ai?.claudePath),
      claudeModel: text(s?.ai?.claudeModel, 'sonnet'),
      claudeEffort: text(s?.ai?.claudeEffort),
      apis
    },
    image: {
      provider: text(s?.image?.provider, 'pollinations') as Settings['image']['provider'],
      openai: api(s?.image?.openai, 'http://127.0.0.1:8080/v1'),
      cloudflare: { accountId: text(s?.image?.cloudflare?.accountId), apiToken: text(s?.image?.cloudflare?.apiToken) }
    },
    pixiv: { session: text(s?.pixiv?.session) },
    reddit: { session: text(s?.reddit?.session) },
    sync: { address: text(s?.sync?.address), key: text(s?.sync?.key), device: text(s?.sync?.device) }
  }
}

// A missing or broken file means defaults.
export function loadSettings(file: string): Settings {
  try {
    return parseSettings(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return parseSettings({})
  }
}

export function saveSettings(file: string, s: Settings) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(s, null, 2))
}

const MASK = '••••••••'

// Every place a secret is kept.
const secrets = (s: Settings): [object: any, key: string][] => [
  ...Object.values(s.ai.apis).map((a): [any, string] => [a, 'apiKey']),
  [s.image.openai, 'apiKey'],
  [s.pixiv, 'session'],
  [s.reddit, 'session'],
  [s.sync, 'key']
]

// The renderer never sees the stored API keys, only whether there are any.
export function maskSecrets(s: Settings): Settings {
  s = structuredClone(s)
  for (const [o, key] of secrets(s)) if (o[key]) o[key] = MASK
  return s
}

// Settings from the renderer, with the secrets it didn't change taken from the `old` ones.
export function unmaskSecrets(s: Settings, old: Settings): Settings {
  s = parseSettings(s)
  for (const [id, a] of Object.entries(s.ai.apis)) if (a.apiKey === MASK) a.apiKey = old.ai.apis[id]?.apiKey ?? ''
  if (s.image.openai.apiKey === MASK) s.image.openai.apiKey = old.image.openai.apiKey
  if (s.pixiv.session === MASK) s.pixiv.session = old.pixiv.session
  if (s.reddit.session === MASK) s.reddit.session = old.reddit.session
  // Changed only by connecting: the dialog may have been opened before that.
  s.sync = structuredClone(old.sync)
  return s
}
