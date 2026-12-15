// The state one scan of a repository shares across harnesses: its checkouts, spec bundle globs, the
// commits and context snapshots its sessions started on, and the fingerprints that let unchanged
// files be skipped.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  deleteSessions,
  getScanSource,
  listHookSessionIds,
  listSessionWorktrees,
  saveContextSnapshot,
} from './db.ts'
import {
  cutSlices,
  type EvidenceMode,
  type RawErrors,
  saveSlices,
  type TurnText,
} from './evidence.ts'
import { findSessionThrash } from './insights.ts'
import { type GitCheckout, resolveCheckout, safeRealpath } from './paths.ts'
import { snapshotCommit } from './snapshot.ts'
import type { ContextSnapshot, NormalizedEvent, SessionTurnRecord } from './types.ts'

/**
 * The version of the rules a scan reads sessions by, part of every stored fingerprint. Raise it
 * when they change, so every session is read again by the new ones.
 */
const SCAN_RULES = 5

export type ScanResult = {
  /** Sessions read and stored. */
  read: number
  /** Files skipped because they hadn't changed since the last scan. */
  unchanged: number
  /** Sessions hooks recorded that were read again from their transcripts, replacing the hooks' numbers. */
  hookReplaced: number
  /** Files skipped because their sessions ended before the retention cutoff. */
  expired: number
}

export type ScanContext = {
  db: DatabaseSync
  repoRoot: string
  checkout: GitCheckout
  /** Every checkout path the repository's sessions may have run in, removed worktrees included. */
  checkouts: string[]
  /** The session specs' bundle globs, which context snapshots list as `spec_doc` files. */
  bundle: readonly string[]
  /** Context snapshots by commit, so sessions that started on one commit share one. */
  snapshotsBySha: Map<string, ContextSnapshot | null>
  /** Commits by branch and time. */
  commitsAt: Map<string, string | null>
  /** The ids of the repository's sessions hooks recorded, read again whenever a transcript has them. */
  hookSessionIds: Set<string>
  /** Sessions that ended before this time are not read: retention has deleted them. */
  cutoffMs: number | null
  /** What `sessions.evidence` keeps, and the evidence database flagged turns' slices go to. */
  evidence: { mode: EvidenceMode; db: DatabaseSync | null }
}

export function scanContext(
  db: DatabaseSync,
  repoRoot: string,
  cutoffMs: number | null = null,
  bundle: readonly string[] = [],
  evidence: ScanContext['evidence'] = { mode: 'off', db: null },
): ScanContext {
  const checkout = resolveCheckout(repoRoot)
  const checkouts = new Set([repoRoot, ...listGitWorktrees(repoRoot)])
  for (const path of listSessionWorktrees(db, repoRoot)) checkouts.add(path)
  return {
    db,
    repoRoot,
    checkout,
    checkouts: [...checkouts],
    bundle,
    snapshotsBySha: new Map(),
    commitsAt: new Map(),
    hookSessionIds: new Set(listHookSessionIds(db, repoRoot)),
    cutoffMs,
    evidence,
  }
}

