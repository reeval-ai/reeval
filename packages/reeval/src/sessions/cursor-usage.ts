// Cursor's own billed usage, from the usage export on cursor.com/dashboard/usage, as a total to
// check recorded Cursor sessions against. Cursor's hooks report no subagent usage, so recorded
// totals are a lower bound; the export has one billed row per request, subagents included, but no
// conversation id, so it is compared as a whole and never matched to a session.
//
// Rows keep only the date, kind, model, token split and cost. The Cursor app's session token is
// read from its state database per download, sent only in the request's cookie, and never stored
// or printed.
import { execFile } from 'node:child_process'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { UsageError } from '../errors.ts'
import { plural } from '../text.ts'
import type { Colors } from '../ui/colors.ts'
import { loadSqlite } from './db.ts'

const EXPORT_URL = 'https://cursor.com/api/dashboard/export-usage-events-csv'
const ACCESS_TOKEN_KEY = 'cursorAuth/accessToken'
const SAFE_STORAGE_PREFIX = 'cursor-safe-storage:'
const SAFE_STORAGE_SERVICE = 'Cursor Safe Storage'
/** Cursor 3.27's keychain account is `Cursor Key`; older Electron builds used `Cursor`. */
const SAFE_STORAGE_ACCOUNTS = ['Cursor Key', 'Cursor'] as const
const DOWNLOAD_TIMEOUT_MS = 60_000
/** A macOS keychain prompt waits on the user's password. */
const KEYCHAIN_TIMEOUT_MS = 120_000
/** Without a usable `Retry-After`, a 429 waits five minutes, and never less than one. */
const DEFAULT_RETRY_AFTER_S = 300
const MIN_RETRY_AFTER_S = 60

/** The export's columns that a row needs, by header name. */
const COLUMNS = {
  date: 'Date',
  kind: 'Kind',
  model: 'Model',
  maxMode: 'Max Mode',
  cacheWrite: 'Input (w/ Cache Write)',
  input: 'Input (w/o Cache Write)',
  cacheRead: 'Cache Read',
  output: 'Output Tokens',
  total: 'Total Tokens',
  cost: 'Cost',
} as const
const REQUIRED_COLUMNS = [
  'date',
  'model',
  'cacheWrite',
  'input',
  'cacheRead',
  'output',
  'cost',
] as const

/** One billed request from the export. */
export type CursorUsageRow = {
  /** ISO instant. */
  ts: string
  kind: string
  model: string
  maxMode: string
  inputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  outputTokens: number
  /** The billed dollar amount; null for `Included`, `Free` and other rows that name none. */
  costUsd: number | null
  /** The `Cost` cell when it names no amount, such as `Included`. */
  costLabel: string | null
}

export type CursorUsageRange = { start: string; end: string }

/** Why the last download failed, as a fixed code and a sentence safe to print. */
export type CursorUsageSyncError = {
  code:
    | 'no-login'
    | 'unreadable'
    | 'locked'
    | 'expired'
    | 'rejected'
    | 'rate-limited'
    | 'network'
    | 'export'
  message: string
}

export type CursorUsageSyncState = {
  lastAttemptAt: string
  lastSuccessAt: string | null
  /** Set while the last attempt failed. */
  error: CursorUsageSyncError | null
  /** After a 429, when cursor.com may be asked again. */
  retryAfter: string | null
}

export type CursorUsageTotals = {
  inputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  outputTokens: number
  totalTokens: number
  /** Dollars: billed for the export, the sessions' own cost when recorded. Null when none has one. */
  costUsd: number | null
}

/** Billed and recorded Cursor usage over the windows the stored export covers. */
export type CursorUsageComparison = {
  /** The windows compared: the stored export's coverage, from `--since` on. */
  ranges: CursorUsageRange[]
  billed: CursorUsageTotals & {
    requests: number
    /** Requests whose `Cost` names no dollar amount (`Included`, `Free`); their tokens count, unpriced. */
    unpriced: { requests: number; totalTokens: number }
  }
  /** Cursor sessions started in those windows, in every project. */
  recorded: CursorUsageTotals & {
    sessions: number
    /** Sessions whose totals leave out their subagents' usage. */
    missingSubagentUsage: number
  }
  /** Billed minus recorded. `costUsd` is null when either side has no dollar amount. */
  gap: { totalTokens: number; costUsd: number | null }
}

