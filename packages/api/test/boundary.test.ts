// @reeval/api stays runtime-agnostic (no node: builtins) and imports only src/ and its declared
// dependencies (nothing of reeval's or outside src/).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { parseSync } from 'oxc-parser'

const root = resolve(import.meta.dirname, '..')
const src = join(root, 'src')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>
}
const DEPENDENCIES = new Set(Object.keys(pkg.dependencies ?? {}))

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(dir, entry.name))
      : /\.[cm]?tsx?$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  )

type Node = { type: string; [key: string]: unknown }
const isNode = (v: unknown): v is Node =>
  typeof v === 'object' && v !== null && typeof (v as Node).type === 'string'

function parse(file: string, text: string) {
  const result = parseSync(file, text, { sourceType: 'module', lang: 'ts' })
  if (result.errors.length) {
    throw new Error(`${file}: ${result.errors.map((e) => e.message).join('; ')}`)
  }
  return result
}

function literal(node: unknown): string | undefined {
  if (!isNode(node)) return undefined
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && (node.expressions as unknown[]).length === 0) {
    const [quasi] = node.quasis as { value: { cooked: string | null } }[]
    return quasi?.value.cooked ?? undefined
  }
  return undefined
}

/** What a module loads: each specifier, or null when computed at runtime. */
function loads(file: string, text: string): (string | null)[] {
  const { program, comments } = parse(file, text)
  const out: (string | null)[] = []
  const visit = (node: Node) => {
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (node.source) out.push(literal(node.source) ?? null)
        break
      case 'ImportExpression':
      case 'TSImportType':
        out.push(literal(node.source) ?? null)
        break
      case 'TSExternalModuleReference':
        out.push(literal(node.expression) ?? null)
        break
      case 'CallExpression': {
        const callee = node.callee as Node
        if (callee.type === 'Identifier' && callee.name === 'require') {
          out.push(literal((node.arguments as unknown[])[0]) ?? null)
        }
        break
      }
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child)
    }
  }
  visit(program as unknown as Node)
  for (const c of comments) {
    const ref =
      c.type === 'Line' && /^\/\s*<reference\s+(types|path)\s*=\s*(["'])(.+?)\2/.exec(c.value)
    if (!ref) continue
    const [, kind, , target = ''] = ref
    out.push(kind === 'path' && !target.startsWith('.') ? `./${target}` : target)
  }
  return out
}

const packageOf = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')

function refusal(file: string, specifier: string | null): string | undefined {
  if (specifier === null) return "a specifier computed at run time can't be checked"
  if (specifier.startsWith('node:')) return `${specifier} is a node: builtin`
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    return relative(src, resolve(dirname(file), specifier)).startsWith('..')
      ? `${specifier} is outside src/`
      : undefined
  }
  const name = packageOf(specifier)
  if (!DEPENDENCIES.has(name)) return `${name} isn't one of @reeval/api's dependencies`
  return undefined
}

test('src/ imports only src/ and declared dependencies (no node: builtins or reeval)', () => {
  const refused = sourceFiles(src).flatMap((file) =>
    loads(file, readFileSync(file, 'utf8')).flatMap((s) => {
      const problem = refusal(file, s)
      return problem ? [`${relative(root, file)}: ${problem}`] : []
    }),
  )
  assert.deepEqual(refused, [])
})

test('the boundary checks catch every forbidden form and ignore comments and strings', () => {
  const file = join(src, 'http.ts')
  const sample = [
    `/// <reference types="reeval" />`,
    `/// <reference path="../../reeval/src/types.d.ts" />`,
    `import { z } from 'zod'`,
    `import { ApiError } from './errors.ts'`,
    `import 'node:fs'`,
    `import{a}from'reeval/view'`,
    `export{b}from'reeval'`,
    `const p = import(\`node:path\`)`,
    `const d = import('ree' + 'val')`,
    `const r = require('node:crypto')`,
    `type T = typeof import('node:buffer')`,
    `import f = require('../../reeval/src/types.ts')`,
    `// import 'node:fs'`,
    `/* import { x } from 'reeval' */`,
    `const s = "import { no } from 'node:fs'"`,
  ].join('\n')
  assert.deepEqual(
    loads(file, sample).map((s) => [s, refusal(file, s)]),
    [
      ['zod', undefined],
      ['./errors.ts', undefined],
      ['node:fs', 'node:fs is a node: builtin'],
      ['reeval/view', "reeval isn't one of @reeval/api's dependencies"],
      ['reeval', "reeval isn't one of @reeval/api's dependencies"],
      ['node:path', 'node:path is a node: builtin'],
      [null, "a specifier computed at run time can't be checked"],
      ['node:crypto', 'node:crypto is a node: builtin'],
      ['node:buffer', 'node:buffer is a node: builtin'],
      ['../../reeval/src/types.ts', '../../reeval/src/types.ts is outside src/'],
      ['reeval', "reeval isn't one of @reeval/api's dependencies"],
      ['../../reeval/src/types.d.ts', '../../reeval/src/types.d.ts is outside src/'],
    ],
  )
})
