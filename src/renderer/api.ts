import { holdable } from './hold.ts'
import { buildPrompt, IMAGE_SYSTEM, LIBRARY_SYSTEM, mentioned, outline, SYSTEM, type AiRequest, type Turn } from './prompt.ts'

// From src/main/preload.cjs, or src/phone/page.ts, which has all of these.
declare const backend: {
  // Set in the phone app.
  phone?: boolean
  // What images' addresses start with, when it isn't the desktop app's img: scheme.
  images?: string
  invoke(command: string, args?: unknown): Promise<{ value: any } | { error: string }>
  on(event: string, cb: (payload: any) => void): () => void
}

// Rejects with the error's text.
async function send(command: string, args?: unknown) {
  const reply = await backend.invoke(command, args)
  if ('error' in reply) throw reply.error
  return reply.value
}

const { invoke, hold } = holdable(send)
const windowId: Promise<number> = send('window_id')

// Folders only organize notes: they carry `children` and have no text of their own.
export type Entry = { path: string; name: string; folder: boolean; children?: Entry[] }

// `cover` is the path of the book's cover image (see images), if it has one.
export type Book = { id: string; ts: number; title: string; notes: number; color: string; cover: string | null; summary: string; tags: Tag[]; section: string | null; synced: boolean }

export type Tag = { name: string; color: string }

// A named group of books in the library; when `folded`, only its header shows in the library, and its covers don't load.
export type Section = { id: string; title: string; folded: boolean }

export type ApiConfig = { baseUrl: string; model: string; apiKey: string }

export type Settings = {
  ai: {
    // 'claude-code' or a key of `apis`.
    provider: string
    // Claude Code executable; empty means auto-detect.
    claudePath: string
    // Model alias or full id passed to `claude --model`; empty uses Claude Code's default.
    claudeModel: string
    // `claude --effort` (low … max); empty uses Claude Code's default.
    claudeEffort: string
    // OpenAI-compatible /chat/completions APIs by provider id (see APIS in settings.ts).
    apis: Record<string, ApiConfig>
  }
  image: {
    // Pollinations is free with no key; Cloudflare Workers AI is free up to a daily allowance;
    // "openai" is any /images/generations server (stable-diffusion.cpp, LocalAI, ...).
    provider: 'pollinations' | 'cloudflare' | 'openai'
    openai: ApiConfig
    cloudflare: { accountId: string; apiToken: string }
  }
  pixiv: {
    // PHPSESSID cookie of a logged-in account, for R-18 works; empty downloads public works only.
    session: string
  }
  reddit: {
    // reddit_session cookie (or a whole Cookie header) of a logged-in account; Reddit blocks logged-out downloads.
    session: string
  }
  // The connection to the sync service; changed with sync.connect only.
  sync: { address: string; key: string; device: string }
}

// How syncing between devices is going.
export type SyncStatus = {
  connected: boolean
  running: boolean
  // Books looked at so far.
  done: number
  total: number
  lastSynced: number | null
  error: string | null
  // Books that are open and have a newer version from another device; `changed` when edited here too.
  waiting: { book: string; device: string; changed: boolean }[]
}

type Moved = Promise<{ path: string } | { error: string }>

// The backend API (src/main/main.ts). File paths are book-relative.
// Calls that can fail for a user-facing reason resolve to an error message (or null).
const books = {
  list: (): Promise<Book[]> => invoke('book_list'),
  covers: (): Promise<string[]> => invoke('book_covers'),
  create: (title: string, color: string): Promise<string | null> => invoke('book_create', { title, color }),
  open: (id: string, newWindow = false): Promise<string | null> => invoke('book_open', { id, newWindow }),
  // Copies a folder (or a .zip) into a new book and opens it.
  import: (zip: boolean): Promise<string | null> => invoke('book_import', { zip }),
  export: (id: string): Promise<string | null> => invoke('book_export', { id }),
  close: (): Promise<void> => invoke('book_close'),
  // The window's book; null in the library.
  current: (): Promise<Book | null> => invoke('book_current'),
  rename: (id: string, title: string): Promise<string | null> => invoke('book_rename', { id, title }),
  setColor: (id: string, color: string): Promise<void> => invoke('book_color', { id, color }),
  setCover: (id: string, name: string | null): Promise<void> => invoke('book_cover', { id, name }),
  setSummary: (id: string, summary: string): Promise<void> => invoke('book_summary', { id, summary }),
  setTags: (id: string, tags: Tag[]): Promise<void> => invoke('book_tags', { id, tags }),
  // Puts the books in a section (null: the top of the library) in this order, first to last.
  reorder: (section: string | null, ids: string[]): Promise<void> => invoke('book_reorder', { section, ids }),
  remove: (id: string): Promise<string | null> => invoke('book_remove', { id }),
  // Marks the book for syncing, or makes it local-only: every device then keeps its own copy.
  setSynced: (id: string, on: boolean): Promise<string | null> => invoke('book_synced', { id, on })
}