/** What `reeval sessions` shows about Cursor's billed usage. */
export type CursorUsageSummary = {
  /** Null when no stored export overlaps the report's window. */
  comparison: CursorUsageComparison | null
  /** Null when no download was ever attempted. */
  sync: CursorUsageSyncState | null
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cursor_usage_rows (
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  model TEXT NOT NULL,
  max_mode TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL,
  cost_label TEXT
);
CREATE INDEX IF NOT EXISTS idx_cursor_usage_rows_ts ON cursor_usage_rows (ts);
CREATE TABLE IF NOT EXISTS cursor_usage_ranges (start TEXT NOT NULL, end TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cursor_usage_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

function ensureTables(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL)
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"'
        i++
      } else if (ch === '"') quoted = false
      else field += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') {
      fields.push(field)
      field = ''
    } else field += ch
  }
  fields.push(field)
  return fields
}

function tokenCount(value: string, line: number, column: string): number {
  const v = value.trim()
  if (v === '') return 0
  if (!/^\d+$/.test(v)) throw new UsageError(`line ${line}: ${column} is not a token count: "${v}"`)
  return Number(v)
}

/** `$1.25` or `1.25`; null for `Included`, `Free`, `-` and anything else naming no amount. */
function billedCost(cost: string): number | null {
  const m = /^\$?(\d+(?:\.\d+)?)$/.exec(cost.trim())
  return m ? Number(m[1]) : null
}

/** Parses the usage export, mapping columns by header name. */
export function parseCursorUsageCsv(text: string): CursorUsageRow[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/)
  const header = parseCsvLine(lines[0] ?? '').map((h) => h.trim())
  const index = Object.fromEntries(
    Object.entries(COLUMNS).map(([key, name]) => [key, header.indexOf(name)]),
  ) as Record<keyof typeof COLUMNS, number>
  const missing = REQUIRED_COLUMNS.filter((k) => index[k] < 0).map((k) => COLUMNS[k])
  if (missing.length) {
    throw new UsageError(
      `Not a Cursor usage export: no ${missing.join(', ')} column. Export it from cursor.com/dashboard/usage (Export CSV).`,
    )
  }
  const rows: CursorUsageRow[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] as string
    if (line.trim() === '') continue
    const f = parseCsvLine(line)
    const n = i + 1
    if (f.length !== header.length) {
      throw new UsageError(`line ${n}: expected ${header.length} fields, got ${f.length}`)
    }
    const at = (k: keyof typeof COLUMNS) => (index[k] >= 0 ? (f[index[k]] ?? '').trim() : '')
    const date = at('date')
    const ms = Date.parse(date)
    if (Number.isNaN(ms)) throw new UsageError(`line ${n}: Date is not a timestamp: "${date}"`)
    const model = at('model')
    if (!model) throw new UsageError(`line ${n}: Model is empty`)
    const cost = at('cost')
    const row: CursorUsageRow = {
      ts: new Date(ms).toISOString(),
      kind: at('kind'),
      model,
      maxMode: at('maxMode'),
      inputTokens: tokenCount(at('input'), n, COLUMNS.input),
      cacheWriteTokens: tokenCount(at('cacheWrite'), n, COLUMNS.cacheWrite),
      cacheReadTokens: tokenCount(at('cacheRead'), n, COLUMNS.cacheRead),
      outputTokens: tokenCount(at('output'), n, COLUMNS.output),
      costUsd: billedCost(cost),
      costLabel: billedCost(cost) === null ? cost || null : null,
    }
    const total = at('total')
    if (total !== '' && tokenCount(total, n, COLUMNS.total) !== rowTokens(row)) {
      throw new UsageError(
        `line ${n}: Total Tokens does not equal the sum of the input, cache and output columns`,
      )
    }
    rows.push(row)
  }
  return rows
}

const rowTokens = (r: Omit<CursorUsageTotals, 'totalTokens' | 'costUsd'>): number =>
  r.inputTokens + r.cacheWriteTokens + r.cacheReadTokens + r.outputTokens

