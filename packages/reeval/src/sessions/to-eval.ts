// `reeval sessions to-eval <session-id>`: scaffolds a deterministic `reeval` eval case skeleton
// from a recorded session's metadata (commit, touched files, observed validation commands).
// Never includes prompt text or file contents.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { UsageError } from '../errors.ts'
import { findSessionByIdOrPrefix, listSessionEvents, openSessionsDb } from './db.ts'
import {
  isValidationCommand,
  resolveRepoRoot,
  resolveWorktreeRoot,
  sessionsDbPath,
} from './paths.ts'
import { scanSessions } from './scan.ts'
import { classifySessionSlice } from './spec.ts'
import type { LoadedSessionSpec } from './spec-load.ts'
import { repoPath, withoutStoredHeredocs } from './trajectory.ts'
import type { NormalizedEvent, SessionRecord } from './types.ts'

export type ToEvalResult = {
  sessionId: string
  outPath: string
  dryRun: boolean
  touchedFiles: string[]
  validationCommands: Array<{ label: string; command: string }>
  source: string
}

export function safeSlug(id: string): string {
  const clean = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (clean || 'session').slice(0, 32)
}

export function escapeSingle(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

const LABEL_MAX = 48

/**
 * `command` as a `c.exec` from the repository root can run it: without a leading `cd` to an
 * absolute path, a `timeout` wrapper, output redirects, or a trailing pipe into `head`/`tail` or
 * `echo` that hides its exit code. Null for what can't be replayed: heredocs, clipped commands,
 * `git stash`.
 */
export function replayableCommand(command: string): string | null {
  let cmd = command.trim()
  if (/<<|…$|\bgit\s+stash\b/.test(cmd)) return null
  const absCd = /^cd\s+(?:"[/~][^"]*"|'[/~][^']*'|[/~]\S*)\s*(?:&&|;)\s*/
  while (absCd.test(cmd)) cmd = cmd.replace(absCd, '')
  cmd = cmd
    .replace(/^g?timeout\s+(?:-\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+/, '')
    .replace(/\s*(?:\|\|\s*true|;\s*echo\b.*)$/, '')
    .replace(/\s*\|\s*(?:head|tail)\b[^|]*$/, '')
    .replace(/\s+\d?>&\d\b/g, '')
    .replace(/\s+(?:\d|&)?>>?\s*(?:"[^"]*"|'[^']*'|[^\s;&|]+)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cmd || null
}

/** Up to six distinct validation commands the session ran, each labeled by what it ran. */
export function selectValidationCommands(
  events: readonly NormalizedEvent[],
): Array<{ label: string; command: string }> {
  const picked: Array<{ label: string; command: string }> = []
  for (const e of events) {
    if (e.type !== 'shell_exec' || !e.command) continue
    const command = replayableCommand(withoutStoredHeredocs(e.command))
    if (!command || !isValidationCommand(command)) continue
    if (picked.some((p) => p.command === command)) continue
    const base = command.length > LABEL_MAX ? `${command.slice(0, LABEL_MAX - 1)}…` : command
    let label = base
    for (let n = 2; picked.some((p) => p.label === label); n++) label = `${base} (${n})`
    picked.push({ label, command })
    if (picked.length >= 6) break
  }
  return picked
}

/** The repository files the session edited, relative to its root, sorted. */
export function selectTouchedFiles(repoRoot: string, events: readonly NormalizedEvent[]): string[] {
  const paths = new Set<string>()
  for (const e of events) {
    if (e.type !== 'file_edit' || !e.path) continue
    const p = repoPath(repoRoot, e.path)
    if (p.inRepo) paths.add(p.path)
  }
  return [...paths].sort((a, b) => a.localeCompare(b))
}

/** Renders a deterministic, metadata-only `reeval` eval file skeleton for `session`. */
export function renderSessionEvalSource(
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  slice?: string,
): {
  source: string
  touchedFiles: string[]
  validationCommands: Array<{ label: string; command: string }>
} {
  const touchedFiles = selectTouchedFiles(session.repoRoot, events)
  const validationCommands = selectValidationCommands(events)

  const graderImports: string[] = []
  if (touchedFiles.length > 0) graderImports.push('hasFile')
  if (validationCommands.length > 0) graderImports.push('succeeded')

  const lines: string[] = [
    `// Scaffolded from reeval session ${session.sessionId}`,
    `// Harness: ${session.harness}${session.model ? ` (${session.model})` : ''}`,
    `// Repo commit: ${session.gitSha ?? 'unknown'}${session.gitBranch ? ` (${session.gitBranch})` : ''}`,
    ...(session.bundleHashStart ? [`// Bundle hash: ${session.bundleHashStart.slice(0, 12)}`] : []),
    ...(slice ? [`// Task slice: ${slice}`] : []),
    `import { defineEval } from 'reeval'`,
  ]
  if (graderImports.length > 0) {
    lines.push(`import { ${graderImports.join(', ')} } from 'reeval/graders'`)
  }

  lines.push('', 'export default defineEval({')
  if (slice) {
    lines.push(`  tags: ['from-session', '${escapeSingle(slice)}'],`)
  } else {
    lines.push(`  tags: ['from-session'],`)
  }

  const graderEntries: string[] = [
    ...touchedFiles.slice(0, 10).map((f) => `hasFile('${escapeSingle(f)}')`),
    ...validationCommands.map((v) => `succeeded('${escapeSingle(v.label)}')`),
  ]
  if (graderEntries.length > 0) {
    lines.push('  graders: [')
    for (const g of graderEntries) lines.push(`    ${g},`)
    lines.push('  ],')
  }

  lines.push('  async task(c) {')
  if (session.gitSha) {
    lines.push(`    // Base commit recorded at session start: ${session.gitSha}`)
  }
  if (touchedFiles.length > 0) {
    lines.push(`    // Touched files: ${touchedFiles.join(', ')}`)
  }
  lines.push(
    "    await c.send('TODO: describe the developer task to reproduce from this session.')",
  )
  for (const v of validationCommands) {
    lines.push(
      `    await c.exec('${escapeSingle(v.command)}', { label: '${escapeSingle(v.label)}' })`,
    )
  }
  lines.push('  },', '})', '')

  return {
    source: lines.join('\n'),
    touchedFiles,
    validationCommands,
  }
}

export function generateSessionEval(options: {
  cwd: string
  sessionRef: string
  out?: string
  force?: boolean
  dryRun?: boolean
  dbPath?: string
  /** The repository's session specs; the first with slices tags the eval with the session's. */
  specs?: readonly LoadedSessionSpec[]
  /** The specs' bundle globs, for the context snapshots that scan takes. */
  bundle?: readonly string[]
}): ToEvalResult {
  const repoRoot = resolveRepoRoot(options.cwd)
  const worktreeRoot = resolveWorktreeRoot(options.cwd)
  const dbPath = options.dbPath ?? sessionsDbPath()
  scanSessions(repoRoot, { dbPath, ...(options.bundle ? { bundle: options.bundle } : {}) })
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
    const events = listSessionEvents(db, session.sessionId)
    const sliced = options.specs?.find((s) => s.spec.slices.length > 0)?.spec
    const slice = sliced
      ? classifySessionSlice(selectTouchedFiles(session.repoRoot, events), sliced.slices)
      : undefined
    const rendered = renderSessionEvalSource(session, events, slice)

    const outPath = options.out
      ? resolve(options.cwd, options.out)
      : join(worktreeRoot, 'evals', `session-${safeSlug(session.sessionId)}.eval.ts`)

    if (!options.dryRun) {
      if (existsSync(outPath) && !options.force) {
        throw new UsageError(
          `${outPath} already exists. Pass --force to overwrite or --out <file>.`,
        )
      }
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, rendered.source, 'utf8')
    }

    return {
      sessionId: session.sessionId,
      outPath,
      dryRun: !!options.dryRun,
      touchedFiles: rendered.touchedFiles,
      validationCommands: rendered.validationCommands,
      source: rendered.source,
    }
  } finally {
    db.close()
  }
}
