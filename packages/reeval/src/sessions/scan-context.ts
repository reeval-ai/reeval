// The state one scan of a repository shares across harnesses: its checkouts, specs, the commits and
// context snapshots its sessions started on, and the fingerprints that let unchanged files be skipped.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { getSession, listSessionWorktrees, saveContextSnapshot } from './db.ts'
import { type GitCheckout, resolveCheckout } from './paths.ts'
import { snapshotCommit } from './snapshot.ts'
import { loadRepoSpecs } from './spec.ts'
import type { ContextSnapshot, SessionSpec } from './types.ts'

/**
 * The version of the rules a scan reads sessions by, part of every stored fingerprint. Raise it
 * when they change, so every session is read again by the new ones.
 */
const SCAN_RULES = 2

export type ScanResult = {
  /** Sessions read and stored. */
  read: number
  /** Files skipped because they hadn't changed since the last scan. */
  unchanged: number
  /** Sessions left as they are because hooks recorded them. */
  hookRecorded: number
}

export type ScanContext = {
  db: DatabaseSync
  repoRoot: string
  checkout: GitCheckout
  /** Every checkout path the repository's sessions may have run in, removed worktrees included. */
  checkouts: string[]
  specs: SessionSpec[]
  /** Context snapshots by commit, so sessions that started on one commit share one. */
  snapshotsBySha: Map<string, ContextSnapshot | null>
  /** Commits by branch and time. */
  commitsAt: Map<string, string | null>
}

export function scanContext(db: DatabaseSync, repoRoot: string): ScanContext {
  const checkout = resolveCheckout(repoRoot)
  const checkouts = new Set([repoRoot, ...listGitWorktrees(repoRoot)])
  for (const path of listSessionWorktrees(db, repoRoot)) checkouts.add(path)
  let specs: SessionSpec[] = []
  try {
    specs = loadRepoSpecs(repoRoot)
  } catch {}
  return {
    db,
    repoRoot,
    checkout,
    checkouts: [...checkouts],
    specs,
    snapshotsBySha: new Map(),
    commitsAt: new Map(),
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
    snap = snapshotCommit(ctx.checkout, sha, branch, ctx.specs)
    if (snap) saveContextSnapshot(ctx.db, snap, ts)
  } catch {
    snap = null
  }
  ctx.snapshotsBySha.set(sha, snap)
  return snap
}

/** The fingerprint of `paths` as they are now: their sizes and mtimes, under the scan rules. */
export function fingerprint(paths: readonly string[]): string {
  const parts = [`r${SCAN_RULES}`]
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
 * Whether a stored session can be replaced by one read from disk: hooks recorded it, so it's kept.
 */
export function keepHookRecorded(ctx: ScanContext, sessionId: string, result: ScanResult): boolean {
  const existing = getSession(ctx.db, sessionId)
  if (existing && existing.source !== 'transcript') {
    result.hookRecorded++
    return true
  }
  return false
}

export function replaceStoredSession(db: DatabaseSync, sessionId: string): void {
  db.prepare("DELETE FROM sessions WHERE session_id = ? AND source = 'transcript'").run(sessionId)
}
