// What the renderer's api.ts calls, by name, for the desktop and phone apps alike. `W` is a window.

import type { Settings } from '../renderer/api.ts'
import * as ai from './ai.ts'
import * as books from './books.ts'
import * as chats from './chats.ts'
import { message, type Db } from './db.ts'
import * as files from './files.ts'
import * as imageApi from './imageApi.ts'
import * as images from './images.ts'
import { toWebp } from './pictures.ts'
import * as pixiv from './pixiv.ts'
import * as reddit from './reddit.ts'
import { maskSecrets, unmaskSecrets } from './settings.ts'
import { Http } from './syncRemote.ts'
import { CLAIMED, type Syncer } from './syncRun.ts'

// What a file dialog shows, as in Electron's.
export type Filter = { name: string; extensions: string[] }
export type Picked = { name: string; read(): Uint8Array | Promise<Uint8Array> }

// What the commands need from the app they run in.
export interface Host<W> {
  db: Db
  syncer: Syncer
  // Books being replaced by a sync, which can't be opened or deleted meanwhile.
  claimed: Set<string>
  settings(): Settings
  saveSettings(s: Settings): void
  // What this device is called until it's given a name.
  deviceName(): string
  id(win: W): number
  // The book a window shows; null for the library.
  book(win: W): string | null
  isOpen(book: string): boolean
  openBook(win: W, id: string, newWindow?: boolean): void
  closeBook(win: W): void
  // Does nothing to a window that's gone.
  reload(win: W): void
  emit(win: W, event: string, payload: unknown): void
  emitAll(event: string, payload: unknown): void
  // Empty when cancelled.
  pickFiles(win: W, filter: Filter): Promise<Picked[]>
  // Asks where to save, and saves there unless cancelled.
  saveFile(win: W, name: string, filter: Filter, data: Uint8Array): Promise<void>
  claudeCode(ai: Settings['ai'], what: ai.Generation): Promise<void>
}

// Each gets the window that called and its arguments.
export type Command<W> = (win: W, args: any) => unknown

// Resolves to an error message or null, for commands whose failures are shown to the user.
export async function failure(f: () => unknown): Promise<string | null> {
  try {
    await f()
    return null
  } catch (e) {
    return message(e)
  }
}

// Resolves to { path } or { error }.
async function moved(f: () => string | Promise<string>) {
  try {
    return { path: await f() }
  } catch (e) {
    return { error: message(e) }
  }
}

type InNotes = { snippets: boolean }

