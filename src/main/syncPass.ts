import type { Db } from './db.ts'
import { run, setState, type Host, type Report } from './sync.ts'
import { Http } from './syncRemote.ts'
import type { Job } from './syncRun.ts'

// Runs one sync pass on a database; resolves to null when it was stopped before the end.
export async function runPass(job: Job, db: Db, asks: Pick<Host, 'claim' | 'progress'>): Promise<Report | null> {
  const cancelled = () => job.heeds.some((i) => Atomics.load(job.stop, i) === 1)
  const report = await run({ ...job, db, remote: new Http(job.address, job.key), host: { ...asks, cancelled } })
  if (cancelled()) return null
  if (job.only === null && !report.errors.length) setState(db, 'last_synced', String(Date.now()))
  return report
}
