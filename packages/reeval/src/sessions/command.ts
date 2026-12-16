// CLI command handler for `reeval sessions` and its subcommands (`optimize`, `evidence`,
// `export`, `uninstall`, `cursor-usage`, `to-eval`).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { Flags } from '../cli-spec.ts'
import { UsageError } from '../errors.ts'
import { fromCwd } from '../ids.ts'
import { colors } from '../ui/colors.ts'
import {
  type CursorUsageDownloadDeps,
  type CursorUsageSyncError,
  cursorUsageStatusLine,
  defaultCursorUsageDownloadDeps,
  defaultCursorUsageFrom,
  downloadCursorUsage,
  fileSavedAt,
  formatCursorUsageLines,
  importCoverage,
  parseCursorUsageBoundary,
  parseCursorUsageCsv,
  readCursorUsageSyncState,
  removeCursorUsage,
  storeCursorUsage,
  storedCursorUsageRows,
  summarizeCursorUsage,
  writeCursorUsageSyncState,
} from './cursor-usage.ts'
import { listRepoRoots, listSessions, openSessionsDb } from './db.ts'
import { DISMISS_REASONS, type DismissReason, dismissFinding } from './dismissals.ts'
import { evidenceDbPath, readEvidenceMode, transcriptRetentionWarning } from './evidence.ts'
import { formatEvidence, readEvidence } from './evidence-view.ts'
import { buildSessionsExport, exportHashKey, readExportHashPaths } from './export.ts'
import { formatOptimizeReport } from './finding-view.ts'
import { readPackageScripts } from './optimize.ts'
import { resolveCheckout, resolveRepoRoot, sessionsDbPath } from './paths.ts'
import {
  comparePeriods,
  formatComparison,
  formatComparisonMarkdown,
  parseSessionPeriod,
  periodLabel,
  previousWindow,
  type SessionsScope,
  scopeWindow,
  windowReportOptions,
} from './period.ts'
import { refreshSessionPrices } from './pricing.ts'
import { buildSessionsReport, formatSessionsMarkdown, formatSessionsReport } from './report.ts'
import {
  applyRetention,
  type RetentionInfo,
  readRetentionDays,
  retentionInfo,
} from './retention.ts'
import { scanSessions } from './scan.ts'
import { claudeProjectsDirs } from './scan-claude.ts'
import { loadSessionData } from './session-data.ts'
import { loadSessionSpecs, selectSessionSpecs, specLoadWarnings } from './spec-load.ts'
import { generateSessionEval } from './to-eval.ts'
import { isSessionHarness, SESSION_HARNESSES, type SessionHarness } from './types.ts'
import { formatUninstallOutput, uninstallSessionHooks } from './uninstall.ts'
import { buildVersionsReport, formatVersionsMarkdown, formatVersionsReport } from './versions.ts'
import { generateVersionsEval } from './versions-eval.ts'

/** Parses `--since`: `7d`, `12h`, `2w` or `90m`, in milliseconds. */
function sinceMs(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(m|h|d|w)$/.exec(value.trim())
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }
  const ms = match ? Number(match[1]) * unit[match[2] as keyof typeof unit] : 0
  if (!(ms > 0 && Number.isFinite(ms))) {
    throw new UsageError(`--since takes a duration such as 7d, 12h or 2w (got "${value}")`)
  }
  return ms
}

export type SessionsIo = {
  out: (text: string) => void
  /** Warnings, kept off `out` so printed reports and eval sources stay clean. */
  err?: (text: string) => void
  cwd: string
  stdin?: NodeJS.ReadStream
  stdout?: NodeJS.WriteStream
  /** Injectable TUI launcher for tests; defaults to the live Ink TUI. */
  launchTui?: (options: {
    cwd: string
    scope: SessionsScope
    compare?: boolean
    versions?: boolean
    harness?: SessionHarness
    specRef?: string
    /** Open on the dashboard's Optimize list. */
    optimize?: boolean
    retention?: RetentionInfo
    dbPath?: string
    stdout?: NodeJS.WriteStream
    stdin?: NodeJS.ReadStream
  }) => Promise<number>
  /** Injectable cursor.com download for tests; defaults to the Cursor app's session and `fetch`. */
  cursorUsageDeps?: CursorUsageDownloadDeps
  /** The sessions database; defaults to {@link sessionsDbPath}. */
  dbPath?: string
}

