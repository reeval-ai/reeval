// `reeval sessions to-eval <session-id> --against <bundle-hash>`: scaffolds a controlled eval that
// runs one session's task on two context bundle versions, the older as the baseline. The context
// files that differ are copied from each version's commit with `git show`; nothing comes from the
// sessions database but paths, hashes and commits.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { UsageError } from '../errors.ts'
import {
  findSessionByIdOrPrefix,
  listSessionEvents,
  openSessionsDb,
  readSnapshotFiles,
} from './db.ts'
import { resolveRepoRoot, resolveWorktreeRoot, sessionsDbPath } from './paths.ts'
import { scanSessions } from './scan.ts'
import { escapeSingle, selectValidationCommands } from './to-eval.ts'
import type { NormalizedEvent } from './types.ts'
import { diffBundleFiles, type VersionFileChange } from './versions.ts'

/** One side of the comparison: a bundle version and the context files placed for it. */
export type EvalBundleSide = {
  hash: string
  gitSha: string | null
  firstSeen: string
  /** Context files that differ from the other side and exist on this one. */
  files: Array<{ path: string; source: string }>
  /** Paths `git show` couldn't read at this version's commit. */
  unreadable: string[]
}

export type VersionsEvalResult = {
  sessionId: string
  outPath: string
  dryRun: boolean
  baseline: EvalBundleSide
  variant: EvalBundleSide
  changedFiles: VersionFileChange[]
  source: string
}

const short = (hash: string) => hash.slice(0, 12)

/** The full bundle hash `ref` names among the repository's sessions, by prefix. */
function resolveBundleHash(db: DatabaseSync, repoRoot: string, ref: string): string {
  const clean = ref.trim().toLowerCase()
  if (!/^[0-9a-f]{4,}$/.test(clean)) {
    throw new UsageError(
      `--against takes a bundle hash of at least 4 hex characters (got "${ref}")`,
    )
  }
  const rows = db
    .prepare(
      `SELECT DISTINCT bundle_hash_start AS hash FROM sessions
       WHERE repo_root = ? AND bundle_hash_start LIKE ?`,
    )
    .all(repoRoot, `${clean}%`) as Array<{ hash: string }>
  if (rows.length === 1) return (rows[0] as { hash: string }).hash
  if (rows.length > 1) {
    throw new UsageError(
      `Bundle hash "${ref}" matches ${rows.length} versions: ${rows.map((r) => short(r.hash)).join(', ')}`,
    )
  }
  throw new UsageError(`No session in ${repoRoot} started on a bundle matching "${ref}"`)
}

function bundleInfo(db: DatabaseSync, repoRoot: string, hash: string) {
  const snap = db
    .prepare('SELECT git_sha FROM context_snapshots WHERE repo_root = ? AND hash = ?')
    .get(repoRoot, hash) as { git_sha?: string | null } | undefined
  const first = db
    .prepare(
      'SELECT MIN(started_at) AS first FROM sessions WHERE repo_root = ? AND bundle_hash_start = ?',
    )
    .get(repoRoot, hash) as { first?: string | null } | undefined
  return {
    stored: !!snap,
    gitSha: snap?.git_sha ?? null,
    firstSeen: first?.first ?? '',
    files: snap ? readSnapshotFiles(db, repoRoot, hash) : [],
  }
}