export function git(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

export function listGitWorktrees(repoRoot: string): string[] {
  const out = git(repoRoot, ['worktree', 'list', '--porcelain'])
  if (!out) return []
  return out
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
}

/**
 * The commit a session that ran in `worktree` on `branch` was on at `ts`: from the worktree's
 * `HEAD` reflog while the worktree exists, else from the branch's reflog, else the branch's last
 * commit before then. Null when none of those can say.
 */
export function commitAt(
  ctx: ScanContext,
  where: { worktree: string | null; branch: string | null },
  ts: string,
): string | null {
  const ms = Date.parse(ts)
  if (!Number.isFinite(ms)) return null
  const branch = where.branch && where.branch !== 'HEAD' ? where.branch : null
  const key = `${where.worktree ?? ''}\0${branch ?? ''}\0${ms}`
  if (ctx.commitsAt.has(key)) return ctx.commitsAt.get(key) ?? null
  const when = new Date(ms)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' +0000')
  let sha: string | null = null
  if (where.worktree && existsSync(where.worktree)) {
    sha = git(where.worktree, ['rev-parse', '--verify', '--quiet', `HEAD@{${when}}^{commit}`])
  }
  if (!sha && branch) {
    const ref = `refs/heads/${branch}`
    sha =
      git(ctx.repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}@{${when}}^{commit}`]) ||
      git(ctx.repoRoot, ['rev-list', '-1', `--before=${Math.floor(ms / 1000)}`, ref]) ||
      null
  }
  ctx.commitsAt.set(key, sha || null)
  return sha || null
}

/** The context snapshot at commit `sha`, stored once; null when git can't read it. */
export function snapshotAt(
  ctx: ScanContext,
  sha: string | null,
  branch: string | null,
  ts: string,
): ContextSnapshot | null {
  if (!sha) return null
  if (ctx.snapshotsBySha.has(sha)) return ctx.snapshotsBySha.get(sha) ?? null
  let snap: ContextSnapshot | null = null
  try {
    snap = snapshotCommit(ctx.checkout, sha, branch, ctx.bundle)
    if (snap) saveContextSnapshot(ctx.db, snap, ts)
  } catch {
    snap = null
  }
  ctx.snapshotsBySha.set(sha, snap)
  return snap
}

/** The fingerprint of `paths` as they are now: their sizes and mtimes, under the scan rules. */
export function fingerprint(paths: readonly string[], evidence: EvidenceMode = 'off'): string {
  // The evidence mode is part of it, so changing `sessions.evidence` reads every session again.
  const parts = [`r${SCAN_RULES}`, `e${evidence}`]
  for (const path of paths) {
    try {
      const st = statSync(path)
      parts.push(`${st.size}:${Math.floor(st.mtimeMs)}`)
    } catch {
      parts.push('-')
    }
  }
  return parts.join('|')
}

export function listFilesDeep(dir: string, depth: number, out: string[] = []): string[] {
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory() && depth > 0) listFilesDeep(full, depth - 1, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

/**
 * Paths inside another of the repository's checkouts nested in `worktree` (a linked worktree under
 * `.claude/worktrees/`, say), made relative to that checkout, so a file has one path in the
 * repository whichever checkout the session edited it from.
 */
export function rebaseNestedCheckoutPaths(
  ctx: ScanContext,
  worktree: string,
  events: NormalizedEvent[],
): NormalizedEvent[] {
  const root = safeRealpath(worktree)
  const prefixes: string[] = []
  for (const checkout of ctx.checkouts) {
    const rel = relative(root, safeRealpath(checkout)).split(sep).join('/')
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) prefixes.push(`${rel}/`)
  }
  if (!prefixes.length) return events
  // The deepest checkout wins when worktrees nest.
  prefixes.sort((a, b) => b.length - a.length)
  return events.map((e) => {
    const prefix = e.path ? prefixes.find((p) => e.path?.startsWith(p)) : undefined
    return prefix ? { ...e, path: (e.path as string).slice(prefix.length) } : e
  })
}

/**
 * Whether a file whose fingerprint is `print` needs no reading: it's unchanged since the last scan
 * and its session isn't one hooks recorded (those are read again until a transcript replaces them).
 */
export function isUnchanged(
  ctx: ScanContext,
  path: string,
  sessionId: string,
  print: string,
): boolean {
  if (ctx.hookSessionIds.has(sessionId)) return false
  return getScanSource(ctx.db, ctx.repoRoot, path)?.fingerprint === print
}

/** Whether every one of `paths` was last written before the retention cutoff. */
export function expiredFiles(ctx: ScanContext, paths: readonly string[]): boolean {
  if (ctx.cutoffMs === null) return false
  let latest = Number.NEGATIVE_INFINITY
  for (const path of paths) {
    try {
      latest = Math.max(latest, statSync(path).mtimeMs)
    } catch {}
  }
  return Number.isFinite(latest) && latest < ctx.cutoffMs
}

/**
 * Removes a stored session whole, before the one read from disk is stored in its place. Counts it
 * when hooks recorded it.
 */
export function replaceStoredSession(
  ctx: ScanContext,
  sessionId: string,
  result: ScanResult,
): void {
  if (ctx.hookSessionIds.delete(sessionId)) result.hookReplaced++
  deleteSessions(ctx.db, [sessionId])
}

/**
 * Applies `sessions.evidence` to a session about to be stored: with `off`, its events and turns
 * lose their pointers; with `flagged`, its flagged turns' slices are cut from the raw text the parse
 * held and saved to the evidence database. Returns the events and turns to store, and whether the
 * slices were saved: when not, the caller leaves the session to be read again next scan.
 */
export function storeEvidence(
  ctx: ScanContext,
  args: {
    sessionId: string
    transcriptPath: string
    endedAt: string
    events: NormalizedEvent[]
    turns: SessionTurnRecord[]
    text: ReadonlyMap<number, TurnText>
    errors: RawErrors
  },
): { events: NormalizedEvent[]; turns: SessionTurnRecord[]; saved: boolean } {
  if (ctx.evidence.mode === 'off') {
    return {
      events: args.events.map(({ entryRef: _, ...e }) => e),
      turns: args.turns.map(({ entryRef: _, ...t }) => t),
      saved: true,
    }
  }
  let saved = true
  if (ctx.evidence.mode === 'flagged') {
    try {
      if (!ctx.evidence.db) throw new Error('no evidence database')
      const slices = cutSlices({
        sessionId: args.sessionId,
        repoRoot: ctx.repoRoot,
        transcriptPath: args.transcriptPath,
        endedAt: args.endedAt,
        events: args.events,
        turns: args.turns,
        thrash: findSessionThrash(args.events),
        text: args.text,
        errors: args.errors,
      })
      saveSlices(ctx.evidence.db, args.sessionId, ctx.repoRoot, slices)
    } catch {
      // The session is stored without its slices, and read again next scan.
      saved = false
    }
  }
  return { events: args.events, turns: args.turns, saved }
}
