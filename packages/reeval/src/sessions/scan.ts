// Reads a repository's Claude Code and Cursor sessions from the files those harnesses keep on disk,
// so `reeval sessions` needs no hooks and sees sessions from before it was installed. Each file's
// size and mtime are stored, and an unchanged file is skipped. Metadata only: prompts, file contents
// and tool output are never stored.
import { homedir } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { openSessionsDb } from './db.ts'
import { sessionsDbPath } from './paths.ts'
import { configuredRetention } from './retention.ts'
import { claudeProjectsDirs, scanClaudeCode } from './scan-claude.ts'
import { type ScanResult, scanContext } from './scan-context.ts'
import { cursorPaths, scanCursor } from './scan-cursor.ts'

export type { ScanResult }

export type ScanOptions = {
  dbPath?: string
  env?: NodeJS.ProcessEnv
  /** The home directory harness folders are found under; the user's own by default. */
  home?: string
  /**
   * Sessions that ended before this time (ms) are not read: retention deleted them. Null reads
   * every session; by default, the cutoff the settings file's retention sets.
   */
  cutoffMs?: number | null
  /**
   * The repository's session specs' bundle globs (`RepoSessionSpecs.bundle`), which its context
   * snapshots list as `spec_doc` files.
   */
  bundle?: readonly string[]
}

/** Reads `repoRoot`'s sessions from disk into the sessions database. Never throws. */
export function scanSessions(repoRoot: string, options: ScanOptions = {}): ScanResult {
  const result: ScanResult = { read: 0, unchanged: 0, hookReplaced: 0, expired: 0 }
  const env = options.env ?? process.env
  const home = options.home ?? env.HOME ?? homedir()
  let db: DatabaseSync
  try {
    db = openSessionsDb(options.dbPath ?? sessionsDbPath(env))
  } catch {
    return result
  }
  try {
    const cutoff =
      options.cutoffMs !== undefined ? options.cutoffMs : configuredRetention(env).cutoff
    const cutoffMs = typeof cutoff === 'string' ? Date.parse(cutoff) : cutoff
    const ctx = scanContext(db, repoRoot, cutoffMs, options.bundle)
    scanClaudeCode(ctx, claudeProjectsDirs(env, home), result)
    scanCursor(ctx, cursorPaths(env, home), result)
  } catch {
    // A scan that fails part-way keeps what it stored; the rest is read next time.
  } finally {
    db.close()
  }
  return result
}
