import { defineConfig } from 'vite'
import { viteStaticCopy } from 'vite-plugin-static-copy'

export default defineConfig({
  build: { target: 'es2022' },
  worker: { format: 'es' },
  server: { port: 5599, host: '127.0.0.1' },
  plugins: [
    viteStaticCopy({
      targets: [
        { src: 'node_modules/pdfjs-dist/cmaps/*', dest: 'pdfjs/cmaps' },
        { src: 'node_modules/pdfjs-dist/standard_fonts/*', dest: 'pdfjs/standard_fonts' },
        { src: 'node_modules/pdfjs-dist/wasm/*', dest: 'pdfjs/wasm' },
        { src: 'node_modules/pdfjs-dist/iccs/*', dest: 'pdfjs/iccs' },
      ],
    }),
  ],
})
