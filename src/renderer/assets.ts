import { movePath, parentOf } from './explorer.ts'
import { isVideo, videoPreview } from './media.ts'
import { imagePicker, textReady } from './settings.ts'
import { imageTab } from './tabs.ts'
import { ask, choose, h, modal, showMenu, type MenuItem } from './ui.ts'

const { api } = window

type AssetsOpts = {
  // Opens an image tab (see imageTab).
  open(path: string, newTab: boolean): void
  // Saves the editor's pending edits, before a move or rename changes the notes that embed images.
  flush(): void
  // Called after an image or image folder moved or was renamed, with its old and new paths; the
  // notes that embed its images were updated.
  renamed(from: string, to: string): void
  // Called with the paths of deleted images.
  deleted(paths: string[]): void
  // Opens the Assets page tab, the images in a grid (see createGallery).
  gallery(): void
  // Called after the images were reread, so the Assets page can follow.
  loaded(): void
}

// What's being dragged in the list: an image or a folder, by path.
type Dragged = { image: string } | { folder: string }

export const IMAGE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/></svg>'
export const GRID = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>'

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1)
const under = (p: string, folder: string) => p === folder || p.startsWith(folder + '/')
// An image's path (see api.images) from its name and folder.
export const imagePath = (name: string, folder: string) => (folder ? `${folder}/${name}` : name)

// A tile's picture of an image or video in the Assets: its thumbnail, or a video's first frame.
const preview = (book: string, path: string) =>
  isVideo(path) ? videoPreview(api.images.url(book, path)) : h('img', { src: api.images.thumb(book, path), alt: baseName(path), loading: 'lazy' })

// Picks one of the book's images (and videos, with `videos`; covers can't be videos) in a dialog,
// filtered by typing part of its path; resolves to its path, or null when cancelled.
export async function pickImage(book: string, title: string, current: string | null = null, videos = false): Promise<string | null> {
  const listed = await api.images.list().catch(() => ({ images: [] as [string, string][] }))
  const images = listed.images.filter(([name]) => videos || !isVideo(name))
  return new Promise((resolve) => {
    let chosen: string | null = null
    const pick = (path: string) => {
      chosen = path
      dlg.close()
    }
    const buttons = images.map(([name, folder]) => {
      const path = imagePath(name, folder)
      const b = h('button', { class: path === current ? 'on' : '', title: path, onclick: () => pick(path) }, preview(book, path))
      b.dataset.label = path.toLowerCase()
      return b
    })
    const grid = h('div', { class: 'image-grid' }, ...buttons)
    const none = h('p', { class: 'muted', textContent: 'No image matches.', hidden: true })
    const filter = h('input', { placeholder: 'Filter by name or folder', spellcheck: false })
    filter.oninput = () => {
      const q = filter.value.trim().toLowerCase()
      for (const b of buttons) b.hidden = !b.dataset.label!.includes(q)
      none.hidden = buttons.some((b) => !b.hidden)
    }
    // Enter picks the first image shown.
    filter.onkeydown = (k) => {
      const first = buttons.find((b) => !b.hidden)
      if (k.key === 'Enter' && first) first.click()
    }
    const body = images.length ? [filter, grid, none] : [h('p', { class: 'muted', textContent: 'This book has no images yet. Add some in the Assets panel, or generate them with AI.' })]
    const dlg = modal(title, body, [h('button', { textContent: 'Cancel', onclick: () => dlg.close() })], () => resolve(chosen))
    if (images.length) filter.focus()
  })
}

