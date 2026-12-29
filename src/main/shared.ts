// Settings shared with other apps through app-launcher's file, which exists once the launcher was opened.

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import type { Settings } from '../renderer/api.ts'
import { parseSettings } from './settings.ts'

const APP = 'obsidian-clone'

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

// `over` on top of `base`, key by key.
function merge(base: any, over: any): any {
  if (over === undefined) return base
  if (!isObject(base) || !isObject(over)) return over
  const out = { ...base }
  for (const [key, value] of Object.entries(over)) out[key] = merge(out[key], value)
  return out
}

// The parts of `now` that aren't the same in `old`, or undefined.
function changes(old: any, now: any): any {
  if (!isObject(old) || !isObject(now)) return isDeepStrictEqual(old, now) ? undefined : now
  const changed = Object.entries(now).flatMap(([key, value]) => {
    const change = changes(old[key], value)
    return change === undefined ? [] : [[key, change]]
  })
  return changed.length ? Object.fromEntries(changed) : undefined
}

const toShared = (s: Settings) => ({
  claude: { path: s.ai.claudePath },
  apis: s.ai.apis,
  cloudflare: s.image.cloudflare,
  // Only once connected: empty values would disconnect the other apps.
  ...(s.sync.address && { sync: s.sync }),
  apps: { [APP]: { claudeModel: s.ai.claudeModel, imageServer: s.image.openai, pixiv: s.pixiv, reddit: s.reddit } }
})

function fromShared(s: Settings, shared: any): Settings {
  const own = shared.apps?.[APP]
  return parseSettings({
    ...s,
    ai: { ...s.ai, claudePath: shared.claude?.path, claudeModel: own?.claudeModel, apis: shared.apis },
    image: { ...s.image, openai: own?.imageServer, cloudflare: shared.cloudflare },
    pixiv: own?.pixiv,
    reddit: own?.reddit,
    // The device's name goes into the titles of copies, so it can't be empty.
    sync: shared.sync ? { ...shared.sync, device: shared.sync.device || s.sync.device || hostname() || 'Computer' } : s.sync
  })
}

// Null when the file is missing or broken, which leaves it alone.
function read(file: string): Record<string, any> | null {
  try {
    const shared = JSON.parse(readFileSync(file, 'utf8'))
    return isObject(shared) ? shared : null
  } catch {
    return null
  }
}

function write(file: string, shared: unknown) {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(shared, null, 2), { mode: 0o600 })
  renameSync(tmp, file)
}

// The app's settings with the shared ones over them. Adds to the file what only this app has, and
// where it's installed.
export function openShared(file: string, s: Settings, installed?: { version: string; path: string }): Settings {
  const shared = read(file)
  if (!shared) return s
  const all = merge(merge(toShared(s), shared), installed && { apps: { [APP]: { installed } } })
  try {
    if (!isDeepStrictEqual(all, shared)) write(file, all)
  } catch (e) {
    console.error('Could not write the shared settings', e)
  }
  return fromShared(s, all)
}

// Puts what changed between two settings in the file, leaving the rest as other apps set it.
export function saveShared(file: string, old: Settings, now: Settings) {
  const change = changes(toShared(old), toShared(now))
  const shared = change && read(file)
  if (shared) write(file, merge(shared, change))
}
