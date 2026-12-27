// Runs one sync pass on a thread of its own, so that hashing and writing big books doesn't hold up
// the windows. Started by syncRun.ts, which it asks for claims.

import { parentPort, workerData } from 'node:worker_threads'
import * as books from './books.ts'
import { message } from './db.ts'
import { run, setState, type Options, type Report } from './sync.ts'
import { Http } from './syncRemote.ts'

// `stop` holds a flag for each reason to stop: see syncRun.ts.
export type Job = Omit<Options, 'db' | 'remote' | 'host'> & { file: string; key: string; stop: Int32Array; heeds: number[] }
export type FromWorker = { claim: string } | { release: string } | { progress: [done: number, total: number] } | { result: Report | null } | { error: string }

const job = workerData as Job
const port = parentPort!
const post = (m: FromWorker) => port.postMessage(m)
const cancelled = () => job.heeds.some((i) => Atomics.load(job.stop, i) === 1)

async function pass(): Promise<Report | null> {
  const db = books.openDb(job.file)
  try {
    const host = {
      async claim(book: string) {
        post({ claim: book })
        const granted = await new Promise((resolve) => port.once('message', resolve))
        return granted ? () => post({ release: book }) : null
      },
      progress: (done: number, total: number) => post({ progress: [done, total] }),
      cancelled
    }
    const report = await run({ ...job, db, remote: new Http(job.address, job.key), host })
    if (cancelled()) return null
    if (job.only === null && !report.errors.length) setState(db, 'last_synced', String(Date.now()))
    return report
  } finally {
    db.close()
  }
}

pass()
  .then((result) => post({ result }), (e) => post({ error: message(e) }))
  .finally(() => port.unref())