export function sharedCommands<W>(host: Host<W>): Record<string, Command<W>> {
  const { db, syncer } = host
  // Generations that can be cancelled, by id.
  const jobs = new Map<string, AbortController>()

  function bookOf(win: W): string {
    const book = host.book(win)
    if (!book) throw new Error('Window has no book')
    return book
  }

  // The book a notes command is about: the window's, or the snippets, which can be open in several windows.
  const notesOf = (win: W, { snippets }: InNotes) => (snippets ? books.SNIPPETS : bookOf(win))

  // Runs a change to the notes; every window is told when it's the snippets that changed.
  function changeNotes<T>(win: W, args: InNotes, change: (book: string) => T): T {
    if (args.snippets) books.ensureSnippets(db)
    try {
      return change(notesOf(win, args))
    } finally {
      // With the window that did it.
      if (args.snippets) host.emitAll('snippets-changed', host.id(win))
    }
  }

  // Runs a generation that ai_cancel can stop.
  async function cancellable<T>(id: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const job = new AbortController()
    jobs.set(id, job)
    try {
      return await run(job.signal)
    } finally {
      jobs.delete(id)
    }
  }

  // Adds a download's images to the window's book.
  async function importDownload(win: W, folder: string, { id, images: got, failed }: pixiv.Download) {
    const error = failed.join('\n') || null
    if (!got.length) throw new Error(error ?? 'Nothing was downloaded')
    const converted = await Promise.all(got.map(toWebp))
    return { paths: images.importInto(db, bookOf(win), folder, id, converted), error }
  }

  const publicSettings = () => {
    const s = maskSecrets(host.settings())
    s.sync.device ||= host.deviceName()
    return s
  }

  const service = () => new Http(host.settings().sync.address, host.settings().sync.key)

  return {
    window_id: (win) => host.id(win),

    // --- Books (library page) ---
    book_list: () => books.list(db),
    book_covers: () => books.COVERS,
    book_create: (win, { title, color }) => failure(() => host.openBook(win, books.create(db, title, color))),
    book_open: (win, { id, newWindow }) => failure(() => host.openBook(win, id, newWindow)),
    book_close(win) {
      host.closeBook(win)
      syncer.request()
    },
    // The window's book, or null for the library.
    book_current: (win) => (host.book(win) ? books.get(db, bookOf(win)) : null),
    book_rename: (_, { id, title }) => failure(() => books.rename(db, id, title)),
    book_color: (_, { id, color }) => books.setColor(db, id, color),
    book_summary: (_, { id, summary }) => books.setSummary(db, id, summary),
    book_tags: (_, { id, tags }) => books.setTags(db, id, tags),
    book_cover: (_, { id, name }) => books.setCover(db, id, name),
    book_reorder: (_, { section, ids }) => books.reorder(db, section, ids),
    book_remove: (_, { id }) =>
      failure(() => {
        if (host.isOpen(id)) throw new Error('Close the book first')
        if (host.claimed.has(id)) throw new Error(CLAIMED)
        books.remove(db, id)
      }),
    // Marks a book for syncing, or makes it local-only, on every device.
    book_synced: (_, { id, on }) =>
      failure(() => {
        if (host.claimed.has(id)) throw new Error(CLAIMED)
        books.setSynced(db, id, on)
        syncer.request()
      }),
    section_list: () => books.sections(db),
    section_create: (_, { title }) => failure(() => books.createSection(db, title)),
    section_rename: (_, { id, title }) => failure(() => books.renameSection(db, id, title)),
    section_fold: (_, { id, folded }) => books.foldSection(db, id, folded),
    section_reorder: (_, { ids }) => books.reorderSections(db, ids),
    section_remove: (_, { id }) => books.removeSection(db, id),

    // --- Notes and folders inside the window's book, or the snippets ---
    fs_list: (win, args) => files.listTree(db, notesOf(win, args)),
    fs_read: (win, args) => files.read(db, notesOf(win, args), args.path),
    fs_write: (win, args) => changeNotes(win, args, (book) => files.write(db, book, args.path, args.text)),
    fs_rename: (win, args) => moved(() => changeNotes(win, args, (book) => files.renameEntry(db, book, args.path, args.name))),
    fs_move: (win, args) => moved(() => changeNotes(win, args, (book) => files.moveEntry(db, book, args.path, args.dest))),
    fs_remove: (win, args) => changeNotes(win, args, (book) => files.remove(db, book, args.path)),
    fs_create_note: (win, args) => moved(() => changeNotes(win, args, (book) => files.createNote(db, book, args.path, args.text))),
    fs_create: (win, args) => changeNotes(win, args, (book) => files.createEntry(db, book, args.parent, args.folder)),

    // --- Chats ---
    // The window's book's chats; every chat in the library.
    chat_list: (win) => chats.list(db, host.book(win)),
    chat_get: (_, { id }) => chats.get(db, id),
    // A new chat belongs to the window's book, or to none in the library.
    chat_save: (win, { id, title, turns, note }) => chats.save(db, host.book(win), id, note, title, turns),
    chat_remove: (_, { id }) => chats.remove(db, id),

    // --- Settings ---
    settings_get: publicSettings,
    settings_set(_, { s }) {
      host.saveSettings(unmaskSecrets(s, host.settings()))
      return publicSettings()
    },

    // --- AI ---
    // Streams generated text to the calling window as ai-chunk events; resolves to an error message or null.
    ai_generate: (win, { id, prompt, system }) =>
      failure(() => cancellable(id, (signal) => ai.generate(host.settings().ai, { prompt, system, signal, onText: (text) => host.emit(win, 'ai-chunk', [id, text]) }, host.claudeCode))),
    ai_cancel: (_, { id }) => jobs.get(id)?.abort(),
    // The models a provider's saved server offers; empty when it can't be reached.
    ai_models(_, { provider }) {
      const cfg = host.settings().ai.apis[provider]
      return cfg?.baseUrl ? ai.listModels(cfg).catch(() => []) : []
    },
    // Sends a tiny prompt to a provider (the selected one by default) with the saved settings.
    async ai_test(_, { system, provider }) {
      let text = ''
      const what = { prompt: 'Reply with exactly: Hello from your AI provider!', system, signal: new AbortController().signal, onText: (t: string) => void (text += t) }
      const error = await failure(() => ai.generate({ ...host.settings().ai, ...(provider && { provider }) }, what, host.claudeCode))
      return error === null ? { text } : { error }
    },

    // --- The window's book's images and their folders ---
    image_list: (win) => images.list(db, bookOf(win)),
    // Every book's images, for the library's Assets page.
    image_list_all: () => images.listAll(db),
    // Copies image files the user picks (and video files, with `videos`) into a folder; `error` lists the files that weren't added.
    async image_import(win, { folder, videos }) {
      const picked = await host.pickFiles(win, videos ? { name: 'Images and videos', extensions: images.EXTS } : { name: 'Images', extensions: images.IMAGE_EXTS })
      const paths: string[] = []
      const errors: string[] = []
      for (const file of picked) {
        try {
          const { name, data } = await toWebp({ name: file.name, data: await file.read() })
          paths.push(images.importImage(db, bookOf(win), folder, name, data))
        } catch (e) {
          errors.push(message(e))
        }
      }
      return { paths, error: errors.join('\n') || null }
    },
    // Adds one file dropped from the system (Explorer, the desktop) into a folder. Resolves to its path.
    async image_drop(win, { folder, name, data }) {
      const file = await toWebp({ name, data })
      return images.importImage(db, bookOf(win), folder, file.name, file.data)
    },
    image_import_pixiv: async (win, { folder, link }) => importDownload(win, folder, await pixiv.download(link, host.settings().pixiv.session)),
    image_import_reddit: async (win, { folder, link }) => importDownload(win, folder, await reddit.download(link, host.settings().reddit.session)),
    image_remove: (win, { path }) => failure(() => images.remove(db, bookOf(win), path)),
    image_move: (win, { path, folder }) => moved(() => images.moveTo(db, bookOf(win), path, folder)),
    image_folder_create: (win, { parent, name }) => moved(() => images.createFolder(db, bookOf(win), parent, name)),
    // Renames and/or moves an image folder to `parent`/`name`.
    image_folder_move: (win, { path, parent, name }) => moved(() => images.moveFolder(db, bookOf(win), path, parent, name)),
    image_folder_remove: (win, { path }) => images.removeFolder(db, bookOf(win), path),
    image_rename: (win, { path, newName }) => moved(() => images.rename(db, bookOf(win), path, newName)),
    // Saves a copy of an image where the user picks.
    image_save: (win, { path }) =>
      failure(() => {
        const data = images.get(db, bookOf(win), path)
        if (!data) throw new Error(`"${path}" no longer exists`)
        const name = files.baseName(path)
        return host.saveFile(win, name, { name: images.isVideoName(name) ? 'Video' : 'Image', extensions: [images.splitExt(name).ext] }, data)
      }),
    // Generates an image into the top level of a book's images (the window's book by default).
    // Cancelled with ai_cancel, like text.
    image_generate: (win, { id, prompt, width, height, book = host.book(win) }) =>
      moved(async () => {
        if (!book) throw new Error('Window has no book')
        const data = await cancellable(id, (signal) => imageApi.generate(host.settings().image, prompt, width, height, signal))
        const file = await toWebp({ name: `AI image ${Date.now()}.${images.kind(data)!.ext}`, data })
        images.add(db, book, '', file.name, file.data)
        return file.name
      }),

    // --- Syncing ---
    sync_status: () => syncer.getStatus(),
    sync_now: () => void syncer.request(),
    // Connects to a service once it accepts the key.
    sync_connect: (_, { address, key, device }) =>
      failure(async () => {
        const to = { address: address.trim().replace(/\/+$/, ''), key: key.trim(), device: device.trim() }
        // The name goes into the titles of copies.
        files.checkName(to.device)
        if (to.device.length > 40) throw new Error('Use a device name of up to 40 characters')
        await new Http(to.address, to.key).nameDevice(to.device)
        host.saveSettings({ ...host.settings(), sync: to })
        syncer.update({ connected: true, done: 0, total: 0, lastSynced: null, error: null, waiting: [] })
        syncer.request()
      }),
    sync_devices: () => service().devices(),
    // Lets another device in; resolves to what to paste there.
    sync_add_device: async () => ({ address: host.settings().sync.address, key: await service().addDevice() }),
    sync_remove_device: (_, { id }) => failure(() => service().removeDevice(id)),
    // Brings the window's book up to date though it's open, then reloads the window. The window saves
    // its edits first, and lets nothing be typed meanwhile.
    sync_update_book: (win) =>
      failure(async () => {
        await syncer.updateBook(bookOf(win))
        host.reload(win)
      })
  }
}
