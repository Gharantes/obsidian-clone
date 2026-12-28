import type { Settings, SyncStatus } from './api.ts'
import { ago, h } from './ui.ts'

// Syncing as the windows show it: the status line, the Settings page and the bar over a book that
// has a newer version. The backend decides when and how (src/main/syncRun.ts and sync.ts).

export function statusText(s: SyncStatus): string {
  if (!s.connected) return ''
  if (s.running) return s.total ? `Syncing ${s.done} of ${s.total}` : 'Syncing…'
  return s.error ?? (s.lastSynced ? 'Synced' : 'Not synced yet')
}

// Saves what's still waiting to be saved: the editor and the Details and Tags pages do so on
// beforeunload, but the backend closes windows without sending one. Resolves once it's all stored, since
// the backend takes the calls in order.
export async function saveEdits(): Promise<void> {
  window.dispatchEvent(new Event('beforeunload'))
  await window.api.books.current()
}

// Calls `cb` with the status now and at each change, for as long as `el` is on the page.
function follow(el: HTMLElement, cb: (s: SyncStatus) => void): void {
  let shown = false
  const show = (s: SyncStatus) => {
    shown ||= el.isConnected
    if (shown && !el.isConnected) stop()
    else cb(s)
  }
  const stop = window.api.sync.onStatus(show)
  window.api.sync.status().then(show)
}

// The Settings page. Connecting takes effect at once, not with the dialog's Save.
export function syncPage(s: Settings): Node[] {
  const { api } = window
  const { sync } = api
  const el = h('div', { class: 'sync-page' })
  const field = (name: string, input: HTMLElement) => h('label', { class: 'field' }, h('span', { textContent: name }), input)

  const form = () => {
    const address = h('input', { value: s.sync.address, placeholder: 'https://personal-sync.….workers.dev' })
    const key = h('input', { type: 'password', placeholder: 'Paste the access key' })
    const device = h('input', { value: s.sync.device, maxLength: 40 })
    const error = h('p', { class: 'error' })
    const connect = h('button', {
      class: 'primary',
      textContent: 'Connect',
      onclick: async () => {
        connect.disabled = true
        error.textContent = ''
        error.textContent = await sync.connect(address.value, key.value, device.value)
        connect.disabled = false
      }
    })
    return [
      h('p', { class: 'hint', textContent: 'Keeps your snippets and the books you choose the same on all your computers, through a small service on your own Cloudflare account. To set it up, see sync-server/README.md in the app’s repository.' }),
      field('Address', address),
      field('Access key', key),
      field('This device', device),
      h('div', { class: 'row-input' }, connect, error)
    ]
  }

  const status = h('p')
  const now = h('button', { textContent: 'Sync now', onclick: () => sync.now() })
  const list = h('div', { class: 'sync-devices' })
  const added = h('div', { class: 'sync-added' })
  const failed = h('p', { class: 'error' })
  const loadDevices = async () => {
    const devices = await sync.devices().catch((e) => ((failed.textContent = String(e)), []))
    list.replaceChildren(...devices.map((d) => {
      const row = h('div', { class: 'row-input' }, h('span', { textContent: d.current ? `${d.name} (this one)` : d.name }))
      if (!d.current)
        row.append(h('button', {
          textContent: 'Remove',
          onclick: async () => {
            if (!confirm(`Remove "${d.name}"? It stops syncing. Books already on it stay there.`)) return
            failed.textContent = await sync.removeDevice(d.id)
            await loadDevices()
          }
        }))
      return row
    }))
  }
  const add = h('button', {
    textContent: 'Add a device',
    onclick: async () => {
      add.disabled = true
      failed.textContent = ''
      try {
        const to = await sync.addDevice()
        const box = (value: string) => {
          const input = h('input', { value, readOnly: true })
          input.onfocus = () => input.select()
          return input
        }
        added.replaceChildren(
          h('p', { class: 'hint', textContent: 'On the other device, open Settings → Sync and paste these. This key is shown only once.' }),
          field('Address', box(to.address)),
          field('Access key', box(to.key))
        )
        await loadDevices()
      } catch (e) {
        failed.textContent = String(e)
      }
      add.disabled = false
    }
  })
  const connected = () => {
    loadDevices()
    return [h('div', { class: 'row-input' }, status, now), h('p', { class: 'hint', textContent: `Snippets always sync, but only books marked with ⟳ do. To mark one, ${api.phone ? 'hold' : 'right-click'} it in the library and choose Sync this book.` }), h('h3', { textContent: 'Devices' }), list, h('div', {}, add), added, failed]
  }

  // The form comes back when the service no longer takes the key.
  let shown: 'form' | 'connected' | null = null
  follow(el, (st) => {
    const refused = !!st.error?.includes('access key')
    status.className = st.error && !st.running ? 'error' : 'hint'
    status.textContent = statusText(st) === 'Synced' ? `Last synced ${ago(st.lastSynced!)}` : statusText(st)
    now.disabled = st.running
    const next = !st.connected || refused ? 'form' : 'connected'
    if (next === shown) return
    shown = next
    el.replaceChildren(...(refused ? [h('p', { class: 'error', textContent: st.error! })] : []), ...(next === 'form' ? form() : connected()))
  })
  return [el]
}

// The library's status line. `synced` runs when a sync ends, as books may have changed, and
// `connected` each time that's known.
export function syncStatus(synced: () => void, connected: (yes: boolean) => void): { line: HTMLElement; error: HTMLElement } {
  const line = h('small', { class: 'muted sync-status' })
  const error = h('p', { class: 'error' })
  let running = false
  follow(line, (s) => {
    connected(s.connected)
    const failed = !s.running && !!s.error
    line.textContent = failed ? 'Not synced' : statusText(s)
    error.textContent = failed ? s.error : ''
    if (running && !s.running) synced()
    running = s.running
  })
  return { line, error }
}

// Shown over an open book when another device has a newer version of it. `settle` ends an AI reply
// still being written into a note.
export function updateBar(book: string, settle: () => void): HTMLElement {
  const text = h('span')
  const error = h('p', { class: 'error' })
  const update = h('button', {
    class: 'primary',
    textContent: 'Update',
    onclick: async () => {
      error.textContent = ''
      // Covers the window, so nothing typed now can end up in the new version.
      const cover = document.body.appendChild(h('div', { class: 'backdrop' }, h('div', { class: 'dialog', textContent: 'Updating…' })))
      const typing = (k: KeyboardEvent) => (k.preventDefault(), k.stopImmediatePropagation())
      window.addEventListener('keydown', typing, true)
      ;(document.activeElement as HTMLElement | null)?.blur()
      settle()
      await saveEdits()
      // The window reloads when it works.
      error.textContent = await window.api.sync.updateBook()
      if (!error.textContent) return
      window.removeEventListener('keydown', typing, true)
      cover.remove()
    }
  })
  const bar = h('div', { class: 'update-bar', hidden: true }, text, update, error)
  follow(bar, (s) => {
    const newer = s.waiting.find((w) => w.book === book)
    bar.hidden = !newer
    if (newer) text.textContent = `A newer version from ${newer.device} is available.${newer.changed ? ' Your changes here are kept as a separate copy.' : ''}`
  })
  return bar
}
