// Documentation verifier for reeval (`pnpm docs:check`).
//
// Runs seven checks over docs/, skills/ and docs.json:
//   1. Vale style and Glossary terminology lint (`node .vale/lint.mjs`)
//   2. TypeScript compilation of fenced `ts`/`tsx` snippets against built workspace `reeval` types
//   3. Sidebar completeness and redirect target integrity in `docs.json`
//   4. Internal links and `#anchor` verification (`scripts/docs-anchors.mjs`)
//   5. Retired Anthropic model IDs (`scripts/retired-models.mjs`) and public-boundary checks
//   6. List length, density and nesting limits (`scripts/docs-lists.mjs`)
//   7. Drift against the source: CLI spec, config contract, stats, output goldens and harness rows
//      (`scripts/docs-drift.mjs`, with its allowlists and source map in `scripts/docs-drift-map.mjs`)
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { anchorProblems } from './docs-anchors.mjs'
import { driftProblems } from './docs-drift.mjs'
import { listProblems } from './docs-lists.mjs'
import { retiredModelProblems } from './retired-models.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const docsDir = join(root, 'docs')
const docsJsonPath = join(root, 'docs.json')

function listMdx(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listMdx(join(dir, entry.name))
      : entry.name.endsWith('.mdx')
        ? [join(dir, entry.name)]
        : [],
  )
}

function collectSidebarHrefs(items) {
  const hrefs = []
  for (const item of items ?? []) {
    if (typeof item.href === 'string') hrefs.push(item.href)
    if (Array.isArray(item.pages)) hrefs.push(...collectSidebarHrefs(item.pages))
  }
  return hrefs
}

