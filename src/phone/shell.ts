// The page Android loads. It keeps the backend worker running and shows the app's own page in a
// frame, which is reloaded when it moves between the library and a book, as desktop windows are.

import type { FromWorker, ToWorker } from './messages.ts'

type Reply = { value: unknown } | { error: string }

export type Shell = {
  invoke(command: string, args: unknown): Promise<Reply>
  // Set by the page in the frame: takes the backend's events, and the back button (false: it has nowhere to go back to).
  onEvent(event: string, payload: unknown): void
  onBack(): boolean
}

declare global {
  interface Window {
    phoneShell: Shell
    // From NativeBridge.java.
    phoneNative?: { postMessage(m: string | ArrayBuffer): void; onmessage: ((ev: MessageEvent) => void) | null }
    // Called by MainActivity.java.
    goBack(): boolean
  }
}

const frame = document.querySelector('iframe')!
const notice = document.querySelector('p')!
const failed = (text: string) => ((notice.textContent = text), (notice.hidden = false), (frame.hidden = true))

const worker = new Worker(new URL('./backend.ts', import.meta.url), { type: 'module' })
const post = (m: ToWorker, transfer: Transferable[] = []) => worker.postMessage(m, transfer)

const replies = new Map<number, (r: Reply) => void>()
let calls = 0
const nothing = { onEvent() {}, onBack: () => false }
window.phoneShell = {
  invoke: (command, args) =>
    new Promise((resolve) => {
      replies.set(++calls, resolve)
      post({ invoke: calls, command, args })
    }),
  ...nothing
}

function pickFiles({ accept, multiple }: { accept: string; multiple: boolean }) {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept, multiple })
  input.onchange = async () => {
    const files = [...input.files!]
    // Pictures are copied at once: Android can stop giving them out later. A .zip can be huge.
    if (accept !== 'application/zip') for (const [i, f] of files.entries()) files[i] = await f.arrayBuffer().then((data) => new File([data], f.name), () => f)
    post({ picked: files })
  }
  input.oncancel = () => post({ picked: [] })
  input.click()
}

const started = new Promise<void>((resolve) => {
  worker.onmessage = ({ data: m }: MessageEvent<FromWorker>) => {
    if ('reply' in m) {
      replies.get(m.reply)?.(m.result)
      replies.delete(m.reply)
    } else if ('event' in m) window.phoneShell.onEvent(m.event, m.payload)
    else if ('native' in m) window.phoneNative?.postMessage(m.native)
    else if ('pick' in m) pickFiles(m.pick)
    else if ('reload' in m) {
      Object.assign(window.phoneShell, nothing)
      frame.contentWindow!.location.reload()
    } else if ('failed' in m) failed(`The library couldn't be opened: ${m.failed}`)
    else resolve()
  }
})
worker.onerror = (ev) => failed(`The app couldn't start: ${ev.message}`)
if (window.phoneNative) window.phoneNative.onmessage = ({ data }) => post({ native: data }, typeof data === 'string' ? [] : [data])

window.goBack = () => window.phoneShell.onBack()
document.addEventListener('visibilitychange', () => {
  // The page saves its edits, then says so with window_close.
  if (document.hidden) window.phoneShell.onEvent('close-requested', null)
  else post({ shown: true })
})

// Images come through the service worker, which asks here.
const images = navigator.serviceWorker
images.onmessage = ({ data, ports }) => post(data, [...ports])
const controlled = new Promise<void>((resolve) => (images.controller ? resolve() : images.addEventListener('controllerchange', () => resolve(), { once: true })))
await images.register('/sw.js')
await Promise.all([controlled, started])
// Asks for the library not to be cleared when space runs low.
navigator.storage.persist()
frame.src = '/app.html'
