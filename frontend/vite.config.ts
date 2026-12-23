import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const envDir = fileURLToPath(new URL('..', import.meta.url))
const contracts = fileURLToPath(new URL('../contracts', import.meta.url))

export default defineConfig(({ mode, command }) => {
  const building = command === 'build'
  // The shared .env configures the local server, including its NODE_ENV.
  const env = building ? {} : loadEnv(mode, envDir)
  return {
    root,
    envDir: building ? false : envDir,
    define: building ? { 'import.meta.env.VITE_USE_FIXTURES': JSON.stringify('false') } : undefined,
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      fs: { allow: [searchForWorkspaceRoot(root), contracts] },
      proxy: {
        '/api': { target: env.VITE_DEV_API_TARGET || 'http://127.0.0.1:8080' },
      },
    },
  }
})
