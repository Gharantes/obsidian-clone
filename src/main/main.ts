import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, type FileFilter, type MenuItemConstructorOptions, type WebContents } from 'electron'
import updater from 'electron-updater'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Settings } from '../renderer/api.ts'
import * as archive from './archive.ts'
import * as books from './books.ts'
import { claudeCode, findClaude } from './claude.ts'
import { failure, sharedCommands, type Command } from './commands.ts'
import { message, type Db } from './db.ts'
import { loadSettings, saveSettings } from './settings.ts'
import { serveImage } from './serve.ts'
import { openShared, saveShared } from './shared.ts'
import { CLAIMED, Syncer } from './syncRun.ts'
import { runInThread } from './syncThread.ts'

// OBSIDIAN_CLONE_DIR keeps development and tests away from the real library.
const dir = process.env.OBSIDIAN_CLONE_DIR || join(app.getPath('appData'), 'obsidian-clone')
const settingsFile = join(dir, 'settings.json')
// See shared.ts.
const sharedFile = process.env.OBSIDIAN_CLONE_DIR ? join(dir, 'shared.json') : join(app.getPath('appData'), 'app-launcher', 'shared.json')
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

let commands: Record<string, Command<BrowserWindow>> = {}

// Asks for files or a folder to open; empty when cancelled.
const pick = async (win: BrowserWindow, properties: ('openFile' | 'openDirectory' | 'multiSelections')[], filters?: FileFilter[]) => (await dialog.showOpenDialog(win, { properties, filters })).filePaths

// Asks where to save, and saves there unless cancelled.
async function saveAs(win: BrowserWindow, defaultPath: string, filter: FileFilter, save: (file: string) => unknown) {
  const { filePath } = await dialog.showSaveDialog(win, { defaultPath, filters: [filter] })
  if (filePath) await save(filePath)
}

// The commands only this app has; the rest are shared with the phone's (commands.ts).
const ownCommands: Record<string, Command<BrowserWindow>> = {
  // Closes the window once its page has saved its edits.
  window_close: (win) => win.destroy(),
  window_saves: (win) => void saving.add(win.webContents),

  // Copies a folder (or a .zip with `zip`) into a new book and opens it.
  book_import: (win, { zip }) =>
    failure(async () => {
      const [path] = await (zip ? pick(win, ['openFile'], [{ name: 'Zip', extensions: ['zip'] }]) : pick(win, ['openDirectory']))
      if (path) openBook(win, zip ? await archive.importZip(db, path) : archive.importFolder(db, path))
    }),
  // Saves a book as a .zip of folders and Markdown notes.
  book_export: (win, { id }) => failure(() => saveAs(win, `${books.title(db, id)}.zip`, { name: 'Zip', extensions: ['zip'] }, (file) => archive.exportZip(db, id, file))),
  ai_detect_claude: () => findClaude('', home),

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

// Images and videos, at img://localhost/<book id>%2F<path>; ?thumb asks for the thumbnail.
async function imageResponse(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const { status, headers, body } = await serveImage(db, decodeURIComponent(url.pathname.slice(1)), url.search === '?thumb', request.headers.get('range'))
  return new Response(body as Uint8Array<ArrayBuffer> | null, { status, headers })
}

const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' img: data: blob:; media-src 'self' img:"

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
  const installed = app.isPackaged ? { version: app.getVersion(), path: process.env.APPIMAGE || app.getPath('exe') } : undefined
  settings = openShared(sharedFile, loadSettings(settingsFile), installed)
  syncer = new Syncer({
    run: runInThread,
    dir,
    db,
    claimed,
    connection: () => settings.sync,
    isOpen: (book) => !!windowWith(book),
    // Snippets are replaced even while windows show them, so those read them again.
    released: (book) => book === books.SNIPPETS && emitAll('snippets-changed', null),
    tellStatus: (status) => emitAll('sync-status', status)
  })
  commands = {
    ...sharedCommands<BrowserWindow>({
      db,
      syncer,
      claimed,
      settings: () => settings,
      saveSettings(s) {
        const old = settings
        saveSettings(settingsFile, (settings = s))
        saveShared(sharedFile, old, s)
      },
      deviceName: () => hostname() || 'Computer',
      id: (win) => win.id,
      book: (win) => windows.get(win) ?? null,
      isOpen: (book) => !!windowWith(book),
      openBook,
      closeBook(win) {
        attach(win, null)
        win.webContents.reload()
      },
      reload: (win) => void (win.isDestroyed() || win.webContents.reload()),
      emit,
      emitAll,
      pickFiles: async (win, filter) => (await pick(win, ['openFile', 'multiSelections'], [filter])).map((file) => ({ name: basename(file), read: () => readFileSync(file) })),
      saveFile: (win, name, filter, data) => saveAs(win, name, filter, (file) => writeFileSync(file, data)),
      claudeCode: (ai, what) => claudeCode(ai, home, workdir, what)
    }),
    ...ownCommands
  }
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
