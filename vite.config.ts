import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    base: './',
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'precompress-browser-bundles',
        apply: 'build',
        writeBundle(options: { dir?: string }) {
          const assets = path.join(options.dir ?? path.resolve('dist'), 'assets');
          for (const name of fs.readdirSync(assets)) {
            if (!/-[\w-]{8}\.(?:js|css)$/.test(name)) continue;
            const file = path.join(assets, name);
            const bytes = fs.readFileSync(file);
            fs.writeFileSync(`${file}.br`, brotliCompressSync(bytes, {
              params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
            }));
            fs.writeFileSync(`${file}.gz`, gzipSync(bytes));
          }
        },
      },
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    optimizeDeps: {
      include: ['react', 'react-dom', 'lucide-react', 'three', 'jspdf'],
    },
    server: {
      // Allow Cloudflare Quick Tunnel hostnames
  allowedHosts: [
    '.trycloudflare.com'
  ],

  // HMR is disabled in AI Studio via DISABLE_HMR env var.
  // Do not modify—file watching is disabled to prevent flickering during agent edits.
  hmr: process.env.DISABLE_HMR !== 'true',

  // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
  watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