// Asks for a description, which the text AI can write from an idea, and draws it. The picture is
// shown first and only saved, into `folder`, with Save; resolves to its path, or null when discarded.
export function generateImage(title: string, width: number, height: number, prompt = '', folder = ''): Promise<string | null> {
  return new Promise((resolve) => {
    let made: string | null = null
    let drawn: Uint8Array<ArrayBuffer> | null = null
    let closed = false
    const job = crypto.randomUUID()
    const input = h('textarea', { value: prompt, rows: 5, placeholder: 'Describe the image' })
    const source = imagePicker()
    const picture = h('img', { alt: 'Generated image', hidden: true })
    const status = h('p', { class: 'hint', textContent: 'Takes about 10 seconds.' })
    const say = (text: string, cls = 'hint') => {
      status.className = cls
      status.textContent = text
    }
    // Runs one step with the controls off, showing its error if it fails.
    const step = async (text: string, run: () => Promise<void>) => {
      const controls = [input, source, write, go, save]
      if (go.disabled) return
      for (const c of controls) c.disabled = true
      say(text)
      try {
        await run()
        say('')
      } catch (e) {
        say(String(e), 'error')
      }
      for (const c of controls) c.disabled = false
      write.disabled = !canWrite
    }
    const typed = () => input.value.trim() || void input.focus()
    const writePrompt = () => {
      const idea = typed()
      if (idea)
        step('Writing the prompt…', async () => {
          const text = await api.ai.imagePrompt(job, idea)
          if (!text) throw 'The AI returned nothing.'
          input.value = text
        })
    }
    const draw = () => {
      const text = typed()
      if (text)
        step('Drawing…', async () => {
          const data = await api.images.generate(job, text, width, height)
          if (closed) return
          drawn = data
          URL.revokeObjectURL(picture.src)
          picture.src = URL.createObjectURL(new Blob([data]))
          picture.hidden = save.hidden = false
          go.textContent = 'Retry'
          go.className = ''
          cancel.textContent = 'Discard'
        })
    }
    const keep = () =>
      step('Saving…', async () => {
        made = await api.images.drop(folder, new File([drawn!], `AI image ${Date.now()}`))
        dlg.close()
      })
    const write = h('button', { textContent: '✨ Write prompt with AI', title: 'Turns your idea into a detailed prompt you can edit', onclick: writePrompt })
    let canWrite = true
    textReady().then((ready) => {
      canWrite = ready
      if (ready) return
      write.disabled = true
      write.title = "The text provider can't be used: pick another in the AI sidebar, or set it up in Settings"
    })
    const go = h('button', { class: 'primary', textContent: 'Generate', onclick: draw })
    const save = h('button', { class: 'primary', textContent: 'Save', hidden: true, onclick: keep })
    input.onkeydown = (k) => {
      if (k.key !== 'Enter' || k.shiftKey) return
      k.preventDefault()
      draw()
    }
    const cancel = h('button', { textContent: 'Cancel', onclick: () => dlg.close() })
    const dlg = modal(title, [input, write, h('label', { class: 'field' }, h('span', { textContent: 'Image source' }), source), picture, status], [cancel, go, save], () => {
      closed = true
      api.ai.cancel(job)
      URL.revokeObjectURL(picture.src)
      resolve(made)
    })
    dlg.box.classList.add('generate')
    input.focus()
    input.select()
  })
}

