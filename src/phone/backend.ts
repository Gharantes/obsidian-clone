// The phone app's backend: src/main in a worker, for the one window there is.

import './globals.ts'
import initSqlite from '@sqlite.org/sqlite-wasm'
import * as books from '../main/books.ts'
import { failure, sharedCommands, type Command } from '../main/commands.ts'
import { message, type Db } from '../main/db.ts'
import * as images from '../main/images.ts'
import { askedPart, serveImage, type Served } from '../main/serve.ts'
import { loadSettings, saveSettings } from '../main/settings.ts'
import { runPass } from '../main/syncPass.ts'
import { CLAIMED, Syncer } from '../main/syncRun.ts'
import { exportZip, importZip } from './archive.ts'
import type { FromWorker, ToWorker } from './messages.ts'
import { connectNative, nativeFetch, saveTo } from './native.ts'
import { openFiles } from './node/fs.ts'
import { setSqlite, type DatabaseSync } from './node/sqlite.ts'

type Phone = 'phone'

const post = (m: FromWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer)
const fromNative = connectNative((m) => post({ native: m }, typeof m === 'string' ? [] : [m]))
const emit = (event: string, payload: unknown) => post({ event, payload })

// Android hands over the files' name with a type; the file picker filters by type too.
const MIME: Record<string, string> = { zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' }
const mimeOf = (ext = '') => MIME[ext.toLowerCase()] ?? 'application/octet-stream'

let picked: (files: File[]) => void = () => {}
function pick(extensions: string[], multiple: boolean): Promise<File[]> {
  // One left open is forgotten.
  picked([])
  return new Promise((resolve) => {
    picked = resolve
    post({ pick: { accept: [...new Set(extensions.map(mimeOf))].join(), multiple } })
  })
}

async function start() {
  const sqlite = await initSqlite()
  // Two databases, each with a journal while it's written.
  const pool = await sqlite.installOpfsSAHPoolVfs({ name: 'library', initialCapacity: 6 })
  setSqlite(sqlite, (file) => new pool.OpfsSAHPoolDb(file))
  // For src/main from here on; what's above loads the app's own files.
  globalThis.fetch = nativeFetch as typeof fetch

  openFiles('/files.db')
  const db = books.openDb('/library.db') as unknown as DatabaseSync & Db
  let settings = loadSettings('settings.json')
  // Claude Code is a program on the computer.
  if (settings.ai.provider === 'claude-code') settings.ai.provider = 'gemini'

  const claimed = new Set<string>()
  // The book shown; null: the library.
  let shown: string | null = null
  function show(book: string | null) {
    if (shown && shown !== book) books.setOpen(db, shown, false)
    shown = book
    if (book) books.setOpen(db, book, true)
  }
  const [last = null, ...others] = books.openIds(db)
  show(last)
  others.forEach((book) => books.setOpen(db, book, false))

  const syncer: Syncer = new Syncer({
    dir: '',
    db,
    claimed,
    connection: () => settings.sync,
    isOpen: (book) => book === shown,
    released: (book) => book === books.SNIPPETS && emit('snippets-changed', null),
    tellStatus: (status) => emit('sync-status', status),
    // On this thread, with the one connection there can be: its transactions never wait halfway.
    run: (job, watch) => runPass(job, db, { claim: async (book) => (watch.claim(book) ? () => watch.release(book) : null), progress: watch.progress })
  })

  function openBook(_: Phone, id: string) {
    books.title(db, id)
    if (claimed.has(id)) throw new Error(CLAIMED)
    show(id)
    post({ reload: true })
  }

  const commands: Record<string, Command<Phone>> = {
    ...sharedCommands<Phone>({
      db,
      syncer,
      claimed,
      settings: () => settings,
      saveSettings: (s) => saveSettings('settings.json', (settings = s)),
      deviceName: () => 'Phone',
      id: () => 1,
      book: () => shown,
      isOpen: (book) => book === shown,
      openBook,
      closeBook() {
        show(null)
        post({ reload: true })
      },
      reload: () => post({ reload: true }),
      emit: (_, event, payload) => emit(event, payload),
      emitAll: emit,
      pickFiles: async (_, filter) => (await pick(filter.extensions, true)).map((f) => ({ name: f.name, read: async () => new Uint8Array(await f.arrayBuffer()) })),
      async saveFile(_, name, filter, data) {
        const to = (await saveTo(name, mimeOf(filter.extensions[0])))?.getWriter()
        await to?.write(data)
        await to?.close()
      },
      claudeCode: async () => {
        throw new Error('Claude Code only runs on a computer. Pick another provider in the AI sidebar.')
      }
    }),
    // The page saved its edits because the app left the front.
    window_close: () => void syncer.request(),
    window_saves() {},
    book_import: (win) =>
      failure(async () => {
        const [file] = await pick(['zip'], false)
        if (file) openBook(win, await importZip(db, file, file.name))
      }),
    book_export: (_, { id }) =>
      failure(async () => {
        const to = await saveTo(`${books.title(db, id)}.zip`, MIME.zip)
        if (to) await exportZip(db, id, to).catch(async (e) => (await to.abort().catch(() => {}), Promise.reject(e)))
      }),
    ai_detect_claude: () => null,
    app_version: () => __VERSION__
  }

  async function invoke(command: string, args: unknown): Promise<{ value: unknown } | { error: string }> {
    if (!Object.hasOwn(commands, command)) return { error: `Unknown command: ${command}` }
    try {
      return { value: (await commands[command]('phone', args ?? {})) ?? null }
    } catch (e) {
      return { error: message(e) }
    }
  }

  // The video being played, whole, since SQLite would read all of it again for each part. In a blob,
  // which the web view keeps outside this thread's memory. Dropped after a while, and when anything
  // in the library changes, as it may have.
  let playing: { at: string; changes: number; data: Blob; mime: string } | null = null
  let idle: ReturnType<typeof setTimeout> | undefined
  async function servePlaying(at: string, range: string): Promise<Served> {
    const changes = db.totalChanges
    if (playing?.at !== at || playing.changes !== changes) {
      playing = null
      const slash = at.indexOf('/')
      const data = images.get(db, at.slice(0, slash), at.slice(slash + 1))
      if (!data) return { status: 404, headers: {}, body: null }
      playing = { at, changes, data: new Blob([data as Uint8Array<ArrayBuffer>]), mime: images.kind(data)?.mime ?? 'application/octet-stream' }
    }
    clearTimeout(idle)
    idle = setTimeout(() => (playing = null), 60_000)
    const { data, mime } = playing
    const { part, ...head } = askedPart({ len: data.size, mime }, range)
    return { ...head, body: part && new Uint8Array(await data.slice(part[0], part[1] + 1).arrayBuffer()) }
  }

  let left = Date.now()
  self.onmessage = async ({ data: m, ports: [port] }: MessageEvent<ToWorker>) => {
    if ('native' in m) fromNative(m.native)
    else if ('invoke' in m) {
      if (m.command === 'window_close') left = Date.now()
      post({ reply: m.invoke, result: await invoke(m.command, m.args) })
    } else if ('picked' in m) picked(m.picked)
    else if ('image' in m) {
      const served = await (async () => (m.range ? servePlaying(m.image, m.range) : serveImage(db, m.image, m.small, null)))().catch((): Served => ({ status: 500, headers: {}, body: null }))
      port.postMessage(served, served.body ? [served.body.buffer as ArrayBuffer] : [])
    } else if (Date.now() - left > 60_000) syncer.request()
  }
  post({ ready: true })
  syncer.request()
}

start().catch((e) => post({ failed: message(e) }))
