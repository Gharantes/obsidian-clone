import type { Entry } from './api.ts'
import { createExplorer, isNote } from './explorer.ts'
import { snippetName, snippetTab } from './tabs.ts'
import { h, type MenuItem } from './ui.ts'

export const SNIPPETS_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/></svg>'

// The editor the snippets open in; its paths are tabs' paths (see snippetTab).
type Editor = {
  openSnippet(path: string, newTab: boolean): void
  renamed(from: string, to: string): void
  deleted(path: string): void
  flush(): unknown
}

// The snippets' tree, the same in the library and in every book. `insert`, in a book, puts text
// in the note being written.
export function createSnippets(editor: Editor, insert?: (text: string) => void) {
  const tree = h('ul', { class: 'tree' })
  const text = (e: Entry) => {
    editor.flush() // it may be open, with edits not saved yet
    return window.api.snippets.read(e.path)
  }
  const explorer = createExplorer(
    tree,
    {
      open: (path, newTab = false) => editor.openSnippet(snippetTab(path), newTab),
      renamed: (from, to) => editor.renamed(snippetTab(from), snippetTab(to)),
      deleted: (path) => editor.deleted(snippetTab(path)),
      listed() {}
    },
    {
      files: window.api.snippets,
      noun: 'snippet',
      menu: (e): MenuItem[] =>
        isNote(e)
          ? [
              { label: 'Copy text', run: async () => navigator.clipboard.writeText(await text(e)).catch((err) => alert(`Couldn't copy it: ${err}`)) },
              ...(insert ? [{ label: 'Insert into note', run: async () => insert(await text(e)) }] : []),
              '-'
            ]
          : []
    }
  )
  window.api.snippets.onChanged(() => explorer.refresh())
  const el = h('div', { class: 'panel' },
    h('div', { class: 'actions' },
      h('button', { textContent: '+ Snippet', title: 'New snippet', onclick: () => explorer.create(false) }),
      h('button', { textContent: '+ Folder', title: 'New folder', onclick: () => explorer.create(true) })
    ),
    tree
  )
  return {
    el,
    create: () => explorer.create(false),
    refresh: () => explorer.refresh(),
    // Highlights the snippet in the active tab, if it is one.
    select: (tab: string | null) => explorer.select(snippetName(tab))
  }
}
