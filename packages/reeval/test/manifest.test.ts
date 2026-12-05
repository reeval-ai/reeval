import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { HARNESS_PACKAGES } from '@reeval/sandbox-docker'
import { OWN_EXPORTS } from '../src/jiti.ts'
import { baseEnv, pkgRoot, spawnTool, tempDir } from './helpers.ts'

const repoRoot = join(pkgRoot, '../..')
const workspacePackages = new Set(
  ['packages', 'examples'].flatMap((group) =>
    readdirSync(join(repoRoot, group), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(
        (entry) =>
          JSON.parse(readFileSync(join(repoRoot, group, entry.name, 'package.json'), 'utf8')).name,
      ),
  ),
)

const DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'bundleDependencies',
  'bundledDependencies',
] as const

test('the packed manifest names nothing that only exists in this workspace', () => {
  const dir = tempDir('manifest')
  const packed = spawnTool('pnpm', ['pack', '--pack-destination', dir], {
    cwd: pkgRoot,
    env: baseEnv,
    encoding: 'utf8',
  })
  assert.equal(packed.status, 0, packed.stdout + packed.stderr)
  const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz')) as string
  const read = spawnSync('tar', ['-xzOf', tarball, 'package/package.json'], {
    cwd: dir,
    encoding: 'utf8',
  })
  assert.equal(read.status, 0, read.stderr)
  const manifest = JSON.parse(read.stdout)

  assert.equal(manifest.name, 'reeval')
  assert.equal(manifest.devDependencies, undefined)
  assert.equal(manifest.scripts, undefined)
  assert.equal(manifest.packageManager, undefined)
  assert.equal(manifest.pnpm, undefined)
  for (const field of DEP_FIELDS) {
    const deps = manifest[field] ?? {}
    const names = Array.isArray(deps) ? deps : Object.keys(deps)
    for (const name of names) {
      assert.ok(!workspacePackages.has(name), `${field} names workspace package ${name}`)
      assert.ok(!name.startsWith('@reeval/'), `${field} names ${name}`)
    }
    if (!Array.isArray(deps)) {
      for (const [name, spec] of Object.entries(deps)) {
        assert.doesNotMatch(String(spec), /^(workspace|catalog|link|file):/, `${field}.${name}`)
      }
    }
  }

  // @vitest/utils is internal to Vitest and not semver-safe, so it's pinned exactly. Neither
  // Vitest nor Vite ships.
  const { dependencies } = manifest
  assert.match(dependencies['@vitest/utils'], /^\d+\.\d+\.\d+$/)
  assert.equal(dependencies['@vitest/expect'], undefined)
  assert.equal(dependencies.vitest, undefined)
  assert.equal(dependencies.vite, undefined)
})

test('a compiled or preview reeval gives eval files every module subpath of its own exports', () => {
  const { exports } = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  const subpaths = Object.keys(exports)
    .filter((key) => key !== './package.json')
    .map((key) => key.slice(1))
  assert.deepEqual(Object.keys(OWN_EXPORTS).sort(), subpaths.sort())
})

test('consumer skills/ and maintainer .agents/skills/ stay strictly separate', () => {
  const consumerDir = join(repoRoot, 'skills')
  const maintainerDir = join(repoRoot, '.agents/skills')
  const listDirs = (dir: string) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  const consumerNames = listDirs(consumerDir)
  const maintainerNames = listDirs(maintainerDir)
  assert.ok(consumerNames.length > 0, 'consumer skills/ must not be empty')
  assert.ok(maintainerNames.length > 0, 'maintainer .agents/skills/ must not be empty')
  const overlap = consumerNames.filter((n) => maintainerNames.includes(n))
  assert.deepEqual(overlap, [], 'consumer and maintainer skill names must not overlap')

  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name)
      assert.ok(!lstatSync(full).isSymbolicLink(), `${full} must not be a symlink`)
      return entry.isDirectory() ? walk(full) : [full]
    })
  const consumerFiles = walk(consumerDir)
  walk(maintainerDir)
  // Consumer docs legitimately name OpenCode's bare `.agents/skills` and Codex's `~/.agents/skills`,
  // so forbid any path into `.agents/skills/<name>` rather than the bare directory name.
  const maintainerRef = /(?<!~\/)\.agents\/skills\//
  for (const file of consumerFiles) {
    assert.doesNotMatch(
      readFileSync(file, 'utf8'),
      maintainerRef,
      `consumer skill ${file} must not reference maintainer skills`,
    )
  }
})

test('every example depends on reeval via workspace:*', () => {
  const examplesDir = join(repoRoot, 'examples')
  const examples = readdirSync(examplesDir, { withFileTypes: true }).filter(
    (e) => e.isDirectory() && e.name.startsWith('with-'),
  )
  assert.ok(examples.length > 0)
  for (const entry of examples) {
    const pkg = JSON.parse(readFileSync(join(examplesDir, entry.name, 'package.json'), 'utf8'))
    const spec = pkg.dependencies?.reeval ?? pkg.devDependencies?.reeval
    assert.equal(
      spec,
      'workspace:*',
      `examples/${entry.name} must depend on "reeval": "workspace:*"`,
    )
  }
})

test('workspace harness adapter versions match HARNESS_PACKAGES and reeval devDependencies', () => {
  const reevalPkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  for (const [harness, entry] of Object.entries(HARNESS_PACKAGES)) {
    const devSpec = reevalPkg.devDependencies?.[entry.name]
    if (entry.name.startsWith('@reeval/harness-')) {
      const folder = entry.name.slice('@reeval/'.length)
      const pkg = JSON.parse(
        readFileSync(join(repoRoot, 'packages', folder, 'package.json'), 'utf8'),
      )
      assert.equal(
        pkg.version,
        entry.version,
        `${entry.name} package.json version must match HARNESS_PACKAGES.${harness}`,
      )
      assert.equal(
        devSpec,
        `workspace:${entry.version}`,
        `packages/reeval devDependencies[${entry.name}] must match HARNESS_PACKAGES.${harness}`,
      )
    } else {
      assert.equal(
        devSpec,
        entry.version,
        `packages/reeval devDependencies[${entry.name}] must match HARNESS_PACKAGES.${harness}`,
      )
    }
  }
})
