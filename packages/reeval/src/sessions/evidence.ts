// The local evidence behind a session's flagged turns: a pointer into the transcript for every turn
// and call, and for flagged turns a copied slice (the prompt, the final reply, the failing calls
// with their raw errors), each clipped and with credentials masked. Slices live in their own
// database file beside the sessions database, mode 0600, never in `events`, so nothing that reads
// events can send them anywhere. Transcripts get deleted (Claude Code's `cleanupPeriodDays`
// defaults to 30), so a slice is what is left to read once its transcript is gone.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parse as parseYaml } from 'yaml'
import { UsageError } from '../errors.ts'
import { redactSecrets } from '../redact.ts'
import { isFailed, isToolEvent, promptBody } from './calls.ts'
import { loadSqlite } from './db.ts'
import type { ThrashHit } from './insights.ts'
import { reevalConfigPath } from './retention.ts'
import type { FailureKind, NormalizedEvent, SessionTurnRecord } from './types.ts'

/**
 * What `sessions.evidence` keeps: `flagged` (the default), pointers for every turn and call plus a
 * slice for each flagged turn; `pointers`, pointers only; `off`, neither.
 */
export type EvidenceMode = 'flagged' | 'pointers' | 'off'
export const EVIDENCE_MODES: readonly EvidenceMode[] = ['flagged', 'pointers', 'off']

/** Each copied piece (prompt, reply, one call's command or error) is clipped to this many characters. */
export const EVIDENCE_ITEM_CHARS = 4_000
/** A slice keeps at most this many failing calls. */
export const EVIDENCE_MAX_CALLS = 8
/** A repository's slices are kept under this many bytes, the oldest deleted first. */
export const EVIDENCE_MAX_BYTES_PER_REPO = 20 * 1024 * 1024

/** Why a turn was flagged. */
export type EvidenceReason =
  | 'thrash'
  | 'corrected'
  | 'interrupted'
  | 'long'
  | `failure:${Exclude<FailureKind, 'other'>}`

/** One failing call in a slice. */
export type EvidenceCall = {
  tool: string
  /** The redacted, clipped command line of a shell call. */
  command: string | null
  /** The raw error, clipped and with credentials masked. */
  error: string | null
  failureKind: FailureKind | null
  /** Its pointer into the transcript. */
  entryRef: string | null
  /**
   * The subagent that made it; null for the main agent. A subagent's call has no `error`: its raw
   * text is in the subagent's own transcript.
   */
  agentId: string | null
}

/** A flagged turn's copied evidence. */
export type EvidenceSlice = {
  sessionId: string
  repoRoot: string
  turn: number
  reasons: EvidenceReason[]
  /** The transcript or store the session was read from, when its pointers can still be followed. */
  transcriptPath: string | null
  /** The prompt's pointer into the transcript. */
  entryRef: string | null
  prompt: string | null
  /** The agent's last message in the turn. */
  reply: string | null
  calls: EvidenceCall[]
  /** When the session ended (or started), for retention. */
  endedAt: string
}

/** A turn's raw text, read while parsing and held in memory until its slice is cut. */
export type TurnText = {
  prompt: string | null
  /** The prompt's pointer into the transcript. */
  entryRef: string | null
  reply: string | null
}

/** A failed call's raw error, by its event's `entryRef`, held in memory until its slice is cut. */
export type RawErrors = ReadonlyMap<string, string>

