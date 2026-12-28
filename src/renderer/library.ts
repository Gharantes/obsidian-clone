import type { Book, Section } from './api.ts'
import { aiButton, createAi, handChat, takeChat } from './ai.ts'
import { createAllAssets, GRID, IMAGE_ICON } from './assets.ts'
import { createSnippetsPage } from './book.ts'
import { openSettings } from './settings.ts'
import { SNIPPETS_ICON } from './snippets.ts'
import { syncStatus } from './sync.ts'
import { ago, ask, choose, h, modal, showMenu, type MenuItem } from './ui.ts'

const { api } = window

// New book dialog: title plus cover color; creating it opens the book.
async function newBook(covers: string[]): Promise<void> {
  let color = covers[Math.floor(Math.random() * covers.length)]
  const input = h('input', { placeholder: 'Book title' })
  const error = h('p', { class: 'error' })
  const preview = h('div', { class: 'cover small' }, h('span', { textContent: 'Untitled' }))
  const swatches = h('div', { class: 'swatches' })
  const paint = () => {
    preview.style.setProperty('--cover', color)
    preview.firstElementChild!.textContent = input.value.trim() || 'Untitled'
    swatches.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.title === color))
  }
  for (const c of covers) {
    const b = h('button', { title: c, onclick: () => ((color = c), paint()) })
    b.style.background = c
    swatches.append(b)
  }
  const create = async () => {
    if (!input.value.trim()) return input.focus()
    const err = await api.books.create(input.value, color)
    if (err) error.textContent = err
    // On success the window reloads into the new book.
  }
  input.oninput = paint
  input.onkeydown = (k) => {
    if (k.key === 'Enter') create()
  }
  const body = h('div', { class: 'new-book' }, preview, h('div', {}, input, swatches, error))
  const dlg = modal('New book', [body], [
    h('button', { textContent: 'Cancel', onclick: () => dlg.close() }),
    h('button', { class: 'primary', textContent: 'Create', onclick: create })
  ])
  paint()
  input.focus()
}

// The library's views and their icons, in the order of the buttons in its header.
const VIEWS: Record<string, string> = {
  grid: GRID,
  table: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M12 3v18"/></svg>',
  list: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="1"/><rect x="3" y="13" width="18" height="7" rx="1"/><path d="M8 4v7M8 13v7"/></svg>'
}

const LIBRARY_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m16 6 4 14M12 6v14M8 8v12M4 4v16"/></svg>'

// A book in the grid or list, or, given what goes in its Section column, as a row of the table.
// `moves` are more items for its menu.
function card(b: Book, reload: () => void, report: (e: string | null) => void, connected: () => boolean, moves: MenuItem[], section?: HTMLElement): HTMLElement {
  const cover = h('div', { class: 'cover' }, h('span', { textContent: b.title }))
  cover.style.setProperty('--cover', b.color)
  if (b.cover) {
    cover.classList.add('image')
    cover.style.setProperty('--image', `url("${api.images.thumb(b.id, b.cover)}")`)
  }
  const meta = `${b.notes} note${b.notes === 1 ? '' : 's'} · ${ago(b.ts)}`
  const el: HTMLElement = section === undefined
    ? h('div', { class: 'book', tabIndex: 0 }, cover, h('b', { textContent: b.title }), h('small', { textContent: meta }))
    : h('tr', { tabIndex: 0 }, ...[b.title, section, String(b.notes), ago(b.ts)].map((cell) => h('td', {}, cell)))
  el.classList.toggle('synced', b.synced)
  if (b.synced) el.lastElementChild!.append(h('span', { textContent: ' · ⟳', title: 'Synced with your other computers' }))
  const open = async () => report(await api.books.open(b.id))
  el.onclick = open
  el.onkeydown = (k) => {
    if (k.key === 'Enter') open()
  }

  const run = (f: () => Promise<string | null | void>) => async () => {
    report((await f()) || null)
    reload()
  }
  el.oncontextmenu = (ev) =>
    showMenu(ev, [
      { label: 'Open', run: open },
      ...(api.phone ? [] : [{ label: 'Open in new window', run: run(() => api.books.open(b.id, true)) }]),
      '-',
      ...moves,
      {
        label: 'Rename…',
        run: () =>
          ask('Rename book', { value: b.title, ok: 'Rename', check: (v) => api.books.rename(b.id, v) }).then(reload)
      },
      { label: 'Export as .zip…', run: run(() => api.books.export(b.id)) },
      ...(!connected() ? [] : b.synced
        ? [{ label: 'Stop syncing', run: run(async () => (confirm(`Stop syncing "${b.title}"? Each computer keeps its copy, and changes no longer travel between them.`) ? api.books.setSynced(b.id, false) : null)) }]
        : [{ label: 'Sync this book', run: run(() => api.books.setSynced(b.id, true)) }]),
      '-',
      {
        label: 'Delete book',
        danger: true,
        run: run(async () => (confirm(`Delete "${b.title}" and all its notes? This can't be undone; export it first to keep a copy.${b.synced && connected() ? " It's also deleted on your other devices." : ''}`) ? api.books.remove(b.id) : null))
      }
    ])
  return el
}

