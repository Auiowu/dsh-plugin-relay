import { build } from 'esbuild'
import { builtinModules } from 'node:module'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const builtins = new Set([...builtinModules, ...builtinModules.map((m) => 'node:' + m)])

await build({
  entryPoints: [path.join(root, 'src/index.ts')],
  outfile: path.join(root, 'dist/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  sourcemap: false,
  minify: false,
  legalComments: 'eof',
  logLevel: 'info',
  // Bundled CJS dependencies (ws, selfsigned, @peculiar/x509, pkijs, ...) call require() for Node builtins and
  // optional native packages. In a real ESM context (DSH Host import) there is no global require, so esbuild's
  // __require helper would throw `Dynamic require of "crypto" is not supported`. A top-level createRequire shim
  // makes the helper resolve the current module's require (Node builtins stay external/native).
  banner: {
    js: "import { createRequire as __dshRelayCreateRequire } from 'node:module';\nconst require = __dshRelayCreateRequire(import.meta.url);",
  },
  define: { __DSH_RELAY_VERSION__: JSON.stringify(pkg.version) },
  external: ['@deepseek-ai/*'],
  plugins: [{
    name: 'node-builtins-external',
    setup(b) {
      b.onResolve({ filter: /^(node:)?[a-z_][a-z0-9_/.-]*$/i }, (args) => {
        if (args.path.startsWith('@') || args.path.startsWith('.') || args.path.startsWith('/')) return undefined
        const bare = args.path.replace(/^node:/, '')
        if (builtins.has(args.path) || builtins.has(bare) || builtins.has('node:' + bare)) return { path: args.path, external: true }
        return undefined
      })
    }
  }]
})

console.log(`built dist/index.js (v${pkg.version})`)
