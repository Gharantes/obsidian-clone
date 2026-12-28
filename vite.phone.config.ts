import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

const root = resolve('src/phone')
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))

// Scripts only from the app itself, and WebAssembly for SQLite.
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:"

// The desktop app's page, with the phone's additions loaded before its own script.
const appPage: Plugin = {
  name: 'app-page',
  resolveId: (id) => (id === join(root, 'app.html') ? id : undefined),
  load(id) {
    if (id !== join(root, 'app.html')) return
    const file = resolve('src/renderer/index.html')
    this.addWatchFile(file)
    return readFileSync(file, 'utf8').replace('<script type="module" src="./main.ts">', '<script type="module" src="./page.ts"></script>\n    <script type="module" src="../renderer/main.ts">')
  }
}

const csp: Plugin = {
  name: 'csp',
  transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' }]
}

// src/main's picture code is sharp's; the phone has its own.
const codec: Plugin = {
  name: 'codec',
  enforce: 'pre',
  resolveId: (id, from) => (id === './codec.ts' && from?.endsWith('/src/main/pictures.ts') ? join(root, 'codec.ts') : undefined)
}

const node = (name: string) => join(root, 'node', `${name}.ts`)
const alias = {
  'node:sqlite': node('sqlite'),
  'node:fs': node('fs'),
  'node:path': node('path'),
  'node:crypto': node('crypto'),
  'node:http': node('http'),
  'node:https': node('http'),
  'node:stream/consumers': node('consumers')
}

// The phone app's page and backend, built into dist-phone/ for Capacitor.
export default defineConfig({
  root,
  clearScreen: false,
  define: { __VERSION__: JSON.stringify(version) },
  plugins: [appPage, csp],
  resolve: { alias },
  worker: { format: 'es', plugins: () => [codec] },
  build: { outDir: resolve('dist-phone'), emptyOutDir: true, target: 'es2024', rolldownOptions: { input: [join(root, 'index.html'), join(root, 'app.html')] } }
})