function hrefToMdx(href) {
  const clean = href.replace(/^\//, '').replace(/\/$/, '')
  if (!clean) return join(docsDir, 'index.mdx')
  const direct = join(docsDir, `${clean}.mdx`)
  if (existsSync(direct)) return direct
  return join(docsDir, clean, 'index.mdx')
}

function mdxToHref(file) {
  const rel = relative(docsDir, file).replaceAll('\\', '/')
  if (rel === 'index.mdx') return '/'
  if (rel.endsWith('/index.mdx')) return `/${rel.slice(0, -'/index.mdx'.length)}`
  return `/${rel.slice(0, -'.mdx'.length)}`
}

function sidebarProblems(docsJson, mdxFiles) {
  const problems = []
  const hrefs = collectSidebarHrefs(docsJson.sidebar)
  const seen = new Set()
  for (const href of hrefs) {
    if (seen.has(href)) problems.push(`docs.json sidebar lists ${href} more than once`)
    seen.add(href)
    const file = hrefToMdx(href)
    if (!existsSync(file)) {
      problems.push(`docs.json sidebar links ${href}, but ${relative(root, file)} does not exist`)
    }
  }
  for (const file of mdxFiles) {
    const href = mdxToHref(file)
    if (!seen.has(href)) {
      problems.push(`${relative(root, file)} (${href}) is missing from docs.json sidebar`)
    }
  }
  for (const [from, to] of Object.entries(docsJson.redirects ?? {})) {
    const targetFile = hrefToMdx(to)
    if (!existsSync(targetFile)) {
      problems.push(
        `docs.json redirect ${from} -> ${to} points to missing ${relative(root, targetFile)}`,
      )
    }
  }
  return problems
}

// The marker line above a fence that skips it: an MDX comment reading no-typecheck, since an
// HTML comment doesn't parse in MDX.
const NO_TYPECHECK = /^\{\/\*\s*no-typecheck\s*\*\/\}$/

function skipsTypecheck(lines, fenceIndex) {
  for (let i = fenceIndex - 1; i >= 0; i--) {
    const trimmed = lines[i].trim()
    if (trimmed) return NO_TYPECHECK.test(trimmed)
  }
  return false
}

function parseAnchorPath(lines, fenceIndex) {
  for (let i = fenceIndex - 1; i >= Math.max(0, fenceIndex - 4); i--) {
    const trimmed = lines[i].trim()
    if (!trimmed || NO_TYPECHECK.test(trimmed)) continue
    const match = /^`([A-Za-z0-9._/-]+\.(?:ts|tsx|mts|cts))`$/.exec(trimmed)
    return match ? match[1] : undefined
  }
  return undefined
}

function extractTsSnippets(mdxFiles) {
  const snippets = []
  const fenceStart = /^\s*(`{3,})(ts|tsx|typescript)\b(.*)$/
  for (const file of mdxFiles) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    let active = null
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!active) {
        const match = fenceStart.exec(line)
        if (!match) continue
        active = {
          marker: match[1],
          lang: match[2],
          skip: skipsTypecheck(lines, i),
          anchorPath: parseAnchorPath(lines, i),
          startLine: i + 2,
          lines: [],
        }
        continue
      }
      if (new RegExp(`^\\s*${active.marker}\\s*$`).test(line)) {
        if (!active.skip) {
          snippets.push({
            file: relative(root, file),
            line: active.startLine,
            ext: active.lang === 'tsx' ? 'tsx' : 'ts',
            anchorPath: active.anchorPath,
            code: active.lines.join('\n'),
          })
        }
        active = null
      } else {
        active.lines.push(line)
      }
    }
  }
  return snippets
}

function toRelativeTsPath(fromDir, targetPath) {
  const rel = relative(fromDir, targetPath).replaceAll('\\', '/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

function typecheckSnippets(mdxFiles) {
  const snippets = extractTsSnippets(mdxFiles)
  if (snippets.length === 0) return []
  const tmpDir = mkdtempSync(join(os.tmpdir(), 'reeval-docs-tsc-'))
  try {
    const files = []
    const metaByFile = new Map()
    const pageDirs = new Map()
    const usedPaths = new Set()

    for (const [index, snippet] of snippets.entries()) {
      let pageDir = pageDirs.get(snippet.file)
      if (!pageDir) {
        pageDir = join(tmpDir, `page-${pageDirs.size}`)
        pageDirs.set(snippet.file, pageDir)
      }
      let relTarget = snippet.anchorPath ?? `snippet-${index}.${snippet.ext}`
      if (usedPaths.has(join(pageDir, relTarget))) {
        const dot = relTarget.lastIndexOf('.')
        relTarget =
          dot === -1
            ? `${relTarget}-${index}.${snippet.ext}`
            : `${relTarget.slice(0, dot)}-${index}${relTarget.slice(dot)}`
      }
      const fullPath = join(pageDir, relTarget)
      usedPaths.add(fullPath)
      mkdirSync(dirname(fullPath), { recursive: true })
      const hasModuleSyntax = /^\s*(import|export)\b/m.test(snippet.code)
      const body = hasModuleSyntax ? snippet.code : `${snippet.code}\nexport {}\n`
      writeFileSync(fullPath, body)
      files.push(fullPath)
      metaByFile.set(fullPath, snippet)
    }

    const tsconfigPath = join(tmpDir, 'tsconfig.json')
    writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'es2023',
            module: 'nodenext',
            moduleResolution: 'nodenext',
            allowImportingTsExtensions: true,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ['node'],
            typeRoots: [toRelativeTsPath(tmpDir, join(root, 'node_modules/@types'))],
            paths: {
              reeval: [toRelativeTsPath(tmpDir, join(root, 'packages/reeval/dist/index.d.ts'))],
              'reeval/*': [toRelativeTsPath(tmpDir, join(root, 'packages/reeval/dist/*.d.ts'))],
            },
          },
          files: files.map((f) => toRelativeTsPath(tmpDir, f)),
        },
        null,
        2,
      ),
    )

    const tscBin = join(root, 'node_modules/.bin/tsc')
    const result = spawnSync(tscBin, ['-p', tsconfigPath, '--pretty', 'false'], {
      cwd: tmpDir,
      encoding: 'utf8',
    })
    if (result.status === 0) return []
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()
    const mapped = output
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const match = /^(.+?)\((\d+),(\d+)\): (.+)$/.exec(line)
        if (!match) return line
        const meta = metaByFile.get(resolve(tmpDir, match[1]))
        if (!meta) return line
        const realLine = meta.line + Number(match[2]) - 1
        return `${meta.file}:${realLine}:${match[3]}: ${match[4]}`
      })
    return [`TypeScript snippet typecheck failed:\n  ${mapped.join('\n  ')}`]
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

function boundaryProblems(mdxFiles) {
  const problems = []
  const checks = [
    { label: 'internal package subpath', pattern: /\breeval\/internal\// },
    { label: 'legacy npx re shorthand', pattern: /\bnpx re\b(?!eval)/ },
    { label: 'removed c.expect API', pattern: /\bc\.expect\b/ },
    { label: 'removed extendEnvironment API', pattern: /\bextendEnvironment\b/ },
    { label: 'unshipped cloud() helper', pattern: /\bcloud\(/ },
  ]
  for (const file of mdxFiles) {
    const rel = relative(root, file)
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    let fence = null
    for (let i = 0; i < lines.length; i++) {
      const marker = /^\s*(`{3,}|~{3,})/.exec(lines[i])?.[1]
      if (marker) fence = fence === null ? marker[0] : marker[0] === fence ? null : fence
      if (fence === null && !marker && /^# /.test(lines[i])) {
        problems.push(
          `${rel}:${i + 1} repeats the page title as a body heading; docs.page renders the frontmatter title`,
        )
      }
      for (const rule of checks) {
        if (rule.pattern.test(lines[i])) {
          problems.push(`${rel}:${i + 1} contains disallowed ${rule.label}`)
        }
      }
    }
  }
  return problems
}

function runVale() {
  const lintScript = join(root, '.vale/lint.mjs')
  const result = spawnSync(process.execPath, [lintScript, 'docs'], {
    cwd: root,
    encoding: 'utf8',
  })
  if (result.status === 0) return []
  const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
  return [`Vale lint failed (exit ${result.status ?? 'error'}):\n${detail}`]
}

const docsJson = JSON.parse(readFileSync(docsJsonPath, 'utf8'))
const mdxFiles = listMdx(docsDir)

const problems = [
  ...sidebarProblems(docsJson, mdxFiles),
  ...anchorProblems({ root, docsDir }),
  ...boundaryProblems(mdxFiles),
  ...listProblems(root, mdxFiles),
  ...retiredModelProblems(root),
  ...(await driftProblems(root, mdxFiles)),
  ...typecheckSnippets(mdxFiles),
  ...runVale(),
]

if (problems.length > 0) {
  for (const problem of problems) console.error(problem)
  process.exit(1)
}

console.log(
  `docs:check passed (${mdxFiles.length} page(s): sidebar, anchors, boundary, lists, models, drift, TypeScript snippets, Vale).`,
)
