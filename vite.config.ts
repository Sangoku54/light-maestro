import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  worker: { format: 'es' },
  base: './',
  // Marque de build : horodatage UTC évalué à CHAQUE `vite build`. Affiché dans
  // l'app (App.tsx) pour savoir sans ambiguïté quel binaire tourne — les deux
  // builds 1.0.49 (13:41 vs 20:31) portaient le même numéro de version.
  define: {
    __LM_BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@electron': path.resolve(__dirname, 'electron'),
    },
  },
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['react', 'react-dom', 'zustand'],
          three: ['three'],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
