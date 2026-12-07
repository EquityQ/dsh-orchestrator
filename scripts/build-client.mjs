import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(__dirname, '..')
const entryFile = resolve(rootDir, 'src/client/index.tsx')
const outFile = resolve(rootDir, 'client/client.js')

const result = await build({
  entryPoints: [entryFile],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  minify: false,
  sourcemap: false,
  write: false,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'info',
})

if (!result.outputFiles || result.outputFiles.length === 0) {
  throw new Error('esbuild produced no client output')
}

const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'))
const bundledCode = result.outputFiles[0].text
const wrapped = [
  '/* Built by scripts/build-client.mjs for DeepSeek Harness __ModuleLoader__ */',
  'window.__ModuleLoader__.load({',
  `  id: ${JSON.stringify(pkg.name)},`,
  '  factory: (require) => {',
  '    var module = { exports: {} };',
  '    var exports = module.exports;',
  bundledCode,
  '    return module.exports;',
  '  }',
  '});',
  '',
].join('\n')

mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, wrapped, 'utf8')
console.log(`[build-client] wrote ${outFile} (${Buffer.byteLength(wrapped, 'utf8')} bytes)`)
