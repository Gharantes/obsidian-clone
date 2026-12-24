// Sets window.api; imported first because other modules use it as they load.
import './api.ts'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { showBook } from './book.ts'
import { showLibrary } from './library.ts'
import { saveEdits } from './sync.ts'

// A file dropped from the system outside any place that takes it would open it in the window,
// replacing the app; this keeps the drop from doing anything there.
for (const type of ['dragover', 'drop'] as const)
  window.addEventListener(type, (ev) => {
    if (ev.dataTransfer?.types.includes('Files')) ev.preventDefault()
  })

// Closing the window saves its edits first; it closes when this is done. The library needs it too:
// once a book's page has asked to be told, Tauri leaves closing to the page, even after a reload.
getCurrentWindow().onCloseRequested(() => saveEdits().catch(() => {}))

// Each window shows either the library or one book; switching between them reloads the window.
const root = document.getElementById('app')!
const book = await window.api.books.current()
if (book) showBook(root, book)
else showLibrary(root)
