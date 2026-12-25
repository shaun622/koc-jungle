/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      // Generate a service worker that precaches the app shell + assets and
      // serves them on subsequent loads. Refreshes itself when a new build
      // ships; UpdatePrompt component nudges the operator to reload.
      registerType: 'prompt',
      injectRegister: false, // we register manually in main.tsx
      // Use the existing public/manifest.webmanifest; don't generate another.
      manifest: false,
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest,webp,mp4,woff2}'],
        // Keep the full three-pair short film available even if the venue
        // goes offline between event setup and the last round.
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        // The prompt sends SKIP_WAITING. Claim the already-open PWA window
        // after activation so Workbox emits its controlling event and the
        // visible app can reload under the new worker.
        clientsClaim: true,
        // Single-page-app fallback for navigation requests (HashRouter, so
        // every entry point is the index.html anyway).
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
      },
      includeAssets: [
        'favicon-16.png',
        'favicon-32.png',
        'icons/icon-192.png',
        'icons/icon-512.png',
        'icons/icon-maskable-512.png',
        'icons/apple-touch-icon.png',
        'manifest.webmanifest',
      ],
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  // Public signup pages are opened at /signup/<slug>. Absolute asset URLs keep
  // those direct entry points from trying to load /signup/assets/* and showing
  // a blank screen. Capacitor serves the bundle from its own origin root too.
  base: '/',
  test: {
    include: ['src/tests/**/*.test.{ts,tsx}'],
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/tests/setup.ts',
  },
});
