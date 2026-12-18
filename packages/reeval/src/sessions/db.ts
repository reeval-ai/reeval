// Metadata-only SQLite store for `reeval sessions`, built on Node 22's `node:sqlite`.
// Zero runtime dependencies. Never stores prompt text, assistant prose, tool outputs, or file contents.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { UsageError } from '../errors.ts'
import { ownRequire } from '../root.ts'
import { sessionsDbPath } from './paths.ts'
import { estimateSessionCostUsd, loadSessionPricer, type SessionPricer } from './pricing.ts'
import {
  type ContextFileKind,
  type ContextFileSnapshot,
  type ContextSnapshot,
  type CorrectionRule,
  FAILURE_KINDS,
  type FailureKind,
  type ModelUsage,
  type NormalizedEvent,
  type PromptLength,
  type SessionAgentRecord,
  type SessionEventType,
  type SessionHarness,
  type SessionRecord,
  type SessionSubagentUsage,
  type SessionTurnRecord,
} from './types.ts'

const SESSIONS_DB_SCHEMA_VERSION = '1'
const SQLITE_NODE = '22.16.0'

/**
 * The version of the rules a session's times (its duration, turns' and calls' active times) were
 * measured by, stored as `sessions.time_rules`. Raise it when those rules change, so the sessions
 * measured by older ones are measured again the next time they're read.
 */
export const SESSION_TIME_RULES = 1

/** Columns added for the signals derived at scan time, as `[name, type]`. */
const EVENT_SIGNAL_COLUMNS = [
  ['failure_kind', 'TEXT'],
  ['cwd', 'TEXT'],
  ['entry_ref', 'TEXT'],
] as const
const TURN_SIGNAL_COLUMNS = [
  ['interrupted', 'INTEGER'],
  ['rejected_calls', 'INTEGER'],
  ['corrected', 'INTEGER'],
  ['corrected_rule', 'TEXT'],
  ['prompt_length', 'TEXT'],
  ['prompt_names_path', 'INTEGER'],
  ['prompt_links_issue', 'INTEGER'],
  ['entry_ref', 'TEXT'],
] as const

const bit = (v: boolean | undefined): number | null => (v === undefined ? null : v ? 1 : 0)
const optBool = (v: unknown): boolean | undefined =>
  v === null || v === undefined ? undefined : Number(v) === 1

function nodeAtLeast(version: string, min = SQLITE_NODE): boolean {
  const [a = 0, b = 0, c = 0] = version.replace(/^v/, '').split('.').map(Number)
  const [x = 0, y = 0, z = 0] = min.split('.').map(Number)
  return a !== x ? a > x : b !== y ? b > y : c >= z
}

