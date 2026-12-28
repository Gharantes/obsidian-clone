// src/main/archive.ts for the phone app: books as .zip files, read and written as streams.

import { BlobReader, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter, type FileEntry } from '@zip.js/zip.js'
import { exportFiles, importBook, Imported } from '../main/books.ts'
import type { Db } from '../main/db.ts'
import { check } from '../main/files.ts'

// Creates a book from a .zip (e.g. one made by exportZip), named after it. Returns its id.
export async function importZip(db: Db, file: Blob, name: string): Promise<string> {
  const found = new Imported()
  const zip = new ZipReader(new BlobReader(file), { useWebWorkers: false })
  try {
    for (const entry of await zip.getEntries()) {
      const path = entry.filename.replace(/\/$/, '')
      const folder = entry.directory && !path.split('/').some((p) => p.startsWith('.'))
      if (!folder && (entry.directory || !found.wants(path))) continue
      check(path)
      if (folder) found.entries.push({ path, text: null })
      else found.add(path, await (entry as FileEntry).getData(new Uint8ArrayWriter()))
    }
  } finally {
    await zip.close()
  }
  return importBook(db, name.replace(/\.zip$/i, ''), found)
}

// Writes a book as a .zip (see exportFiles).
export async function exportZip(db: Db, id: string, to: WritableStream<Uint8Array>) {
  const zip = new ZipWriter(to, { useWebWorkers: false })
  for (const { path, read, image } of exportFiles(db, id)) {
    if (read) await zip.add(path, new Uint8ArrayReader(read()), { level: image ? 0 : 6 })
    else await zip.add(`${path}/`, undefined, { directory: true })
  }
  await zip.close()
}
