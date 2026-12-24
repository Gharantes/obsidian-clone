export const REPO = 'Gharantes/obsidian-clone'

export interface Job {
  name: string
  status: string
  conclusion: string | null
  steps?: { name: string; status: string; conclusion: string | null }[]
}

export interface Row {
  name: string
  state: 'waiting' | 'running' | 'done' | 'failed'
  detail: string
}

export const isVersion = (version: string) => /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)

export function compareVersions(a: string, b: string) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/** Why this version cannot be released, or null when it can. */
export function versionProblem(version: string, used: string[]): string | null {
  if (!isVersion(version)) return 'Use three numbers, like 1.2.3.'
  if (used.includes(version)) return `${version} was already released.`
  const highest = used.toSorted(compareVersions).at(-1)
  return highest && compareVersions(version, highest) < 0 ? `Must be higher than ${highest}.` : null
}

const VERSION_PLACES = {
  'tauri.conf.json': /("version":\s*")[^"]+/,
  'Cargo.toml': /(\[package\][^[]*?\nversion\s*=\s*")[^"]+/,
  'Cargo.lock': /(\nname = "obsidian-clone"\r?\nversion = ")[^"]+/,
}
export type VersionFile = keyof typeof VERSION_PLACES

/** The text of a src-tauri file with the app's version replaced. */
export function setVersion(file: VersionFile, text: string, version: string) {
  if (!VERSION_PLACES[file].test(text)) throw new Error(`Version not found in ${file}.`)
  return text.replace(VERSION_PLACES[file], (_, before) => before + version)
}

const fraction = (job?: Job) => {
  if (job?.status === 'completed') return 1
  const steps = job?.steps ?? []
  return steps.length ? steps.filter((s) => s.status === 'completed').length / steps.length : 0
}

function toRow(name: string, job?: Job): Row {
  if (!job) return { name, state: 'waiting', detail: 'Waiting' }
  const steps = job.steps ?? []
  if (job.status === 'completed') {
    if (job.conclusion === 'success') return { name, state: 'done', detail: 'Done' }
    const failed = steps.find((s) => s.conclusion === 'failure')
    return { name, state: 'failed', detail: failed ? `Failed at: ${failed.name}` : `Stopped (${job.conclusion})` }
  }
  const current = steps.findIndex((s) => s.status !== 'completed')
  if (job.status !== 'in_progress' || current < 0) {
    return { name, state: 'waiting', detail: 'Waiting for a GitHub machine' }
  }
  return { name, state: 'running', detail: `Step ${current + 1} of ${steps.length}: ${steps[current].name}` }
}

/** Progress of the GitHub run: checks and builds are 90% of it, publishing is the rest. */
export function summarize(jobs: Job[], builds: string[]): { value: number; rows: Row[] } {
  const find = (name: string) => jobs.find((j) => j.name === name)
  const built = builds.reduce((sum, name) => sum + fraction(find(name)), 0) / builds.length
  return {
    value: built * 0.9 + fraction(find('Publish')) * 0.1,
    rows: [...builds, 'Publish'].map((name) => toRow(name, find(name))),
  }
}

// The installer each updater key downloads.
const INSTALLERS = {
  linux: { 'linux-x86_64': '.AppImage' },
  windows: { 'windows-x86_64': '.msi', 'windows-x86_64-msi': '.msi', 'windows-x86_64-nsis': '.exe' },
}

/**
 * The update files of a release, from its .sig files and the previous release's update files.
 * A system that was not built keeps its previous file.
 */
export function updateFiles(
  version: string,
  date: string,
  signatures: Record<string, string>,
  previous: Record<string, string>,
): Record<string, string> {
  if (!Object.keys(signatures).length) throw new Error('No signature (.sig) files found.')

  const build = (installers: Record<string, string>) => {
    const find = (ending: string) => Object.keys(signatures).find((name) => name.endsWith(`${ending}.sig`))
    if (!Object.values(installers).some(find)) return undefined
    const platforms = Object.entries(installers).map(([key, ending]) => {
      const name = find(ending)
      if (!name) throw new Error(`No signature for the ${ending} installer.`)
      const url = `https://github.com/${REPO}/releases/download/v${version}/${name.replace(/\.sig$/, '')}`
      return [key, { signature: signatures[name], url }]
    })
    return JSON.stringify({ version, notes: '', pub_date: date, platforms: Object.fromEntries(platforms) }, null, 2)
  }

  const linux = build(INSTALLERS.linux) ?? previous['latest-linux.json']
  const windows = build(INSTALLERS.windows) ?? previous['latest-windows.json'] ?? previous['latest.json']
  if (!windows) throw new Error('The previous release has no update file for Windows.')
  return {
    ...(linux && { 'latest-linux.json': linux }),
    'latest-windows.json': windows,
    // Read by versions up to 0.0.8.
    'latest.json': windows,
  }
}