const isTTYOf = (io: SessionsIo) => Boolean(io.stdout?.isTTY && io.stdin?.isTTY)

/** Whether `reeval sessions` should launch the interactive live TUI. */
export function shouldUseSessionsTui(
  flags: Pick<Flags, 'plain' | 'no-interactive' | 'markdown' | 'json'>,
  isTTY: boolean,
): boolean {
  return isTTY && !flags.plain && !flags['no-interactive'] && !flags.markdown && !flags.json
}

export async function sessionsCommand(
  flags: Flags,
  args: string[],
  io: SessionsIo,
): Promise<number> {
  const [sub, ...rest] = args
  if (!sub) return runSessionsView(flags, io)
  if (sub === 'optimize') return runSessionsView(flags, io, { optimize: true })
  if (sub === 'export') return runExport(flags, io)
  if (sub === 'evidence') return runEvidence(flags, rest, io)
  if (sub === 'dismiss') return runDismiss(flags, rest, io)
  if (sub === 'uninstall') return runUninstall(flags, io)
  if (sub === 'cursor-usage') return runCursorUsage(flags, rest, io)
  if (sub === 'to-eval') return runToEval(flags, rest, io)
  // Hooks an older reeval installed still call this; sessions are read from disk instead.
  if (sub === '_hook') return 0
  throw new UsageError(
    `Unknown command "sessions ${sub}". Use reeval sessions, or reeval sessions optimize, dismiss, evidence, export, uninstall, cursor-usage or to-eval.`,
  )
}

/**
 * `warning`, the first time it is this exact text: a marker beside the sessions database keeps
 * it from repeating on every run until the settings behind it change.
 */
function onceWarning(warning: string | null, dbPath: string): string | null {
  if (!warning) return null
  const marker = join(dirname(dbPath), 'retention-warning.txt')
  try {
    if (existsSync(marker) && readFileSync(marker, 'utf8') === warning) return null
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, warning)
  } catch {}
  return warning
}

/** Parses the window flags `reeval sessions` and its views share. */
function scopeOf(flags: Flags): SessionsScope {
  if (flags.since !== undefined && flags.period !== undefined) {
    throw new UsageError('--since and --period both set the window; use one')
  }
  return flags.since !== undefined
    ? { sinceMs: sinceMs(flags.since), sinceLabel: flags.since }
    : { period: flags.period !== undefined ? parseSessionPeriod(flags.period) : 'all' }
}

async function runDismiss(flags: Flags, args: string[], io: SessionsIo): Promise<number> {
  const [id] = args
  const reason = flags.reason
  if (!id || !reason) {
    throw new UsageError('Usage: reeval sessions dismiss <finding-id> --reason fixed|not-a-problem')
  }
  if (!DISMISS_REASONS.includes(reason as DismissReason)) {
    throw new UsageError(`--reason must be one of ${DISMISS_REASONS.join(', ')} (got ${reason})`)
  }
  const repoRoot = resolveRepoRoot(io.cwd)
  const at = new Date().toISOString()
  dismissFinding(io.dbPath ?? sessionsDbPath(), repoRoot, id, reason as DismissReason, at)
  io.out(
    flags.json
      ? JSON.stringify({ repoRoot, id, reason, at }, null, 2)
      : `Dismissed ${id} as ${reason === 'fixed' ? 'fixed' : 'not a problem'}. reeval sessions hides it until it happens again.`,
  )
  return 0
}

async function runEvidence(flags: Flags, args: string[], io: SessionsIo): Promise<number> {
  const [ref] = args
  if (!ref) throw new UsageError('Usage: reeval sessions evidence <session>[#turn]')
  const dbPath = io.dbPath ?? sessionsDbPath()
  if (!existsSync(dbPath)) {
    throw new UsageError('No sessions recorded yet. Run reeval sessions first.')
  }
  const db = openSessionsDb(dbPath)
  try {
    const report = readEvidence(db, dbPath, resolveRepoRoot(io.cwd), ref, readEvidenceMode())
    io.out(flags.json ? JSON.stringify(report, null, 2) : formatEvidence(report))
  } finally {
    db.close()
  }
  return 0
}

