// When the library syncs (see sync.ts for how): as the app starts, when a book is closed, on
// request, and as the app quits. Passes run one at a time, each in a worker (syncWorker.ts) with its
// own database connection.

import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { SyncStatus } from '../renderer/api.ts'
import { PART } from './bookDoc.ts'
import { message, type Db } from './db.ts'
import { state, type Mode, type Report } from './sync.ts'
import type { FromWorker, Job } from './syncWorker.ts'

// How long quitting may take to send what's left.
const QUIT_LIMIT = 120_000

export const CLAIMED = 'This book is being updated. Try again in a moment.'

// Why a full pass stops, as places in its `stop` flags: the app is quitting, or a window waits for
// its book (the pass is run again after).
const QUITTING = 0
const UPDATING = 1

// What syncing needs from the app.
export interface App {
  dir: string
  db: Db
  // The service's address is empty when not connected.
  connection(): { address: string; key: string; device: string }
  isOpen(book: string): boolean
  // Books being replaced by a sync, which can't be opened or deleted meanwhile.
  claimed: Set<string>
  released(book: string): void
  tellStatus(status: SyncStatus): void
}

export class Syncer {
  app: App
  status: SyncStatus = { connected: false, running: false, done: 0, total: 0, lastSynced: null, error: null, waiting: [] }
  stop = new Int32Array(new SharedArrayBuffer(8))
  // The last pass asked for; the next one starts after it.
  last: Promise<unknown> = Promise.resolve()
  running = false
  again = false

  constructor(app: App) {
    this.app = app
  }

  connected = () => !!this.app.connection().address

  // Changes the status and tells every window.
  update(change: Partial<SyncStatus>) {
    Object.assign(this.status, change)
    this.app.tellStatus(this.status)
  }

  getStatus(): SyncStatus {
    return { ...this.status, connected: this.connected(), lastSynced: this.status.lastSynced ?? (Number(state(this.app.db, 'last_synced')) || null) }
  }

  // Runs one pass, after any that's running; null when it was stopped before the end.
  pass(mode: Mode, only: string | null = null): Promise<Report | null> {
    const next = this.last.then(() => this.work(mode, only))
    this.last = next.catch(() => {})
    return next
  }

  async work(mode: Mode, only: string | null): Promise<Report | null> {
    const { app, stop } = this
    const { address, key, device } = app.connection()
    // Sending as the app quits isn't stopped, nor by its own window's update the pass for that.
    const heeds = mode === 'send' ? [] : only === null ? [QUITTING, UPDATING] : [QUITTING]
    if (!address || heeds.some((i) => stop[i])) return null
    const job: Job = { file: join(app.dir, 'library.db'), cache: join(app.dir, 'sync-cache'), address, key, device, mode, only, part: PART, stop, heeds }
    // Built beside this file; see vite.main.config.ts.
    const worker = new Worker(join(import.meta.dirname, 'syncWorker.js'), { workerData: job })
    const claims = new Set<string>()
    const release = (book: string) => {
      if (!claims.delete(book)) return
      app.claimed.delete(book)
      app.released(book)
    }
    try {
      return await new Promise((resolve, reject) => {
        worker.on('error', reject)
        worker.on('exit', () => reject(new Error('Syncing stopped unexpectedly. It will be tried again next time.')))
        worker.on('message', (m: FromWorker) => {
          if ('claim' in m) {
            // A book that's open may be replaced when its window asked for it.
            const granted = m.claim === only || !app.isOpen(m.claim)
            if (granted) {
              claims.add(m.claim)
              app.claimed.add(m.claim)
            }
            worker.postMessage(granted)
          } else if ('release' in m) release(m.release)
          else if ('progress' in m) {
            if (mode === 'full' && only === null) this.update({ done: m.progress[0], total: m.progress[1] })
          } else if ('error' in m) reject(new Error(m.error))
          else resolve(m.result)
        })
      })
    } finally {
      claims.forEach(release)
    }
  }

  // Starts a pass, or makes the running one be followed by another. Does nothing when not connected.
  async request() {
    if (!this.connected()) return
    this.again = true
    if (this.running) return
    this.running = true
    while (this.again) {
      this.again = false
      this.update({ connected: true, running: true, done: 0, total: 0 })
      try {
        const report = await this.pass('full')
        // What was known stays when it was stopped.
        if (!report) this.update({ running: false })
        else {
          const error = report.errors.join('\n') || null
          this.update({ running: false, waiting: report.waiting, error, ...(!error && { lastSynced: Date.now() }) })
        }
      } catch (e) {
        this.update({ running: false, error: message(e) })
      }
    }
    this.running = false
  }

  // Brings a book up to date though its window shows it; the caller reloads the window.
  async updateBook(book: string) {
    Atomics.store(this.stop, UPDATING, 1)
    let report
    try {
      report = await this.pass('full', book)
    } finally {
      Atomics.store(this.stop, UPDATING, 0)
      // For the copy, if there is one, and what was stopped.
      this.request()
    }
    if (!report) throw new Error('The update was stopped. Try again.')
    if (report.errors.length) throw new Error(report.errors.join('\n'))
    this.update({ waiting: this.status.waiting.filter((w) => w.book !== book) })
  }

  // Sends what's left as the app quits, until time is up.
  async finish() {
    Atomics.store(this.stop, QUITTING, 1)
    if (!this.connected()) return
    // Whatever goes wrong, the next start tries again.
    const sent = this.pass('send').catch(() => {})
    await Promise.race([sent, new Promise((done) => setTimeout(done, QUIT_LIMIT))])
  }
}
