// The tables of `reeval sessions`' SQLite stores, each held to its committed snapshot in schema/ the
// way persisted JSON shapes are: the stores keep sessions and evidence whose transcripts the harness
// has since deleted, so they can't be rebuilt and every change has to keep older databases readable.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { ensureCursorUsageTables, storedCursorUsageRows } from '../../src/sessions/cursor-usage.ts'
import {
  listAgentsForSessions,
  listEventsForSessions,
  listRepoRoots,
  listSessions,
  listTurnsForSessions,
  loadSqlite,
  openSessionsDb,
  readLatestSnapshotHash,
  readSnapshotFiles,
  SESSIONS_DB_TABLES,
} from '../../src/sessions/db.ts'
import {
  EVIDENCE_DB_TABLES,
  listSliceTurns,
  openEvidenceDb,
  readSlices,
} from '../../src/sessions/evidence.ts'
import { PACKAGE_DIR } from './shapes.ts'

/** Sessions databases older reevals wrote, as SQL dumps: test/fixtures/sessions-db/<name>.sql. */
export const SESSIONS_DB_CORPUS = fileURLToPath(
  new URL('../../test/fixtures/sessions-db/', import.meta.url),
)

/** One SQLite store reeval keeps and reads back. */
export type DbStore = {
  /** The database's file name, e.g. `sessions.db`. */
  name: string
  /** Its committed snapshot, schema/<name without .db>-db.json. */
  snapshot: string
  /** Where it's created and migrated. */
  source: string
  /** What each table holds, by name. */
  tables: Record<string, string>
  /** Opens a database the way reeval does, with every table it creates on first use. */
  open: (path: string) => DatabaseSync
  /** Runs every reader over the whole database, so a column a reader needs and lacks throws. */
  read: (db: DatabaseSync) => void
  /** Older databases of this store as SQL dumps, when it has any. */
  corpus?: string
}

export const DB_STORES: DbStore[] = [
  {
    name: 'sessions.db',
    snapshot: join(PACKAGE_DIR, 'schema', 'sessions-db.json'),
    source: 'src/sessions/db.ts and src/sessions/cursor-usage.ts',
    tables: SESSIONS_DB_TABLES,
    open: (path) => {
      const db = openSessionsDb(path)
      ensureCursorUsageTables(db)
      return db
    },
    read: (db) => {
      for (const { repoRoot } of listRepoRoots(db)) {
        const ids = listSessions(db, repoRoot).map((s) => s.sessionId)
        listTurnsForSessions(db, ids)
        listAgentsForSessions(db, ids)
        listEventsForSessions(db, ids)
        const hash = readLatestSnapshotHash(db, repoRoot)
        if (hash) readSnapshotFiles(db, repoRoot, hash)
      }
      storedCursorUsageRows(db, { start: 0, end: Date.now() })
    },
    corpus: SESSIONS_DB_CORPUS,
  },
  {
    name: 'evidence.db',
    snapshot: join(PACKAGE_DIR, 'schema', 'evidence-db.json'),
    source: 'src/sessions/evidence.ts',
    tables: EVIDENCE_DB_TABLES,
    open: openEvidenceDb,
    read: (db) => {
      const rows = db
        .prepare('SELECT DISTINCT session_id, repo_root FROM evidence')
        .all() as Array<{
        session_id: string
        repo_root: string
      }>
      for (const r of rows) {
        listSliceTurns(db, r.repo_root)
        readSlices(db, r.session_id)
      }
    },
    corpus: join(SESSIONS_DB_CORPUS, 'evidence'),
  },
]

export type DbColumn = {
  name: string
  /** The declared SQLite type, e.g. `TEXT`, `INTEGER` or `REAL`. */
  type: string
  notNull: boolean
  /** The default as SQL, e.g. `0` or `'recorded'`; null with none. */
  default: string | null
  /** The column's position in the primary key, from 1; 0 when it isn't part of it. */
  primaryKey: number
  /** The `--` comment above the column in its CREATE TABLE statement. */
  description?: string
}