// The sidebar's tree of the book's images, in folders that only organize images. Clicking an image
// opens it in a tab (Ctrl+click or middle-click: a new tab); right-click for actions; drag to move,
// or drag an image into a note to embed it. Reloads each time it's shown, so new AI images appear.
export function createAssets(o: AssetsOpts) {
  const list = h('ul', { class: 'tree' })
  let folders: string[] = []
  let images: [string, string][] = []
  const expanded = new Set<string>()
  // The active tab's path, to highlight its image.
  let active: string | null = null
  let dragging: Dragged | null = null
  let loads = 0

  function render(folder: string): HTMLLIElement[] {
    const subfolders = folders.filter((f) => parentOf(f) === folder).map((path) => {
      const open = expanded.has(path)
      const empty = !folders.some((f) => parentOf(f) === path) && !images.some(([, f]) => f === path)
      const row = h('div', { class: `row folder${open ? ' open' : ''}`, title: path, draggable: true },
        h('span', { class: `arrow${empty ? ' none' : ''}` }),
        h('span', { class: 'folder-icon' }),
        h('span', { textContent: baseName(path) })
      )
      row.onclick = () => toggle(path)
      row.oncontextmenu = (ev) => showMenu(ev, folderMenu(path))
      row.ondragstart = (ev) => {
        dragging = { folder: path }
        ev.dataTransfer!.effectAllowed = 'move'
        ev.dataTransfer!.setData('text/plain', path)
      }
      row.ondragend = () => (dragging = null)
      dropTarget(row, path)
      return h('li', {}, row, ...(open ? [h('ul', {}, ...render(path))] : []))
    })
    const files = images.filter(([, f]) => f === folder).map(([name]) => {
      const path = imagePath(name, folder)
      const row = h('div', { class: 'row', title: path, draggable: true }, h('span', { textContent: name }))
      row.dataset.path = imageTab(path)
      row.onclick = (ev) => o.open(imageTab(path), ev.ctrlKey || ev.metaKey)
      row.onmousedown = (ev) => {
        // Blocks middle-click autoscroll. A block body, since returning false would cancel left
        // clicks too and stop rows from being dragged.
        if (ev.button === 1) ev.preventDefault()
      }
      row.onauxclick = (ev) => ev.button === 1 && o.open(imageTab(path), true)
      row.oncontextmenu = (ev) => menu(ev, path)
      row.ondragstart = (ev) => {
        dragging = { image: path }
        ev.dataTransfer!.effectAllowed = 'copyMove'
        // Dropped into a note, it becomes an embed.
        ev.dataTransfer!.setData('text/plain', `![[${path}]]`)
      }
      row.ondragend = () => (dragging = null)
      dropTarget(row, folder)
      return h('li', {}, row)
    })
    return [...subfolders, ...files]
  }

  // Dropping a dragged image or folder on `el` moves it into folder `dest`; dropping files from the
  // system (Explorer, the desktop) adds them there.
  function dropTarget(el: HTMLElement, dest: string) {
    const ok = () => {
      if (!dragging) return false
      if ('image' in dragging) return parentOf(dragging.image) !== dest
      return parentOf(dragging.folder) !== dest && !under(dest, dragging.folder)
    }
    const files = (ev: DragEvent) => !dragging && !!ev.dataTransfer?.types.includes('Files')
    el.ondragover = (ev) => {
      if (!ok() && !files(ev)) return
      ev.preventDefault()
      ev.stopPropagation()
      if (files(ev)) ev.dataTransfer!.dropEffect = 'copy'
      // Only the innermost target shows as one.
      for (const d of list.querySelectorAll('.drop')) if (d !== el) d.classList.remove('drop')
      if (el !== list) list.classList.remove('drop')
      el.classList.add('drop')
    }
    el.ondragleave = (ev) => {
      if (!el.contains(ev.relatedTarget as Node | null)) el.classList.remove('drop')
    }
    el.ondrop = (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      el.classList.remove('drop')
      if (files(ev)) addDropped(dest, [...ev.dataTransfer!.files])
      else if (ok()) move(dragging!, dest)
    }
  }

  // Adds files dropped from the system into `folder`, one at a time, then lists any that weren't
  // added (not images or videos, or folders).
  async function addDropped(folder: string, dropped: File[]) {
    if (!dropped.length) return
    const errors: string[] = []
    let added = 0
    for (const file of dropped) {
      try {
        await api.images.drop(folder, file)
        added++
      } catch (e) {
        errors.push(String(e))
      }
    }
    if (added) reveal(folder)
    load()
    if (errors.length) alert(`${errors.length === 1 ? "A file wasn't" : `${errors.length} files weren't`} added:\n${errors.join('\n')}`)
  }

  const redraw = () => {
    list.replaceChildren(
      ...(folders.length || images.length
        ? render('')
        : [h('li', { class: 'muted empty-hint', textContent: 'No images or videos yet. Add your own, or generate images with AI.' })])
    )
    mark()
  }

  function mark() {
    for (const row of list.querySelectorAll<HTMLElement>('.row[data-path]')) row.classList.toggle('active', row.dataset.path === active)
  }

  async function load() {
    const n = ++loads
    const r = await api.images.list().catch(() => ({ folders: [], images: [] }))
    if (n !== loads) return
    ;({ folders, images } = r)
    redraw()
    o.loaded()
  }

  function toggle(path: string) {
    if (!expanded.delete(path)) expanded.add(path)
    redraw()
  }

  // Shows a folder's contents, opening the folders it's in.
  function reveal(folder: string) {
    for (let p = folder; p; p = parentOf(p)) expanded.add(p)
  }

  // Moving changes the notes that embed the moved images.
  async function move(d: Dragged, dest: string) {
    o.flush()
    const from = 'image' in d ? d.image : d.folder
    const r = 'image' in d ? await api.images.move(d.image, dest) : await api.images.folders.move(d.folder, dest, baseName(d.folder))
    if ('error' in r) alert(r.error)
    else {
      if ('folder' in d) moved(d.folder, r.path)
      o.renamed(from, r.path)
    }
    reveal(dest)
    load()
  }

  // The phone's way to do what dragging does.
  async function moveTo(d: Dragged) {
    const path = 'image' in d ? d.image : d.folder
    const dests = ['', ...folders].filter((f) => f !== parentOf(path) && !('folder' in d && under(f, d.folder)))
    const dest = await choose(`Move "${baseName(path)}" to`, dests.map((f) => [f || 'Top level', f]))
    if (dest !== undefined) move(d, dest)
  }
  const moveItem = (d: Dragged): MenuItem[] => (api.phone ? [{ label: 'Move to folder…', run: () => moveTo(d) }] : [])

  // Keeps expanded folders in step with a folder's rename or move.
  function moved(from: string, to: string) {
    for (const p of [...expanded]) expanded.delete(p) && expanded.add(movePath(p, from, to))
  }

  async function addImages(folder: string) {
    const r = await api.images.import(folder)
    if (r.error) alert(r.error)
    reveal(folder)
    load()
  }

  async function generateInto(folder: string) {
    if (!(await generateImage('Generate image', 1024, 768, '', folder))) return
    reveal(folder)
    load()
  }

  // Asks for a pixiv link and downloads the artwork's images into folder/<artwork id>. The dialog
  // stays open with the error when nothing came down; pages that failed alone are listed after.
  const addFromPixiv = (folder: string) =>
    addFromLink(folder, 'Add from pixiv', 'https://www.pixiv.net/en/artworks/141886602', 'Downloads every page of the artwork into a folder named after its id. For R-18 works, add your pixiv session in Settings → pixiv.', 'pages', api.images.importPixiv)

  // Reddit: same, into folder/<post id>.
  const addFromReddit = (folder: string) =>
    addFromLink(folder, 'Add from Reddit', 'https://www.reddit.com/r/…/comments/1urq4lt/…', 'Downloads every image of the post (a gallery, a single image or images in its text) into a folder named after its id. Needs your Reddit session in Settings → Reddit.', 'images', api.images.importReddit)

  async function addFromLink(folder: string, title: string, placeholder: string, hint: string, what: string, importer: (folder: string, link: string) => Promise<{ paths: string[]; error: string | null }>) {
    let added: { paths: string[]; error: string | null } | null = null
    await ask(title, {
      placeholder,
      hint,
      ok: 'Download',
      busy: 'Downloading…',
      check: async (v) => {
        try {
          added = await importer(folder, v)
          return null
        } catch (e) {
          return String(e)
        }
      }
    })
    if (!added) return
    const { paths, error } = added as { paths: string[]; error: string | null }
    if (error) alert(`Some ${what} weren't downloaded:\n${error}`)
    if (paths.length) reveal(parentOf(paths[0]))
    load()
  }

  async function newFolder(parent: string) {
    const r = await ask('New folder', {
      placeholder: 'Folder name',
      ok: 'Create',
      check: async (v) => {
        const r = await api.images.folders.create(parent, v)
        return 'error' in r ? r.error : null
      }
    })
    if (!r) return
    reveal(parent)
    load()
  }

  async function renameFolder(path: string) {
    let to: string | null = null
    await ask('Rename folder', {
      value: baseName(path),
      ok: 'Rename',
      check: async (v) => {
        o.flush()
        const r = await api.images.folders.move(path, parentOf(path), v)
        if ('error' in r) return r.error
        to = r.path
        return null
      }
    })
    if (!to || to === path) return
    moved(path, to)
    o.renamed(path, to)
    load()
  }

  async function removeFolder(path: string) {
    const n = images.filter(([, f]) => under(f, path)).length
    const what = n ? ` and the ${n === 1 ? 'image' : `${n} images`} in it` : ''
    if (!confirm(`Delete the folder "${baseName(path)}"${what}? This can't be undone.`)) return
    const paths = await api.images.folders.remove(path)
    expanded.delete(path)
    o.deleted(paths)
    load()
  }

  // Renaming also updates the notes that embed the image.
  async function rename(path: string) {
    let to: string | null = null
    await ask(isVideo(path) ? 'Rename video' : 'Rename image', {
      value: baseName(path),
      ok: 'Rename',
      check: async (v) => {
        o.flush()
        const r = await api.images.rename(path, v)
        if ('error' in r) return r.error
        to = r.path
        return null
      }
    })
    if (!to || to === path) return
    o.renamed(path, to)
    load()
  }

  async function remove(path: string) {
    if (!confirm(`Delete "${baseName(path)}"? Notes that embed it will show a broken image. This can't be undone.`)) return
    const err = await api.images.remove(path)
    if (err) return alert(err)
    o.deleted([path])
    load()
  }

  async function download(path: string) {
    const err = await api.images.save(path)
    if (err) {
      const dlg = modal('Download failed', [h('p', { class: 'error', textContent: err })], [h('button', { textContent: 'OK', onclick: () => dlg.close() })])
    }
  }

  const folderMenu = (path: string): MenuItem[] => [
    { label: 'Add images or videos…', run: () => addImages(path) },
    { label: 'Add from pixiv…', run: () => addFromPixiv(path) },
    { label: 'Add from Reddit…', run: () => addFromReddit(path) },
    { label: 'Generate image…', run: () => generateInto(path) },
    { label: 'New folder', run: () => newFolder(path) },
    '-',
    { label: 'Rename…', run: () => renameFolder(path) },
    ...moveItem({ folder: path }),
    { label: 'Delete', danger: true, run: () => removeFolder(path) }
  ]

  // An image's actions, by its path; also shown on right-click in its tab.
  const menu = (ev: MouseEvent, path: string) =>
    showMenu(ev, [
      { label: 'Open in new tab', run: () => o.open(imageTab(path), true) },
      '-',
      { label: 'Rename…', run: () => rename(path) },
      ...moveItem({ image: path }),
      { label: 'Download…', run: () => download(path) },
      { label: 'Delete', danger: true, run: () => remove(path) }
    ])

  const addMenu = (): MenuItem[] => [
    { label: 'Add images or videos…', run: () => addImages('') },
    { label: 'Add from pixiv…', run: () => addFromPixiv('') },
    { label: 'Add from Reddit…', run: () => addFromReddit('') },
    { label: 'Generate image…', run: () => generateInto('') },
    { label: 'New folder', run: () => newFolder('') }
  ]
  list.oncontextmenu = (ev) => showMenu(ev, addMenu())
  dropTarget(list, '')

  function select(path: string | null) {
    active = path
    mark()
  }

  const actions = h('div', { class: 'actions' },
    // Where there's no right-click, and little empty space to hold.
    ...(api.phone ? [h('button', { textContent: '+ Add…', onclick: (ev: MouseEvent) => showMenu(ev, addMenu()) })] : []),
    h('button', { class: 'grid-view', innerHTML: GRID, title: 'Show all images and videos in a grid', onclick: () => o.gallery() })
  )
  return { el: h('div', { class: 'panel' }, actions, list), load, select, menu }
}

type GalleryOpts = {
  // Opens an image tab (see imageTab).
  open(path: string, newTab: boolean): void
  // An image's right-click actions (createAssets' menu).
  menu(ev: MouseEvent, path: string): void
}

// The Assets page a tab can show: every image in the book as a grid of thumbnails, one section per
// folder, filtered by typing part of a path. Clicking an image opens it in this tab (Ctrl+click or
// middle-click: a new tab); right-click for its actions. load() rereads the images.
export function createGallery(book: string, o: GalleryOpts) {
  const sections = h('div', { class: 'gallery-sections' })
  const none = h('p', { class: 'muted', hidden: true })
  const filter = h('input', { placeholder: 'Filter by name or folder', spellcheck: false })
  let loads = 0

  const tile = (name: string, folder: string) => {
    const path = imagePath(name, folder)
    const b = h('button', { class: `gallery-tile${isVideo(path) ? ' video' : ''}`, title: path }, preview(book, path), h('span', { textContent: name }))
    b.dataset.label = path.toLowerCase()
    b.onclick = (ev) => o.open(imageTab(path), ev.ctrlKey || ev.metaKey)
    b.onmousedown = (ev) => {
      if (ev.button === 1) ev.preventDefault() // no middle-click autoscroll
    }
    b.onauxclick = (ev) => ev.button === 1 && o.open(imageTab(path), true)
    b.oncontextmenu = (ev) => o.menu(ev, path)
    return b
  }

  // Shows the images whose path holds the filter's text, and the sections that have any.
  const apply = () => {
    const q = filter.value.trim().toLowerCase()
    let shown = 0
    for (const s of sections.children) {
      const tiles = [...s.querySelectorAll<HTMLElement>('.gallery-tile')]
      for (const t of tiles) t.hidden = !t.dataset.label!.includes(q)
      const n = tiles.filter((t) => !t.hidden).length
      ;(s as HTMLElement).hidden = !n
      shown += n
    }
    if (!sections.children.length) none.textContent = 'This book has no images yet. Add some in the Assets panel, or generate them with AI.'
    else none.textContent = 'No image matches.'
    none.hidden = !!shown
  }

  async function load() {
    const n = ++loads
    const { images } = await api.images.list().catch(() => ({ images: [] as [string, string][] }))
    if (n !== loads) return
    const byFolder = new Map<string, string[]>()
    for (const [name, folder] of images) byFolder.set(folder, [...(byFolder.get(folder) ?? []), name])
    const folders = [...byFolder.keys()].sort((a, b) => (a ? b ? a.localeCompare(b) : 1 : -1))
    sections.replaceChildren(...folders.map((folder) =>
      h('section', {},
        ...(folders.length > 1 || folder ? [h('h3', { textContent: folder || 'Top level' })] : []),
        h('div', { class: 'gallery-grid' }, ...byFolder.get(folder)!.map((name) => tile(name, folder)))
      )
    ))
    apply()
  }

  filter.oninput = apply
  load()
  const el = h('div', { class: 'details-page gallery-page' }, h('header', {}, filter), sections, none)
  return { el, load }
}

// An image or video of any book in a dialog as big as the window allows, with a button to its book.
function showLarge(book: { id: string; title: string }, path: string, onClose: () => void) {
  const src = api.images.url(book.id, path)
  const error = h('p', { class: 'error' })
  const media = isVideo(path) ? h('video', { src, controls: true, autoplay: true }) : h('img', { src, alt: baseName(path) })
  const close = h('button', { textContent: 'Close', onclick: () => dlg.close() })
  // On success the window reloads into the book, unless another window has it.
  const open = h('button', { class: 'primary', textContent: 'Open book', onclick: async () => {
    const err = await api.books.open(book.id)
    if (err) error.textContent = err
    else dlg.close()
  } })
  const dlg = modal(baseName(path), [h('p', { class: 'hint', textContent: [book.title, parentOf(path)].filter(Boolean).join(' / ') }), media, error], [close, open], onClose)
  dlg.box.classList.add('asset-view')
  close.focus()
}

// The library's Assets page: every book's images in one grid per book, in the library's order,
// filtered by typing part of a book's title or an image's path. Clicking an image shows it large;
// changing images is left to their book. load() rereads them.
export function createAllAssets() {
  const shelves = h('div', { class: 'shelves' })
  const none = h('p', { class: 'muted', hidden: true })
  const filter = h('input', { type: 'search', placeholder: 'Filter by book, folder or name', spellcheck: false })
  const folded = new Set<string>()
  let drawn = ''

  // Unlike images, videos have no lazy loading of their own: each gets its source once in sight.
  const sources = new WeakMap<Element, () => HTMLElement>()
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue
      seen.unobserve(e.target)
      e.target.replaceWith(sources.get(e.target)!())
    }
  })

  const tile = (book: { id: string; title: string }, name: string, folder: string) => {
    const path = imagePath(name, folder)
    const video = isVideo(path)
    const picture = video ? h('video') : preview(book.id, path)
    if (video) {
      sources.set(picture, () => preview(book.id, path))
      seen.observe(picture)
    }
    const b = h('button', { class: `gallery-tile${video ? ' video' : ''}`, title: path }, picture, h('span', { textContent: name }))
    b.dataset.label = `${book.title}/${path}`.toLowerCase()
    b.onclick = () => showLarge(book, path, () => b.focus({ preventScroll: true }))
    return b
  }

  // Shows the images the filter matches (a folded book's too) and the books that have any.
  const apply = () => {
    const q = filter.value.trim().toLowerCase()
    let any = false
    for (const s of shelves.querySelectorAll<HTMLElement>('.shelf')) {
      const tiles = [...s.querySelectorAll<HTMLElement>('.gallery-tile')]
      for (const t of tiles) t.hidden = !t.dataset.label!.includes(q)
      const n = tiles.filter((t) => !t.hidden).length
      const fold = !q && folded.has(s.dataset.id!)
      s.hidden = !n
      s.classList.toggle('folded', fold)
      s.querySelector<HTMLElement>('.gallery-grid')!.hidden = fold
      s.querySelector('small')!.textContent = q ? `${n} of ${tiles.length}` : String(n)
      const button = s.querySelector<HTMLButtonElement>('.fold')!
      button.title = fold ? 'Unfold' : 'Fold'
      button.ariaExpanded = String(!fold)
      any ||= !!n
    }
    none.textContent = shelves.childElementCount ? 'No image matches.' : 'No book has images yet.'
    none.hidden = any
  }

  async function load() {
    try {
      const [books, sections, images] = await Promise.all([api.books.list(), api.sections.list(), api.images.listAll()])
      const ordered = [null, ...sections].flatMap((s) => books.filter((b) => b.section === (s?.id ?? null) && images[b.id]))
      const shown = ordered.map(({ id, title, synced }) => ({ id, title, synced, images: images[id] }))
      // Unchanged: the tiles, and the pictures they loaded, stay.
      const now = JSON.stringify(shown)
      if (now !== drawn) {
        drawn = now
        seen.disconnect()
        shelves.replaceChildren(...shown.map((b) => {
          const head = h('div', { class: 'section-head', title: 'Click to fold or unfold' },
            h('button', { class: 'icon fold', textContent: '▾' }),
            h('h2', {}, b.title, ...(b.synced ? [h('span', { textContent: ' · ⟳', title: 'Synced with your other computers' })] : [])),
            h('small')
          )
          // The fold button's clicks land here too.
          head.onclick = () => {
            if (!folded.delete(b.id)) folded.add(b.id)
            apply()
          }
          const el = h('section', { class: `shelf${b.synced ? ' synced' : ''}` }, head, h('div', { class: 'gallery-grid' }, ...b.images.map(([name, folder]) => tile(b, name, folder))))
          el.dataset.id = b.id
          return el
        }))
      }
      apply()
    } catch (err) {
      none.textContent = `Couldn't load the assets: ${err instanceof Error ? err.message : err}`
      none.hidden = false
    }
  }

  filter.oninput = apply
  const el = h('div', { class: 'library assets-page', hidden: true }, h('header', {}, h('h1', { textContent: 'Assets' }), filter), none, shelves)
  return { el, load }
}
