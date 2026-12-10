// @reeval/vm-api stays runtime-agnostic (no node: builtins), imports nothing of reeval's or
// outside src/, and never loads the optional provider SDKs at runtime: only src/boat.ts may
// reference @boatdev/sdk and only src/daytona.ts may reference @daytona/sdk, and both via
// type-only imports.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { parseSync } from 'oxc-parser'

const root = resolve(import.meta.dirname, '..')
const src = join(root, 'src')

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

type Load = { specifier: string | null; typeOnly: boolean }

function isTypeOnlyImport(node: Node): boolean {
  if (node.importKind === 'type') return true
  const specs = node.specifiers as Node[] | undefined
  if (!specs || specs.length === 0) return false
  return specs.every((s) => s.importKind === 'type')
}

function isTypeOnlyExport(node: Node): boolean {
  if (node.exportKind === 'type') return true
  const specs = node.specifiers as Node[] | undefined
  if (!specs || specs.length === 0) return false
  return specs.every((s) => s.exportKind === 'type')
}

/** What a module loads: each specifier (or null when computed at runtime) and whether it's type-only. */
function loads(file: string, text: string): Load[] {
  const { program, comments } = parse(file, text)
  const out: Load[] = []
  const visit = (node: Node) => {
    switch (node.type) {
      case 'ImportDeclaration':
        out.push({ specifier: literal(node.source) ?? null, typeOnly: isTypeOnlyImport(node) })
        break
      case 'ExportNamedDeclaration':
        if (node.source) {
          out.push({ specifier: literal(node.source) ?? null, typeOnly: isTypeOnlyExport(node) })
        }
        break
      case 'ExportAllDeclaration':
        out.push({
          specifier: literal(node.source) ?? null,
          typeOnly: node.exportKind === 'type',
        })
        break
      case 'ImportExpression':
        out.push({ specifier: literal(node.source) ?? null, typeOnly: false })
        break
      case 'TSImportType':
        out.push({ specifier: literal(node.source) ?? null, typeOnly: true })
        break
      case 'TSExternalModuleReference':
        out.push({ specifier: literal(node.expression) ?? null, typeOnly: false })
        break
      case 'CallExpression': {
        const callee = node.callee as Node
        if (callee.type === 'Identifier' && callee.name === 'require') {
          out.push({
            specifier: literal((node.arguments as unknown[])[0]) ?? null,
            typeOnly: false,
          })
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
    out.push({
      specifier: kind === 'path' && !target.startsWith('.') ? `./${target}` : target,
      typeOnly: true,
    })
  }
  return out
}

const packageOf = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')

const PROVIDER_SDK_OWNER: Record<string, string> = {
  '@boatdev/sdk': 'src/boat.ts',
  '@daytona/sdk': 'src/daytona.ts',
}

function refusal(file: string, load: Load): string | undefined {
  const { specifier, typeOnly } = load
  if (specifier === null) return "a specifier computed at run time can't be checked"
  if (specifier.startsWith('node:')) return `${specifier} is a node: builtin`
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    return relative(src, resolve(dirname(file), specifier)).startsWith('..')
      ? `${specifier} is outside src/`
      : undefined
  }
  const name = packageOf(specifier)
  const owner = PROVIDER_SDK_OWNER[name]
  if (!owner) return `${name} isn't an allowed dependency of @reeval/vm-api`
  const rel = relative(root, file).replaceAll('\\', '/')
  if (rel !== owner) return `${name} is only allowed in ${owner}`
  if (!typeOnly) return `${name} must be type-only (never loaded at runtime)`
  return undefined
}

test('src/ imports only src/ and type-only provider SDKs in their adapter modules', () => {
  const refused = sourceFiles(src).flatMap((file) =>
    loads(file, readFileSync(file, 'utf8')).flatMap((l) => {
      const problem = refusal(file, l)
      return problem ? [`${relative(root, file)}: ${problem}`] : []
    }),
  )
  assert.deepEqual(refused, [])
})

test('the boundary checks catch every forbidden form and allow comments and type-only SDK imports', () => {
  const coreFile = join(src, 'http.ts')
  const coreSample = [
    `/// <reference types="reeval" />`,
    `/// <reference path="../../reeval/src/types.d.ts" />`,
    `import { VmApiError } from './errors.ts'`,
    `import 'node:fs'`,
    `import{a}from'reeval/view'`,
    `import type { Sandbox } from '@boatdev/sdk'`,
    `import type { Daytona } from '@daytona/sdk/dist/types'`,
    `const p = import(\`node:path\`)`,
    `const d = import('ree' + 'val')`,
    `const r = require('node:http2')`,
    `import f = require('../../reeval/src/types.ts')`,
    `// import 'node:fs'`,
    `/* import { x } from 'reeval' */`,
    `const s = "import { no } from '@boatdev/sdk'"`,
  ].join('\n')
  assert.deepEqual(
    loads(coreFile, coreSample).map((l) => [l.specifier, refusal(coreFile, l)]),
    [
      ['./errors.ts', undefined],
      ['node:fs', 'node:fs is a node: builtin'],
      ['reeval/view', "reeval isn't an allowed dependency of @reeval/vm-api"],
      ['@boatdev/sdk', '@boatdev/sdk is only allowed in src/boat.ts'],
      ['@daytona/sdk/dist/types', '@daytona/sdk is only allowed in src/daytona.ts'],
      ['node:path', 'node:path is a node: builtin'],
      [null, "a specifier computed at run time can't be checked"],
      ['node:http2', 'node:http2 is a node: builtin'],
      ['../../reeval/src/types.ts', '../../reeval/src/types.ts is outside src/'],
      ['reeval', "reeval isn't an allowed dependency of @reeval/vm-api"],
      ['../../reeval/src/types.d.ts', '../../reeval/src/types.d.ts is outside src/'],
    ],
  )

  const boatFile = join(src, 'boat.ts')
  const boatSample = [
    `import type { BoatApi } from '@boatdev/sdk'`,
    `import { type Sandbox } from '@boatdev/sdk/models'`,
    `import { BoatApi as RuntimeBoat } from '@boatdev/sdk'`,
    `import { x } from '@boatdev/sdk/models'`,
    `import type { Daytona } from '@daytona/sdk'`,
    `type B = typeof import('@boatdev/sdk')`,
  ].join('\n')
  assert.deepEqual(
    loads(boatFile, boatSample).map((l) => [l.specifier, refusal(boatFile, l)]),
    [
      ['@boatdev/sdk', undefined],
      ['@boatdev/sdk/models', undefined],
      ['@boatdev/sdk', '@boatdev/sdk must be type-only (never loaded at runtime)'],
      ['@boatdev/sdk/models', '@boatdev/sdk must be type-only (never loaded at runtime)'],
      ['@daytona/sdk', '@daytona/sdk is only allowed in src/daytona.ts'],
      ['@boatdev/sdk', undefined],
    ],
  )
})
