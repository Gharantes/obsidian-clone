import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, type FileFilter, type MenuItemConstructorOptions, type WebContents } from 'electron'
import updater from 'electron-updater'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Settings } from '../renderer/api.ts'
import * as ai from './ai.ts'
import * as books from './books.ts'
import * as chats from './chats.ts'
import { message, type Db } from './db.ts'
import * as files from './files.ts'
import * as imageApi from './imageApi.ts'
import * as images from './images.ts'
import { thumb, toWebp } from './pictures.ts'
import * as pixiv from './pixiv.ts'
import * as reddit from './reddit.ts'
import { loadSettings, maskSecrets, saveSettings, unmaskSecrets } from './settings.ts'
import { Http } from './syncRemote.ts'
import { CLAIMED, Syncer } from './syncRun.ts'

// OBSIDIAN_CLONE_DIR keeps development and tests away from the real library.
const dir = process.env.OBSIDIAN_CLONE_DIR || join(app.getPath('appData'), 'obsidian-clone')
const settingsFile = join(dir, 'settings.json')
const workdir = join(dir, 'ai-workdir')
const home = app.getPath('home')
mkdirSync(dir, { recursive: true })
// Chromium's own files, which only one running copy of the app can use.
app.setPath('userData', join(dir, app.isPackaged ? 'browser' : 'browser-dev'))

// Opened in `start`.
let db: Db
let settings: Settings
let syncer: Syncer
// The book each window shows (null: the library).
const windows = new Map<BrowserWindow, string | null>()
// Windows whose page wants to save its edits before they close.
const saving = new WeakSet<WebContents>()
// Books being replaced by a sync, which can't be opened or deleted meanwhile.
const claimed = new Set<string>()
// Generations that can be cancelled, by id.
const jobs = new Map<string, AbortController>()
let quitting = false
// Quitting to install an update.
let updating = false

const PAGE = app.isPackaged || !process.env.DEV_URL ? 'app://localhost/' : process.env.DEV_URL

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'img', privileges: { standard: true, secure: true, stream: true } }
])

const emit = (win: BrowserWindow, event: string, payload: unknown) => win.isDestroyed() || win.webContents.send('event', event, payload)
const emitAll = (event: string, payload: unknown) => windows.forEach((_, win) => emit(win, event, payload))

// --- Windows ---

const windowWith = (book: string) => [...windows].find(([, b]) => b === book)?.[0]

function bookOf(win: BrowserWindow): string {
  const book = windows.get(win)
  if (!book) throw new Error('Window has no book')
  return book
}

// Points a window at a book (or back at the library).
function attach(win: BrowserWindow, book: string | null) {
  const old = windows.get(win)
  windows.set(win, book)
  if (old && old !== book) books.setOpen(db, old, false)
  if (book) books.setOpen(db, book, true)
}

function createWindow(book: string | null) {
  const win = new BrowserWindow({
    title: 'Obsidian Clone',
    width: 1200,
    height: 800,
    useContentSize: true,
    // The installed app's own icon is used otherwise.
    ...(!app.isPackaged && { icon: join(app.getAppPath(), 'icons/icon.png') }),
    webPreferences: { preload: join(app.getAppPath(), 'src/main/preload.cjs') }
  })
  const page = win.webContents
  attach(win, book)
  // The page saves its edits first, and closes the window when that's done (window_close).
  win.on('close', (ev) => {
    if (!saving.has(page)) return
    ev.preventDefault()
    emit(win, 'close-requested', null)
  })
  page.on('did-start-navigation', (ev) => void (ev.isMainFrame && !ev.isSameDocument && saving.delete(page)))
  page.on('render-process-gone', () => saving.delete(page))
  win.on('closed', () => {
    const shown = windows.get(win)
    windows.delete(win)
    // Keep the flag on quit or when the last window closes, so the next launch reopens it.
    if (shown && !quitting && windows.size) {
      books.setOpen(db, shown, false)
      syncer.request()
    }
  })
  page.on('context-menu', (_, { isEditable, selectionText, editFlags, misspelledWord, dictionarySuggestions }) => {
    const items: MenuItemConstructorOptions[] = misspelledWord ? dictionarySuggestions.map((label) => ({ label, click: () => page.replaceMisspelling(label) })) : []
    if (items.length) items.push({ type: 'separator' })
    if (isEditable) items.push({ role: 'cut', enabled: editFlags.canCut })
    if (isEditable || selectionText) items.push({ role: 'copy', enabled: editFlags.canCopy })
    if (isEditable) items.push({ role: 'paste', enabled: editFlags.canPaste }, { role: 'selectAll' })
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win })
  })
  if (!app.isPackaged) page.on('before-input-event', (_, key) => void (key.type === 'keyDown' && key.key === 'F12' && page.toggleDevTools()))
  win.loadURL(PAGE)
}

