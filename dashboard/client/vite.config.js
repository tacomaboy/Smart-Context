import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/dashboard-api': 'http://localhost:4700',
      '/ws': { target: 'ws://localhost:4700', ws: true },
    },
  },
})
