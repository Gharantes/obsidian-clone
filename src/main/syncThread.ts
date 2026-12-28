import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { Report } from './sync.ts'
import type { Job, Watch } from './syncRun.ts'
import type { FromWorker } from './syncWorker.ts'

// Runs a pass in a worker (syncWorker.ts) with its own database connection.
export function runInThread(job: Job, watch: Watch): Promise<Report | null> {
  // Built beside this file; see vite.main.config.ts.
  const worker = new Worker(join(import.meta.dirname, 'syncWorker.js'), { workerData: job })
  return new Promise((resolve, reject) => {
    worker.on('error', reject)
    worker.on('exit', () => reject(new Error('Syncing stopped unexpectedly. It will be tried again next time.')))
    worker.on('message', (m: FromWorker) => {
      if ('claim' in m) worker.postMessage(watch.claim(m.claim))
      else if ('release' in m) watch.release(m.release)
      else if ('progress' in m) watch.progress(...m.progress)
      else if ('error' in m) reject(new Error(m.error))
      else resolve(m.result)
    })
  })
}