// Opens a book in the calling window (or focuses the window that has it).
function openBook(win: BrowserWindow, id: string, newWindow = false) {
  books.title(db, id)
  if (claimed.has(id)) throw new Error(CLAIMED)
  const other = windowWith(id)
  if (!other && newWindow) return createWindow(id)
  if (!other) attach(win, id)
  if (!other || other === win) return win.webContents.reload()
  other.restore()
  other.focus()
}

// --- Commands ---

// Resolves to an error message or null, for commands whose failures are shown to the user.
async function failure(f: () => unknown): Promise<string | null> {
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

// Asks for files or a folder to open; empty when cancelled.
const pick = async (win: BrowserWindow, properties: ('openFile' | 'openDirectory' | 'multiSelections')[], filters?: FileFilter[]) => (await dialog.showOpenDialog(win, { properties, filters })).filePaths

// Asks where to save, and saves there unless cancelled.
async function saveAs(win: BrowserWindow, defaultPath: string, filter: FileFilter, save: (file: string) => unknown) {
  const { filePath } = await dialog.showSaveDialog(win, { defaultPath, filters: [filter] })
  if (filePath) await save(filePath)
}

type InNotes = { snippets: boolean }

// The book a notes command is about: the window's, or the snippets, which can be open in several windows.
const notesOf = (win: BrowserWindow, { snippets }: InNotes) => (snippets ? books.SNIPPETS : bookOf(win))

// Runs a change to the notes; every window is told when it's the snippets that changed.
function changeNotes<T>(win: BrowserWindow, args: InNotes, change: (book: string) => T): T {
  if (args.snippets) books.ensureSnippets(db)
  try {
    return change(notesOf(win, args))
  } finally {
    // With the window that did it.
    if (args.snippets) emitAll('snippets-changed', win.id)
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
async function importDownload(win: BrowserWindow, folder: string, { id, images: got, failed }: pixiv.Download) {
  const error = failed.join('\n') || null
  if (!got.length) throw new Error(error ?? 'Nothing was downloaded')
  const converted = await Promise.all(got.map(toWebp))
  return { paths: images.importInto(db, bookOf(win), folder, id, converted), error }
}

const publicSettings = () => {
  const s = maskSecrets(settings)
  s.sync.device ||= hostname() || 'Computer'
  return s
}

const service = () => new Http(settings.sync.address, settings.sync.key)

// What the renderer's api.ts calls, by name. Each gets the window that called and its arguments.
type Command = (win: BrowserWindow, args: any) => unknown
const commands: Record<string, Command> = {
  // Closes the window once its page has saved its edits.
  window_close: (win) => win.destroy(),
  window_saves: (win) => void saving.add(win.webContents),
  window_id: (win) => win.id,

  // --- Books (library page) ---
  book_list: () => books.list(db),
  book_covers: () => books.COVERS,
  book_create: (win, { title, color }) => failure(() => openBook(win, books.create(db, title, color))),
  book_open: (win, { id, newWindow }) => failure(() => openBook(win, id, newWindow)),
  // Copies a folder (or a .zip with `zip`) into a new book and opens it.
  book_import: (win, { zip }) =>
    failure(async () => {
      const [path] = await (zip ? pick(win, ['openFile'], [{ name: 'Zip', extensions: ['zip'] }]) : pick(win, ['openDirectory']))
      if (path) openBook(win, zip ? await books.importZip(db, path) : books.importFolder(db, path))
    }),
  // Saves a book as a .zip of folders and Markdown notes.
  book_export: (win, { id }) => failure(() => saveAs(win, `${books.title(db, id)}.zip`, { name: 'Zip', extensions: ['zip'] }, (file) => books.exportZip(db, id, file))),
  book_close(win) {
    attach(win, null)
    win.webContents.reload()
    syncer.request()
  },
  // The window's book, or null for the library.
  book_current: (win) => (windows.get(win) ? books.get(db, bookOf(win)) : null),
  book_rename: (_, { id, title }) => failure(() => books.rename(db, id, title)),
  book_color: (_, { id, color }) => books.setColor(db, id, color),
  book_summary: (_, { id, summary }) => books.setSummary(db, id, summary),
  book_tags: (_, { id, tags }) => books.setTags(db, id, tags),
  book_cover: (_, { id, name }) => books.setCover(db, id, name),
  book_reorder: (_, { section, ids }) => books.reorder(db, section, ids),
  book_remove: (_, { id }) =>
    failure(() => {
      if (windowWith(id)) throw new Error('Close the book first')
      if (claimed.has(id)) throw new Error(CLAIMED)
      books.remove(db, id)
    }),
  // Marks a book for syncing, or makes it local-only, on every device.
  book_synced: (_, { id, on }) =>
    failure(() => {
      if (claimed.has(id)) throw new Error(CLAIMED)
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
  chat_list: (win) => chats.list(db, windows.get(win) ?? null),
  chat_get: (_, { id }) => chats.get(db, id),
  // A new chat belongs to the window's book, or to none in the library.
  chat_save: (win, { id, title, turns, note }) => chats.save(db, windows.get(win) ?? null, id, note, title, turns),
  chat_remove: (_, { id }) => chats.remove(db, id),

  // --- Settings ---
  settings_get: publicSettings,
  settings_set(_, { s }) {
    settings = unmaskSecrets(s, settings)
    saveSettings(settingsFile, settings)
    return publicSettings()
  },

  // --- AI ---
  // Streams generated text to the calling window as ai-chunk events; resolves to an error message or null.
  ai_generate: (win, { id, prompt, system }) =>
    failure(() => cancellable(id, (signal) => ai.generate(settings.ai, home, workdir, { prompt, system, signal, onText: (text) => emit(win, 'ai-chunk', [id, text]) }))),
  ai_cancel: (_, { id }) => jobs.get(id)?.abort(),
  ai_detect_claude: () => ai.findClaude('', home),
  // The models a provider's saved server offers; empty when it can't be reached.
  ai_models(_, { provider }) {
    const cfg = settings.ai.apis[provider]
    return cfg?.baseUrl ? ai.listModels(cfg).catch(() => []) : []
  },
  // Sends a tiny prompt to a provider (the selected one by default) with the saved settings.
  async ai_test(_, { system, provider }) {
    let text = ''
    const what = { prompt: 'Reply with exactly: Hello from your AI provider!', system, signal: new AbortController().signal, onText: (t: string) => void (text += t) }
    const error = await failure(() => ai.generate({ ...settings.ai, ...(provider && { provider }) }, home, workdir, what))
    return error === null ? { text } : { error }
  },

  // --- The window's book's images and their folders ---
  image_list: (win) => images.list(db, bookOf(win)),
  // Every book's images, for the library's Assets page.
  image_list_all: () => images.listAll(db),
  // Copies image files the user picks (and video files, with `videos`) into a folder; `error` lists the files that weren't added.
  async image_import(win, { folder, videos }) {
    const picked = await pick(win, ['openFile', 'multiSelections'], [videos ? { name: 'Images and videos', extensions: images.EXTS } : { name: 'Images', extensions: images.IMAGE_EXTS }])
    const paths: string[] = []
    const errors: string[] = []
    for (const file of picked) {
      try {
        const { name, data } = await toWebp({ name: basename(file), data: readFileSync(file) })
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
  image_import_pixiv: async (win, { folder, link }) => importDownload(win, folder, await pixiv.download(link, settings.pixiv.session)),
  image_import_reddit: async (win, { folder, link }) => importDownload(win, folder, await reddit.download(link, settings.reddit.session)),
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
      return saveAs(win, name, { name: images.isVideoName(name) ? 'Video' : 'Image', extensions: [images.splitExt(name).ext] }, (file) => writeFileSync(file, data))
    }),
  // Generates an image into the top level of a book's images (the window's book by default).
  // Cancelled with ai_cancel, like text.
  image_generate: (win, { id, prompt, width, height, book = windows.get(win) }) =>
    moved(async () => {
      if (!book) throw new Error('Window has no book')
      const data = await cancellable(id, (signal) => imageApi.generate(settings.image, prompt, width, height, signal))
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
      settings.sync = to
      saveSettings(settingsFile, settings)
      syncer.update({ connected: true, done: 0, total: 0, lastSynced: null, error: null, waiting: [] })
      syncer.request()
    }),
  sync_devices: () => service().devices(),
  // Lets another device in; resolves to what to paste there.
  sync_add_device: async () => ({ address: settings.sync.address, key: await service().addDevice() }),
  sync_remove_device: (_, { id }) => failure(() => service().removeDevice(id)),
  // Brings the window's book up to date though it's open, then reloads the window. The window saves
  // its edits first, and lets nothing be typed meanwhile.
  sync_update_book: (win) =>
    failure(async () => {
      await syncer.updateBook(bookOf(win))
      if (!win.isDestroyed()) win.webContents.reload()
    }),

  // --- Updates of the app ---
  app_version: () => app.getVersion(),
  // The newer version there is, or null.
  async update_check() {
    // Only an installed app can update itself.
    const found = app.isPackaged ? await updater.autoUpdater.checkForUpdates() : null
    return found?.isUpdateAvailable ? found.updateInfo.version : null
  },
  async update_install() {
    await updater.autoUpdater.downloadUpdate()
    updating = true
    // Closes the windows first, each saving its edits, and starts the new version (or this one again
    // when it can't be installed).
    await closeWindows()
    updater.autoUpdater.once('error', () => {
      app.relaunch()
      app.exit()
    })
    updater.autoUpdater.quitAndInstall(true, true)
  }
}

ipcMain.handle('invoke', async (ev, command: string, args) => {
  const win = BrowserWindow.fromWebContents(ev.sender)
  if (!win || !windows.has(win) || !ev.senderFrame?.url.startsWith(PAGE) || !Object.hasOwn(commands, command)) return { error: `Unknown command: ${command}` }
  // Errors go back as text: Electron would put its own words before them.
  try {
    return { value: (await commands[command](win, args ?? {})) ?? null }
  } catch (e) {
    return { error: message(e) }
  }
})

// --- What the windows load ---

// The response to an image or video request (see api.images in the renderer), at
// img://localhost/<book id>%2F<path>: the thumbnail with ?thumb, else the whole file, or the part a
// Range header asks for (videos stream that way).
async function imageResponse(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const at = decodeURIComponent(url.pathname.slice(1))
  const slash = at.indexOf('/')
  const [book, path] = [at.slice(0, slash), at.slice(slash + 1)]
  const respond = (data: Uint8Array | null, headers: Record<string, string>, status = 200) => new Response(data as Uint8Array<ArrayBuffer> | null, { status, headers })
  const small = url.search === '?thumb' ? await thumb(db, book, path) : null
  if (small) return respond(small, { 'content-type': images.kind(small)?.mime ?? 'application/octet-stream' })
  const found = images.info(db, book, path)
  if (!found) return respond(null, {}, 404)
  const headers = { 'content-type': found.mime, 'accept-ranges': 'bytes' }
  const asked = request.headers.get('range')
  if (!asked) return respond(images.get(db, book, path), headers)
  const range = images.parseRange(asked, found.len)
  if (!range) return respond(null, { ...headers, 'content-range': `bytes */${found.len}` }, 416)
  return respond(images.readRange(db, book, path, ...range), { ...headers, 'content-range': `bytes ${range[0]}-${range[1]}/${found.len}` }, 206)
}

const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' img: data:; media-src 'self' img:"

// The app's own page and scripts, built into dist/.
async function pageResponse(request: Request): Promise<Response> {
  // URLs can't lead out of the folder: `..` is resolved in them, and encoded slashes are refused.
  const { pathname } = new URL(request.url)
  if (/%2f|%5c/i.test(pathname)) return new Response(null, { status: 404 })
  const res = await net.fetch(pathToFileURL(join(app.getAppPath(), 'dist', pathname === '/' ? 'index.html' : decodeURIComponent(pathname))).href)
  return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? '', 'content-security-policy': CSP } })
}

// --- Starting and quitting ---

function start() {
  db = books.openDb(join(dir, 'library.db'))
  settings = loadSettings(settingsFile)
  syncer = new Syncer({
    dir,
    db,
    claimed,
    connection: () => settings.sync,
    isOpen: (book) => !!windowWith(book),
    // Snippets are replaced even while windows show them, so those read them again.
    released: (book) => book === books.SNIPPETS && emitAll('snippets-changed', null),
    tellStatus: (status) => emitAll('sync-status', status)
  })
  updater.autoUpdater.autoDownload = false
  updater.autoUpdater.autoInstallOnAppQuit = false
  // The app has shortcuts of its own for what the default menu has (Ctrl+W closes a tab). On macOS, copy and paste need the menu.
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
  protocol.handle('img', (request) => imageResponse(request).catch(() => new Response(null, { status: 500 })))
  protocol.handle('app', (request) => pageResponse(request).catch(() => new Response(null, { status: 404 })))
  // The page needs none, but for copying and pasting text, and full-screen videos.
  session.defaultSession.setPermissionRequestHandler((_, permission, answer) => answer(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen'].includes(permission)))

  const reopen = books.openIds(db)
  for (const book of reopen.length ? reopen : [null]) createWindow(book)
  // After the windows, so the books they show count as open.
  syncer.request()
}

// Closes every window, once each has saved its edits; their books are reopened by the next launch.
async function closeWindows() {
  quitting = true
  const all = [...windows.keys()]
  await Promise.all(all.map((win) => new Promise<void>((done) => (win.once('closed', () => done()), win.close()))))
}

app.on('web-contents-created', (_, contents) => {
  // The page never leaves the app.
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (ev) => ev.url.startsWith(PAGE) || ev.preventDefault())
})

app.on('before-quit', () => void (quitting = true))
app.on('window-all-closed', async () => {
  // A restart for an update isn't held up.
  if (updating) return
  quitting = true
  await syncer.finish()
  db.close()
  app.exit()
})

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (windows.size) return createWindow(null)
    // This copy is only finishing its sync, which the new one does again.
    app.relaunch()
    app.exit()
  })
  app.whenReady().then(start).catch((e) => {
    dialog.showErrorBox('Obsidian Clone could not start', message(e))
    app.exit(1)
  })
} else app.exit()
