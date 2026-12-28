// What the phone app adds to the app's page, loaded before its own script: the way to the backend,
// holding a finger for right-click, and the back button.

import './phone.css'
import type { Shell } from './shell.ts'

const shell: Shell = window.parent.phoneShell
const listeners = new Map<string, Set<(payload: unknown) => void>>()

Object.assign(window, {
  backend: {
    phone: true,
    images: '/image/',
    invoke: shell.invoke,
    on(event: string, cb: (payload: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)!.add(cb)
      return () => void listeners.get(event)!.delete(cb)
    }
  }
})
shell.onEvent = (event, payload) => listeners.get(event)?.forEach((cb) => cb(payload))
document.documentElement.classList.add('phone')

// --- Holding a finger opens the menu that right-click does ---

const HOLD = 500
// Text has Android's own selection and menu.
const isText = (el: EventTarget | null) => el instanceof Element && !!el.closest('input, textarea, .cm-editor')

let timer: ReturnType<typeof setTimeout> | undefined
let start = { x: 0, y: 0 }
let held = false
const release = () => clearTimeout(timer)
window.addEventListener('pointerdown', (ev) => {
  release()
  held = false
  if (!ev.isPrimary || isText(ev.target)) return
  start = { x: ev.clientX, y: ev.clientY }
  timer = setTimeout(() => {
    held = !ev.target!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: ev.clientX, clientY: ev.clientY }))
  }, HOLD)
}, true)
window.addEventListener('pointermove', (ev) => void (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 10 && release()), true)
for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, release, true)
// Lifting the finger clicks what's under it, which would close the menu.
window.addEventListener('click', (ev) => {
  if (!held) return
  held = false
  ev.stopPropagation()
  ev.preventDefault()
}, true)
window.addEventListener('contextmenu', (ev) => {
  if (!ev.isTrusted) return
  ev.stopPropagation()
  if (!isText(ev.target)) ev.preventDefault()
}, true)
// Holding would also start a drag, which has menu items instead.
window.addEventListener('dragstart', (ev) => ev.preventDefault(), true)

// --- The back button ---

const shown = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].findLast((el) => el.checkVisibility())

// Closes what's on top, then the book. False in the library with nothing open.
shell.onBack = () => {
  if (shown('.menu, .backdrop')) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  else {
    const button = shown('.ai-panel') ? shown('.ai-panel header button:last-child') : (shown('.back-to-note') ?? shown('.back-to-library') ?? shown('.library-toggle:not(.on)'))
    if (!button) return false
    button.click()
  }
  return true
}