async function runExport(flags: Flags, io: SessionsIo): Promise<number> {
  if (!flags['dry-run']) {
    throw new UsageError(
      'Nothing sends sessions anywhere yet. Use reeval sessions export --dry-run to see what would be sent.',
    )
  }
  let harness: SessionHarness | undefined
  if (flags.harness !== undefined) {
    if (!isSessionHarness(flags.harness)) {
      throw new UsageError(
        `--harness must be one of ${SESSION_HARNESSES.join(', ')} (got ${flags.harness})`,
      )
    }
    harness = flags.harness
  }
  const window = scopeWindow(scopeOf(flags))
  const hashPaths = readExportHashPaths()
  const repoRoot = resolveRepoRoot(io.cwd)
  const dbPath = io.dbPath ?? sessionsDbPath()
  const retention = retentionInfo(readRetentionDays())
  pruneExpiredSessions(dbPath, retention)
  scanSessions(repoRoot, {
    dbPath,
    cutoffMs: retention.cutoff === null ? null : Date.parse(retention.cutoff),
  })
  const db = openSessionsDb(dbPath)
  try {
    const sessions = listSessions(db, repoRoot, {
      ...(window.from ? { sinceIso: window.from } : {}),
      ...(harness ? { harness } : {}),
    })
    const { eventsBySession, turnsBySession } = loadSessionData(db, sessions)
    const hashKey = exportHashKey()
    io.out(
      JSON.stringify(
        buildSessionsExport({
          sessions,
          eventsBySession,
          turnsBySession,
          hashPaths,
          hashKey,
          scripts: new Set(readPackageScripts(repoRoot).keys()),
        }),
        null,
        2,
      ),
    )
  } finally {
    db.close()
  }
  return 0
}

async function runUninstall(flags: Flags, io: SessionsIo): Promise<number> {
  const result = uninstallSessionHooks({ cwd: io.cwd, dryRun: !!flags['dry-run'] })
  io.out(flags.json ? JSON.stringify(result, null, 2) : formatUninstallOutput(result))
  return 0
}

