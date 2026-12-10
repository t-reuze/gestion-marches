import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import claudeRoutes from './scripts/lib/claude-vite-plugin.mjs';

export default defineConfig({
  plugins: [react(), claudeRoutes()],
});