/**
 * `2026-11-27` (a whole local day: its start for `from`, its last millisecond for `to`), an ISO
 * time, or epoch milliseconds as the dashboard's export URL carries them.
 */
export function parseCursorUsageBoundary(value: string, edge: 'from' | 'to'): number {
  const v = value.trim()
  let ms: number
  if (/^\d{9,}$/.test(v)) ms = Number(v)
  else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, m, d] = v.split('-').map(Number) as [number, number, number]
    ms = edge === 'to' ? new Date(y, m - 1, d + 1).getTime() - 1 : new Date(y, m - 1, d).getTime()
  } else ms = Date.parse(v)
  if (Number.isNaN(ms)) {
    throw new UsageError(
      `--${edge} takes a date (2026-11-27), an ISO time or epoch milliseconds (got "${value}")`,
    )
  }
  return ms
}

/** The default download window: the earlier of the start of this month and 30 days ago. */
export function defaultCursorUsageFrom(now: number): number {
  const d = new Date(now)
  return Math.min(
    new Date(d.getFullYear(), d.getMonth(), 1).getTime(),
    new Date(d.getFullYear(), d.getMonth(), d.getDate() - 30).getTime(),
  )
}

function localDayStart(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

function localDayEnd(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - 1
}

/**
 * The window an import covers: `--from`/`--to` when given, else the local days of its first and
 * last row. Either way it ends no later than the file was saved: usage after the export isn't in it.
 */
export function importCoverage(
  rows: readonly CursorUsageRow[],
  options: { from?: number; to?: number; savedAt?: number },
): { start: number; end: number } {
  const times = rows.map((r) => Date.parse(r.ts))
  if (!times.length && (options.from === undefined || options.to === undefined)) {
    throw new UsageError(
      'The export has no rows. Pass --from and --to to record a window with no usage.',
    )
  }
  const first = times.length ? Math.min(...times) : Number.POSITIVE_INFINITY
  const last = times.length ? Math.max(...times) : Number.NEGATIVE_INFINITY
  const start = options.from ?? localDayStart(first)
  let end = options.to ?? localDayEnd(last)
  if (options.savedAt !== undefined) end = Math.min(end, Math.max(options.savedAt, last))
  if (start > end) throw new UsageError('--from is after --to')
  if (first < start || last > end) {
    throw new UsageError(
      `The export has rows from ${new Date(first).toISOString()} to ${new Date(last).toISOString()}, outside ${new Date(start).toISOString()} to ${new Date(end).toISOString()}.`,
    )
  }
  return { start, end }
}

function mergeRanges(ranges: readonly CursorUsageRange[]): CursorUsageRange[] {
  const sorted = ranges
    .map((r) => [Date.parse(r.start), Date.parse(r.end)] as [number, number])
    .sort((a, b) => a[0] - b[0])
  const out: Array<[number, number]> = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else out.push([r[0], r[1]])
  }
  return out.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() }))
}

function readRanges(db: DatabaseSync): CursorUsageRange[] {
  return (db.prepare('SELECT start, end FROM cursor_usage_ranges').all() as CursorUsageRange[]).map(
    (r) => ({ start: String(r.start), end: String(r.end) }),
  )
}

/**
 * Stores an export's rows for the window it covers. The newest export wins inside its window:
 * stored rows there are replaced, so a row Cursor revised is never counted twice.
 */
