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
import { promisify } from 'node:util'
import { UsageError } from '../errors.ts'
import { plural } from '../text.ts'
import type { Colors } from '../ui/colors.ts'
import { loadSqlite } from './db.ts'

const EXPORT_URL = 'https://cursor.com/api/dashboard/export-usage-events-csv'
const ACCESS_TOKEN_KEY = 'cursorAuth/accessToken'
const SAFE_STORAGE_PREFIX = 'cursor-safe-storage:'
const SAFE_STORAGE_SERVICE = 'Cursor Safe Storage'
/** The keychain accounts Cursor files that item under, newest builds first. */
const SAFE_STORAGE_ACCOUNTS = ['Cursor Key', 'Cursor'] as const
const DOWNLOAD_TIMEOUT_MS = 60_000
/** A macOS keychain prompt waits on the user's password. */
const KEYCHAIN_TIMEOUT_MS = 120_000
/** How long a 429 waits without a usable `Retry-After`, and the least it waits with one. */
const DEFAULT_RETRY_WAIT_MS = 5 * 60_000
const MIN_RETRY_WAIT_MS = 60_000

const execFileAsync = promisify(execFile)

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

/** One CSV field and the separator after it: a quoted field may hold commas, `""` and line breaks. */
const CSV_FIELD = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/y

type CsvRecord = { line: number; fields: string[] }

/** Splits CSV text into records, each with the line it starts on. Blank lines are skipped. */
function readCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = []
  let fields: string[] = []
  let line = 1
  let recordLine = 1
  let pos = 0
  while (pos < text.length) {
    CSV_FIELD.lastIndex = pos
    const match = CSV_FIELD.exec(text)
    if (!match || match[0] === '') {
      throw new UsageError(`line ${line}: a field has a stray or unclosed quote`)
    }
    const [whole, quoted, bare = '', separator] = match
    fields.push(quoted === undefined ? bare : quoted.replaceAll('""', '"'))
    line += whole.split('\n').length - 1
    pos += whole.length
    if (separator === ',') {
      if (pos === text.length) fields.push('')
      else continue
    }
    if (fields.length > 1 || fields[0]?.trim()) records.push({ line: recordLine, fields })
    fields = []
    recordLine = line
  }
  return records
}

/** A token cell: blank is none. */
function tokenCell(cell: string, line: number, column: string): number {
  const n = /^\d+$/.test(cell) ? Number(cell) : Number.NaN
  if (cell !== '' && !Number.isSafeInteger(n)) {
    throw new UsageError(
      `line ${line}: ${column} should be a whole number of tokens, not "${cell}"`,
    )
  }
  return cell === '' ? 0 : n
}

/** The dollars a `Cost` cell bills (`$0.42`, `$1,204.10`, `0.08`); null for `Included`, `Free` and other labels. */
function dollars(cell: string): number | null {
  const amount = cell.replace(/^\$/, '').replaceAll(',', '')
  return /^\d+(?:\.\d+)?$/.test(amount) ? Number(amount) : null
}

/** Parses the usage export, finding each column by its header name. */
export function parseCursorUsageCsv(text: string): CursorUsageRow[] {
  const [header, ...records] = readCsv(text.replace(/^\uFEFF/, ''))
  const names = header?.fields.map((name) => name.trim()) ?? []
  const column = Object.fromEntries(
    (Object.keys(COLUMNS) as Array<keyof typeof COLUMNS>).map((key) => [
      key,
      names.indexOf(COLUMNS[key]),
    ]),
  ) as Record<keyof typeof COLUMNS, number>
  const absent = REQUIRED_COLUMNS.filter((key) => column[key] === -1)
  if (absent.length) {
    throw new UsageError(
      `Not a Cursor usage export: no ${absent.map((key) => COLUMNS[key]).join(', ')} column. Export it from cursor.com/dashboard/usage (Export CSV).`,
    )
  }
  return records.map(({ line, fields }) => {
    if (fields.length !== names.length) {
      throw new UsageError(
        `line ${line}: has ${fields.length} fields; the header has ${names.length}`,
      )
    }
    const cell = (key: keyof typeof COLUMNS) => fields[column[key]]?.trim() ?? ''
    const tokens = (key: 'input' | 'cacheWrite' | 'cacheRead' | 'output' | 'total') =>
      tokenCell(cell(key), line, COLUMNS[key])
    const when = Date.parse(cell('date'))
    if (!Number.isFinite(when)) {
      throw new UsageError(`line ${line}: Date "${cell('date')}" isn't a time`)
    }
    if (cell('model') === '') throw new UsageError(`line ${line}: no Model`)
    const cost = cell('cost')
    const billed = dollars(cost)
    const row: CursorUsageRow = {
      ts: new Date(when).toISOString(),
      kind: cell('kind'),
      model: cell('model'),
      maxMode: cell('maxMode'),
      inputTokens: tokens('input'),
      cacheWriteTokens: tokens('cacheWrite'),
      cacheReadTokens: tokens('cacheRead'),
      outputTokens: tokens('output'),
      costUsd: billed,
      costLabel: billed === null && cost !== '' ? cost : null,
    }
    if (cell('total') !== '') {
      const total = tokens('total')
      if (total !== rowTokens(row)) {
        throw new UsageError(
          `line ${line}: Total Tokens is ${total} but the token columns add up to ${rowTokens(row)}`,
        )
      }
    }
    return row
  })
}