// The library's sections, in order.
const sections = {
  list: (): Promise<Section[]> => invoke('section_list'),
  create: (title: string): Promise<string | null> => invoke('section_create', { title }),
  rename: (id: string, title: string): Promise<string | null> => invoke('section_rename', { id, title }),
  fold: (id: string, folded: boolean): Promise<void> => invoke('section_fold', { id, folded }),
  // Puts the sections in this order, first to last.
  reorder: (ids: string[]): Promise<void> => invoke('section_reorder', { ids }),
  // Its books go back to the top of the library.
  remove: (id: string): Promise<void> => invoke('section_remove', { id })
}

// The notes of the window's book, or the snippets, which every book shares.
const notes = (snippets: boolean) => ({
  list: (): Promise<Entry[]> => invoke('fs_list', { snippets }),
  read: (path: string): Promise<string> => invoke('fs_read', { snippets, path }),
  write: (path: string, text: string): Promise<void> => invoke('fs_write', { snippets, path, text }),
  create: (folder: boolean, parent = ''): Promise<string> => invoke('fs_create', { snippets, folder, parent }),
  // Creates a note with its text and any missing folders; `path` is the topmost entry made.
  createNote: (path: string, text: string): Moved => invoke('fs_create_note', { snippets, path, text }),
  rename: (path: string, name: string): Moved => invoke('fs_rename', { snippets, path, name }),
  move: (path: string, dest: string): Moved => invoke('fs_move', { snippets, path, dest }),
  remove: (path: string): Promise<void> => invoke('fs_remove', { snippets, path })
})
const files = notes(false)
const snippets = {
  ...notes(true),
  // Called when another window or a sync changed them.
  onChanged: (cb: () => void) => void backend.on('snippets-changed', async (window: number | null) => window !== (await windowId) && cb())
}

// An AI chat. `note`: the one open when it started. `book`: null when it started in the library.
export type Chat = { id: string; title: string; ts: number; note: string | null; book: string | null; bookTitle: string | null }

// The book's AI chats (in the library: every chat), most recent first.
const chats = {
  list: (): Promise<Chat[]> => invoke('chat_list'),
  get: (id: string): Promise<Turn[] | null> => invoke('chat_get', { id }),
  // `note` is only used the first time a chat is saved.
  save: (id: string, title: string, turns: Turn[], note: string | null): Promise<void> => invoke('chat_save', { id, title, turns, note }),
  remove: (id: string): Promise<void> => invoke('chat_remove', { id })
}

