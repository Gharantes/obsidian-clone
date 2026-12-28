// node:sqlite's DatabaseSync, as much of it as src/main uses, over SQLite's WebAssembly build.

import type { Database, PreparedStatement, Sqlite3Static } from '@sqlite.org/sqlite-wasm'

let sqlite: Sqlite3Static
let openFile: (file: string) => Database

// Called once, before any database is opened. `open` makes the connection to a file.
export function setSqlite(s: Sqlite3Static, open: (file: string) => Database) {
  sqlite = s
  openFile = open
}

export type SQLInputValue = null | number | bigint | string | Uint8Array

export class DatabaseSync {
  db: Database
  // By their SQL. Each is reset as soon as it has run, so it can be run again.
  statements = new Map<string, PreparedStatement>()

  constructor(file: string, _options?: unknown) {
    this.db = file === ':memory:' ? new sqlite.oo1.DB(file) : openFile(file)
  }

  exec(sql: string) {
    this.db.exec(sql)
  }

  prepare(sql: string) {
    const run = <T>(params: SQLInputValue[], step: (s: PreparedStatement) => T): T => {
      let s = this.statements.get(sql)
      if (!s) this.statements.set(sql, (s = this.db.prepare(sql)))
      try {
        if (params.length) s.bind(params as never)
        return step(s)
      } finally {
        // Also lets go of the values bound, which can be big.
        s.reset(true)
      }
    }
    return {
      get: (...params: SQLInputValue[]) => run(params, (s) => (s.step() ? s.get({}) : undefined)) as Record<string, unknown> | undefined,
      all: (...params: SQLInputValue[]) =>
        run(params, (s) => {
          const rows = []
          while (s.step()) rows.push(s.get({}))
          return rows
        }) as Record<string, unknown>[],
      run: (...params: SQLInputValue[]) => run(params, (s) => (s.step(), { changes: this.db.changes() as number }))
    }
  }

  get isTransaction(): boolean {
    return !sqlite.capi.sqlite3_get_autocommit(this.db.pointer!)
  }

  // Rows changed since it was opened.
  get totalChanges() {
    return this.db.changes(true) as number
  }

  close() {
    this.statements.forEach((s) => s.finalize())
    this.db.close()
  }
}
