// The SQLite stores' guard: schema/<store>-db.json snapshots each store's tables, a change that would
// stop older databases from opening fails `pnpm schema:check`, and the corpus in
// test/fixtures/sessions-db/ is opened the way reeval opens a database and read by every reader.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  checkDbCorpus,
  checkDbStores,
  compareDbSchemas,
  currentDbSchema,
  DB_STORES,
  type DbSchema,
  type DbStore,
  dumpDb,
  readDbSchema,
} from '../scripts/schema/sessions-db.ts'
import { loadSqlite } from '../src/sessions/db.ts'

const sessions = DB_STORES.find((s) => s.name === 'sessions.db') as DbStore
const copy = <T>(v: T): T => structuredClone(v)
const table = (schema: DbSchema, name: string) =>
  schema.tables.find((t) => t.name === name) as DbSchema['tables'][number]

describe('SQLite stores', () => {
  test('each store matches its snapshot, and every corpus database opens and reads', () => {
    for (const r of checkDbStores()) {
      assert.deepEqual(r.breaking, [], r.store.name)
      assert.deepEqual(r.misfits, [], r.store.name)
      assert.equal(r.stale, false, `${r.store.name}: run \`pnpm --filter reeval schema:update\``)
    }
  })

  test('every table of every store has a description', () => {
    for (const store of DB_STORES) {
      for (const t of currentDbSchema(store).tables) {
        assert.ok(t.description, `${store.name}: ${t.name} has no entry in its tables map`)
      }
    }
  })

  test('a dropped column, a type change and a new NOT NULL column without a default break', () => {
    const before = currentDbSchema(sessions)
    const after = copy(before)
    const s = table(after, 'sessions')
    s.columns = s.columns.filter((c) => c.name !== 'title')
    const model = s.columns.find((c) => c.name === 'model') as (typeof s.columns)[number]
    model.type = 'INTEGER'
    s.columns.push({ name: 'owner', type: 'TEXT', notNull: true, default: null, primaryKey: 0 })
    const breaking = compareDbSchemas(before, after)
      .filter((c) => c.breaking)
      .map((c) => c.path)
    assert.deepEqual(breaking.sort(), ['sessions.model', 'sessions.owner', 'sessions.title'])
  })

  test('a new nullable column, or a NOT NULL one with a default, and a new table do not break', () => {
    const before = currentDbSchema(sessions)
    const after = copy(before)
    table(after, 'sessions').columns.push(
      { name: 'note', type: 'TEXT', notNull: false, default: null, primaryKey: 0 },
      { name: 'flags', type: 'INTEGER', notNull: true, default: '0', primaryKey: 0 },
    )
    after.tables.push({ name: 'extra', description: 'x', columns: [], indexes: [] })
    const changes = compareDbSchemas(before, after)
    assert.deepEqual(
      changes.map((c) => [c.path, c.breaking]),
      [
        ['sessions.note', false],
        ['sessions.flags', false],
        ['extra', false],
      ],
    )
  })

  test('canary: a column the CREATE TABLE has but no ALTER TABLE adds fails the corpus check', () => {
    const current = copy(currentDbSchema(sessions))
    table(current, 'events').columns.push({
      name: 'only_in_create',
      type: 'TEXT',
      notNull: false,
      default: null,
      primaryKey: 0,
    })
    const misfits = checkDbCorpus(sessions, current)
    assert.ok(misfits.length > 0)
    for (const m of misfits) assert.match(m.problems.join('\n'), /events\.only_in_create/)
  })

  test('an index added, dropped or changed is reported and never breaks', () => {
    const before = currentDbSchema(sessions)
    const after = copy(before)
    const events = table(after, 'events')
    events.indexes = events.indexes.filter((i) => i.name !== 'idx_events_repo_type')
    table(after, 'sessions').indexes.push({
      name: 'idx_sessions_model',
      columns: ['model'],
      unique: false,
    })
    const changes = compareDbSchemas(before, after)
    assert.deepEqual(
      changes.map((c) => [c.path, c.breaking]),
      [
        ['idx_events_repo_type', false],
        ['idx_sessions_model', false],
      ],
    )
  })

  test('canary: an index changed under a name older databases already have fails the corpus check', () => {
    const current = copy(currentDbSchema(sessions))
    const index = table(current, 'events').indexes.find(
      (i) => i.name === 'idx_events_session_seq',
    ) as DbSchema['tables'][number]['indexes'][number]
    index.columns = ['session_id', 'seq', 'type']
    const misfits = checkDbCorpus(sessions, current)
    assert.ok(misfits.length > 0)
    for (const m of misfits) assert.match(m.problems.join('\n'), /idx_events_session_seq/)
  })

  test('a reader that needs a column an older database lacks fails the corpus check', () => {
    const store: DbStore = {
      ...sessions,
      read: (db) => {
        db.prepare('SELECT no_such_column FROM sessions').all()
      },
    }
    const misfits = checkDbCorpus(store, currentDbSchema(sessions))
    assert.ok(misfits.length > 0)
    assert.match(misfits[0]?.problems.join('\n') ?? '', /no_such_column/)
  })

  test('a dump recreates the database: its tables, indexes and rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-dump-'))
    try {
      const { DatabaseSync } = loadSqlite()
      const db = sessions.open(join(dir, 'a.db'))
      db.prepare(
        `INSERT INTO sessions (session_id, repo_root, harness, started_at, updated_at, title, cost_usd)
         VALUES ('s1', '/r', 'claude-code', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'it''s', 0.5)`,
      ).run()
      const sql = dumpDb(db)
      const schema = readDbSchema(db)
      db.close()
      writeFileSync(join(dir, 'dump.sql'), sql)
      const again = new DatabaseSync(join(dir, 'b.db'))
      again.exec(sql)
      assert.deepEqual(readDbSchema(again), schema)
      assert.deepEqual(
        { ...(again.prepare('SELECT title, cost_usd FROM sessions').get() as object) },
        { title: "it's", cost_usd: 0.5 },
      )
      again.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