async function runSessionsView(
  flags: Flags,
  io: SessionsIo,
  { optimize = false }: { optimize?: boolean } = {},
): Promise<number> {
  let harness: SessionHarness | undefined
  if (flags.harness !== undefined) {
    if (!isSessionHarness(flags.harness)) {
      throw new UsageError(
        `--harness must be one of ${SESSION_HARNESSES.join(', ')} (got ${flags.harness})`,
      )
    }
    harness = flags.harness
  }

  if (flags.since !== undefined && flags.period !== undefined) {
    throw new UsageError('--since and --period both set the window; use one')
  }
  const compare = !!flags.compare
  const versions = !!flags.versions
  if (compare && versions) throw new UsageError('--compare and --versions are two views; use one')
  if (optimize && compare) throw new UsageError('reeval sessions optimize takes no --compare')
  if (optimize && versions) throw new UsageError('reeval sessions optimize takes no --versions')
  const promptId = optimize ? flags.prompt : undefined
  const scope: SessionsScope =
    flags.since !== undefined
      ? { sinceMs: sinceMs(flags.since), sinceLabel: flags.since }
      : {
          period:
            flags.period !== undefined ? parseSessionPeriod(flags.period) : compare ? '7d' : 'all',
        }
  const now = new Date()
  const previous = previousWindow(scope, now)
  if (compare && !previous) {
    throw new UsageError(
      '--compare needs a period with one before it: --period today, 7d, 30d or month, or --since',
    )
  }

  const verbose = Boolean(flags.verbose?.length)
  if (versions && (flags.spec || verbose) && !shouldUseSessionsTui(flags, isTTYOf(io))) {
    throw new UsageError('--versions takes no --spec or --verbose outside the TUI; drop them')
  }
  // Fails on a spec that doesn't load, or a `--spec` that names none, before any view opens.
  const repoRoot = resolveRepoRoot(io.cwd)
  const repo = await loadSessionSpecs(repoRoot)
  const specs = await selectSessionSpecs(repo, repoRoot, flags.spec, io.cwd)

  const isTTY = isTTYOf(io)
  const dbPath = io.dbPath ?? sessionsDbPath()
  const retention = retentionInfo(readRetentionDays(), now.getTime())
  pruneExpiredSessions(dbPath, retention)
  // The TUI opens on the prices already on disk; a printed report waits up to 2s for fresh ones.
  const pricesRefreshed = refreshSessionPrices()
  if (promptId === undefined && shouldUseSessionsTui(flags, isTTY)) {
    const launch = io.launchTui ?? (await import('./tui.ts')).runSessionsTui
    return launch({
      cwd: io.cwd,
      scope,
      ...(compare ? { compare } : {}),
      ...(versions ? { versions } : {}),
      ...(harness ? { harness } : {}),
      ...(flags.spec ? { specRef: flags.spec } : {}),
      ...(optimize ? { optimize } : {}),
      retention,
      dbPath,
      ...(io.stdout ? { stdout: io.stdout } : {}),
      ...(io.stdin ? { stdin: io.stdin } : {}),
    })
  }

  await pricesRefreshed
  const warning = onceWarning(
    claudeProjectsDirs(process.env, process.env.HOME ?? homedir())
      .map((projects) =>
        transcriptRetentionWarning(dirname(projects), retention.days, readEvidenceMode()),
      )
      .find((w) => w !== null) ?? null,
    dbPath,
  )
  if (warning) io.err?.(warning)
  const current = scopeWindow(scope, now)
  const reportFor = (window: typeof current) =>
    buildSessionsReport({
      cwd: io.cwd,
      dbPath,
      retention,
      ...windowReportOptions(scope, window),
      ...(harness ? { harness } : {}),
      specs,
      bundle: repo.bundle,
      verbose,
    })

  if (versions) {
    const report = buildVersionsReport({
      cwd: io.cwd,
      dbPath,
      ...windowReportOptions(scope, current),
      ...(harness ? { harness } : {}),
      bundle: repo.bundle,
    })
    if (flags.json) io.out(JSON.stringify(report, null, 2))
    else if (flags.markdown) io.out(formatVersionsMarkdown(report))
    else io.out(formatVersionsReport(report))
    return 0
  }

  if (compare && previous) {
    // Both sides print closed bounds, so the span A was cut to can be read against B's.
    const comparison = comparePeriods(
      { window: previous, report: reportFor(previous) },
      { window: { ...current, to: now.toISOString() }, report: reportFor(current) },
    )
    if (flags.json) io.out(JSON.stringify(comparison, null, 2))
    else if (flags.markdown) io.out(formatComparisonMarkdown(comparison))
    else io.out(formatComparison(comparison))
    return 0
  }

  const report = reportFor(current)
  if (promptId !== undefined) {
    const finding = report.optimize.findings.find((f) => f.id === promptId)
    if (!finding) {
      throw new UsageError(
        `No finding "${promptId}" in this window. Run reeval sessions optimize --json for the ids, with the same --harness, --period or --since.`,
      )
    }
    if (!finding.agentPrompt) throw new UsageError(`Finding "${promptId}" has no agent prompt`)
    io.out(finding.agentPrompt)
    return 0
  }
  if (optimize) {
    const window = 'sinceLabel' in scope ? `Last ${scope.sinceLabel}` : periodLabel(scope.period)
    io.out(
      flags.json
        ? JSON.stringify(
            {
              repoRoot: report.repoRoot,
              period: report.period,
              since: report.since,
              harnessFilter: report.harnessFilter,
              totalSessions: report.totalSessions,
              ...report.optimize,
            },
            null,
            2,
          )
        : formatOptimizeReport(report.optimize, {
            repoRoot: report.repoRoot,
            window,
            sessions: report.totalSessions,
            friction: report.insights.friction,
            scope: { harness: flags.harness, period: flags.period, since: flags.since },
          }),
    )
    return 0
  }
  if (flags.json) {
    io.out(JSON.stringify(report, null, 2))
  } else if (flags.markdown) {
    io.out(formatSessionsMarkdown(report, { verbose }))
  } else {
    io.out(formatSessionsReport(report, { verbose }))
  }
  return 0
}

/** Exit code for a download cursor.com refused or that couldn't reach it. */
const EXIT_INFRA = 3