/** `name=value`, `name: value` or `"name": "value"` where the name says it holds a secret. */
const NAMED_SECRET_RE =
  /((?:["']?)[\w.-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization)[\w.-]*["']?\s*[:=]\s*["']?)(?!\d+\b)([^\s"'&;,}]{4,})/gi
/** A URL's `user:password@`. */
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi
/** `Bearer <token>` and `Basic <credentials>`. */
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g

/** `text` with known token shapes, named secrets, URL passwords and auth headers masked. */
export function maskCredentials(text: string): string {
  return redactSecrets(text)
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(AUTH_HEADER_RE, '$1 [REDACTED]')
    .replace(NAMED_SECRET_RE, (_, name: string) => `${name}[REDACTED]`)
}

/**
 * Text with credentials masked (see {@link maskCredentials}), then clipped to
 * {@link EVIDENCE_ITEM_CHARS}: masked first, so a token the clip would cut is masked whole.
 */
export function evidenceText(text: string | null | undefined): string | null {
  if (!text) return null
  const masked = maskCredentials(text)
  return masked.length > EVIDENCE_ITEM_CHARS ? `${masked.slice(0, EVIDENCE_ITEM_CHARS)}…` : masked
}

/** A turn this long or longer is flagged: long enough to be unusual, not just a real task. */
export const EVIDENCE_LONG_TURN_MS = 15 * 60_000

/**
 * Why each of a session's turns is flagged: a thrash hit in it, a failed call of a kind other than
 * `other` (a subagent's included), a correction or interrupt, or a turn at least
 * {@link EVIDENCE_LONG_TURN_MS} long.
 */
export function flaggedTurns(
  events: readonly NormalizedEvent[],
  turns: readonly SessionTurnRecord[],
  thrash: readonly ThrashHit[],
): Map<number, EvidenceReason[]> {
  const out = new Map<number, Set<EvidenceReason>>()
  const add = (turn: number | null | undefined, reason: EvidenceReason) => {
    if (turn === null || turn === undefined) return
    const set = out.get(turn) ?? new Set<EvidenceReason>()
    set.add(reason)
    out.set(turn, set)
  }
  for (const hit of thrash) add(hit.turn, 'thrash')
  for (const e of events) {
    if (!isToolEvent(e) || !isFailed(e)) continue
    if (!e.failureKind || e.failureKind === 'other') continue
    add(e.turn, `failure:${e.failureKind}`)
  }
  for (const t of turns) {
    if (t.corrected) add(t.turn, 'corrected')
    if (t.interrupted) add(t.turn, 'interrupted')
    if ((t.activeMs ?? 0) >= EVIDENCE_LONG_TURN_MS) add(t.turn, 'long')
  }
  return new Map([...out].map(([turn, set]) => [turn, [...set].sort()]))
}

/**
 * The slices of a session's flagged turns (or of the one turn `only` names), from the raw text its
 * parse held in memory.
 */
export function cutSlices(args: {
  sessionId: string
  repoRoot: string
  transcriptPath: string | null
  endedAt: string
  events: readonly NormalizedEvent[]
  turns: readonly SessionTurnRecord[]
  thrash: readonly ThrashHit[]
  text: ReadonlyMap<number, TurnText>
  errors: RawErrors
  /** Cut this turn whether or not it is flagged, and no other. */
  only?: number
}): EvidenceSlice[] {
  const slices: EvidenceSlice[] = []
  const flags = flaggedTurns(args.events, args.turns, args.thrash)
  const cut =
    args.only === undefined
      ? flags
      : new Map([[args.only, flags.get(args.only) ?? []]] as Array<[number, EvidenceReason[]]>)
  for (const [turn, reasons] of cut) {
    const text = args.text.get(turn)
    const calls = args.events
      .filter((e) => e.turn === turn && isToolEvent(e) && isFailed(e))
      .slice(0, EVIDENCE_MAX_CALLS)
      .map(
        (e): EvidenceCall => ({
          tool: e.tool ?? 'unknown',
          command: e.command ?? null,
          error: evidenceText(!e.agentId && e.entryRef ? args.errors.get(e.entryRef) : null),
          failureKind: e.failureKind ?? null,
          entryRef: e.entryRef ?? null,
          agentId: e.agentId ?? null,
        }),
      )
    slices.push({
      sessionId: args.sessionId,
      repoRoot: args.repoRoot,
      turn,
      reasons,
      transcriptPath: args.transcriptPath,
      entryRef: text?.entryRef ?? null,
      prompt: evidenceText(text?.prompt ? promptBody(text.prompt) : null),
      reply: evidenceText(text?.reply),
      calls,
      endedAt: args.endedAt,
    })
  }
  return slices.sort((a, b) => a.turn - b.turn)
}

// --- Store -------------------------------------------------------------------------------------

/** The evidence database: `evidence.db` beside the sessions database. */
export const evidenceDbPath = (sessionsDb: string): string =>
  join(dirname(sessionsDb), 'evidence.db')

/**
 * What each table of the evidence database holds, for its schema snapshot (schema/evidence-db.json)
 * and reference docs. A new table needs an entry here.
 */
export const EVIDENCE_DB_TABLES: Record<string, string> = {
  evidence:
    "A flagged turn's slice: its masked, clipped prompt, final reply and failing calls, and why it was flagged.",
}

const EVIDENCE_SQL = `
CREATE TABLE IF NOT EXISTS evidence (
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  turn INTEGER NOT NULL,
  reasons TEXT NOT NULL,
  transcript_path TEXT,
  entry_ref TEXT,
  prompt TEXT,
  reply TEXT,
  calls TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  ended_at TEXT NOT NULL,
  PRIMARY KEY (session_id, turn)
);
CREATE INDEX IF NOT EXISTS evidence_repo_ended ON evidence (repo_root, ended_at);
`

/** Opens (creating it if needed, mode 0600) the evidence database. */
export function openEvidenceDb(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const { DatabaseSync } = loadSqlite()
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  db.exec(EVIDENCE_SQL)
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      if (existsSync(file)) chmodSync(file, 0o600)
    } catch {}
  }
  return db
}

/**
 * Replaces a session's slices with `slices`. The size cap is held once a scan ends
 * ({@link tidyEvidence}), not on every session.
 */
export function saveSlices(
  db: DatabaseSync,
  sessionId: string,
  _repoRoot: string,
  slices: readonly EvidenceSlice[],
): void {
  if (!slices.length) {
    db.prepare('DELETE FROM evidence WHERE session_id = ?').run(sessionId)
    return
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM evidence WHERE session_id = ?').run(sessionId)
    const insert = db.prepare(
      `INSERT INTO evidence (session_id, repo_root, turn, reasons, transcript_path, entry_ref,
        prompt, reply, calls, bytes, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const s of slices) {
      const calls = JSON.stringify(s.calls)
      const bytes =
        Buffer.byteLength(s.prompt ?? '') +
        Buffer.byteLength(s.reply ?? '') +
        Buffer.byteLength(calls)
      insert.run(
        s.sessionId,
        s.repoRoot,
        s.turn,
        JSON.stringify(s.reasons),
        s.transcriptPath,
        s.entryRef,
        s.prompt,
        s.reply,
        calls,
        bytes,
        s.endedAt,
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * After a scan: deletes a repository's slices whose session is no longer stored (a rescan dropped
 * it, or its save failed part-way), then holds the repository under its size cap.
 */
export function tidyEvidence(
  db: DatabaseSync,
  repoRoot: string,
  storedSessionIds: ReadonlySet<string>,
  maxBytes: number = EVIDENCE_MAX_BYTES_PER_REPO,
): void {
  const ids = db
    .prepare('SELECT DISTINCT session_id FROM evidence WHERE repo_root = ?')
    .all(repoRoot) as Array<{ session_id: string }>
  deleteEvidence(
    db,
    ids.map((r) => r.session_id).filter((id) => !storedSessionIds.has(id)),
  )
  capRepoEvidence(db, repoRoot, maxBytes)
}

/** Deletes the evidence database and its journal files: `sessions.evidence: off` keeps none. */
export function removeEvidenceDb(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      rmSync(file, { force: true })
    } catch {}
  }
}

/** Deletes a repository's oldest slices until it is under `maxBytes`. */
export function capRepoEvidence(db: DatabaseSync, repoRoot: string, maxBytes: number): void {
  const rows = db
    .prepare(
      'SELECT session_id, turn, bytes FROM evidence WHERE repo_root = ? ORDER BY ended_at DESC, session_id, turn',
    )
    .all(repoRoot) as Array<{ session_id: string; turn: number; bytes: number }>
  let total = 0
  const del = db.prepare('DELETE FROM evidence WHERE session_id = ? AND turn = ?')
  for (const r of rows) {
    total += r.bytes
    if (total > maxBytes) del.run(r.session_id, r.turn)
  }
}

/** Deletes slices of sessions that ended before `cutoffIso`; the number deleted. */
export function pruneEvidenceBefore(db: DatabaseSync, cutoffIso: string): number {
  return Number(db.prepare('DELETE FROM evidence WHERE ended_at < ?').run(cutoffIso).changes)
}

/** Deletes the slices of `sessionIds`. */
export function deleteEvidence(db: DatabaseSync, sessionIds: readonly string[]): void {
  const del = db.prepare('DELETE FROM evidence WHERE session_id = ?')
  for (const id of sessionIds) del.run(id)
}

function rowToSlice(r: Record<string, unknown>): EvidenceSlice {
  return {
    sessionId: String(r.session_id),
    repoRoot: String(r.repo_root),
    turn: Number(r.turn),
    reasons: JSON.parse(String(r.reasons)) as EvidenceReason[],
    transcriptPath: typeof r.transcript_path === 'string' ? r.transcript_path : null,
    entryRef: typeof r.entry_ref === 'string' ? r.entry_ref : null,
    prompt: typeof r.prompt === 'string' ? r.prompt : null,
    reply: typeof r.reply === 'string' ? r.reply : null,
    calls: JSON.parse(String(r.calls)) as EvidenceCall[],
    endedAt: String(r.ended_at),
  }
}

/** The turns of a repository's sessions that have a slice. */
export function listSliceTurns(
  db: DatabaseSync,
  repoRoot: string,
): Array<{ sessionId: string; turn: number }> {
  const rows = db
    .prepare('SELECT session_id, turn FROM evidence WHERE repo_root = ?')
    .all(repoRoot) as Array<{ session_id: string; turn: number }>
  return rows.map((r) => ({ sessionId: r.session_id, turn: Number(r.turn) }))
}

/** A session's slices, in turn order; only `turn`'s when given. */
export function readSlices(db: DatabaseSync, sessionId: string, turn?: number): EvidenceSlice[] {
  const rows = (
    turn === undefined
      ? db.prepare('SELECT * FROM evidence WHERE session_id = ? ORDER BY turn').all(sessionId)
      : db.prepare('SELECT * FROM evidence WHERE session_id = ? AND turn = ?').all(sessionId, turn)
  ) as Array<Record<string, unknown>>
  return rows.map(rowToSlice)
}

// --- Settings ----------------------------------------------------------------------------------

/** `sessions.evidence` in reeval's settings file; `flagged` when unset. */
export function readEvidenceMode(env: NodeJS.ProcessEnv = process.env): EvidenceMode {
  const path = reevalConfigPath(env)
  if (!existsSync(path)) return 'flagged'
  let raw: unknown
  try {
    raw = parseYaml(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new UsageError(`${path} isn't valid YAML: ${(error as Error).message}`)
  }
  const sessions = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).sessions : null
  const value =
    sessions && typeof sessions === 'object'
      ? (sessions as Record<string, unknown>).evidence
      : undefined
  if (value === undefined || value === null) return 'flagged'
  const mode = EVIDENCE_MODES.find((m) => m === value)
  if (!mode) {
    throw new UsageError(
      `sessions.evidence in ${path} must be ${EVIDENCE_MODES.join(', ')} (got ${JSON.stringify(value)})`,
    )
  }
  return mode
}

/** The evidence mode the settings file sets, for code that must not throw: `flagged` on a bad one. */
export function configuredEvidenceMode(env: NodeJS.ProcessEnv = process.env): EvidenceMode {
  try {
    return readEvidenceMode(env)
  } catch {
    return 'flagged'
  }
}

/** Claude Code's default `cleanupPeriodDays`: transcripts older than this are deleted. */
export const CLAUDE_DEFAULT_CLEANUP_DAYS = 30

/**
 * A warning when Claude Code deletes transcripts sooner than reeval keeps sessions, so pointers
 * into them stop working (and with `pointers`, nothing is left to read). Null when it doesn't.
 */
export function transcriptRetentionWarning(
  claudeConfigDir: string,
  retentionDays: number,
  mode: EvidenceMode,
): string | null {
  if (mode === 'off') return null
  let days = CLAUDE_DEFAULT_CLEANUP_DAYS
  try {
    const settings = JSON.parse(readFileSync(join(claudeConfigDir, 'settings.json'), 'utf8'))
    if (typeof settings?.cleanupPeriodDays === 'number') days = settings.cleanupPeriodDays
  } catch {}
  const keeps = retentionDays === 0 ? Number.POSITIVE_INFINITY : retentionDays
  if (days >= keeps) return null
  const what =
    mode === 'flagged'
      ? 'Flagged turns keep a copied slice, but pointers into older transcripts stop working.'
      : 'With sessions.evidence: pointers, their evidence is gone with them.'
  return `Claude Code deletes transcripts after ${days} days (cleanupPeriodDays) and reeval keeps sessions for ${retentionDays === 0 ? 'ever' : `${retentionDays} days`}. ${what} Raise cleanupPeriodDays in ${join(claudeConfigDir, 'settings.json')} to keep them.`
}
