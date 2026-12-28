// Runs one sync pass on a thread of its own, so that hashing and writing big books doesn't hold up
// the windows. Started by syncThread.ts, which it asks for claims.

import { parentPort, workerData } from 'node:worker_threads'
import * as books from './books.ts'
import { message } from './db.ts'
import type { Report } from './sync.ts'
import { runPass } from './syncPass.ts'
import type { Job } from './syncRun.ts'

export type FromWorker = { claim: string } | { release: string } | { progress: [done: number, total: number] } | { result: Report | null } | { error: string }

const job = workerData as Job
const port = parentPort!
const post = (m: FromWorker) => port.postMessage(m)

async function pass(): Promise<Report | null> {
  const db = books.openDb(job.file)
  try {
    return await runPass(job, db, {
      async claim(book: string) {
        post({ claim: book })
        const granted = await new Promise((resolve) => port.once('message', resolve))
        return granted ? () => post({ release: book }) : null
      },
      progress: (done: number, total: number) => post({ progress: [done, total] })
    })
  } finally {
    db.close()
  }
}

pass()
  .then((result) => post({ result }), (e) => post({ error: message(e) }))
  .finally(() => port.unref())
