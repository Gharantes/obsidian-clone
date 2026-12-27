import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

export type Db = DatabaseSync

// The first column of the first row, or undefined when there is no row.
export function value<T>(db: Db, sql: string, ...params: SQLInputValue[]): T | undefined {
  const row = db.prepare(sql).get(...params)
  return row && (Object.values(row)[0] as T)
}

export const rows = <T>(db: Db, sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as T[]

// Runs `f`, which must not be async, in a transaction: all of it is saved, or none when it throws.
export function transaction<T>(db: Db, f: () => T, mode: 'DEFERRED' | 'IMMEDIATE' = 'DEFERRED'): T {
  db.exec(`BEGIN ${mode}`)
  try {
    const result = f()
    db.exec('COMMIT')
    return result
  } catch (e) {
    // Some errors roll back by themselves.
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  }
}

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
