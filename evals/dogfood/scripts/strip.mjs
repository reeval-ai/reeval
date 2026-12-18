// Runs in the sandbox, in the acme workspace, before the agent starts. Removes every trace of
// reeval: configs, evals, the docs-snippet tooling and skill, the dependency and the scripts that
// call any of them. Then points `reeval` at this checkout's tarball, so the agent's install gets
// the commit under test instead of the published package. Exits 1 when a file still names reeval
// or evals, so a newer acme ref that adds one fails setup instead of leaking a working example.
//
// Usage: node strip.mjs <path to reeval.tgz>
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'

const tarball = resolve(process.argv[2] ?? '')
if (!existsSync(tarball)) throw new Error(`no tarball at ${tarball}`)

const REMOVED = [
  'evals',
  '.claude',
  '.reeval',
  'docs-snippets',
  'scripts/docs-snippets.ts',
  'scripts/docs-regions.ts',
  'scripts/evals-artifacts.ts',
  'test/docs-regions.test.ts',
]
for (const path of REMOVED) {
  rmSync(path, { recursive: true, force: true })
  const parent = dirname(path)
  if (parent !== '.' && existsSync(parent) && readdirSync(parent).length === 0) rmdirSync(parent)
}
for (const config of execFileSync(
  'find',
  ['.', '-path', './node_modules', '-prune', '-o', '-name', 'reeval*.config.*', '-print'],
  { encoding: 'utf8' },
)
  .split('\n')
  .filter(Boolean))
  rmSync(config)

const removedScript = /\breeval\b|evals-artifacts|docs-regions|docs-snippets/
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
delete pkg.devDependencies?.reeval
const gone = new Set()
for (const [name, command] of Object.entries(pkg.scripts ?? {}))
  if (removedScript.test(command)) gone.add(name)
for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
  if (gone.has(name)) {
    delete pkg.scripts[name]
    continue
  }
  // A chain keeps the steps that don't run a removed script, as `test` runs `evals:plan` last.
  const steps = command.split(' && ').filter((step) => ![...gone].some((g) => step === `pnpm ${g}`))
  pkg.scripts[name] = steps.join(' && ')
}
writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`)

const tsconfig = JSON.parse(readFileSync('tsconfig.json', 'utf8'))
tsconfig.include = tsconfig.include.filter((entry) => existsSync(entry))
if (tsconfig.exclude) {
  tsconfig.exclude = tsconfig.exclude.filter((entry) => !entry.startsWith('evals/'))
  if (tsconfig.exclude.length === 0) delete tsconfig.exclude
}
writeFileSync('tsconfig.json', `${JSON.stringify(tsconfig, null, 2)}\n`)

if (existsSync('.gitignore')) {
  const kept = readFileSync('.gitignore', 'utf8')
    .split('\n')
    .filter((line) => !/reeval|^evals\/|docs-snippets/.test(line))
  writeFileSync('.gitignore', kept.join('\n'))
}

const biome = JSON.parse(readFileSync('biome.json', 'utf8'))
if (biome.files?.includes)
  biome.files.includes = biome.files.includes.filter(
    (glob) => !/reeval|evals|docs-snippets/.test(glob),
  )
if (biome.overrides)
  biome.overrides = biome.overrides.filter((o) => !o.includes?.some((glob) => /evals/.test(glob)))
writeFileSync('biome.json', `${JSON.stringify(biome, null, 2)}\n`)

// acme's README says what it's for, which tells the agent what an eval here should look like.
const readme = readFileSync('README.md', 'utf8')
writeFileSync('README.md', readme.replace(/\s+Documentation\s+snippets of an eval tool[^.]*\./, ''))

// The two files this script writes the override into are the only ones that may name reeval.
appendFileSync('pnpm-workspace.yaml', `overrides:\n  reeval: file:${tarball}\n`)
let leaks = ''
try {
  leaks = execFileSync(
    'grep',
    [
      '-rliE',
      'reeval|\\bevals?\\b|docs-snippets',
      '.',
      '--exclude-dir=node_modules',
      '--exclude-dir=reeval-docs',
      '--exclude=pnpm-lock.yaml',
      '--exclude=pnpm-workspace.yaml',
    ],
    { encoding: 'utf8' },
  )
} catch (error) {
  // grep exits 1 when nothing matches.
  if (error.status !== 1) throw error
}
if (leaks) {
  console.error(`still names reeval or evals:\n${leaks}`)
  process.exit(1)
}
