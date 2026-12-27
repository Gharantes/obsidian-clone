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

// What electron-builder writes for each system, and the app's updater reads.
const UPDATE_FILES = ['latest.yml', 'latest-linux.yml']

/**
 * The update files of a release, from the ones just built and the previous release's. They point at
 * their own release, since a system that was not built keeps its previous file.
 */
export function updateFiles(version: string, built: Record<string, string>, previous: Record<string, string>): Record<string, string> {
  if (!UPDATE_FILES.some((name) => built[name])) throw new Error('No update files (latest*.yml) were built.')
  const files: Record<string, string> = {}
  for (const name of UPDATE_FILES) {
    const text = built[name]?.replace(/^([\s-]*(?:url|path): )(\S+)$/gm, `$1https://github.com/${REPO}/releases/download/v${version}/$2`) ?? previous[name]
    if (text) files[name] = text
  }
  return files
}
