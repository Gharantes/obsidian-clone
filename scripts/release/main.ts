// Opens the release page in the browser. Usage: npm run release
import { exec, execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import {
  compareVersions, isVersion, REPO, setVersion, summarize, versionProblem, type Job, type Row, type VersionFile,
} from './release.ts'

const PLATFORMS: Record<string, string[]> = { both: ['linux', 'windows'], linux: ['linux'], windows: ['windows'] }
const TAURI_FILES: VersionFile[] = ['tauri.conf.json', 'Cargo.toml', 'Cargo.lock']
const VERSION_FILES = ['package.json', 'package-lock.json', ...TAURI_FILES.map((file) => `src-tauri/${file}`)]
const API = `repos/${REPO}`

interface State {
  version: string
  value: number
  rows: Row[]
  note?: string
  finished?: boolean
  error?: string
  url?: string
}

process.chdir(join(import.meta.dirname, '../..'))
// Git must fail instead of waiting for a password in the terminal.
process.env.GIT_TERMINAL_PROMPT = '0'

const run = async (command: string, ...args: string[]) => (await promisify(execFile)(command, args)).stdout.trimEnd()
const github = async (...args: string[]) => JSON.parse(await run('gh', 'api', ...args))

function errorText(e: any): string {
  if (e.code === 'ENOENT' && e.syscall?.startsWith('spawn')) return `"${e.path}" is not installed on this computer.`
  return e.stderr?.trim() || e.message
}

async function getStatus() {
  const [branch, changes, tags, releases] = await Promise.all([
    run('git', 'branch', '--show-current'),
    run('git', 'status', '--porcelain'),
    run('git', 'ls-remote', '--tags', '--refs', 'origin'),
    // shortcut: reads the newest 100 releases, add paging when there are more
    github(`${API}/releases?per_page=100`),
    run('git', 'fetch', 'origin', 'main'),
  ])
  const [behind, ahead] = (await run('git', 'rev-list', '--left-right', '--count', 'origin/main...HEAD'))
    .split('\t')
    .map(Number)

  const previous = new Map<string, { date: string | null; platforms: string[] }>()
  for (const line of tags.split('\n')) previous.set(line.split('refs/tags/v')[1] ?? '', { date: null, platforms: [] })
  for (const r of releases) {
    const has = (ending: string) => r.assets.some((a: { name: string }) => a.name.endsWith(ending))
    previous.set(r.tag_name.replace(/^v/, ''), {
      date: r.published_at,
      platforms: [has('.AppImage') && 'Linux', has('.exe') && 'Windows'].filter((p) => p !== false),
    })
  }

  return {
    previous: [...previous]
      .filter(([version]) => isVersion(version))
      .sort(([a], [b]) => compareVersions(b, a))
      .map(([version, info]) => ({ version, ...info })),
    changes: changes ? changes.split('\n').map((line) => line.slice(3)) : [],
    ahead,
    problem:
      branch !== 'main' ? `You are on "${branch}". Switch to main to release.`
      : behind ? `GitHub has ${behind} commit(s) you do not have. Run "git pull" first.`
      : changes ? 'Commit or stash these files first:'
      : null,
  }
}

async function commitVersion(version: string) {
  try {
    await promisify(exec)(`npm version ${version} --no-git-tag-version --allow-same-version`)
    for (const file of TAURI_FILES) {
      const path = `src-tauri/${file}`
      writeFileSync(path, setVersion(file, readFileSync(path, 'utf8'), version))
    }
    if (await run('git', 'status', '--porcelain')) {
      await run('git', 'commit', '-m', `Version ${version}`, '--', ...VERSION_FILES)
    }
  } catch (e) {
    await run('git', 'checkout', 'HEAD', '--', ...VERSION_FILES)
    throw e
  }
}

async function startBuild(platforms: string): Promise<{ workflow_run_id: number; html_url: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await github(
        '-X', 'POST', `${API}/actions/workflows/release.yml/dispatches`,
        '-f', 'ref=main', '-f', `inputs[platforms]=${platforms}`, '-F', 'return_run_details=true',
      )
    } catch (e) {
      // GitHub takes a few seconds to notice a workflow file that was just pushed.
      if (attempt === 5 || !/HTTP (404|422)/.test(errorText(e))) throw e
      await sleep(3000)
    }
  }
}

let pushing = false
let state: State | null = null
const pages = new Set<ServerResponse>()