async function runCursorUsage(flags: Flags, args: string[], io: SessionsIo): Promise<number> {
  const [file] = args
  if (flags.remove && (file || flags.download)) {
    throw new UsageError('--remove takes no CSV file and no --download.')
  }
  if (file && flags.download) throw new UsageError('Pass a CSV file or --download, not both.')
  if (!file && !flags.download && (flags.from || flags.to)) {
    throw new UsageError('--from and --to need a CSV file or --download.')
  }
  const from = flags.from ? parseCursorUsageBoundary(flags.from, 'from') : undefined
  const to = flags.to ? parseCursorUsageBoundary(flags.to, 'to') : undefined
  const c = colors(false)
  const db = openSessionsDb(io.dbPath ?? sessionsDbPath())
  try {
    if (flags.remove) {
      const removed = removeCursorUsage(db)
      io.out(
        flags.json
          ? JSON.stringify({ removed }, null, 2)
          : `Removed ${removed.toLocaleString('en-US')} stored Cursor usage rows.`,
      )
      return 0
    }

    let stored: { rows: number; window: { start: string; end: string } } | null = null
    if (file) {
      const path = resolve(io.cwd, file)
      if (!existsSync(path)) throw new UsageError(`No such file: ${file}`)
      const rows = parseCursorUsageCsv(readFileSync(path, 'utf8'))
      const window = importCoverage(rows, {
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        savedAt: fileSavedAt(path),
      })
      stored = {
        rows: storeCursorUsage(db, rows, window).rows,
        window: isoWindow(window),
      }
    } else if (flags.download) {
      const deps = io.cursorUsageDeps ?? defaultCursorUsageDownloadDeps()
      const now = deps.now()
      const window = { start: from ?? defaultCursorUsageFrom(now), end: Math.min(to ?? now, now) }
      if (window.start > window.end) throw new UsageError('--from is later than --to')
      const previous = readCursorUsageSyncState(db)
      if (previous?.retryAfter && Date.parse(previous.retryAfter) > now) {
        io.out(
          flags.json
            ? JSON.stringify({ error: previous.error }, null, 2)
            : (cursorUsageStatusLine(previous) ?? ''),
        )
        return EXIT_INFRA
      }
      const attempt = new Date(now).toISOString()
      const failed = (error: CursorUsageSyncError, retryAfter?: number): number => {
        const state = {
          lastAttemptAt: attempt,
          lastSuccessAt: previous?.lastSuccessAt ?? null,
          error,
          retryAfter: retryAfter ? new Date(retryAfter).toISOString() : null,
        }
        writeCursorUsageSyncState(db, state)
        io.out(
          flags.json ? JSON.stringify({ error }, null, 2) : (cursorUsageStatusLine(state) ?? ''),
        )
        return EXIT_INFRA
      }
      const result = await downloadCursorUsage({ from: window.start, to: window.end }, deps)
      if (!result.ok) return failed(result.error, result.retryAfter)
      let rows: ReturnType<typeof parseCursorUsageCsv>
      try {
        rows = parseCursorUsageCsv(result.csv)
      } catch {
        return failed({ code: 'export', message: "cursor.com's response wasn't a usage export." })
      }
      const kept = rows.length === 0 ? storedCursorUsageRows(db, window) : 0
      if (kept > 0) {
        return failed({
          code: 'export',
          message: `cursor.com sent an export with no rows for a window that has ${kept.toLocaleString('en-US')} stored requests, so they were kept. Run the download again later, or import a CSV to replace them.`,
        })
      }
      stored = { rows: storeCursorUsage(db, rows, window).rows, window: isoWindow(window) }
      writeCursorUsageSyncState(db, {
        lastAttemptAt: attempt,
        lastSuccessAt: attempt,
        error: null,
        retryAfter: null,
      })
    }

    // Read the Cursor sessions on disk first, so the billed usage is compared with every one.
    await scanForCursorUsage(db, io)
    const summary = summarizeCursorUsage(db)
    if (flags.json) {
      io.out(JSON.stringify({ ...(stored ? { stored } : {}), cursorUsage: summary }, null, 2))
      return 0
    }
    const lines: string[] = []
    if (stored) {
      lines.push(
        `Stored ${stored.rows.toLocaleString('en-US')} Cursor requests from ${stored.window.start} to ${stored.window.end}.`,
        '',
      )
    }
    if (summary) lines.push('Cursor billed vs recorded', ...formatCursorUsageLines(summary, c))
    else {
      lines.push(
        'No Cursor usage export stored. Run reeval sessions cursor-usage --download, or pass a CSV exported from cursor.com/dashboard/usage.',
      )
    }
    io.out(lines.join('\n'))
    return 0
  } finally {
    db.close()
  }
}