// Builds the prompt from the book (outline, the notes the chat points at, most recent first) and
// streams the reply as chunks. In the library there's only the chat.
async function generate(id: string, req: AiRequest): Promise<string | null> {
  try {
    const book = await books.current()
    if (!book) return await invoke('ai_generate', { id, prompt: buildPrompt({ ...req, book: null, outline: '', notes: [] }), system: LIBRARY_SYSTEM })
    const tree = await files.list()
    const pointed = [req.instruction, ...[...req.history].reverse()].flatMap((t) => (typeof t === 'string' ? mentioned(t, tree) : t.role === 'user' ? mentioned(t.text, tree) : (t.notes ?? [])))
    const notes = []
    for (const p of new Set(pointed)) {
      if (p === req.path) continue
      const text = await files.read(p).catch(() => null)
      if (text !== null) notes.push({ path: p, text })
      if (notes.length === 6) break
    }
    const prompt = buildPrompt({ ...req, book: book.title, outline: outline(tree, req.path), notes })
    return await invoke('ai_generate', { id, prompt, system: SYSTEM })
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

// Has the text AI turn an idea into an image prompt. Rejects with a message; cancelled with ai.cancel(id).
async function imagePrompt(id: string, idea: string): Promise<string> {
  let text = ''
  const off = backend.on('ai-chunk', ([from, piece]) => {
    if (from === id) text += piece
  })
  try {
    const error = await invoke<string | null>('ai_generate', { id, prompt: idea, system: IMAGE_SYSTEM })
    if (error) throw error
    return text.trim()
  } finally {
    off()
  }
}

// Book images, known by their path in the Assets folders ("Maps/Map.png", or "Map.png" at the top
// level) and embedded in notes as ![[path]]. Names are unique within a folder only; moving or
// renaming an image or folder updates the notes and cover that point at it.
const images = {
  // Resolves to the picture's bytes, not saved anywhere (see drop); rejects with a message.
  // Cancelled with ai.cancel(id).
  generate: (id: string, prompt: string, width: number, height: number): Promise<Uint8Array<ArrayBuffer>> =>
    invoke('image_generate', { id, prompt, width, height }),
  // `images` are [name, folder] pairs; '' is the top level.
  list: (): Promise<{ folders: string[]; images: [string, string][] }> => invoke('image_list'),
  // Every book's [name, folder] pairs, by book id; books without images aren't there.
  listAll: (): Promise<Record<string, [string, string][]>> => invoke('image_list_all'),
  // Asks for image files (and video files, unless `videos` is false) and copies them into the
  // folder, renaming any whose name the folder already has; `error` lists any that weren't added.
  // Videos live with the images, under the same calls.
  import: (folder: string, videos = true): Promise<{ paths: string[]; error: string | null }> => invoke('image_import', { folder, videos }),
  // Adds a file dropped from the system into the folder, like import; resolves to its path, and
  // rejects with a message when it isn't an image or video.
  drop: async (folder: string, file: File): Promise<string> =>
    invoke('image_drop', { folder, name: file.name, data: new Uint8Array(await file.arrayBuffer()) }),
  // Downloads a pixiv artwork's images (link or id) into folder/<artwork id>, skipping ones already
  // there; rejects with a message when nothing could be downloaded.
  importPixiv: (folder: string, link: string): Promise<{ paths: string[]; error: string | null }> => invoke('image_import_pixiv', { folder, link }),
  // Downloads a Reddit post's images (single image, gallery or inline) into folder/<post id>, like importPixiv.
  importReddit: (folder: string, link: string): Promise<{ paths: string[]; error: string | null }> => invoke('image_import_reddit', { folder, link }),
  remove: (path: string): Promise<string | null> => invoke('image_remove', { path }),
  // Renamed "Map 1.png"... when the folder already has an image with its name.
  move: (path: string, folder: string): Moved => invoke('image_move', { path, folder }),
  // Folders only organize images; they hold no notes. Deleting one deletes its images and
  // resolves to their paths.
  folders: {
    create: (parent: string, name: string): Moved => invoke('image_folder_create', { parent, name }),
    move: (path: string, parent: string, name: string): Moved => invoke('image_folder_move', { path, parent, name }),
    remove: (path: string): Promise<string[]> => invoke('image_folder_remove', { path })
  },
  // Renames within its folder, keeping the extension when the new name has none.
  rename: (path: string, newName: string): Moved => invoke('image_rename', { path, newName }),
  // Asks where to save a copy; resolves to an error message, or null.
  save: (path: string): Promise<string | null> => invoke('image_save', { path }),
  url: (book: string, path: string) => `${backend.images ?? 'img://localhost/'}${encodeURIComponent(`${book}/${path}`)}`,
  // A copy about 400px on its short side, for covers and tiles; made the first time it's shown.
  thumb: (book: string, path: string) => `${images.url(book, path)}?thumb`
}

// Keeps the library in step with the owner's other devices (see sync-server).
const sync = {
  status: (): Promise<SyncStatus> => invoke('sync_status'),
  // Called with each change; returns a function that stops it.
  onStatus: (cb: (s: SyncStatus) => void): (() => void) => backend.on('sync-status', cb),
  now: (): Promise<void> => invoke('sync_now'),
  connect: (address: string, key: string, device: string): Promise<string | null> => invoke('sync_connect', { address, key, device }),
  // Rejects with a message when the service can't be reached.
  devices: (): Promise<{ id: string; name: string; current: boolean }[]> => invoke('sync_devices'),
  addDevice: (): Promise<{ address: string; key: string }> => invoke('sync_add_device'),
  removeDevice: (id: string): Promise<string | null> => invoke('sync_remove_device', { id }),
  // Replaces the window's book by its newer version and reloads the window. Nothing else is saved
  // from when this is called, unless it fails; closing the window still works (book_current).
  updateBook: async (): Promise<string | null> => {
    const release = hold('sync_update_book', 'book_current')
    const error = await invoke<string | null>('sync_update_book').catch(String)
    if (error) release()
    return error
  }
}

// The app itself: its version, and newer ones on GitHub (see RELEASE.md).
const app = {
  version: (): Promise<string> => invoke('app_version'),
  // The newer version there is, or null. Rejects with a message, like installUpdate.
  checkUpdate: (): Promise<string | null> => invoke('update_check'),
  // Downloads it, closes the windows and starts it.
  installUpdate: (): Promise<void> => invoke('update_install'),
  // Has the window wait for `save` when it's closed.
  async saveOnClose(save: () => Promise<void>) {
    backend.on('close-requested', () => save().finally(() => send('window_close')))
    await send('window_saves')
  }
}

export const api = {
  // The phone app: one window, touch, and nothing that runs on a computer.
  phone: !!backend.phone,
  app,
  books,
  sections,
  files,
  snippets,
  images,
  sync,
  settings: {
    get: (): Promise<Settings> => invoke('settings_get'),
    set: (s: Settings): Promise<Settings> => invoke('settings_set', { s })
  },
  ai: {
    generate,
    imagePrompt,
    chats,
    cancel: (id: string): Promise<void> => invoke('ai_cancel', { id }),
    onChunk: (cb: (id: string, text: string) => void) => void backend.on('ai-chunk', ([id, text]) => cb(id, text)),
    detectClaude: (): Promise<string | null> => invoke('ai_detect_claude'),
    // Model ids a local or custom server offers; empty when it can't be reached. `baseUrl` is used when none is saved.
    models: (provider: string, baseUrl = ''): Promise<string[]> => invoke('ai_models', { provider, baseUrl }),
    // Tests a provider (the selected one by default) with the saved settings.
    test: (provider?: string): Promise<{ text: string } | { error: string }> => invoke('ai_test', { system: SYSTEM, provider })
  }
}

export type Api = typeof api

declare global {
  interface Window {
    api: Api
  }
}

window.api = api