export type DbIndex = { name: string; columns: string[]; unique: boolean }

export type DbTable = {
  name: string
  description: string
  columns: DbColumn[]
  indexes: DbIndex[]
}

export type DbSchema = { tables: DbTable[] }

export type DbChange = { path: string; breaking: boolean; message: string }

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/** The `--` comment lines directly above each column of a CREATE TABLE statement. */
function columnComments(sql: string): Map<string, string> {
  const out = new Map<string, string>()
  let pending: string[] = []
  for (const raw of sql.split('\n')) {
    const line = raw.trim()
    const comment = /^--\s?(.*)$/.exec(line)
    if (comment) {
      pending.push(comment[1] as string)
      continue
    }
    const column = /^([a-z_][a-z0-9_]*)\s+[A-Z]/.exec(line)
    if (column && pending.length) out.set(column[1] as string, pending.join(' '))
    pending = []
  }
  return out
}

/** Every table and index in a database, as SQLite reports them. */
export function readDbSchema(
  db: DatabaseSync,
  descriptions: Record<string, string> = {},
): DbSchema {
  const tables = db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string; sql: string }>
  return {
    tables: tables.map(({ name, sql }) => {
      const comments = columnComments(sql)
      const columns = (
        db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{
          name: string
          type: string
          notnull: number
          dflt_value: string | null
          pk: number
        }>
      ).map((c) => {
        const description = comments.get(c.name)
        return {
          name: c.name,
          type: c.type.toUpperCase(),
          notNull: c.notnull === 1,
          default: c.dflt_value,
          primaryKey: c.pk,
          ...(description ? { description } : {}),
        }
      })
      const indexes = (
        db.prepare(`PRAGMA index_list(${quote(name)})`).all() as Array<{
          name: string
          unique: number
          origin: string
        }>
      )
        .filter((i) => i.origin === 'c')
        .map((i) => ({
          name: i.name,
          columns: (
            db.prepare(`PRAGMA index_info(${quote(i.name)})`).all() as Array<{ name: string }>
          ).map((c) => c.name),
          unique: i.unique === 1,
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
      return { name, description: descriptions[name] ?? '', columns, indexes }
    }),
  }
}

/** The tables a new database of the store gets from the code as it is now. */
export function currentDbSchema(store: DbStore): DbSchema {
  const dir = mkdtempSync(join(tmpdir(), 'reeval-db-schema-'))
  const db = store.open(join(dir, store.name))
  try {
    return readDbSchema(db, store.tables)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The tables, columns and indexes `actual` lacks, or holds differently than `expected` does. */
function differences(expected: DbSchema, actual: DbSchema, label: string): DbChange[] {
  const changes: DbChange[] = []
  const tables = new Map(actual.tables.map((t) => [t.name, t]))
  for (const table of expected.tables) {
    const now = tables.get(table.name)
    if (!now) {
      changes.push({
        path: table.name,
        breaking: true,
        message: `${table.name}: ${label} no table`,
      })
      continue
    }
    const columns = new Map(now.columns.map((c) => [c.name, c]))
    for (const col of table.columns) {
      const path = `${table.name}.${col.name}`
      const c = columns.get(col.name)
      if (!c) {
        changes.push({ path, breaking: true, message: `${path}: ${label} no column` })
        continue
      }
      if (c.type !== col.type) {
        changes.push({
          path,
          breaking: true,
          message: `${path}: type ${col.type} became ${c.type}`,
        })
      }
      if (c.notNull !== col.notNull) {
        changes.push({
          path,
          breaking: !col.notNull,
          message: `${path}: ${c.notNull ? 'became NOT NULL' : 'became nullable'}`,
        })
      }
      if (c.primaryKey !== col.primaryKey) {
        changes.push({ path, breaking: true, message: `${path}: its primary key position changed` })
      }
      if (c.default !== col.default) {
        changes.push({
          path,
          breaking: false,
          message: `${path}: default ${col.default ?? 'none'} became ${c.default ?? 'none'}`,
        })
      }
    }
  }
  return changes
}

/** The indexes of `expected`'s tables that `actual` lacks, or holds on other columns. */
function missingIndexes(expected: DbSchema, actual: DbSchema): DbIndex[] {
  const have = new Map(actual.tables.flatMap((t) => t.indexes.map((i) => [i.name, i] as const)))
  return expected.tables.flatMap((t) =>
    t.indexes.filter((i) => {
      const got = have.get(i.name)
      return !got || got.unique !== i.unique || got.columns.join() !== i.columns.join()
    }),
  )
}

const indexLabel = (i: DbIndex) =>
  `${i.unique ? 'unique index' : 'index'} ${i.name} (${i.columns.join(', ')})`

/**
 * What changed from the committed snapshot to the code's tables. A table or column that goes away,
 * changes type, joins the primary key or becomes NOT NULL breaks databases reeval already wrote, and
 * so does a new NOT NULL column without a default, which `ALTER TABLE ADD COLUMN` can't add.
 */
export function compareDbSchemas(committed: DbSchema, current: DbSchema): DbChange[] {
  const changes = differences(committed, current, 'the code has')
  const before = new Map(committed.tables.map((t) => [t.name, t]))
  for (const table of current.tables) {
    const old = before.get(table.name)
    if (!old) {
      changes.push({ path: table.name, breaking: false, message: `${table.name}: new table` })
      continue
    }
    const had = new Set(old.columns.map((c) => c.name))
    for (const col of table.columns) {
      if (had.has(col.name)) continue
      const path = `${table.name}.${col.name}`
      const breaking = col.primaryKey > 0 || (col.notNull && col.default === null)
      changes.push({
        path,
        breaking,
        message: breaking
          ? `${path}: new ${col.primaryKey > 0 ? 'primary key' : 'NOT NULL'} column with no default, which ALTER TABLE can't add to an existing database`
          : `${path}: new column`,
      })
    }
  }
  // An index only changes how fast a query runs, so adding, dropping or changing one never breaks.
  for (const i of missingIndexes(committed, current)) {
    changes.push({ path: i.name, breaking: false, message: `${indexLabel(i)}: dropped or changed` })
  }
  for (const i of missingIndexes(current, committed)) {
    changes.push({ path: i.name, breaking: false, message: `${indexLabel(i)}: new or changed` })
  }
  return changes
}

/** Each table's columns and indexes in the order SQLite stores them, ready to compare as text. */
export const encodeDbSchema = (schema: DbSchema) => `${JSON.stringify(schema, null, 2)}\n`

export function readDbSnapshot(file: string): DbSchema | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as DbSchema) : null
}

/** The corpus's SQL dumps, by name. */
export function dbCorpus(dir: string | undefined): Array<{ name: string; file: string }> {
  if (!dir || !existsSync(dir)) return []
  return readdirSync(dir)
    .filter((n) => n.endsWith('.sql'))
    .sort()
    .map((n) => ({ name: basename(n, '.sql'), file: join(dir, n) }))
}

/** SQL that recreates a database: its tables and indexes, then every row. */
export function dumpDb(db: DatabaseSync): string {
  const objects = db
    .prepare(
      `SELECT type, name, sql FROM sqlite_schema
       WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
       ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`,
    )
    .all() as Array<{ type: string; name: string; sql: string }>
  const literal = (v: unknown): string => {
    if (v === null || v === undefined) return 'NULL'
    if (typeof v === 'number' || typeof v === 'bigint') return String(v)
    return `'${String(v).replaceAll("'", "''")}'`
  }
  const lines: string[] = []
  for (const o of objects) lines.push(`${o.sql};`)
  for (const o of objects.filter((x) => x.type === 'table')) {
    const rows = db.prepare(`SELECT * FROM ${quote(o.name)}`).all() as Array<
      Record<string, unknown>
    >
    for (const row of rows) {
      const cols = Object.keys(row)
      lines.push(
        `INSERT INTO ${quote(o.name)} (${cols.map(quote).join(', ')}) VALUES (${cols.map((c) => literal(row[c])).join(', ')});`,
      )
    }
  }
  return `${lines.join('\n')}\n`
}

/**
 * Each corpus database of the store, loaded from its dump and opened the way reeval opens one, then
 * checked to hold every table, column and index a new database gets, and read by every reader.
 */
export function checkDbCorpus(
  store: DbStore,
  current: DbSchema,
  corpus = dbCorpus(store.corpus),
): Array<{ name: string; problems: string[] }> {
  const { DatabaseSync } = loadSqlite()
  const out: Array<{ name: string; problems: string[] }> = []
  for (const entry of corpus) {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-sessions-corpus-'))
    const path = join(dir, store.name)
    const problems: string[] = []
    try {
      const seed = new DatabaseSync(path)
      seed.exec(readFileSync(entry.file, 'utf8'))
      seed.close()
      const db = store.open(path)
      try {
        const opened = readDbSchema(db)
        problems.push(
          ...differences(current, opened, 'once opened, it has')
            .filter((c) => c.breaking)
            .map((c) => c.message),
          ...missingIndexes(current, opened).map(
            (i) => `${indexLabel(i)}: once opened, it lacks it or holds it on other columns`,
          ),
        )
        store.read(db)
      } finally {
        db.close()
      }
    } catch (error) {
      problems.push((error as Error).message.split('\n')[0] as string)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    if (problems.length) out.push({ name: entry.name, problems })
  }
  return out
}

/** What the author has to do, in words, for breaking changes and corpus databases that don't open. */
export function explainDb(
  store: DbStore,
  breaking: DbChange[],
  corpus: Array<{ name: string; problems: string[] }>,
): string {
  const lines: string[] = []
  if (breaking.length) {
    lines.push(
      `✗ ${store.name}'s tables (${store.source}) changed in a way that breaks databases reeval already wrote.`,
      `  Snapshot: ${relative(PACKAGE_DIR, store.snapshot)}`,
      '',
      ...breaking.map((c) => `  - ${c.message}`),
      '',
      '  Keep every table and column, with its type. Add a column as nullable or with a DEFAULT, both in',
      '  the CREATE TABLE and as an ALTER TABLE where the database is opened, so an existing one gets it too.',
      '',
    )
  }
  if (corpus.length) {
    lines.push(
      `✗ ${store.name} databases in ${relative(PACKAGE_DIR, store.corpus ?? '')} don't match a new database once reeval opens them:`,
      ...corpus.flatMap((c) => [`  ${c.name}.sql:`, ...c.problems.map((p) => `    ${p}`)]),
      '',
      '  A table or column in the CREATE TABLE has no ALTER TABLE where the database is opened, so an',
      '  existing database never gets it; an index changed under a name an existing database already',
      '  has, so CREATE INDEX IF NOT EXISTS skips it (give the changed index a new name); or a reader',
      '  expects something an older database lacks.',
      '',
    )
  }
  return lines.join('\n')
}

export type DbReport = {
  store: DbStore
  current: DbSchema
  changes: DbChange[]
  breaking: DbChange[]
  misfits: Array<{ name: string; problems: string[] }>
  /** The snapshot isn't what the code creates (a compatible change, or a first snapshot). */
  stale: boolean
}

/** Each store's tables against its snapshot, and its corpus against its tables. */
export function checkDbStores(stores = DB_STORES): DbReport[] {
  return stores.map((store) => {
    const current = currentDbSchema(store)
    const committed = readDbSnapshot(store.snapshot)
    const changes = committed ? compareDbSchemas(committed, current) : []
    return {
      store,
      current,
      changes,
      breaking: changes.filter((c) => c.breaking),
      misfits: checkDbCorpus(store, current),
      stale: !committed || encodeDbSchema(committed) !== encodeDbSchema(current),
    }
  })
}
