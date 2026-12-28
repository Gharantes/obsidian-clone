// Books as folders and .zip files on disk. The phone app has its own in src/phone/archive.ts.

import { createWriteStream, existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import yauzl from 'yauzl'
import yazl from 'yazl'
import { CHATS, exportFiles, importBook, Imported, META } from './books.ts'
import type { Db } from './db.ts'
import { joinRel } from './files.ts'

// Copies a folder's notes into a new book named after the folder. Returns its id.
export function importFolder(db: Db, dir: string): string {
  const found = new Imported()
  const walk = (rel: string) => {
    for (const d of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = joinRel(rel, d.name)
      if (d.name.startsWith('.')) continue
      if (d.isDirectory()) {
        found.entries.push({ path, text: null })
        walk(path)
      } else if (found.wants(path)) found.add(path, readFileSync(join(dir, path)))
    }
  }
  walk('')
  for (const name of [META, CHATS]) if (existsSync(join(dir, name))) found.add(name, readFileSync(join(dir, name)))
  return importBook(db, basename(dir) || 'Imported', found)
}

// Same as importFolder for a .zip (e.g. one made by exportZip).
export async function importZip(db: Db, file: string): Promise<string> {
  const found = new Imported()
  // Refuses paths that lead out of the archive.
  const zip = await promisify<string, yauzl.Options, yauzl.ZipFile>(yauzl.open)(file, { lazyEntries: true })
  const open = promisify<yauzl.Entry, Readable>(zip.openReadStream.bind(zip))
  await new Promise<void>((resolve, reject) => {
    zip.on('error', reject)
    zip.on('end', resolve)
    zip.on('entry', async (entry: yauzl.Entry) => {
      try {
        const path = entry.fileName.replace(/\/$/, '')
        if (path !== entry.fileName) {
          if (!path.split('/').some((p) => p.startsWith('.'))) found.entries.push({ path, text: null })
        } else if (found.wants(path)) found.add(path, await buffer(await open(entry)))
        zip.readEntry()
      } catch (e) {
        reject(e)
      }
    })
    zip.readEntry()
  }).finally(() => zip.close())
  return importBook(db, basename(file, extname(file)), found)
}

// Writes a book as a .zip (see exportFiles).
export async function exportZip(db: Db, id: string, file: string) {
  const zip = new yazl.ZipFile()
  for (const { path, read, image } of exportFiles(db, id)) {
    if (!read) zip.addEmptyDirectory(path)
    else if (!image) zip.addBuffer(Buffer.from(read()), path)
    else
      zip.addReadStreamLazy(path, { compress: false }, (done) => {
        try {
          done(null, Readable.from([read()]))
        } catch (e) {
          done(e as Error, null!)
        }
      })
  }
  zip.end()
  // The output stream doesn't get the archive's own errors.
  zip.on('error', (e) => (zip.outputStream as Readable).destroy(e as Error))
  await pipeline(zip.outputStream, createWriteStream(file))
}
