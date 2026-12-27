import { defineConfig } from 'vite'

// The page the windows load: served on a fixed port in dev, built into dist/ for the installed app.
export default defineConfig({
  root: 'src/renderer',
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  build: { outDir: '../../dist', emptyOutDir: true, target: 'es2022' }
})