export function loadSqlite(): typeof import('node:sqlite') {
  if (!nodeAtLeast(process.versions.node)) {
    throw new UsageError(
      `reeval sessions needs Node ${SQLITE_NODE} or later for node:sqlite (this is Node ${process.versions.node}).`,
    )
  }
  const emit = process.emitWarning
  // Suppress only Node 22's experimental SQLite notice; other warnings still print.
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === 'string' ? warning : warning.message
    if (/SQLite/.test(text)) return
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest)
  }) as typeof process.emitWarning
  try {
    return ownRequire('node:sqlite')
  } finally {
    process.emitWarning = emit
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_snapshots (
  hash TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  git_sha TEXT,
  git_branch TEXT,
  eager_tokens_claude INTEGER NOT NULL,
  eager_tokens_cursor INTEGER NOT NULL,
  lazy_tokens INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  captured_at TEXT NOT NULL,
  PRIMARY KEY (repo_root, hash)
);

CREATE TABLE IF NOT EXISTS context_files (
  repo_root TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  lines INTEGER NOT NULL,
  eager_tokens_claude INTEGER NOT NULL,
  eager_tokens_cursor INTEGER NOT NULL,
  lazy_tokens INTEGER NOT NULL,
  always_apply INTEGER,
  globs TEXT,
  skill_name TEXT,
  PRIMARY KEY (repo_root, snapshot_hash, path)
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  worktree_path TEXT,
  harness TEXT NOT NULL,
  model TEXT,
  title TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  git_sha TEXT,
  git_branch TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  turn1_input_tokens INTEGER,
  cost_usd REAL,
  -- 'recorded' (the harness reported it); NULL with no cost. Estimates are priced when sessions
  -- are read and never stored, so a row with 'estimated' is read as having no cost.
  cost_source TEXT,
  -- JSON array of the session's tokens by model and speed, to price it when it's read.
  model_usage TEXT,
  bundle_hash_start TEXT,
  bundle_hash_end TEXT,
  bundle_modified INTEGER NOT NULL DEFAULT 0,
  eager_tokens INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_available INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  pre_compacts INTEGER NOT NULL DEFAULT 0,
  subagent_count INTEGER NOT NULL DEFAULT 0,
  subagent_usage TEXT,
  updated_at TEXT NOT NULL,
  -- The SESSION_TIME_RULES its times were measured by; NULL when an older reeval measured them.
  time_rules INTEGER,
  -- 'transcript' when read from the harness's files on disk; NULL when hooks recorded it.
  source TEXT,
  -- 'usage_export' or 'none' (see SessionUsageSource); NULL when the harness recorded them.
  usage_source TEXT
);

-- One transcript or store entry a repository's scan read, so an unchanged one is skipped next
-- time. Per repository: a scan also records the files it found belong to another one.
CREATE TABLE IF NOT EXISTS scan_sources (
  path TEXT NOT NULL,
  harness TEXT NOT NULL,
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  PRIMARY KEY (repo_root, path)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  ts TEXT NOT NULL,
  turn INTEGER,
  path TEXT,
  tool TEXT,
  command TEXT,
  program TEXT,
  detail TEXT,
  exit_code INTEGER,
  ok INTEGER,
  skill_name TEXT,
  load_reason TEXT,
  line_offset INTEGER,
  line_limit INTEGER,
  est_tokens INTEGER,
  is_lazy_doc INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  agent_id TEXT,
  error_sig TEXT,
  failure_kind TEXT,
  cwd TEXT,
  entry_ref TEXT
);

CREATE TABLE IF NOT EXISTS session_turns (
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  turn INTEGER NOT NULL,
  started_at TEXT,
  active_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  interrupted INTEGER,
  rejected_calls INTEGER,
  corrected INTEGER,
  corrected_rule TEXT,
  prompt_length TEXT,
  prompt_names_path INTEGER,
  prompt_links_issue INTEGER,
  entry_ref TEXT,
  PRIMARY KEY (session_id, turn)
);

CREATE TABLE IF NOT EXISTS session_agents (
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  parent_agent_id TEXT,
  spawn_tool_use_id TEXT,
  agent_type TEXT,
  description TEXT,
  model TEXT,
  depth INTEGER NOT NULL DEFAULT 1,
  background INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
  -- 0 when the harness didn't report the subagent's tokens: its token columns are 0, not counts.
  tokens_reported INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (session_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_repo_started ON sessions (repo_root, started_at);
CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events (session_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_repo_type ON events (repo_root, type);
`

/**
 * What each table of the sessions database holds, for its schema snapshot (schema/sessions-db.json)
 * and reference docs. A new table needs an entry here.
 */
export const SESSIONS_DB_TABLES: Record<string, string> = {
  meta: "The database's own settings, such as `schema_version`.",
  context_snapshots:
    "A repository's context files (rules, skills, MCP config, docs) at one point, by content hash.",
  context_files: 'One file of a context snapshot, with its size and token estimates.',
  sessions: 'One Claude Code or Cursor session: its repository, model, times, tokens and cost.',
  scan_sources:
    'A transcript or store file a scan read, with its fingerprint, so an unchanged one is skipped.',
  events:
    'One thing a session did, in order: a file read or edit, a tool call, a shell command, a skill load. Metadata only, never prompts, file contents or tool output.',
  session_turns: 'One turn of a session: when it started, its active time and its tokens.',
  session_agents: 'One subagent a session spawned, with its parent, times and tokens.',
  cursor_usage_rows: "One request from a Cursor usage export (cursor.com's billed usage).",
  cursor_usage_ranges: 'A time window that stored Cursor usage exports cover.',
  cursor_usage_state: 'The last Cursor usage download: when it ran and how it ended.',
}

function isSessionsSchemaCurrent(db: DatabaseSync): boolean {
  try {
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | { value?: string }
      | undefined
    if (meta?.value !== SESSIONS_DB_SCHEMA_VERSION) return false
  } catch {
    return false
  }
  const hasAll = (table: string, required: readonly string[]) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
    return required.every((name) => cols.some((c) => c.name === name))
  }
  return (
    hasAll('sessions', [
      'title',
      'worktree_path',
      'subagent_count',
      'subagent_usage',
      'time_rules',
      'cost_source',
      'model_usage',
      'source',
      'usage_source',
    ]) &&
    hasAll('session_agents', ['tokens_reported']) &&
    hasAll('events', [
      'detail',
      'agent_id',
      'error_sig',
      ...EVENT_SIGNAL_COLUMNS.map(([c]) => c),
    ]) &&
    hasAll('session_turns', ['active_ms', ...TURN_SIGNAL_COLUMNS.map(([c]) => c)])
  )
}

/** Opens (and initializes if needed) the global metadata-only SQLite database. */
export function openSessionsDb(dbPath = sessionsDbPath()): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const { DatabaseSync } = loadSqlite()
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
  if (isSessionsSchemaCurrent(db)) return db

  // Run schema creation and additive column migrations under an immediate write lock so
  // concurrent hooks opening an older database cannot race on duplicate `ALTER TABLE` statements.
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(SCHEMA_SQL)
    const cols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name?: string }>
    if (!cols.some((c) => c.name === 'title')) {
      db.exec('ALTER TABLE sessions ADD COLUMN title TEXT')
    }
    if (!cols.some((c) => c.name === 'worktree_path')) {
      db.exec('ALTER TABLE sessions ADD COLUMN worktree_path TEXT')
    }
    if (!cols.some((c) => c.name === 'subagent_count')) {
      db.exec('ALTER TABLE sessions ADD COLUMN subagent_count INTEGER NOT NULL DEFAULT 0')
    }
    if (!cols.some((c) => c.name === 'subagent_usage')) {
      db.exec('ALTER TABLE sessions ADD COLUMN subagent_usage TEXT')
    }
    if (!cols.some((c) => c.name === 'time_rules')) {
      db.exec('ALTER TABLE sessions ADD COLUMN time_rules INTEGER')
    }
    if (!cols.some((c) => c.name === 'cost_source')) {
      db.exec('ALTER TABLE sessions ADD COLUMN cost_source TEXT')
      // Every cost stored before this column came from the harness.
      db.exec("UPDATE sessions SET cost_source = 'recorded' WHERE cost_usd IS NOT NULL")
    }
    if (!cols.some((c) => c.name === 'model_usage')) {
      db.exec('ALTER TABLE sessions ADD COLUMN model_usage TEXT')
    }
    if (!cols.some((c) => c.name === 'source')) {
      db.exec('ALTER TABLE sessions ADD COLUMN source TEXT')
    }
    if (!cols.some((c) => c.name === 'usage_source')) {
      db.exec('ALTER TABLE sessions ADD COLUMN usage_source TEXT')
    }
    const agentCols = db.prepare('PRAGMA table_info(session_agents)').all() as Array<{
      name?: string
    }>
    if (!agentCols.some((c) => c.name === 'tokens_reported')) {
      db.exec('ALTER TABLE session_agents ADD COLUMN tokens_reported INTEGER NOT NULL DEFAULT 1')
    }
    const eventCols = db.prepare('PRAGMA table_info(events)').all() as Array<{ name?: string }>
    if (!eventCols.some((c) => c.name === 'detail')) {
      db.exec('ALTER TABLE events ADD COLUMN detail TEXT')
    }
    if (!eventCols.some((c) => c.name === 'agent_id')) {
      db.exec('ALTER TABLE events ADD COLUMN agent_id TEXT')
    }
    if (!eventCols.some((c) => c.name === 'error_sig')) {
      db.exec('ALTER TABLE events ADD COLUMN error_sig TEXT')
    }
    for (const [name, type] of EVENT_SIGNAL_COLUMNS) {
      if (!eventCols.some((c) => c.name === name)) {
        db.exec(`ALTER TABLE events ADD COLUMN ${name} ${type}`)
      }
    }
    const turnCols = db.prepare('PRAGMA table_info(session_turns)').all() as Array<{
      name?: string
    }>
    for (const [name, type] of TURN_SIGNAL_COLUMNS) {
      if (!turnCols.some((c) => c.name === name)) {
        db.exec(`ALTER TABLE session_turns ADD COLUMN ${name} ${type}`)
      }
    }
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'schema_version',
      SESSIONS_DB_SCHEMA_VERSION,
    )
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
  return db
}

/** Deduplicates and stores a context snapshot by `(repo_root, hash)`. */
export function saveContextSnapshot(
  db: DatabaseSync,
  snapshot: ContextSnapshot,
  capturedAt = new Date().toISOString(),
): void {
  const existing = db
    .prepare('SELECT 1 FROM context_snapshots WHERE repo_root = ? AND hash = ?')
    .get(snapshot.repoRoot, snapshot.hash)
  if (existing) return

  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(
      `INSERT OR IGNORE INTO context_snapshots (
        hash, repo_root, git_sha, git_branch,
        eager_tokens_claude, eager_tokens_cursor, lazy_tokens, file_count, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      snapshot.hash,
      snapshot.repoRoot,
      snapshot.gitSha,
      snapshot.gitBranch,
      snapshot.eagerTokensClaude,
      snapshot.eagerTokensCursor,
      snapshot.lazyTokens,
      snapshot.fileCount,
      capturedAt,
    )

    const insertFile = db.prepare(
      `INSERT OR IGNORE INTO context_files (
        repo_root, snapshot_hash, path, kind, sha256, bytes, lines,
        eager_tokens_claude, eager_tokens_cursor, lazy_tokens,
        always_apply, globs, skill_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const file of snapshot.files) {
      insertFile.run(
        snapshot.repoRoot,
        snapshot.hash,
        file.path,
        file.kind,
        file.sha256,
        file.bytes,
        file.lines,
        file.eagerTokensClaude,
        file.eagerTokensCursor,
        file.lazyTokens,
        file.alwaysApply === undefined ? null : file.alwaysApply ? 1 : 0,
        file.globs ? JSON.stringify(file.globs) : null,
        file.skillName ?? null,
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

/** Reads the files recorded under a specific `(repo_root, snapshot_hash)`. */
export function readSnapshotFiles(
  db: DatabaseSync,
  repoRoot: string,
  snapshotHash: string,
): ContextFileSnapshot[] {
  const rows = db
    .prepare(
      `SELECT path, kind, sha256, bytes, lines,
              eager_tokens_claude, eager_tokens_cursor, lazy_tokens,
              always_apply, globs, skill_name
       FROM context_files
       WHERE repo_root = ? AND snapshot_hash = ?
       ORDER BY path`,
    )
    .all(repoRoot, snapshotHash) as Array<Record<string, unknown>>

  return rows.map((r) => ({
    path: String(r.path),
    kind: r.kind as ContextFileKind,
    sha256: String(r.sha256),
    bytes: Number(r.bytes),
    lines: Number(r.lines),
    eagerTokensClaude: Number(r.eager_tokens_claude),
    eagerTokensCursor: Number(r.eager_tokens_cursor),
    lazyTokens: Number(r.lazy_tokens),
    ...(r.always_apply !== null ? { alwaysApply: Number(r.always_apply) === 1 } : {}),
    ...(typeof r.globs === 'string' ? { globs: JSON.parse(r.globs) as string[] } : {}),
    ...(typeof r.skill_name === 'string' ? { skillName: r.skill_name } : {}),
  }))
}

/** Returns the most recently captured snapshot hash for `repoRoot`, or null. */
export function readLatestSnapshotHash(db: DatabaseSync, repoRoot: string): string | null {
  const row = db
    .prepare(
      `SELECT hash FROM context_snapshots
       WHERE repo_root = ?
       ORDER BY captured_at DESC
       LIMIT 1`,
    )
    .get(repoRoot) as { hash?: string } | undefined
  return row?.hash ?? null
}

/**
 * A stored row as a session. With `pricer`, a session with no recorded cost gets one estimated
 * from its tokens at today's prices, so a price change reaches every session.
 */
function rowToSession(r: Record<string, unknown>, pricer?: () => SessionPricer): SessionRecord {
  const session = storedSession(r)
  // A session whose tokens are unknown has no cost to estimate.
  if (session.costUsd !== null || !pricer || session.usageSource === 'none') return session
  const costUsd = estimateSessionCostUsd(session, pricer())
  return costUsd === null ? session : { ...session, costUsd, costSource: 'estimated' }
}

const isModelUsage = (u: unknown): u is ModelUsage => {
  if (!u || typeof u !== 'object') return false
  const usage = u as Record<string, unknown>
  return (
    (usage.model === null || typeof usage.model === 'string') &&
    typeof usage.fast === 'boolean' &&
    ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'].every(
      (k) => typeof usage[k] === 'number',
    )
  )
}

/** The stored `model_usage`; null when there's none or it isn't a list of usages. */
function storedModelUsage(value: unknown): ModelUsage[] | null {
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) && parsed.every(isModelUsage) ? parsed : null
  } catch {
    return null
  }
}

/** A row as stored. A cost an earlier reeval stored as `estimated` is read as no cost. */
function storedSession(r: Record<string, unknown>): SessionRecord {
  const costUsd =
    typeof r.cost_usd === 'number' && r.cost_source !== 'estimated' ? r.cost_usd : null
  return {
    sessionId: String(r.session_id),
    repoRoot: String(r.repo_root),
    worktreePath: typeof r.worktree_path === 'string' ? r.worktree_path : null,
    harness: r.harness as SessionHarness,
    model: typeof r.model === 'string' ? r.model : null,
    title: typeof r.title === 'string' ? r.title : null,
    startedAt: String(r.started_at),
    endedAt: typeof r.ended_at === 'string' ? r.ended_at : null,
    durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : null,
    gitSha: typeof r.git_sha === 'string' ? r.git_sha : null,
    gitBranch: typeof r.git_branch === 'string' ? r.git_branch : null,
    turns: Number(r.turns ?? 0),
    inputTokens: Number(r.input_tokens ?? 0),
    outputTokens: Number(r.output_tokens ?? 0),
    cacheReadTokens: Number(r.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
    turn1InputTokens: typeof r.turn1_input_tokens === 'number' ? r.turn1_input_tokens : null,
    costUsd,
    costSource: costUsd === null ? null : 'recorded',
    modelUsage: storedModelUsage(r.model_usage),
    bundleHashStart: typeof r.bundle_hash_start === 'string' ? r.bundle_hash_start : null,
    bundleHashEnd: typeof r.bundle_hash_end === 'string' ? r.bundle_hash_end : null,
    bundleModified: Number(r.bundle_modified ?? 0) === 1,
    eagerTokens: Number(r.eager_tokens ?? 0),
    lazyTokensAvailable: Number(r.lazy_tokens_available ?? 0),
    lazyTokensRead: Number(r.lazy_tokens_read ?? 0),
    toolCalls: Number(r.tool_calls ?? 0),
    toolErrors: Number(r.tool_errors ?? 0),
    preCompacts: Number(r.pre_compacts ?? 0),
    subagentCount: Number(r.subagent_count ?? 0),
    subagentUsage: SUBAGENT_USAGES.find((u) => u === r.subagent_usage) ?? null,
    source: r.source === 'transcript' ? 'transcript' : 'hook',
    usageSource:
      r.usage_source === 'usage_export' || r.usage_source === 'none' ? r.usage_source : 'harness',
    updatedAt: String(r.updated_at),
  }
}

function rowToEvent(r: Record<string, unknown>): NormalizedEvent {
  return {
    type: r.type as SessionEventType,
    ts: String(r.ts),
    ...(typeof r.turn === 'number' ? { turn: r.turn } : {}),
    ...(typeof r.path === 'string' ? { path: r.path } : {}),
    ...(typeof r.tool === 'string' ? { tool: r.tool } : {}),
    ...(typeof r.command === 'string' ? { command: r.command } : {}),
    ...(typeof r.program === 'string' ? { program: r.program } : {}),
    ...(typeof r.detail === 'string' ? { detail: r.detail } : {}),
    ...(r.exit_code !== null && r.exit_code !== undefined ? { exitCode: Number(r.exit_code) } : {}),
    ...(r.ok !== null && r.ok !== undefined ? { ok: Number(r.ok) === 1 } : {}),
    ...(typeof r.error_sig === 'string' ? { errorSig: r.error_sig } : {}),
    ...(typeof r.failure_kind === 'string' && FAILURE_KINDS.includes(r.failure_kind as FailureKind)
      ? { failureKind: r.failure_kind as FailureKind }
      : {}),
    ...(typeof r.cwd === 'string' ? { cwd: r.cwd } : {}),
    ...(typeof r.entry_ref === 'string' ? { entryRef: r.entry_ref } : {}),
    ...(typeof r.skill_name === 'string' ? { skillName: r.skill_name } : {}),
    ...(typeof r.load_reason === 'string' ? { loadReason: r.load_reason } : {}),
    ...(typeof r.line_offset === 'number' ? { lineOffset: r.line_offset } : {}),
    ...(typeof r.line_limit === 'number' ? { lineLimit: r.line_limit } : {}),
    ...(typeof r.est_tokens === 'number' ? { estTokens: r.est_tokens } : {}),
    ...(Number(r.is_lazy_doc ?? 0) === 1 ? { isLazyDoc: true } : {}),
    ...(typeof r.duration_ms === 'number' ? { durationMs: r.duration_ms } : {}),
    ...(typeof r.agent_id === 'string' ? { agentId: r.agent_id } : {}),
  }
}

const optionalString = (v: unknown): string | null => (typeof v === 'string' ? v : null)

const SUBAGENT_USAGES: readonly SessionSubagentUsage[] = ['counted', 'missing', 'unknown']

function rowToAgent(r: Record<string, unknown>): SessionAgentRecord {
  const tokens = (v: unknown) => (Number(r.tokens_reported ?? 1) === 1 ? Number(v ?? 0) : null)
  return {
    sessionId: String(r.session_id),
    agentId: String(r.agent_id),
    parentAgentId: optionalString(r.parent_agent_id),
    spawnToolUseId: optionalString(r.spawn_tool_use_id),
    agentType: optionalString(r.agent_type),
    description: optionalString(r.description),
    model: optionalString(r.model),
    depth: Number(r.depth ?? 1),
    background: Number(r.background ?? 0) === 1,
    finished: Number(r.finished ?? 0) === 1,
    startedAt: optionalString(r.started_at),
    endedAt: optionalString(r.ended_at),
    durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : null,
    inputTokens: tokens(r.input_tokens),
    outputTokens: tokens(r.output_tokens),
    cacheReadTokens: tokens(r.cache_read_tokens),
    cacheWriteTokens: tokens(r.cache_write_tokens),
    toolCalls: Number(r.tool_calls ?? 0),
    toolErrors: Number(r.tool_errors ?? 0),
    lazyTokensRead: Number(r.lazy_tokens_read ?? 0),
  }
}

export function getSession(db: DatabaseSync, sessionId: string): SessionRecord | null {
  const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as
    | Record<string, unknown>
    | undefined
  return row ? rowToSession(row) : null
}

/** Finds a session by exact id or unique prefix within `repoRoot`. */
export function findSessionByIdOrPrefix(
  db: DatabaseSync,
  repoRoot: string,
  ref: string,
): { session: SessionRecord } | { error: string } {
  const exact = db
    .prepare('SELECT * FROM sessions WHERE repo_root = ? AND session_id = ?')
    .get(repoRoot, ref) as Record<string, unknown> | undefined
  if (exact) return { session: rowToSession(exact) }

  const matches = db
    .prepare(
      `SELECT * FROM sessions
       WHERE repo_root = ? AND session_id LIKE ? ESCAPE '\\'
       ORDER BY started_at DESC
       LIMIT 5`,
    )
    .all(repoRoot, `${ref.replace(/[\\%_]/g, '\\$&')}%`) as Array<Record<string, unknown>>

  if (matches.length === 1) return { session: rowToSession(matches[0] as Record<string, unknown>) }
  if (matches.length > 1) {
    const ids = matches.map((m) => String(m.session_id)).join(', ')
    return { error: `Session prefix "${ref}" matches multiple sessions: ${ids}` }
  }
  return { error: `No session matching "${ref}" in ${repoRoot}` }
}

function deleteSessionsInTx(db: DatabaseSync, sessionIds: readonly string[]): void {
  if (!sessionIds.length) return
  const placeholders = sessionIds.map(() => '?').join(', ')
  for (const table of ['events', 'session_agents', 'session_turns', 'sessions']) {
    db.prepare(`DELETE FROM ${table} WHERE session_id IN (${placeholders})`).run(...sessionIds)
  }
}

/**
 * Atomically upserts a session and replaces its normalized events (idempotent on re-parse). With
 * `agents`, the session's subagent rows are replaced too; without, they're left as they are. With
 * `deleteOrphanIds`, any listed orphan session rows (and their events/subagents) are removed in the
 * same transaction. With a non-empty `turns`, the session's per-turn rows are replaced; otherwise
 * they're left as they are. A caller passes `turns` (even empty) when it measured the session's
 * times, which marks them measured by the current `SESSION_TIME_RULES`; a new row is marked too.
 * An estimated cost is never stored: sessions are priced when read.
 */
export function upsertSessionWithEvents(
  db: DatabaseSync,
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  agents?: readonly SessionAgentRecord[],
  deleteOrphanIds?: readonly string[],
  turns?: readonly SessionTurnRecord[],
): void {
  const recordedCostUsd = session.costSource === 'estimated' ? null : session.costUsd
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(
      `INSERT INTO sessions (
        session_id, repo_root, worktree_path, harness, model, title, started_at, ended_at, duration_ms,
        git_sha, git_branch, turns,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, turn1_input_tokens,
        cost_usd, cost_source, model_usage, bundle_hash_start, bundle_hash_end, bundle_modified,
        eager_tokens, lazy_tokens_available, lazy_tokens_read,
        tool_calls, tool_errors, pre_compacts, subagent_count, subagent_usage, updated_at,
        time_rules, source, usage_source
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?
      )
      ON CONFLICT(session_id) DO UPDATE SET
        repo_root = excluded.repo_root,
        worktree_path = COALESCE(excluded.worktree_path, sessions.worktree_path),
        harness = excluded.harness,
        model = COALESCE(excluded.model, sessions.model),
        title = COALESCE(sessions.title, excluded.title),
        started_at = COALESCE(sessions.started_at, excluded.started_at),
        ended_at = COALESCE(excluded.ended_at, sessions.ended_at),
        duration_ms = excluded.duration_ms,
        git_sha = COALESCE(sessions.git_sha, excluded.git_sha),
        git_branch = COALESCE(sessions.git_branch, excluded.git_branch),
        turns = excluded.turns,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        turn1_input_tokens = COALESCE(excluded.turn1_input_tokens, sessions.turn1_input_tokens),
        -- Only a cost the harness recorded is stored, and a newer one replaces it. A stored
        -- estimate is dropped; a cost stored with no source (by a reeval without the column) was
        -- recorded.
        cost_usd = CASE
          WHEN excluded.cost_usd IS NOT NULL THEN excluded.cost_usd
          WHEN sessions.cost_source IS 'estimated' THEN NULL
          ELSE sessions.cost_usd END,
        cost_source = CASE
          WHEN excluded.cost_usd IS NOT NULL THEN 'recorded'
          WHEN sessions.cost_usd IS NULL OR sessions.cost_source IS 'estimated' THEN NULL
          ELSE 'recorded' END,
        model_usage = COALESCE(excluded.model_usage, sessions.model_usage),
        bundle_hash_start = COALESCE(sessions.bundle_hash_start, excluded.bundle_hash_start),
        bundle_hash_end = COALESCE(excluded.bundle_hash_end, sessions.bundle_hash_end),
        bundle_modified = MAX(sessions.bundle_modified, excluded.bundle_modified),
        eager_tokens = CASE WHEN excluded.eager_tokens > 0 THEN excluded.eager_tokens ELSE sessions.eager_tokens END,
        lazy_tokens_available = CASE WHEN excluded.lazy_tokens_available > 0 THEN excluded.lazy_tokens_available ELSE sessions.lazy_tokens_available END,
        lazy_tokens_read = excluded.lazy_tokens_read,
        tool_calls = excluded.tool_calls,
        tool_errors = excluded.tool_errors,
        pre_compacts = MAX(sessions.pre_compacts, excluded.pre_compacts),
        subagent_count = excluded.subagent_count,
        subagent_usage = excluded.subagent_usage,
        updated_at = excluded.updated_at,
        source = excluded.source,
        usage_source = excluded.usage_source,
        time_rules = CASE WHEN ? THEN excluded.time_rules ELSE sessions.time_rules END`,
    ).run(
      session.sessionId,
      session.repoRoot,
      session.worktreePath ?? null,
      session.harness,
      session.model,
      session.title ?? null,
      session.startedAt,
      session.endedAt,
      session.durationMs,
      session.gitSha,
      session.gitBranch,
      session.turns,
      session.inputTokens,
      session.outputTokens,
      session.cacheReadTokens,
      session.cacheWriteTokens,
      session.turn1InputTokens,
      recordedCostUsd,
      recordedCostUsd === null ? null : 'recorded',
      session.modelUsage?.length ? JSON.stringify(session.modelUsage) : null,
      session.bundleHashStart,
      session.bundleHashEnd,
      session.bundleModified ? 1 : 0,
      session.eagerTokens,
      session.lazyTokensAvailable,
      session.lazyTokensRead,
      session.toolCalls,
      session.toolErrors,
      session.preCompacts,
      session.subagentCount ?? 0,
      session.subagentUsage ?? null,
      session.updatedAt,
      SESSION_TIME_RULES,
      session.source === 'transcript' ? 'transcript' : null,
      session.usageSource === 'usage_export' || session.usageSource === 'none'
        ? session.usageSource
        : null,
      turns !== undefined ? 1 : 0,
    )

    db.prepare('DELETE FROM events WHERE session_id = ?').run(session.sessionId)
    const insertEvent = db.prepare(
      `INSERT INTO events (
        session_id, repo_root, seq, type, ts, turn, path, tool, command, program, detail,
        exit_code, ok, skill_name, load_reason, line_offset, line_limit,
        est_tokens, is_lazy_doc, duration_ms, agent_id, error_sig, failure_kind, cwd, entry_ref
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (let i = 0; i < events.length; i++) {
      const e = events[i] as NormalizedEvent
      insertEvent.run(
        session.sessionId,
        session.repoRoot,
        i,
        e.type,
        e.ts,
        e.turn ?? null,
        e.path ?? null,
        e.tool ?? null,
        e.command ?? null,
        e.program ?? null,
        e.detail ?? null,
        e.exitCode ?? null,
        e.ok === undefined || e.ok === null ? null : e.ok ? 1 : 0,
        e.skillName ?? null,
        e.loadReason ?? null,
        e.lineOffset ?? null,
        e.lineLimit ?? null,
        e.estTokens ?? null,
        e.isLazyDoc ? 1 : 0,
        e.durationMs ?? null,
        e.agentId ?? null,
        e.errorSig ?? null,
        e.failureKind ?? null,
        e.cwd ?? null,
        e.entryRef ?? null,
      )
    }
    if (turns?.length) {
      db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(session.sessionId)
      const insertTurn = db.prepare(
        `INSERT INTO session_turns (
          session_id, repo_root, turn, started_at, active_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          interrupted, rejected_calls, corrected, corrected_rule,
          prompt_length, prompt_names_path, prompt_links_issue, entry_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const t of turns) {
        insertTurn.run(
          session.sessionId,
          session.repoRoot,
          t.turn,
          t.startedAt,
          t.activeMs,
          t.inputTokens,
          t.outputTokens,
          t.cacheReadTokens,
          t.cacheWriteTokens,
          bit(t.interrupted),
          t.rejectedCalls ?? null,
          bit(t.corrected),
          t.correctedRule ?? null,
          t.promptLength ?? null,
          bit(t.promptNamesPath),
          bit(t.promptLinksIssue),
          t.entryRef ?? null,
        )
      }
    }
    if (agents) {
      db.prepare('DELETE FROM session_agents WHERE session_id = ?').run(session.sessionId)
      const insertAgent = db.prepare(
        `INSERT INTO session_agents (
          session_id, agent_id, repo_root, parent_agent_id, spawn_tool_use_id, agent_type,
          description, model, depth, background, finished, started_at, ended_at, duration_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          tool_calls, tool_errors, lazy_tokens_read, tokens_reported
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const a of agents) {
        insertAgent.run(
          session.sessionId,
          a.agentId,
          session.repoRoot,
          a.parentAgentId,
          a.spawnToolUseId,
          a.agentType,
          a.description,
          a.model,
          a.depth,
          a.background ? 1 : 0,
          a.finished ? 1 : 0,
          a.startedAt,
          a.endedAt,
          a.durationMs,
          a.inputTokens ?? 0,
          a.outputTokens ?? 0,
          a.cacheReadTokens ?? 0,
          a.cacheWriteTokens ?? 0,
          a.toolCalls,
          a.toolErrors,
          a.lazyTokensRead,
          a.inputTokens === null ? 0 : 1,
        )
      }
    }
    if (deleteOrphanIds?.length) {
      const orphans = deleteOrphanIds.filter((id) => id !== session.sessionId)
      deleteSessionsInTx(db, orphans)
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

/** Atomically removes sessions with their events and subagent rows. */
export function deleteSessions(db: DatabaseSync, sessionIds: readonly string[]): void {
  if (!sessionIds.length) return
  db.exec('BEGIN IMMEDIATE')
  try {
    deleteSessionsInTx(db, sessionIds)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

/**
 * Deletes, in one transaction, every session that ended before `cutoffIso` (in any repository),
 * with everything keyed by its id, and the context snapshots and scan bookkeeping no remaining
 * session uses. Returns the number of sessions deleted.
 */
export function pruneSessionsBefore(db: DatabaseSync, cutoffIso: string): number {
  db.exec('BEGIN IMMEDIATE')
  try {
    const ids = (
      db
        .prepare('SELECT session_id FROM sessions WHERE COALESCE(ended_at, started_at) < ?')
        .all(cutoffIso) as Array<{ session_id: string }>
    ).map((r) => r.session_id)
    db.exec('CREATE TEMP TABLE IF NOT EXISTS pruned_sessions (session_id TEXT PRIMARY KEY)')
    db.exec('DELETE FROM pruned_sessions')
    const mark = db.prepare('INSERT OR IGNORE INTO pruned_sessions (session_id) VALUES (?)')
    for (const id of ids) mark.run(id)
    for (const table of ['events', 'session_agents', 'session_turns', 'sessions']) {
      db.exec(`DELETE FROM ${table} WHERE session_id IN (SELECT session_id FROM pruned_sessions)`)
    }
    // A pruned session's files, and older bookkeeping of files that held no session (drafts,
    // another repository's), whose transcripts the cutoff now skips unread.
    db.prepare(
      `DELETE FROM scan_sources
       WHERE session_id IN (SELECT session_id FROM pruned_sessions)
          OR (scanned_at < ? AND session_id NOT IN (SELECT session_id FROM sessions))`,
    ).run(cutoffIso)
    // Snapshots from before the cutoff that no remaining session started or ended on.
    db.exec('CREATE TEMP TABLE IF NOT EXISTS pruned_snapshots (repo_root TEXT, hash TEXT)')
    db.exec('DELETE FROM pruned_snapshots')
    db.prepare(
      `INSERT INTO pruned_snapshots (repo_root, hash)
       SELECT c.repo_root, c.hash FROM context_snapshots c
       WHERE c.captured_at < ? AND NOT EXISTS (
         SELECT 1 FROM sessions s WHERE s.repo_root = c.repo_root
           AND (s.bundle_hash_start = c.hash OR s.bundle_hash_end = c.hash))`,
    ).run(cutoffIso)
    db.exec(
      `DELETE FROM context_files WHERE EXISTS (SELECT 1 FROM pruned_snapshots p
         WHERE p.repo_root = context_files.repo_root AND p.hash = context_files.snapshot_hash)`,
    )
    db.exec(
      `DELETE FROM context_snapshots WHERE EXISTS (SELECT 1 FROM pruned_snapshots p
         WHERE p.repo_root = context_snapshots.repo_root AND p.hash = context_snapshots.hash)`,
    )
    db.exec('DELETE FROM pruned_snapshots')
    db.exec('DELETE FROM pruned_sessions')
    db.exec('COMMIT')
    return ids.length
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

export function listSessions(
  db: DatabaseSync,
  repoRoot: string,
  options: { sinceIso?: string; untilIso?: string; harness?: SessionHarness } = {},
): SessionRecord[] {
  const clauses = ['repo_root = ?']
  const params: Array<string> = [repoRoot]
  if (options.sinceIso) {
    clauses.push('started_at >= ?')
    params.push(options.sinceIso)
  }
  if (options.untilIso) {
    clauses.push('started_at < ?')
    params.push(options.untilIso)
  }
  if (options.harness) {
    clauses.push('harness = ?')
    params.push(options.harness)
  }
  const rows = db
    .prepare(`SELECT * FROM sessions WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC`)
    .all(...params) as Array<Record<string, unknown>>
  let pricer: SessionPricer | undefined
  const lazyPricer = () => {
    pricer ??= loadSessionPricer()
    return pricer
  }
  return rows.map((row) => rowToSession(row, lazyPricer))
}

export function listSessionEvents(db: DatabaseSync, sessionId: string): NormalizedEvent[] {
  const rows = db
    .prepare('SELECT * FROM events WHERE session_id = ? ORDER BY seq ASC')
    .all(sessionId) as Array<Record<string, unknown>>
  return rows.map(rowToEvent)
}

export function listEventsForSessions(
  db: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, NormalizedEvent[]> {
  const out = new Map<string, NormalizedEvent[]>()
  for (const id of sessionIds) out.set(id, [])
  if (!sessionIds.length) return out
  const placeholders = sessionIds.map(() => '?').join(', ')
  const rows = db
    .prepare(`SELECT * FROM events WHERE session_id IN (${placeholders}) ORDER BY session_id, seq`)
    .all(...sessionIds) as Array<Record<string, unknown>>
  for (const row of rows) {
    const id = String(row.session_id)
    const list = out.get(id)
    if (list) list.push(rowToEvent(row))
  }
  return out
}

/** The subagents each session spawned, in start order, keyed by session id. */
export function listAgentsForSessions(
  db: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, SessionAgentRecord[]> {
  const out = new Map<string, SessionAgentRecord[]>()
  for (const id of sessionIds) out.set(id, [])
  if (!sessionIds.length) return out
  const placeholders = sessionIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT * FROM session_agents WHERE session_id IN (${placeholders})
       ORDER BY session_id, started_at, agent_id`,
    )
    .all(...sessionIds) as Array<Record<string, unknown>>
  for (const row of rows) {
    out.get(String(row.session_id))?.push(rowToAgent(row))
  }
  return out
}

/** Each session's per-turn rows, in turn order, keyed by session id. */
export function listTurnsForSessions(
  db: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, SessionTurnRecord[]> {
  const out = new Map<string, SessionTurnRecord[]>()
  for (const id of sessionIds) out.set(id, [])
  if (!sessionIds.length) return out
  const placeholders = sessionIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT * FROM session_turns WHERE session_id IN (${placeholders}) ORDER BY session_id, turn`,
    )
    .all(...sessionIds) as Array<Record<string, unknown>>
  for (const r of rows) {
    out.get(String(r.session_id))?.push({
      turn: Number(r.turn),
      startedAt: optionalString(r.started_at),
      activeMs: typeof r.active_ms === 'number' ? r.active_ms : null,
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
      ...optionalTurnSignals(r),
    })
  }
  return out
}

/** Repo roots that have recorded sessions, most recently active first. */
export function listRepoRoots(
  db: DatabaseSync,
): Array<{ repoRoot: string; sessions: number; lastStartedAt: string }> {
  const rows = db
    .prepare(
      `SELECT repo_root, COUNT(*) AS n, MAX(started_at) AS last
       FROM sessions GROUP BY repo_root ORDER BY last DESC`,
    )
    .all() as Array<Record<string, unknown>>
  return rows.map((r) => ({
    repoRoot: String(r.repo_root),
    sessions: Number(r.n ?? 0),
    lastStartedAt: String(r.last ?? ''),
  }))
}

/** A transcript or store file a scan read, and what it held. */
export type ScanSource = {
  path: string
  harness: SessionHarness
  sessionId: string
  repoRoot: string
  /** Changes whenever the file, or anything else the session was read from, changes. */
  fingerprint: string
  scannedAt: string
}

export function getScanSource(db: DatabaseSync, repoRoot: string, path: string): ScanSource | null {
  const r = db
    .prepare('SELECT * FROM scan_sources WHERE repo_root = ? AND path = ?')
    .get(repoRoot, path) as Record<string, unknown> | undefined
  if (!r) return null
  return {
    path: String(r.path),
    harness: r.harness as SessionHarness,
    sessionId: String(r.session_id),
    repoRoot: String(r.repo_root),
    fingerprint: String(r.fingerprint),
    scannedAt: String(r.scanned_at),
  }
}

export function saveScanSource(db: DatabaseSync, source: ScanSource): void {
  db.prepare(
    `INSERT OR REPLACE INTO scan_sources (path, harness, session_id, repo_root, fingerprint, scanned_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    source.path,
    source.harness,
    source.sessionId,
    source.repoRoot,
    source.fingerprint,
    source.scannedAt,
  )
}

/** The ids of the repository's sessions hooks recorded (`source` is null). */
export function listHookSessionIds(db: DatabaseSync, repoRoot: string): string[] {
  const rows = db
    .prepare('SELECT session_id FROM sessions WHERE repo_root = ? AND source IS NULL')
    .all(repoRoot) as Array<{ session_id: string }>
  return rows.map((r) => r.session_id)
}

/** The worktree paths this repository's stored sessions ran in, removed worktrees included. */
export function listSessionWorktrees(db: DatabaseSync, repoRoot: string): string[] {
  const rows = db
    .prepare(
      'SELECT DISTINCT worktree_path FROM sessions WHERE repo_root = ? AND worktree_path IS NOT NULL',
    )
    .all(repoRoot) as Array<{ worktree_path: string }>
  return rows.map((r) => r.worktree_path)
}

const CORRECTION_RULES: readonly CorrectionRule[] = ['negation', 'revert', 'repeat']
const PROMPT_LENGTHS: readonly PromptLength[] = ['xs', 's', 'm', 'l', 'xl']

/** A `session_turns` row's derived signals, leaving out the ones it doesn't have. */
function optionalTurnSignals(r: Record<string, unknown>): Partial<SessionTurnRecord> {
  const out: Partial<SessionTurnRecord> = {}
  const interrupted = optBool(r.interrupted)
  if (interrupted !== undefined) out.interrupted = interrupted
  if (typeof r.rejected_calls === 'number') out.rejectedCalls = r.rejected_calls
  const corrected = optBool(r.corrected)
  if (corrected !== undefined) out.corrected = corrected
  const rule = CORRECTION_RULES.find((x) => x === r.corrected_rule)
  if (rule) out.correctedRule = rule
  const length = PROMPT_LENGTHS.find((x) => x === r.prompt_length)
  if (length) out.promptLength = length
  const namesPath = optBool(r.prompt_names_path)
  if (namesPath !== undefined) out.promptNamesPath = namesPath
  const linksIssue = optBool(r.prompt_links_issue)
  if (linksIssue !== undefined) out.promptLinksIssue = linksIssue
  if (typeof r.entry_ref === 'string') out.entryRef = r.entry_ref
  return out
}
