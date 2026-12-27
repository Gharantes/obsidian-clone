import { defineConfig } from 'vite'

// The backend, built into out/. Its npm packages stay outside, in node_modules.
export default defineConfig({
  clearScreen: false,
  build: {
    outDir: 'out',
    emptyOutDir: true,
    copyPublicDir: false,
    ssr: true,
    target: 'node24',
    rolldownOptions: { input: ['src/main/main.ts', 'src/main/syncWorker.ts'], external: ['electron'] }
  }
})
