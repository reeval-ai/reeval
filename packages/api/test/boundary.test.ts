// @reeval/api stays runtime-agnostic and imports no node: builtins.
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

test('src/ imports no node: builtins', () => {
  for (const file of sourceFiles(src)) {
    const rel = relative(root, file)
    const js = stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'strip' })
    const nodeImports = [...js.matchAll(RUNTIME_SPECIFIER)]
      .map((m) => m[1] as string)
      .filter((s) => s.startsWith('node:'))
    assert.deepEqual(nodeImports, [], `${rel} must not import node: builtins`)
  }
})
