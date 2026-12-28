// The few files src/main keeps besides the library (settings, parts being downloaded), in a database.

import { DatabaseSync } from './sqlite.ts'

let files: DatabaseSync

export function openFiles(file: string) {
  files = new DatabaseSync(file)
  files.exec('CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, data BLOB NOT NULL)')
}

export const mkdirSync = (_path: string, _options?: unknown) => {}

export function readFileSync(path: string, encoding?: 'utf8') {
  const row = files.prepare('SELECT data FROM files WHERE path = ?1').get(path)
  if (!row) throw new Error(`No such file: ${path}`)
  return encoding ? new TextDecoder().decode(row.data as Uint8Array) : (row.data as Uint8Array)
}

export const writeFileSync = (path: string, data: string | Uint8Array) =>
  void files.prepare('INSERT OR REPLACE INTO files (path, data) VALUES (?1, ?2)').run(path, typeof data === 'string' ? new TextEncoder().encode(data) : data)

export const rmSync = (path: string, _options?: unknown) => void files.prepare('DELETE FROM files WHERE path = ?1').run(path)