const rowTokens = (r: Omit<CursorUsageTotals, 'totalTokens' | 'costUsd'>): number =>
  r.inputTokens + r.cacheWriteTokens + r.cacheReadTokens + r.outputTokens

const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/
const EPOCH_MS = /^\d{9,}$/

/**
 * `2026-11-27` (a whole local day: its start for `from`, its last millisecond for `to`), an ISO
 * time, or epoch milliseconds as the dashboard's export URL carries them.
 */
export function parseCursorUsageBoundary(value: string, edge: 'from' | 'to'): number {
  const text = value.trim()
  const day = CALENDAR_DAY.exec(text)
  let ms: number
  if (day) {
    const midnight = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
    if (edge === 'from') ms = midnight.getTime()
    else {
      midnight.setDate(midnight.getDate() + 1)
      ms = midnight.getTime() - 1
    }
  } else ms = EPOCH_MS.test(text) ? Number(text) : Date.parse(text)
  if (!Number.isFinite(ms)) {
    throw new UsageError(
      `--${edge} should be a calendar day (2026-11-27), an ISO time or epoch milliseconds, not "${value}"`,
    )
  }
  return ms
}

/** Where a download starts by default: far enough back for both `--since 30d` and this month. */
export function defaultCursorUsageFrom(now: number): number {
  const monthStart = new Date(now)
  monthStart.setDate(1)
  monthStart.setHours(0, 0, 0, 0)
  const thirtyDaysBack = new Date(now)
  thirtyDaysBack.setDate(thirtyDaysBack.getDate() - 30)
  thirtyDaysBack.setHours(0, 0, 0, 0)
  return Math.min(monthStart.getTime(), thirtyDaysBack.getTime())
}

/**
 * The window an import replaces. The file doesn't say what window it was exported for, so without
 * `--from` and `--to` it is exactly its first row to its last, never wider. A `--to` after the file
 * was saved ends at the save time: usage after the export can't be in it.
 */
export function importCoverage(
  rows: readonly CursorUsageRow[],
  options: { from?: number; to?: number; savedAt?: number },
): { start: number; end: number } {
  if (rows.length === 0 && (options.from === undefined || options.to === undefined)) {
    throw new UsageError(
      'The export has no rows. Pass --from and --to to record a window with no usage.',
    )
  }
  let first = Number.POSITIVE_INFINITY
  let last = Number.NEGATIVE_INFINITY
  for (const row of rows) {
    const at = Date.parse(row.ts)
    first = Math.min(first, at)
    last = Math.max(last, at)
  }
  const start = options.from ?? first
  const end =
    options.to === undefined
      ? last
      : Math.min(options.to, Math.max(options.savedAt ?? options.to, last))
  if (start > end) throw new UsageError('--from is after --to')
  if (first < start || last > end) {
    const iso = (ms: number) => new Date(ms).toISOString()
    throw new UsageError(
      `The export's rows run from ${iso(first)} to ${iso(last)}, outside the window ${iso(start)} to ${iso(end)}.`,
    )
  }
  return { start, end }
}

