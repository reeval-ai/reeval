// Finds and loads a repository's session specs: the default exports of `evals/**/*.session.ts`
// under its main checkout, so a linked worktree's sessions are checked against the same specs.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { UsageError } from '../errors.ts'
import { importFresh } from '../jiti.ts'
import { isSessionSpec, type SessionSpec, sessionSpecOf } from './define.ts'

/** Where `reeval sessions` looks for specs, under the repository's main checkout. */
export const SESSION_SPECS_DIR = 'evals'
export const SESSION_SPEC_FILE = /\.session\.(?:ts|mts|cts|js|mjs|cjs)$/

export type LoadedSessionSpec = {
  spec: SessionSpec
  /** Its file, relative to the repository root (absolute when outside it). */
  file: string
}

export type SessionSpecLoadError = { file: string; message: string }

export type RepoSessionSpecs = {
  specs: LoadedSessionSpec[]
  /** Every loaded spec's bundle globs, which the repository's context snapshots list. */
  bundle: string[]
  /** The spec files that failed to load, with why. */
  errors: SessionSpecLoadError[]
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage'])

/** The spec files under `<repoRoot>/evals`, sorted. */
export function findSessionSpecFiles(repoRoot: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth > 0 && !SKIP_DIRS.has(entry.name)) walk(full, depth - 1)
      } else if (entry.isFile() && SESSION_SPEC_FILE.test(entry.name)) out.push(full)
    }
  }
  walk(join(repoRoot, SESSION_SPECS_DIR), 8)
  return out.sort()
}

const shownFile = (repoRoot: string, file: string) => {
  const rel = relative(repoRoot, file)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : file
}

const loaded = new Map<string, { stamp: string; spec: SessionSpec }>()

const stampOf = (file: string): string => {
  const st = statSync(file)
  return `${st.size}:${st.mtimeMs}`
}

/** Imports the spec in `file`, again only when the file changed since it was last imported. */
export async function loadSessionSpecFile(file: string, repoRoot: string): Promise<SessionSpec> {
  const shown = shownFile(repoRoot, file)
  let stamp: string
  try {
    stamp = stampOf(file)
  } catch {
    throw new UsageError(`No session spec file at ${shown}`)
  }
  const cached = loaded.get(file)
  if (cached?.stamp === stamp) return cached.spec
  let module: Record<string, unknown>
  try {
    module = await importFresh(file)
  } catch (error) {
    throw new UsageError(
      `Failed to load session spec ${shown}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const value = module.default
  if (!isSessionSpec(value)) {
    throw new UsageError(
      `${shown} doesn't export a session spec: export default defineSessionSpec({ ... }), imported from 'reeval/sessions'`,
    )
  }
  let spec: SessionSpec
  try {
    spec = sessionSpecOf(value)
  } catch (error) {
    throw new UsageError(`${shown}: ${(error as Error).message}`)
  }
  loaded.set(file, { stamp, spec })
  return spec
}

/** Every spec the repository at `repoRoot` (its main checkout) has, and the files that failed. */
export async function loadSessionSpecs(repoRoot: string): Promise<RepoSessionSpecs> {
  const specs: LoadedSessionSpec[] = []
  const errors: SessionSpecLoadError[] = []
  for (const file of findSessionSpecFiles(repoRoot)) {
    const shown = shownFile(repoRoot, file)
    try {
      specs.push({ spec: await loadSessionSpecFile(file, repoRoot), file: shown })
    } catch (error) {
      errors.push({ file: shown, message: (error as Error).message })
    }
  }
  const byName = new Map<string, string[]>()
  for (const s of specs) byName.set(s.spec.name, [...(byName.get(s.spec.name) ?? []), s.file])
  for (const [name, files] of byName) {
    if (files.length < 2) continue
    errors.push({
      file: files[1] as string,
      message: `Two session specs are named "${name}": ${files.join(' and ')}`,
    })
  }
  return { specs, bundle: [...new Set(specs.flatMap((s) => s.spec.bundle))], errors }
}

/**
 * The specs to evaluate: every one the repository has, or the one `specRef` names, by name or by
 * path (from `cwd`, then the repository root). Throws when a spec failed to load, or `specRef`
 * names none.
 */
export async function selectSessionSpecs(
  repo: RepoSessionSpecs,
  repoRoot: string,
  specRef: string | undefined,
  cwd: string = repoRoot,
): Promise<LoadedSessionSpec[]> {
  if (specRef) {
    for (const base of [cwd, repoRoot]) {
      const path = isAbsolute(specRef) ? specRef : resolve(base, specRef)
      if (existsSync(path) && statSync(path).isFile()) {
        return [
          { spec: await loadSessionSpecFile(path, repoRoot), file: shownFile(repoRoot, path) },
        ]
      }
    }
  }
  const [error] = repo.errors
  if (error) throw new UsageError(error.message)
  if (!specRef) return repo.specs
  const found = repo.specs.find((s) => s.spec.name === specRef)
  if (found) return [found]
  const names = repo.specs.map((s) => s.spec.name)
  throw new UsageError(
    names.length
      ? `No session spec named "${specRef}" (the repository has ${names.join(', ')})`
      : `No session spec file at "${specRef}", and the repository has no ${SESSION_SPECS_DIR}/**/*.session.ts`,
  )
}

/** One line per spec file that failed to load, for a command that reads specs only for their bundles. */
export const specLoadWarnings = (repo: RepoSessionSpecs): string[] =>
  repo.errors.map((e) => `warning: ${e.message}`)
