import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: { index: 'src/main/index.ts', 'rdp-worker': 'src/main/desktop/rdp-worker.ts' },
      },
      chunkSizeWarningLimit: 7000, // the RDP client contains its WebAssembly
      license: { fileName: 'licenses.md' },
    },
  },
  // Sandboxed preload scripts must be CommonJS.
  preload: {
    build: { rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } },
  },
  renderer: {
    plugins: [react()],
    build: { chunkSizeWarningLimit: 3000, license: { fileName: 'licenses.md' } },
  },
})