// Main page: the books at the top, then each section's books, as grids of covers. Drag a book to
// reorder it or move it into another section, and a section's header to move the section; click
// the header to fold it. The books also show as a list, which works the same, or as a table, where
// the section is a column that can be changed and nothing drags. Plus "New book", "New section" and "Import", and a ribbon with the Library, Snippets
// and Assets (every book's images) pages, the AI sidebar (every book's chats) and Settings.
export async function showLibrary(app: HTMLElement): Promise<void> {
  document.title = 'Library'
  app.className = 'library-view'
  const root = h('div', { class: 'library' })
  const covers = await api.books.covers()
  const shelves = h('div', { class: 'shelves' })
  const error = h('p', { class: 'error' })
  const search = h('input', { type: 'search', placeholder: 'Search books…' })
  const report = (msg: string | null) => (error.textContent = msg ?? '')
  let books: Book[] = []
  let connected = false
  let sections: Section[] = []
  const saved = localStorage.getItem('library-view') ?? ''
  root.dataset.view = Object.hasOwn(VIEWS, saved) ? saved : 'grid'

  // Dragging moves the book or section among the others as it goes; dropping saves where it
  // landed, Esc puts it back. It follows the pointer by hand rather than with the browser's drag
  // and drop, which blocks the scroll wheel; holding it near the top or bottom of the page scrolls
  // too. Reordering needs everything on show, so it's off while searching.
  // `el` is what moves, `handle` what was grabbed (and what the ghost under the pointer copies);
  // `place` moves `el` to where the pointer is, `drop` saves (or, when not `save`, undoes) it.
  let dragged: HTMLElement | null = null
  const follow = (down: PointerEvent, el: HTMLElement, handle: HTMLElement, place: (x: number, y: number) => void, drop: (save: boolean) => unknown) => {
    // A finger scrolls; the phone's menus move things.
    if (down.button !== 0 || dragged || down.pointerType === 'touch') return
    const r = handle.getBoundingClientRect()
    const dx = down.clientX - r.left
    const dy = down.clientY - r.top
    let x = down.clientX
    let y = down.clientY
    let ghost: HTMLElement | null = null
    let frame = 0

    // Scrolls while the pointer is held near the top or bottom edge, faster nearer the edge.
    const edgeScroll = () => {
      const box = root.getBoundingClientRect()
      const edge = 70
      const speed = y < box.top + edge ? -(box.top + edge - y) : y > box.bottom - edge ? y - (box.bottom - edge) : 0
      if (speed) root.scrollTop += Math.min(Math.max(speed, -edge), edge) / 3
      frame = requestAnimationFrame(edgeScroll)
    }
    const start = () => {
      dragged = el
      ghost = handle.cloneNode(true) as HTMLElement
      ghost.classList.add('ghost')
      ghost.removeAttribute('data-id')
      ghost.style.width = `${r.width}px`
      root.append(ghost) // where the view's styles reach it
      el.classList.add('dragging')
      root.classList.add('grabbing')
      frame = requestAnimationFrame(edgeScroll)
    }
    const move = (ev: PointerEvent) => {
      x = ev.clientX
      y = ev.clientY
      if (!dragged) {
        if (Math.hypot(x - down.clientX, y - down.clientY) < 6) return
        start()
      }
      ghost!.style.transform = `translate(${x - dx}px, ${y - dy}px)`
      place(x, y)
    }
    // The wheel scrolls the page under a still pointer; keep the dragged thing under it.
    const scrolled = () => dragged && place(x, y)
    const finish = async (save: boolean) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', key, true)
      root.removeEventListener('scroll', scrolled)
      if (!dragged) return
      cancelAnimationFrame(frame)
      ghost!.remove()
      el.classList.remove('dragging')
      root.classList.remove('grabbing')
      dragged = null
      // Letting go fires a click on what was dragged, which would open the book or fold the section.
      const swallow = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault())
      window.addEventListener('click', swallow, true)
      setTimeout(() => window.removeEventListener('click', swallow, true))
      await drop(save)
    }
    const up = () => finish(true)
    const cancel = () => finish(false)
    const key = (k: KeyboardEvent) => {
      if (k.key === 'Escape' && dragged) {
        k.stopPropagation()
        finish(false)
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', key, true)
    root.addEventListener('scroll', scrolled)
  }

  // A book goes among the others, across sections too (but not into folded ones, which have no grid).
  const draggableBook = (el: HTMLElement, id: string) => {
    el.dataset.id = id
    el.ondragstart = (ev) => ev.preventDefault()
    const place = (x: number, y: number) => {
      const over = document.elementFromPoint(x, y)
      const target = over?.closest<HTMLElement>('.book[data-id]')
      if (target && shelves.contains(target)) {
        if (target === el) return
        const t = target.getBoundingClientRect()
        const after = root.dataset.view === 'list' ? y > t.top + t.height / 2 : x > t.left + t.width / 2
        if (after ? target.nextElementSibling !== el : target.previousElementSibling !== el) target[after ? 'after' : 'before'](el)
        return
      }
      // Over a grid's empty space after its last book, or an empty section: the book goes at the end.
      const grid = over?.closest<HTMLElement>('.grid')
      if (!grid || !shelves.contains(grid) || grid.lastElementChild === el) return
      const last = grid.lastElementChild?.getBoundingClientRect()
      if (!last || y > last.bottom || (y >= last.top && x > last.right)) grid.append(el)
    }
    const drop = async (save: boolean) => {
      if (!save) return render()
      const grid = el.parentElement!
      const section = grid.dataset.section || null
      const ids = [...grid.querySelectorAll<HTMLElement>('.book[data-id]')].map((b) => b.dataset.id!)
      const was = books.filter((b) => b.section === section).map((b) => b.id)
      if (ids.join() !== was.join()) await api.books.reorder(section, ids)
      await reload()
    }
    el.onpointerdown = (down) => follow(down, el, el, place, drop)
  }

  // A section goes among the others, by its header; the books at the top of the library stay first.
  const draggableShelf = (el: HTMLElement, head: HTMLElement) => {
    const place = (_x: number, y: number) => {
      for (const s of shelves.querySelectorAll<HTMLElement>(':scope > .shelf')) {
        if (s === el) continue
        const b = s.getBoundingClientRect()
        if (y < b.top + b.height / 2) {
          if (s.previousElementSibling !== el) s.before(el)
          return
        }
      }
      if (shelves.lastElementChild !== el) shelves.append(el)
    }
    const drop = async (save: boolean) => {
      if (!save) return render()
      const ids = [...shelves.querySelectorAll<HTMLElement>(':scope > .shelf')].map((s) => s.dataset.id!)
      if (ids.join() !== sections.map((s) => s.id).join()) await api.sections.reorder(ids)
      await reload()
    }
    head.onpointerdown = (down) => {
      if (!(down.target as HTMLElement).closest('button')) follow(down, el, head, place, drop)
    }
  }

  // The phone's ways to do what dragging does: a book's, among those of its section, and a section's.
  const swap = <T>(list: T[], i: number, j: number) => list.with(i, list[j]).with(j, list[i])
  const bookMoves = (b: Book): MenuItem[] => {
    if (!api.phone) return []
    const ids = books.filter((o) => o.section === b.section).map((o) => o.id)
    const i = ids.indexOf(b.id)
    const move = (label: string, j: number) => (j < 0 || j >= ids.length ? [] : [{ label, run: () => api.books.reorder(b.section, swap(ids, i, j)).then(reload) }])
    const toSection = async () => {
      const others = [{ id: null, title: 'No section' }, ...sections].filter((s) => s.id !== b.section)
      const to = await choose(`Move "${b.title}" to`, others.map((s) => [s.title, s.id]))
      if (to !== undefined) await moveTo(b, to)
    }
    return [...move('Move earlier', i - 1), ...move('Move later', i + 1), ...(sections.length ? [{ label: 'Move to section…', run: toSection }] : [])]
  }
  const sectionMoves = (s: Section): MenuItem[] => {
    if (!api.phone) return []
    const ids = sections.map((o) => o.id)
    const i = ids.indexOf(s.id)
    const move = (label: string, j: number) => (j < 0 || j >= ids.length ? [] : [{ label, run: () => api.sections.reorder(swap(ids, i, j)).then(reload) }])
    return [...move('Move up', i - 1), ...move('Move down', i + 1)]
  }
  // Puts a book at the end of a section.
  const moveTo = async (b: Book, section: string | null) => {
    await api.books.reorder(section, [...books.filter((o) => o.section === section).map((o) => o.id), b.id])
    await reload()
  }

  const sectionMenu = (s: Section) => (ev: MouseEvent) =>
    showMenu(ev, [
      { label: 'Rename…', run: () => ask('Rename section', { value: s.title, ok: 'Rename', check: (v) => api.sections.rename(s.id, v) }).then(reload) },
      ...sectionMoves(s),
      {
        label: 'Delete section',
        danger: true,
        run: async () => {
          if (!confirm(`Delete the section "${s.title}"? Its books move back to the top of the library.`)) return
          await api.sections.remove(s.id)
          await reload()
        }
      }
    ])

  // The books at the top of the library (`section` null), or a section's header and books. A folded
  // section shows only its header, so its covers don't load; searching shows its matches anyway.
  const shelf = (section: Section | null, q: string): HTMLElement[] => {
    const all = books.filter((b) => b.section === (section?.id ?? null))
    const shown = all.filter((b) => b.title.toLowerCase().includes(q))
    if (q && !shown.length) return []
    const folded = !q && !!section?.folded
    const grid = h('div', { class: 'grid' })
    grid.dataset.section = section?.id ?? ''
    if (!folded) {
      const cards = shown.map((b) => {
        const el = card(b, reload, report, () => connected, bookMoves(b))
        if (!q) draggableBook(el, b.id)
        return el
      })
      const add = h('button', { class: 'book add', onclick: () => newBook(covers) }, h('div', { class: 'cover' }, h('span', { textContent: '+' })), h('b', { textContent: 'New book' }))
      grid.replaceChildren(...(q || section ? [] : [add]), ...cards)
    }
    if (!section) return [grid]

    const menu = sectionMenu(section)
    const fold = async () => {
      section.folded = !section.folded
      el.replaceWith(...shelf(section, q))
      await api.sections.fold(section.id, section.folded)
      // Already drawn: the next reload has nothing new to draw.
      drawn = JSON.stringify([books, sections])
    }
    const head = h('div', { class: 'section-head' },
      h('button', { class: 'icon fold', title: section.folded ? 'Unfold' : 'Fold', textContent: '▾', onclick: (ev: MouseEvent) => (ev.stopPropagation(), fold()) }),
      h('h2', { textContent: section.title }),
      h('small', { textContent: q ? `${shown.length} of ${all.length}` : String(all.length) }),
      h('button', { class: 'icon', title: 'Section options', textContent: '⋯', onclick: (ev: MouseEvent) => (ev.stopPropagation(), menu(ev)) })
    )
    head.oncontextmenu = menu
    const el = h('section', { class: `shelf${folded ? ' folded' : ''}` }, head, ...(folded ? [] : [grid]))
    el.dataset.id = section.id
    if (!q) {
      head.title = `Click to ${section.folded ? 'unfold' : 'fold'}, drag to move`
      head.onclick = fold
      draggableShelf(el, head)
    }
    return [el]
  }

  // Picks a book's section; the book goes to its end.
  const sectionPicker = (b: Book) => {
    const pick = h('select', { ariaLabel: `Section of ${b.title}` }, h('option', { value: '', textContent: 'No section' }), ...sections.map((s) => h('option', { value: s.id, textContent: s.title })))
    pick.value = b.section ?? ''
    // The row would open the book.
    pick.onclick = pick.onkeydown = (ev: Event) => ev.stopPropagation()
    pick.onchange = () => moveTo(b, pick.value || null)
    return pick
  }

  // Every book as a row, in the order the shelves have them, folded sections' too.
  const table = (q: string): HTMLElement[] => {
    const rows = [null, ...sections].flatMap((s) =>
      books
        .filter((b) => b.section === (s?.id ?? null) && b.title.toLowerCase().includes(q))
        .map((b) => card(b, reload, report, () => connected, bookMoves(b), sectionPicker(b)))
    )
    if (q && !rows.length) return []
    const add = h('button', { textContent: '+ New book', onclick: () => newBook(covers) })
    const head = h('tr', {}, ...['Book', 'Section', 'Notes', 'Opened'].map((textContent) => h('th', { textContent, scope: 'col' })))
    return [...(q ? [] : [add]), h('table', {}, h('thead', {}, head), h('tbody', {}, ...rows))]
  }

  const render = () => {
    const q = search.value.trim().toLowerCase()
    shelves.replaceChildren(...(root.dataset.view === 'table' ? table(q) : [null, ...sections].flatMap((s) => shelf(s, q))))
    if (q && !shelves.childElementCount) shelves.append(h('p', { class: 'muted', textContent: 'No books match.' }))
  }
  // What the shelves were last drawn from: reloads that change nothing (each time the window gets
  // focus) leave the cards alone rather than building them, and their covers, again.
  let drawn = ''
  const reload = async () => {
    // Mid-drag, a reload would pull the cards out from under the pointer.
    if (dragged) return
    const [b, s] = await Promise.all([api.books.list(), api.sections.list()])
    const now = JSON.stringify([b, s])
    if (now === drawn || dragged) return
    ;[books, sections, drawn] = [b, s, now]
    render()
  }
  search.oninput = render
  const views = h('div', { class: 'views', role: 'group', ariaLabel: 'View' }, ...Object.entries(VIEWS).map(([name, icon]) => {
    const title = `${name[0].toUpperCase()}${name.slice(1)} view`
    const b = h('button', { innerHTML: icon, title, ariaLabel: title, ariaPressed: String(name === root.dataset.view) })
    b.onclick = () => {
      localStorage.setItem('library-view', (root.dataset.view = name))
      for (const other of views.children) other.ariaPressed = String(other === b)
      render()
    }
    return b
  }))
  const sync = syncStatus(() => reload(), (yes) => (connected = yes))

  root.replaceChildren(
    h('header', {},
      h('h1', { textContent: 'Library' }),
      search,
      sync.line,
      views,
      h('button', {
        textContent: 'New section',
        onclick: () => ask('New section', { placeholder: 'Section name', ok: 'Create', check: (v) => api.sections.create(v) }).then(reload)
      }),
      h('button', {
        textContent: 'Import…',
        onclick: async (ev: MouseEvent) =>
          // Android's file picker has no folders.
          api.phone ? report(await api.books.import(true)) : showMenu(ev, [
            { label: 'Folder…', run: async () => report(await api.books.import(false)) },
            { label: '.zip file…', run: async () => report(await api.books.import(true)) }
          ])
      })
    ),
    error,
    sync.error,
    shelves
  )

  const ai = createAi({
    library: {
      async openChat(book, id) {
        handChat(book, id)
        const err = await api.books.open(book)
        if (err) takeChat(book)
        report(err)
      }
    },
    view: () => null,
    path: () => null,
    tree: () => [],
    open() {},
    refresh() {},
    deleted() {}
  })
  const settings = h('button', { class: 'icon', textContent: '⚙', title: 'Settings', onclick: () => openSettings() })
  // The ribbon's Library, Snippets and Assets buttons switch between the pages; the one showing is lit.
  const assets = createAllAssets()
  const snippets = createSnippetsPage()
  const libraryButton = h('button', { class: 'icon library-toggle', innerHTML: LIBRARY_ICON, title: 'Library', ariaLabel: 'Library', onclick: () => show(root) })
  const snippetsButton = h('button', { class: 'icon', innerHTML: SNIPPETS_ICON, title: 'Snippets', ariaLabel: 'Snippets', onclick: () => show(snippets.el.hidden ? snippets.el : root) })
  const assetsButton = h('button', { class: 'icon assets-toggle', innerHTML: IMAGE_ICON, title: 'Assets', ariaLabel: 'Assets', onclick: () => show(assets.el.hidden ? assets.el : root) })
  const show = (page: HTMLElement) => {
    // Leaving the snippets is like closing a book: they're saved and synced.
    if (!snippets.el.hidden && page !== snippets.el) {
      snippets.flush()
      api.sync.now()
    }
    for (const [b, el] of [[libraryButton, root], [snippetsButton, snippets.el], [assetsButton, assets.el]] as const) {
      el.hidden = el !== page
      b.classList.toggle('on', el === page)
      b.ariaPressed = String(el === page)
    }
    if (page === assets.el) assets.load()
  }
  show(root)
  app.replaceChildren(h('aside', { class: 'ribbon' }, libraryButton, snippetsButton, assetsButton, aiButton(ai), settings), root, snippets.el, assets.el, ai.panel)
  document.addEventListener('keydown', (k) => {
    if (!(k.ctrlKey || k.metaKey) || k.altKey || k.shiftKey || k.key.toLowerCase() !== 'j') return
    k.preventDefault()
    ai.toggle()
  })
  window.addEventListener('focus', () => {
    reload()
    if (!assets.el.hidden) assets.load()
  })
  await reload()
}