export function storeCursorUsage(
  db: DatabaseSync,
  rows: readonly CursorUsageRow[],
  window: { start: number; end: number },
): { rows: number; ranges: CursorUsageRange[] } {
  ensureTables(db)
  const start = new Date(window.start).toISOString()
  const end = new Date(window.end).toISOString()
  const inWindow = rows.filter((r) => r.ts >= start && r.ts <= end)
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM cursor_usage_rows WHERE ts >= ? AND ts <= ?').run(start, end)
    const insert = db.prepare(
      `INSERT INTO cursor_usage_rows (ts, kind, model, max_mode, input_tokens, cache_write_tokens,
        cache_read_tokens, output_tokens, cost_usd, cost_label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const r of inWindow) {
      insert.run(
        r.ts,
        r.kind,
        r.model,
        r.maxMode,
        r.inputTokens,
        r.cacheWriteTokens,
        r.cacheReadTokens,
        r.outputTokens,
        r.costUsd,
        r.costLabel,
      )
    }
    const ranges = mergeRanges([...readRanges(db), { start, end }])
    db.exec('DELETE FROM cursor_usage_ranges')
    const addRange = db.prepare('INSERT INTO cursor_usage_ranges (start, end) VALUES (?, ?)')
    for (const r of ranges) addRange.run(r.start, r.end)
    db.exec('COMMIT')
    return { rows: inWindow.length, ranges }
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

/** Deletes every stored row, range and the download state. */
export function removeCursorUsage(db: DatabaseSync): number {
  ensureTables(db)
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM cursor_usage_rows').get() as { n: number }
  db.exec(
    'DELETE FROM cursor_usage_rows; DELETE FROM cursor_usage_ranges; DELETE FROM cursor_usage_state;',
  )
  return Number(n)
}

export function readCursorUsageSyncState(db: DatabaseSync): CursorUsageSyncState | null {
  ensureTables(db)
  const row = db.prepare("SELECT value FROM cursor_usage_state WHERE key = 'sync'").get() as
    | { value?: string }
    | undefined
  if (!row?.value) return null
  try {
    return JSON.parse(row.value) as CursorUsageSyncState
  } catch {
    return null
  }
}

export function writeCursorUsageSyncState(db: DatabaseSync, state: CursorUsageSyncState): void {
  ensureTables(db)
  db.prepare("INSERT OR REPLACE INTO cursor_usage_state (key, value) VALUES ('sync', ?)").run(
    JSON.stringify(state),
  )
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

const emptyTotals = (): CursorUsageTotals => ({
  inputTokens: 0,
  cacheWriteTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costUsd: null,
})

/**
 * Billed against recorded Cursor usage over the stored export's coverage from `sinceIso` on.
 * Reads only: a database with no export has no tables for it, and gets none.
 */
export function summarizeCursorUsage(
  db: DatabaseSync,
  options: { sinceIso?: string } = {},
): CursorUsageSummary | null {
  if (!hasTable(db, 'cursor_usage_ranges')) return null
  const sync = readCursorUsageSyncState(db)
  const since = options.sinceIso ? Date.parse(options.sinceIso) : Number.NEGATIVE_INFINITY
  const ranges = readRanges(db)
    .filter((r) => Date.parse(r.end) >= since)
    .map((r) => ({
      start: new Date(Math.max(Date.parse(r.start), since)).toISOString(),
      end: r.end,
    }))
  if (!ranges.length) return sync ? { comparison: null, sync } : null

  const billed = { ...emptyTotals(), requests: 0, unpriced: { requests: 0, totalTokens: 0 } }
  const recorded = { ...emptyTotals(), sessions: 0, missingSubagentUsage: 0 }
  const billedRows = db.prepare(
    `SELECT input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_usd
     FROM cursor_usage_rows WHERE ts >= ? AND ts <= ?`,
  )
  const sessionRows = db.prepare(
    `SELECT input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_usd,
       subagent_usage FROM sessions WHERE harness = 'cursor' AND started_at >= ? AND started_at <= ?`,
  )
  const add = (t: CursorUsageTotals, r: Record<string, unknown>) => {
    const tokens = {
      inputTokens: Number(r.input_tokens ?? 0),
      cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
    }
    t.inputTokens += tokens.inputTokens
    t.cacheWriteTokens += tokens.cacheWriteTokens
    t.cacheReadTokens += tokens.cacheReadTokens
    t.outputTokens += tokens.outputTokens
    t.totalTokens += rowTokens(tokens)
    if (typeof r.cost_usd === 'number') t.costUsd = (t.costUsd ?? 0) + r.cost_usd
    return rowTokens(tokens)
  }
  const hasSessions = hasTable(db, 'sessions')
  for (const range of ranges) {
    for (const r of billedRows.all(range.start, range.end) as Array<Record<string, unknown>>) {
      billed.requests++
      const tokens = add(billed, r)
      if (typeof r.cost_usd !== 'number') {
        billed.unpriced.requests++
        billed.unpriced.totalTokens += tokens
      }
    }
    if (!hasSessions) continue
    for (const r of sessionRows.all(range.start, range.end) as Array<Record<string, unknown>>) {
      recorded.sessions++
      if (r.subagent_usage === 'missing') recorded.missingSubagentUsage++
      add(recorded, r)
    }
  }
  return {
    comparison: {
      ranges,
      billed,
      recorded,
      gap: {
        totalTokens: billed.totalTokens - recorded.totalTokens,
        costUsd:
          billed.costUsd !== null && recorded.costUsd !== null
            ? billed.costUsd - recorded.costUsd
            : null,
      },
    },
    sync,
  }
}

// ── The Cursor app's session ──────────────────────────────────────────────────────────────────

/** Cursor is an Electron app, so its state database is where VS Code's is on each platform. */
export function cursorStateDbPath(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const tail = ['Cursor', 'User', 'globalStorage', 'state.vscdb']
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', ...tail)
  if (platform === 'win32') return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), ...tail)
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), ...tail)
}

/** The Cursor app's stored access token, read-only; null when it isn't signed in. */
export function readCursorAccessToken(stateDbPath: string): string | null {
  if (!existsSync(stateDbPath)) return null
  const { DatabaseSync } = loadSqlite()
  const db = new DatabaseSync(stateDbPath, { readOnly: true })
  try {
    const row = db
      .prepare('SELECT CAST(value AS BLOB) AS value FROM ItemTable WHERE key = ? LIMIT 1')
      .get(ACCESS_TOKEN_KEY) as { value?: Uint8Array | string | null } | undefined
    const raw = row?.value
    const text = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw) : ''
    return text.trim() || null
  } finally {
    db.close()
  }
}

export const isCursorSafeStorageToken = (token: string): boolean =>
  token.startsWith(SAFE_STORAGE_PREFIX)

/**
 * Opens a `cursor-safe-storage:v1:` token (Chromium's v10 safe storage: PBKDF2-SHA1 of the
 * keychain password with salt `saltysalt`, 1003 rounds, then AES-128-CBC with a 16-space IV).
 * Null when the blob isn't that format or the password doesn't open it.
 */
export function decryptCursorSafeStorage(token: string, password: string): string | null {
  const rest = token.slice(SAFE_STORAGE_PREFIX.length)
  const sep = rest.indexOf(':')
  if (!isCursorSafeStorageToken(token) || sep < 0 || rest.slice(0, sep) !== 'v1') return null
  const blob = Buffer.from(rest.slice(sep + 1), 'base64')
  if (blob.length < 4 || blob.subarray(0, 3).toString('utf8') !== 'v10') return null
  try {
    const key = pbkdf2Sync(Buffer.from(password.trim(), 'utf8'), 'saltysalt', 1003, 16, 'sha1')
    const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
    const plain = Buffer.concat([decipher.update(blob.subarray(3)), decipher.final()])
      .toString('utf8')
      .trim()
    return plain || null
  } catch {
    return null
  }
}

/** The `Cursor Safe Storage` keychain password, through `/usr/bin/security`; null on any refusal. */
export async function readCursorKeychainPassword(): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  for (const account of SAFE_STORAGE_ACCOUNTS) {
    const value = await new Promise<string | null>((resolve) => {
      execFile(
        '/usr/bin/security',
        ['find-generic-password', '-s', SAFE_STORAGE_SERVICE, '-a', account, '-w'],
        { timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 64 * 1024 },
        (error, stdout) => resolve(error ? null : stdout.trim() || null),
      )
    })
    if (value) return value
  }
  return null
}

function decodeBase64Url(value: string): string {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
}

/**
 * Cursor's web session cookie: the user id from the JWT's subject, then the JWT. Null for anything
 * but a three-part token with a usable subject that's valid for at least another minute.
 */
export function cursorSessionCookie(token: string, now: number): string | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  let claims: { sub?: unknown; exp?: unknown }
  try {
    claims = JSON.parse(decodeBase64Url(parts[1] as string))
  } catch {
    return null
  }
  if (typeof claims.sub !== 'string' || typeof claims.exp !== 'number') return null
  const userId = claims.sub
    .split('|')
    .filter((p) => p.length > 0)
    .pop()
  if (!userId || !/^[A-Za-z0-9._-]+$/.test(userId)) return null
  if (claims.exp * 1000 - now <= 60_000) return null
  return `WorkosCursorSessionToken=${userId}%3A%3A${token}`
}

// ── Downloading the export ───────────────────────────────────────────────────────────────────

export type CursorUsageDownloadDeps = {
  fetch: typeof fetch
  /** The stored token; null when Cursor isn't signed in. May throw when the database can't be read. */
  readToken: () => string | null
  /** The keychain password that opens an encrypted token; null when refused. */
  readKeychain: () => Promise<string | null>
  now: () => number
  platform: NodeJS.Platform
}

export const defaultCursorUsageDownloadDeps = (): CursorUsageDownloadDeps => ({
  fetch: globalThis.fetch,
  readToken: () => readCursorAccessToken(cursorStateDbPath()),
  readKeychain: readCursorKeychainPassword,
  now: Date.now,
  platform: process.platform,
})

export type CursorUsageDownload =
  | { ok: true; csv: string }
  | { ok: false; error: CursorUsageSyncError; retryAfter?: number }

const fail = (code: CursorUsageSyncError['code'], message: string): CursorUsageDownload => ({
  ok: false,
  error: { code, message },
})

/** The error code of a failed `fetch`, never its message, which could quote the request. */
function networkCode(error: unknown): string | null {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause
  const code = cause?.code ?? (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[A-Z_]+$/.test(code)) return code
  if ((error as { name?: unknown } | null)?.name === 'TimeoutError') return 'timed out'
  return null
}

/**
 * Downloads the account's usage export for `[from, to]` with the Cursor app's session. Unlocks an
 * encrypted session with the keychain, which can raise a macOS password prompt, so only an
 * explicit command calls this.
 */
export async function downloadCursorUsage(
  window: { from: number; to: number },
  deps: CursorUsageDownloadDeps = defaultCursorUsageDownloadDeps(),
): Promise<CursorUsageDownload> {
  let stored: string | null
  try {
    stored = deps.readToken()
  } catch {
    return fail(
      'unreadable',
      "Couldn't read the Cursor app's session. Quit and reopen Cursor, then try again.",
    )
  }
  if (!stored) {
    return fail(
      'no-login',
      'Cursor is not signed in on this machine. Sign in to the Cursor app, or import a CSV from cursor.com/dashboard/usage.',
    )
  }
  let token = stored
  if (isCursorSafeStorageToken(stored)) {
    const password = deps.platform === 'darwin' ? await deps.readKeychain() : null
    const opened = password ? decryptCursorSafeStorage(stored, password) : null
    if (!opened) {
      return fail(
        'locked',
        deps.platform === 'darwin'
          ? "Cursor encrypted its session and the keychain didn't unlock it. Run this again and allow the Cursor Safe Storage prompt, or import a CSV."
          : "Cursor encrypted its session, which reeval can't unlock on this platform. Import a CSV from cursor.com/dashboard/usage instead.",
      )
    }
    token = opened
  }
  const cookie = cursorSessionCookie(token, deps.now())
  if (!cookie) {
    return fail('expired', 'The Cursor app session has expired. Open Cursor and sign in again.')
  }

  let res: Response
  try {
    res = await deps.fetch(
      `${EXPORT_URL}?startDate=${window.from}&endDate=${window.to}&strategy=tokens`,
      {
        method: 'GET',
        headers: {
          Accept: 'text/csv',
          Cookie: cookie,
          Origin: 'https://cursor.com',
          'User-Agent': 'reeval',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      },
    )
  } catch (error) {
    const code = networkCode(error)
    return fail('network', `Couldn't reach cursor.com${code ? ` (${code})` : ''}.`)
  }
  if (res.status === 401 || res.status === 403) {
    return fail(
      'rejected',
      `cursor.com rejected the Cursor app session (HTTP ${res.status}). Open Cursor and sign in again.`,
    )
  }
  if (res.status === 429) {
    const seconds = Number(res.headers.get('Retry-After') ?? Number.NaN)
    const wait = Math.max(
      Number.isFinite(seconds) ? Math.ceil(seconds) : DEFAULT_RETRY_AFTER_S,
      MIN_RETRY_AFTER_S,
    )
    const retryAfter = deps.now() + wait * 1000
    return {
      ok: false,
      error: {
        code: 'rate-limited',
        message: `cursor.com rate-limited the usage export (HTTP 429). Try again after ${new Date(retryAfter).toLocaleTimeString()}.`,
      },
      retryAfter,
    }
  }
  if (res.status >= 500) return fail('network', `cursor.com is unavailable (HTTP ${res.status}).`)
  if (!res.ok) {
    return fail('export', `cursor.com didn't return the usage export (HTTP ${res.status}).`)
  }
  try {
    return { ok: true, csv: await res.text() }
  } catch (error) {
    const code = networkCode(error)
    return fail('network', `The download from cursor.com was cut short${code ? ` (${code})` : ''}.`)
  }
}