const sendState = (page: ServerResponse) => page.write(`data: ${JSON.stringify(state)}\n\n`)
function setState(next: State) {
  state = next
  pages.forEach(sendState)
}

async function release(version: string, platforms: string) {
  const builds = ['Checks', ...PLATFORMS[platforms].map((p) => `Build ${p}`)]
  const report = (value: number, push: Row, jobs: Job[] = [], note?: string) => {
    const remote = summarize(jobs, builds)
    setState({ version, value: value + remote.value * 0.95, rows: [push, ...remote.rows], note })
  }
  const local = (value: number, detail: string) =>
    report(value, { name: 'Send to GitHub', state: 'running', detail })

  let started
  pushing = true
  try {
    local(0, 'Checking the repository')
    const { problem, previous } = await getStatus()
    const blocked = problem ?? versionProblem(version, previous.map((p) => p.version))
    if (blocked) throw new Error(blocked)
    local(0.01, 'Saving the version number')
    await commitVersion(version)
    local(0.02, 'Pushing main')
    await run('git', 'push', 'origin', 'main')
    local(0.04, 'Starting the build')
    started = await startBuild(platforms)
  } finally {
    pushing = false
    exitIfUnused()
  }

  const sent: Row = { name: 'Send to GitHub', state: 'done', detail: 'Done' }
  let jobs: Job[] = []
  for (;;) {
    try {
      const { status, conclusion } = await github(`${API}/actions/runs/${started.workflow_run_id}`)
      jobs = (await github(`${API}/actions/runs/${started.workflow_run_id}/jobs`)).jobs
      report(0.05, sent, jobs)
      if (status === 'completed') {
        if (conclusion === 'success') return { url: `https://github.com/${REPO}/releases/tag/v${version}` }
        return {
          url: started.html_url,
          error: `The build did not finish (${conclusion}). ${version} was not released, so you can use it again.`,
        }
      }
    } catch (e) {
      report(0.05, sent, jobs, `Could not reach GitHub, trying again. ${errorText(e)}`)
    }
    await sleep(3000)
  }
}

// Stops the server a few seconds after the page is closed.
function exitIfUnused() {
  setTimeout(() => {
    if (!pages.size && !pushing) process.exit()
  }, 3000)
}

let used: string[] = []

async function readJson(req: IncomingMessage) {
  let text = ''
  for await (const chunk of req) text += chunk
  return JSON.parse(text)
}

async function handle(req: IncomingMessage, res: ServerResponse, route: string, query: URLSearchParams) {
  const json = (data: unknown, status = 200) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))

  switch (`${req.method} ${route}`) {
    case 'GET ':
      return res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(readFileSync(join(import.meta.dirname, 'index.html')))
    case 'GET events':
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      pages.add(res)
      res.on('close', () => {
        pages.delete(res)
        exitIfUnused()
      })
      return sendState(res)
    case 'GET status': {
      const status = await getStatus()
      used = status.previous.map((p) => p.version)
      return json(status)
    }
    case 'GET version-problem':
      return json(versionProblem(query.get('version') ?? '', used))
    case 'POST release': {
      const { version, platforms } = await readJson(req)
      if (state && !state.finished) return json({ error: 'A release is already running.' }, 409)
      if (!Object.hasOwn(PLATFORMS, platforms)) return json({ error: 'Choose what to release for.' }, 400)
      release(version, platforms)
        .catch((e) => ({ error: errorText(e), url: undefined }))
        .then((result) => {
          const rows = state!.rows.map((row) => (row.state === 'running' ? { ...row, state: 'failed' as const } : row))
          setState({ ...state!, rows, note: undefined, ...result, finished: true })
        })
      return json({})
    }
    default:
      return json({ error: 'Not found.' }, 404)
  }
}

// Other sites cannot guess the token, so they cannot start a release.
const token = randomUUID()
const server = createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost')
  if (!pathname.startsWith(`/${token}/`)) return void res.writeHead(404).end()
  handle(req, res, pathname.slice(token.length + 2), searchParams).catch((e) => {
    res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: errorText(e) }))
  })
})

server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${token}/`
  console.log(`Release page: ${url}\nClose the page to stop.`)
  const [command, ...args] =
    process.platform === 'win32' ? ['cmd', '/c', 'start', '', url]
    : process.platform === 'darwin' ? ['open', url]
    : ['xdg-open', url]
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
})
