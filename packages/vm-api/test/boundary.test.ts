// @reeval/vm-api stays runtime-agnostic (no node: builtins) and never loads the optional provider
// SDKs at runtime: only ./boat and ./daytona may reference their SDK, and only via `import type`.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')
const src = join(root, 'src')

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  )

const RUNTIME_SPECIFIER = /(?:^|[^\w$])(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/gm

function runtimeSpecifiers(file: string): string[] {
  const js = stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'strip' })
  return [...js.matchAll(RUNTIME_SPECIFIER)].map((m) => m[1] as string)
}

test('src/ imports no node: builtins and never loads optional provider SDKs at runtime', () => {
  for (const file of sourceFiles(src)) {
    const rel = relative(root, file)
    const specifiers = runtimeSpecifiers(file)
    assert.deepEqual(
      specifiers.filter((s) => s.startsWith('node:')),
      [],
      `${rel} must not import node: builtins`,
    )
    assert.deepEqual(
      specifiers.filter((s) => s === '@boatdev/sdk' || s === '@daytona/sdk'),
      [],
      `${rel} must not load optional provider SDKs at runtime`,
    )
  }
})

test('core modules do not reference provider SDKs even in type imports', () => {
  for (const file of sourceFiles(src)) {
    const rel = relative(root, file).replaceAll('\\', '/')
    if (rel === 'src/boat.ts' || rel === 'src/daytona.ts') continue
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(
      raw,
      /['"](@boatdev\/sdk|@daytona\/sdk)['"]/,
      `${rel} must stay free of provider SDK imports`,
    )
  }
})