/** The modification time of a file to import, for an import's inferred coverage. */
export const fileSavedAt = (path: string): number => statSync(path).mtimeMs

// ── Rendering ──────────────────────────────────────────────────────────────────────────────────

const formatNum = (n: number) => n.toLocaleString('en-US')
const money = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`
const signed = (n: number, f: (n: number) => string) => (n > 0 ? `+${f(n)}` : f(n))
const day = (iso: string) => {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** One line for the last download, when it failed. */
export function cursorUsageStatusLine(sync: CursorUsageSyncState | null): string | null {
  if (!sync?.error) return null
  return `Last cursor.com download failed: ${sync.error.message}`
}

/** The comparison as labeled lines, for the text report and the TUI. */
export function formatCursorUsageLines(
  summary: CursorUsageSummary,
  c: Pick<Colors, 'dim' | 'bold' | 'yellow' | 'green' | 'muted'>,
): string[] {
  const lines: string[] = []
  const cmp = summary.comparison
  if (cmp) {
    const span = cmp.ranges.map((r) => `${day(r.start)} to ${day(r.end)}`).join(', ')
    const cost = (n: number | null) => (n === null ? c.dim('no $') : c.green(money(n)))
    lines.push(
      `${c.dim('Window')}    ${span} ${c.dim('(cursor.com usage export, all projects)')}`,
      `${c.dim('Billed')}    ${cost(cmp.billed.costUsd)}  ${c.dim('·')}  ${c.bold(formatNum(cmp.billed.totalTokens))} tok  ${c.dim(`(${plural(cmp.billed.requests, 'request')})`)}`,
      `${c.dim('Recorded')}  ${cost(cmp.recorded.costUsd)}  ${c.dim('·')}  ${c.bold(formatNum(cmp.recorded.totalTokens))} tok  ${c.dim(`(${plural(cmp.recorded.sessions, 'session')}${cmp.recorded.missingSubagentUsage ? `, ${cmp.recorded.missingSubagentUsage} without subagent usage` : ''})`)}`,
      `${c.dim('Gap')}       ${cmp.gap.costUsd === null ? c.dim('no $') : c.yellow(signed(cmp.gap.costUsd, money))}  ${c.dim('·')}  ${c.yellow(signed(cmp.gap.totalTokens, formatNum))} tok`,
    )
    if (cmp.billed.unpriced.requests) {
      lines.push(
        c.muted(
          `${plural(cmp.billed.unpriced.requests, 'Included or Free request')} (${formatNum(cmp.billed.unpriced.totalTokens)} tok) ${cmp.billed.unpriced.requests === 1 ? 'has' : 'have'} no dollar amount; their tokens count, unpriced.`,
        ),
      )
    }
    lines.push(
      c.muted(
        'The export has no conversation id, so this is a total to check against, not a per-session match.',
      ),
    )
  }
  const status = cursorUsageStatusLine(summary.sync)
  if (status) lines.push(c.yellow(status))
  return lines
}
