// Runs the app from its sources: the page updates as it's edited, and the app restarts when the
// backend changes. Usage: npm run dev
import { spawn, type ChildProcess } from 'node:child_process'
import electron from 'electron'
import { build, createServer } from 'vite'

const server = await createServer()
await server.listen()

let app: ChildProcess | undefined
function start() {
  const started = spawn(electron as unknown as string, ['.'], { stdio: 'inherit', env: { ...process.env, DEV_URL: 'http://localhost:5173/' } })
  app = started
  // Closing the app ends this too, unless it was closed to restart it.
  started.on('exit', (code) => app === started && process.exit(code ?? 0))
}

const watcher = await build({ configFile: 'vite.main.config.ts', build: { watch: {} } })
if (!('on' in watcher)) throw new Error('Vite is not watching')
watcher.on('event', (ev) => {
  if (ev.code === 'ERROR') console.error(ev.error)
  if (ev.code !== 'END') return
  const old = app
  app = undefined
  if (!old) return start()
  // Only one copy of the app runs at a time.
  old.once('exit', start)
  old.kill()
})