/** Deletes the sessions retention no longer keeps, when the store exists. */
function pruneExpiredSessions(dbPath: string, retention: RetentionInfo): void {
  if (!retention.cutoff || !existsSync(dbPath)) return
  const db = openSessionsDb(dbPath)
  try {
    applyRetention(db, retention, evidenceDbPath(dbPath))
  } finally {
    db.close()
  }
}

/** Reads the sessions on disk of every repository with stored sessions, and the current one. */
async function scanForCursorUsage(
  db: ReturnType<typeof openSessionsDb>,
  io: SessionsIo,
): Promise<void> {
  const dbPath = io.dbPath ?? sessionsDbPath()
  const roots = new Set(listRepoRoots(db).map((r) => r.repoRoot))
  try {
    const here = resolveCheckout(io.cwd)
    if (here.gitDir) roots.add(here.repoRoot)
  } catch {}
  for (const root of roots) {
    if (existsSync(root)) scanSessions(root, { dbPath, bundle: await specBundle(root, io) })
  }
}

/** Every bundle glob `repoRoot`'s specs declare, warning about the spec files that don't load. */
async function specBundle(repoRoot: string, io: SessionsIo): Promise<string[]> {
  const repo = await loadSessionSpecs(repoRoot)
  for (const warning of specLoadWarnings(repo)) io.err?.(warning)
  return repo.bundle
}

const isoWindow = (w: { start: number; end: number }) => ({
  start: new Date(w.start).toISOString(),
  end: new Date(w.end).toISOString(),
})

async function runToEval(flags: Flags, args: string[], io: SessionsIo): Promise<number> {
  const sessionRef = args[0]
  if (!sessionRef) {
    throw new UsageError('reeval sessions to-eval requires a <session-id> argument.')
  }
  const repoRoot = resolveRepoRoot(io.cwd)
  const repo = await loadSessionSpecs(repoRoot)
  for (const warning of specLoadWarnings(repo)) io.err?.(warning)
  if (flags.against !== undefined) {
    if (!flags.against.trim()) throw new UsageError('--against needs a bundle hash.')
    return runVersionsEval(flags, sessionRef, flags.against, io, repo.bundle)
  }
  const result = generateSessionEval({
    cwd: io.cwd,
    sessionRef,
    specs: repo.specs,
    bundle: repo.bundle,
    ...(flags.out ? { out: flags.out } : {}),
    force: !!flags.force,
    dryRun: !!flags['dry-run'],
  })
  if (result.dryRun) {
    io.out(result.source.trimEnd())
  } else {
    io.out(
      [
        `Wrote ${fromCwd(result.outPath)} from session ${result.sessionId}`,
        `  Touched files: ${result.touchedFiles.length}  |  Validation commands: ${result.validationCommands.length}`,
      ].join('\n'),
    )
  }
  return 0
}

function runVersionsEval(
  flags: Flags,
  sessionRef: string,
  against: string,
  io: SessionsIo,
  bundle: readonly string[],
): number {
  const result = generateVersionsEval({
    cwd: io.cwd,
    sessionRef,
    against,
    bundle,
    ...(flags.out ? { out: flags.out } : {}),
    ...(io.dbPath ? { dbPath: io.dbPath } : {}),
    force: !!flags.force,
    dryRun: !!flags['dry-run'],
  })
  if (result.dryRun) {
    io.out(result.source.trimEnd())
    return 0
  }
  const placed =
    result.shared.files.length + result.baseline.files.length + result.variant.files.length
  io.out(
    [
      `Wrote ${fromCwd(result.outPath)} from session ${result.sessionId}`,
      `  Baseline ${result.baseline.hash.slice(0, 12)}  |  Variant ${result.variant.hash.slice(0, 12)}  |  Context files: ${result.changedFiles.length} changed, ${result.shared.files.length + result.shared.unreadable.length} shared (${placed} copied)`,
      `  Fill in the task, then run it: reeval run ${basename(result.outPath).replace(/\.eval\.ts$/, '')}`,
    ].join('\n'),
  )
  return 0
}
