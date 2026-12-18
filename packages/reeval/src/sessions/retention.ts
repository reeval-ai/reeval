// How long `reeval sessions` keeps session data: `sessions.retentionDays` in
// `<configDir>/config.yaml`, beside `credentials.json` and `sessions.db`. A session that ended
// before the cutoff is deleted whole, and its transcripts are not read again.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parse as parseYaml } from 'yaml'
import { UsageError } from '../errors.ts'
import { configDir } from '../login/credentials.ts'
import { pruneSessionsBefore } from './db.ts'
import { openEvidenceDb, pruneEvidenceBefore } from './evidence.ts'

export const DEFAULT_RETENTION_DAYS = 90

const DAY_MS = 86_400_000

/** reeval's global settings file. */
export const reevalConfigPath = (env: NodeJS.ProcessEnv = process.env) =>
  join(configDir(env), 'config.yaml')

/**
 * The days of session data to keep, from `sessions.retentionDays`: {@link DEFAULT_RETENTION_DAYS}
 * when unset, 0 to keep everything. Throws a usage error for a setting that isn't a whole number
 * of days.
 */
export function readRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const path = reevalConfigPath(env)
  if (!existsSync(path)) return DEFAULT_RETENTION_DAYS
  let raw: unknown
  try {
    raw = parseYaml(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new UsageError(`${path} isn't valid YAML: ${(error as Error).message}`)
  }
  const sessions = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).sessions : null
  const days =
    sessions && typeof sessions === 'object'
      ? (sessions as Record<string, unknown>).retentionDays
      : undefined
  if (days === undefined || days === null) return DEFAULT_RETENTION_DAYS
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0) {
    throw new UsageError(
      `sessions.retentionDays in ${path} must be a whole number of days, 0 to keep everything (got ${JSON.stringify(days)})`,
    )
  }
  return days
}

/** The time sessions must have ended after to be kept; null when retention keeps everything. */
export function retentionCutoffMs(days: number, nowMs: number = Date.now()): number | null {
  return days > 0 ? nowMs - days * DAY_MS : null
}

/** What retention did to the store, for reports to say how far back their data goes. */
export type RetentionInfo = {
  /** The days of data kept; 0 keeps everything. */
  days: number
  /** Sessions that ended before this were deleted; null when retention keeps everything. */
  cutoff: string | null
}

export function retentionInfo(days: number, nowMs: number = Date.now()): RetentionInfo {
  const cutoffMs = retentionCutoffMs(days, nowMs)
  return { days, cutoff: cutoffMs === null ? null : new Date(cutoffMs).toISOString() }
}

/**
 * The retention the settings file sets, for code that must not throw: a setting it can't read
 * keeps {@link DEFAULT_RETENTION_DAYS}. `reeval sessions` reports a bad setting when it opens.
 */
export function configuredRetention(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): RetentionInfo {
  let days = DEFAULT_RETENTION_DAYS
  try {
    days = readRetentionDays(env)
  } catch {}
  return retentionInfo(days, nowMs)
}

/**
 * Deletes the sessions retention no longer keeps, and their evidence slices from the evidence
 * database at `evidencePath` when it exists; the number of sessions deleted.
 */
export function applyRetention(
  db: DatabaseSync,
  retention: RetentionInfo,
  evidencePath?: string,
): number {
  if (!retention.cutoff) return 0
  if (evidencePath && existsSync(evidencePath)) {
    try {
      const evidence = openEvidenceDb(evidencePath)
      try {
        pruneEvidenceBefore(evidence, retention.cutoff)
      } finally {
        evidence.close()
      }
    } catch {}
  }
  return pruneSessionsBefore(db, retention.cutoff)
}
