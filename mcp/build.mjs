import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(__dirname, '..')
const entryFile = resolve(rootDir, 'mcp/stdio.ts')
const outFile = resolve(rootDir, 'dist/mcp-stdio.mjs')

mkdirSync(dirname(outFile), { recursive: true })

await build({
  entryPoints: [entryFile],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  minify: false,
  alias: {
    '#shared': resolve(rootDir, 'shared'),
  },
  banner: {
    js: '#!/usr/bin/env node',
  },
  logLevel: 'info',
})

chmodSync(outFile, 0o755)
console.log(`[build:mcp] Built ${outFile}`)
