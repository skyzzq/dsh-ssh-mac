// Check npm's actual file selection, not just the build directory.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
// Use the npm CLI running this script, including on Windows (no .cmd shell).
const [pack] = JSON.parse(execFileSync(process.execPath, [
  process.env.npm_execpath, 'pack', '--dry-run', '--json', '--ignore-scripts',
], { encoding: 'utf8' }))

const files = new Map(pack.files.map(file => [file.path, file.size]))
const required = [
  'package.json', 'README.md', 'LICENSE', 'locale/en.json', 'locale/zh.json',
  'src/index.ts', 'src/client/index.ts', 'lib/index.js', 'lib/client.js', 'cordis.patch.yml',
]
for (const path of [...required, manifest.main, manifest.exports['.'].default,
  manifest.exports['./client'].default, manifest.dsh.bundle.patch]) {
  assert(files.get(path.replace(/^\.\//, '')) > 0, `Missing or empty in npm package: ${path}`)
}
for (const path of files.keys()) {
  assert(required.includes(path) || /^src\/.+\.(tsx?|css)$/.test(path) || /^lib\/(index|client)\.js\.map$/.test(path),
    `Unexpected file in npm package: ${path}`)
}
console.log(`Verified ${pack.filename}: ${files.size} files`)
