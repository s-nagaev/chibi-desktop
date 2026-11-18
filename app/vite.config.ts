/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// Tauri expects a fixed port (see src-tauri/tauri.conf.json -> build.devUrl).
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  plugins: [svelte()],
  // Client-side Svelte runtime in vitest (without it, `mount` resolves to the
  // server renderer); harmless outside `vitest`.
  resolve: (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env
    .VITEST
    ? { conditions: ['browser'] }
    : undefined,
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts'],
    // The layout-containment guard reads the stylesheet sources (`?raw`);
    // without CSS processing vitest stubs every `.css` import to an empty
    // string, including the raw ones.
    css: true,
  },
});