/** The union of coverage windows: windows that overlap or meet become one. */
function unionRanges(ranges: readonly CursorUsageRange[]): CursorUsageRange[] {
  const spans = ranges
    .map((r) => ({ start: Date.parse(r.start), end: Date.parse(r.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const union: Array<{ start: number; end: number }> = []
  for (const span of spans) {
    const open = union.at(-1)
    if (open === undefined || span.start > open.end + 1) union.push({ ...span })
    else open.end = Math.max(open.end, span.end)
  }
  return union.map((s) => ({
    start: new Date(s.start).toISOString(),
    end: new Date(s.end).toISOString(),
  }))
}

/** How many stored rows fall inside a window. */
export function storedCursorUsageRows(
  db: DatabaseSync,
  window: { start: number; end: number },
): number {
  if (!hasTable(db, 'cursor_usage_rows')) return 0
  const { n } = db
    .prepare('SELECT COUNT(*) AS n FROM cursor_usage_rows WHERE ts >= ? AND ts <= ?')
    .get(new Date(window.start).toISOString(), new Date(window.end).toISOString()) as { n: number }
  return Number(n)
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
    const ranges = unionRanges([...readRanges(db), { start, end }])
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

/** Where Cursor, a VS Code fork, keeps its global state database on each platform. */
export function cursorStateDbPath(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configDir =
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : platform === 'win32'
        ? (env.APPDATA ?? join(home, 'AppData', 'Roaming'))
        : (env.XDG_CONFIG_HOME ?? join(home, '.config'))
  return join(configDir, 'Cursor', 'User', 'globalStorage', 'state.vscdb')
}

/** The access token Cursor keeps once signed in, opened read-only; null when there is none. */
export function readCursorAccessToken(stateDbPath: string): string | null {
  if (!existsSync(stateDbPath)) return null
  const { DatabaseSync } = loadSqlite()
  const db = new DatabaseSync(stateDbPath, { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(ACCESS_TOKEN_KEY) as
      | { value?: unknown }
      | undefined
    const value = row?.value
    const text =
      value instanceof Uint8Array
        ? Buffer.from(value).toString('utf8')
        : typeof value === 'string'
          ? value
          : ''
    return text.trim() || null
  } finally {
    db.close()
  }
}

export const isCursorSafeStorageToken = (token: string): boolean =>
  token.startsWith(SAFE_STORAGE_PREFIX)

/** Chromium's v10 safe storage on macOS, which Cursor seals its session token with. */
const CHROMIUM_V10 = {
  marker: 'v10',
  salt: 'saltysalt',
  iterations: 1003,
  keyLength: 16,
  iv: Buffer.alloc(16, ' '),
} as const

/** The ciphertext inside a `cursor-safe-storage:v1:<base64>` token; null for any other shape. */
function sealedCiphertext(token: string): Buffer | null {
  const body = /^cursor-safe-storage:v1:([A-Za-z0-9+/]+={0,2})$/.exec(token)?.[1]
  if (!body) return null
  const blob = Buffer.from(body, 'base64')
  const { marker } = CHROMIUM_V10
  if (blob.length <= marker.length || blob.toString('latin1', 0, marker.length) !== marker) {
    return null
  }
  return blob.subarray(marker.length)
}

const JWT_SHAPE = /^[\w-]+\.[\w-]+\.[\w-]+$/

/**
 * Unseals a `cursor-safe-storage:v1:` token with the `Cursor Safe Storage` keychain password.
 * Null unless the token has that shape and the password turns it back into a JWT.
 */
export function decryptCursorSafeStorage(token: string, password: string): string | null {
  const ciphertext = sealedCiphertext(token)
  if (!ciphertext) return null
  const { salt, iterations, keyLength, iv } = CHROMIUM_V10
  const key = pbkdf2Sync(password.trim(), salt, iterations, keyLength, 'sha1')
  let plain: string
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, iv)
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      .toString('utf8')
      .trim()
  } catch {
    return null
  }
  return JWT_SHAPE.test(plain) ? plain : null
}

/** The `Cursor Safe Storage` keychain password, through `/usr/bin/security`; null on any refusal. */
export async function readCursorKeychainPassword(): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  for (const account of SAFE_STORAGE_ACCOUNTS) {
    try {
      const { stdout } = await execFileAsync(
        '/usr/bin/security',
        ['find-generic-password', '-w', '-a', account, '-s', SAFE_STORAGE_SERVICE],
        { timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      )
      const password = stdout.trim()
      if (password) return password
    } catch {
      // Not filed under this account, or the user denied the prompt.
    }
  }
  return null
}

/** A JWT's `sub` and `exp` claims, unverified; null when it isn't a JWT carrying both. */
function jwtClaims(token: string): { sub: string; exp: number } | null {
  const payload = JWT_SHAPE.test(token) ? token.split('.')[1] : undefined
  if (!payload) return null
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return typeof claims?.sub === 'string' && typeof claims?.exp === 'number' ? claims : null
  } catch {
    return null
  }
}

/** A token this close to expiring isn't worth sending. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000

/**
 * The cookie cursor.com's dashboard authenticates with: `<user id>::<JWT>`, URL-encoded, where the
 * user id ends the token's `<provider>|<user id>` subject. Null for a token that isn't usable for
 * another minute.
 */
export function cursorSessionCookie(token: string, now: number): string | null {
  const claims = jwtClaims(token)
  if (!claims || claims.exp * 1000 <= now + TOKEN_EXPIRY_MARGIN_MS) return null
  const userId = claims.sub.slice(claims.sub.lastIndexOf('|') + 1)
  if (!/^[\w.-]+$/.test(userId)) return null
  return `WorkosCursorSessionToken=${encodeURIComponent(`${userId}::${token}`)}`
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

const fail = (
  code: CursorUsageSyncError['code'],
  message: string,
): Extract<CursorUsageDownload, { ok: false }> => ({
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

type CursorUsageFailure = Extract<CursorUsageDownload, { ok: false }>

/** The cookie for the account the Cursor app is signed in to, or why there is none. */
async function cursorAppCookie(
  deps: CursorUsageDownloadDeps,
): Promise<{ cookie: string } | CursorUsageFailure> {
  let stored: string | null
  try {
    stored = deps.readToken()
  } catch {
    return fail(
      'unreadable',
      "Cursor's state database couldn't be read; Cursor may be writing to it. Try again in a moment, or quit and reopen Cursor.",
    )
  }
  if (!stored) {
    return fail(
      'no-login',
      'No signed-in Cursor app on this machine. Sign in to Cursor, or import a CSV from cursor.com/dashboard/usage.',
    )
  }
  let token = stored
  if (isCursorSafeStorageToken(stored)) {
    if (deps.platform !== 'darwin') {
      return fail(
        'locked',
        'Cursor encrypted its session token, and reeval can decrypt it only on macOS. Import a CSV from cursor.com/dashboard/usage instead.',
      )
    }
    const password = await deps.readKeychain()
    const opened = password === null ? null : decryptCursorSafeStorage(stored, password)
    if (opened === null) {
      return fail(
        'locked',
        "Cursor encrypted its session token, and the Cursor Safe Storage keychain item didn't open it. Run this again and choose Allow at the keychain prompt, or import a CSV.",
      )
    }
    token = opened
  }
  const cookie = cursorSessionCookie(token, deps.now())
  return cookie
    ? { cookie }
    : fail(
        'expired',
        "Cursor's stored session has expired or isn't one reeval recognizes. Sign in to Cursor again.",
      )
}

/** When cursor.com may be asked again: its `Retry-After` (seconds or an HTTP date), never under the minimum. */
function retryAt(header: string | null, now: number): number {
  const value = header?.trim() ?? ''
  const wait = /^\d+$/.test(value)
    ? Number(value) * 1000
    : value
      ? Date.parse(value) - now
      : Number.NaN
  return now + Math.max(Number.isFinite(wait) ? wait : DEFAULT_RETRY_WAIT_MS, MIN_RETRY_WAIT_MS)
}

/** Why a response isn't the export; null for a success. */
function exportRefusal(res: Response, now: number): CursorUsageFailure | null {
  const { status } = res
  if (status >= 200 && status < 300) return null
  if (status === 429) {
    const retryAfter = retryAt(res.headers.get('Retry-After'), now)
    return {
      ok: false,
      error: {
        code: 'rate-limited',
        message: `cursor.com is rate-limiting usage exports (HTTP 429). Try again after ${new Date(retryAfter).toLocaleString()}.`,
      },
      retryAfter,
    }
  }
  // A redirect is cursor.com sending a session it no longer accepts to sign in.
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    return fail(
      'rejected',
      `cursor.com didn't accept the Cursor app's session (HTTP ${status}). Sign in to Cursor again, then rerun this.`,
    )
  }
  if (status >= 500) {
    return fail('network', `cursor.com had a server error (HTTP ${status}). Try again later.`)
  }
  return fail('export', `cursor.com answered the export request with HTTP ${status}.`)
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
  const session = await cursorAppCookie(deps)
  if (!('cookie' in session)) return session
  const url = new URL(EXPORT_URL)
  url.search = new URLSearchParams({
    startDate: String(window.from),
    endDate: String(window.to),
    strategy: 'tokens',
  }).toString()
  let res: Response
  try {
    res = await deps.fetch(url.href, {
      method: 'GET',
      headers: {
        Accept: 'text/csv',
        Cookie: session.cookie,
        Origin: 'https://cursor.com',
        'User-Agent': 'reeval',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    })
  } catch (error) {
    const code = networkCode(error)
    return fail('network', `The request to cursor.com failed${code ? ` (${code})` : ''}.`)
  }
  const refusal = exportRefusal(res, deps.now())
  if (refusal) return refusal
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
