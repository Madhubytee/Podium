import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The FastAPI server runs on :8000; Vite forwards /api (including the live WebSocket) to it.
export default defineConfig({
  plugins: [react()],
  // Read the repo-root .env. NEXT_PUBLIC_ is allowed too because that's how Supabase's dashboard
  // names its (public) URL and publishable key.
  envDir: '..',
  envPrefix: ['VITE_', 'NEXT_PUBLIC_'],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8000', ws: true, changeOrigin: true },
    },
  },
})