function gitShow(repoRoot: string, sha: string, path: string): Buffer | null {
  try {
    return execFileSync('git', ['show', `${sha}:${path}`], {
      cwd: repoRoot,
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
}

/** Renders the eval: two environments that place each version's differing context files. */
export function renderVersionsEvalSource(options: {
  sessionId: string
  events: readonly NormalizedEvent[]
  baseline: EvalBundleSide
  variant: EvalBundleSide
}): string {
  const { sessionId, events, baseline, variant } = options
  const touched = [
    ...new Set(events.filter((e) => e.type === 'file_edit' && e.path).map((e) => e.path as string)),
  ].sort((a, b) => a.localeCompare(b))
  const checks = selectValidationCommands(events)
  const graders = [
    ...touched.slice(0, 10).map((f) => `hasFile('${escapeSingle(f)}')`),
    ...checks.map((v) => `succeeded('${escapeSingle(v.label)}')`),
  ]
  const graderImports = [
    ...(touched.length ? ['hasFile'] : []),
    ...(checks.length ? ['succeeded'] : []),
  ]

  const env = (name: string, side: EvalBundleSide): string[] => {
    const id = `bundle-${side.hash.slice(0, 8)}`
    const head = `const ${name} = defineEnvironment('${id}'`
    const missing = side.unreadable.map(
      (p) =>
        `// TODO: ${p} couldn't be read at ${side.gitSha?.slice(0, 7) ?? 'an unknown commit'}.`,
    )
    if (!side.files.length) return [...missing, `${head}, {})`]
    return [
      ...missing,
      `${head}, ({ file }) => ({`,
      '  files: {',
      ...side.files.map((f) => `    '${escapeSingle(f.path)}': file('${escapeSingle(f.source)}'),`),
      '  },',
      '}))',
    ]
  }

  const lines = [
    `// Compares context bundle ${short(baseline.hash)} (baseline) with ${short(variant.hash)} (variant),`,
    `// scaffolded from reeval session ${sessionId}.`,
    `// Baseline commit: ${baseline.gitSha ?? 'unknown'}. Variant commit: ${variant.gitSha ?? 'unknown'}.`,
    '// Each environment places only the context files that differ between the versions. Add the',
    '// project files the task needs to both, so the context is the only difference.',
    `import { defineEnvironment, defineEval } from 'reeval'`,
    ...(graderImports.length
      ? [`import { ${graderImports.join(', ')} } from 'reeval/graders'`]
      : []),
    '',
    ...env('baseline', baseline),
    '',
    ...env('variant', variant),
    '',
    'export default defineEval({',
    `  name: 'bundles-${baseline.hash.slice(0, 8)}-${variant.hash.slice(0, 8)}',`,
    `  tags: ['from-session', 'bundle-versions'],`,
    '  trials: 4,',
    '  compare: { baseline, variants: [variant] },',
  ]
  if (graders.length) {
    lines.push('  graders: [', ...graders.map((g) => `    ${g},`), '  ],')
  }
  lines.push('  async task(c) {')
  if (touched.length) lines.push(`    // Touched files: ${touched.join(', ')}`)
  lines.push(
    "    await c.send('TODO: describe the developer task to reproduce from this session.')",
  )
  for (const v of checks) {
    lines.push(
      `    await c.exec('${escapeSingle(v.command)}', { label: '${escapeSingle(v.label)}' })`,
    )
  }
  lines.push('  },', '})', '')
  return lines.join('\n')
}

/**
 * Writes `evals/bundles-<a>-<b>.eval.ts` and each version's differing context files under
 * `evals/bundles/<hash>/`, so `reeval run` can show whether the newer version helped.
 */
export function generateVersionsEval(options: {
  cwd: string
  sessionRef: string
  against: string
  out?: string
  force?: boolean
  dryRun?: boolean
  dbPath?: string
}): VersionsEvalResult {
  const repoRoot = resolveRepoRoot(options.cwd)
  const worktreeRoot = resolveWorktreeRoot(options.cwd)
  const dbPath = options.dbPath ?? sessionsDbPath()
  scanSessions(repoRoot, { dbPath })
  if (!existsSync(dbPath)) {
    throw new UsageError(
      `No sessions database found at ${dbPath}. Record a Claude Code or Cursor session in this repository first.`,
    )
  }

  const db = openSessionsDb(dbPath)
  try {
    const found = findSessionByIdOrPrefix(db, repoRoot, options.sessionRef)
    if ('error' in found) throw new UsageError(found.error)
    const { session } = found
    if (!session.bundleHashStart) {
      throw new UsageError(
        `Session ${session.sessionId} has no context bundle recorded, so there's no version to compare.`,
      )
    }
    const other = resolveBundleHash(db, repoRoot, options.against)
    if (other === session.bundleHashStart) {
      throw new UsageError(
        `Session ${session.sessionId} already started on bundle ${short(other)}. Pick a session from the other version.`,
      )
    }
    const own = bundleInfo(db, repoRoot, session.bundleHashStart)
    const theirs = bundleInfo(db, repoRoot, other)
    for (const [hash, info] of [
      [session.bundleHashStart, own],
      [other, theirs],
    ] as const) {
      if (!info.stored || !info.gitSha) {
        throw new UsageError(
          `Bundle ${short(hash)} has no stored snapshot with a commit, so its files can't be read.`,
        )
      }
    }
    // The older version is the baseline, as in the versions view.
    const ownFirst = own.firstSeen.localeCompare(theirs.firstSeen) <= 0
    const [a, b] = ownFirst
      ? [
          { hash: session.bundleHashStart, ...own },
          { hash: other, ...theirs },
        ]
      : [
          { hash: other, ...theirs },
          { hash: session.bundleHashStart, ...own },
        ]
    const changedFiles = diffBundleFiles(a.files, b.files)

    const outPath = options.out
      ? resolve(options.cwd, options.out)
      : join(worktreeRoot, 'evals', `bundles-${a.hash.slice(0, 8)}-${b.hash.slice(0, 8)}.eval.ts`)
    const bundlesDir = join(dirname(outPath), 'bundles')
    if (!options.dryRun && existsSync(outPath) && !options.force) {
      throw new UsageError(`${outPath} already exists. Pass --force to overwrite or --out <file>.`)
    }

    const writes: Array<{ to: string; data: Buffer }> = []
    const side = (v: typeof a, present: (f: VersionFileChange) => boolean): EvalBundleSide => {
      const result: EvalBundleSide = {
        hash: v.hash,
        gitSha: v.gitSha,
        firstSeen: v.firstSeen,
        files: [],
        unreadable: [],
      }
      for (const f of changedFiles.filter(present)) {
        const data = gitShow(repoRoot, v.gitSha as string, f.path)
        if (!data) {
          result.unreadable.push(f.path)
          continue
        }
        const to = join(bundlesDir, short(v.hash), f.path)
        const rel = relative(dirname(outPath), to).split('\\').join('/')
        result.files.push({ path: f.path, source: rel.startsWith('.') ? rel : `./${rel}` })
        writes.push({ to, data })
      }
      return result
    }
    const baseline = side(a, (f) => f.change !== 'added')
    const variant = side(b, (f) => f.change !== 'removed')
    const source = renderVersionsEvalSource({
      sessionId: session.sessionId,
      events: listSessionEvents(db, session.sessionId),
      baseline,
      variant,
    })

    if (!options.dryRun) {
      for (const w of writes) {
        mkdirSync(dirname(w.to), { recursive: true })
        writeFileSync(w.to, w.data)
      }
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, source, 'utf8')
    }
    return {
      sessionId: session.sessionId,
      outPath,
      dryRun: !!options.dryRun,
      baseline,
      variant,
      changedFiles,
      source,
    }
  } finally {
    db.close()
  }
}
