import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  main: {
    // Native modules (node-pty) must stay external: bundling them breaks the
    // relative path they use to find their own .node binary at runtime.
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        // node-pty ships a native .node binary. The DSH session-format packages
        // are runtime dependencies of the bundled @deepseek-ai/dsh; the fork
        // service imports them directly for seeded-session encoding, so they
        // must load from node_modules at runtime rather than be re-bundled.
        external: [
          'node-pty',
          /^@deepseek-ai\/dsh-session($|\/)/,
          /^@deepseek-ai\/dsh-session-format($|\/)/,
          /^@deepseek-ai\/dsh-session-format-catalog($|\/)/,
          /^@deepseek-ai\/dsh-session-format-v\d+-to-v\d+($|\/)/,
        ],
        input: {
          bootstrap: resolve('src/main/bootstrap.ts'),
          index: resolve('src/main/index.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: resolve('src/renderer'),
    plugins: [react()],
    build: {
      rollupOptions: {
        input: { index: resolve('src/renderer/index.html') },
      },
    },
  },
})
