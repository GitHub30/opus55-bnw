import { defineConfig } from 'vite';

// BASE_PATH: public path the site is served from. GitHub Pages project site => /opus55-bnw/
// VITE_CACHE_DIR: lets several dev servers run side by side without sharing a dep-optimizer cache.
export default defineConfig(({ command }) => ({
  base: process.env.BASE_PATH ?? (command === 'build' ? '/opus55-bnw/' : '/'),
  cacheDir: process.env.VITE_CACHE_DIR ?? 'node_modules/.vite',
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    cssCodeSplit: true,
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 2000,
    // Third-party notices: every bundled dependency's licence text (three.js is MIT) in one file, linked
    // from the page footer, and the libraries' own @license headers kept in the chunks that contain them.
    license: { fileName: 'THIRD-PARTY-LICENSES.txt' },
    rolldownOptions: {
      input: { main: 'index.html' },
      output: { comments: { legal: true, annotation: false, jsdoc: false } },
    },
  },
  server: { host: '127.0.0.1', strictPort: true },
  preview: { host: '127.0.0.1', strictPort: true },
}));
