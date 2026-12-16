// Adds a database to the corpus, dumped as SQL: one this build writes by scanning Claude Code and
// Cursor sessions and storing a Cursor usage export. `pnpm schema:check` loads every dump, opens it
// the way reeval does and reads it, so a later change to the tables is checked against a database
// that really has today's shape.
//
//   pnpm --filter reeval corpus:sessions-db <name> [--store sessions|evidence] [--note "why"]
//     sessions (the default): test/fixtures/sessions-db/<name>.sql
//     evidence: the evidence database the scan wrote, test/fixtures/sessions-db/evidence/<name>.sql
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { parseCursorUsageCsv, storeCursorUsage } from '../../src/sessions/cursor-usage.ts'
import { openSessionsDb } from '../../src/sessions/db.ts'
import { SESSIONS_NO_PRICE_FETCH_ENV } from '../../src/sessions/pricing.ts'
import { claudeProjectSlug } from '../../src/sessions/scan-claude.ts'
import { scan, sessionsHome, writeCursorStore } from '../../test/support/sessions.ts'
import { makeRepo, richSessions, writeSession } from '../../test/support/sessions-qa.ts'
import { DB_STORES, dumpDb } from '../schema/sessions-db.ts'
import { PACKAGE_DIR } from '../schema/shapes.ts'

/** The fixture sessions' clock, so a dump only changes when what reeval stores does. */
const NOW = Date.parse('2026-12-15T12:00:00.000Z')
const at = (secs: number) => new Date(NOW - 3_600_000 + secs * 1000).toISOString()
const ms = (secs: number) => NOW - 3_600_000 + secs * 1000

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { note: { type: 'string' }, store: { type: 'string', default: 'sessions' } },
})
const name = positionals[0]
if (!name || !/^[a-z0-9-]+$/.test(name)) {
  process.stderr.write(
    'Usage: corpus:sessions-db <name> [--store sessions|evidence] [--note "why"] (name: a-z, 0-9, -)\n',
  )
  process.exit(2)
}
const store = DB_STORES.find((s) => s.name === `${values.store}.db`)
if (!store?.corpus) {
  process.stderr.write(`--store must be sessions or evidence (got ${values.store})\n`)
  process.exit(2)
}
const out = join(store.corpus, `${name}.sql`)
if (existsSync(out)) {
  process.stderr.write(
    `${relative(PACKAGE_DIR, out)} exists; corpus entries are never re-recorded\n`,
  )
  process.exit(2)
}

const dirs: string[] = []
const h = sessionsHome()
dirs.push(h.home)
process.env[SESSIONS_NO_PRICE_FETCH_ENV] = '1'
try {
  const repo = makeRepo(dirs)
  for (const s of richSessions(repo, NOW)) writeSession(h, s)
  writeCursorStore(h, [
    {
      id: 'cursor-corpus',
      folder: repo,
      createdAt: ms(0),
      lastUpdatedAt: ms(60),
      name: 'Fix the build',
      model: 'claude-opus-5-5',
      branch: 'main',
      subagentIds: ['cursor-corpus-sub'],
      bubbles: [
        { id: 'b1', type: 1, createdAt: at(0) },
        {
          id: 'b2',
          type: 2,
          createdAt: at(2),
          completedAtMs: ms(4),
          tool: {
            name: 'read_file_v2',
            params: { targetFile: 'src/app.ts', offset: 1, limit: 20 },
          },
        },
        {
          id: 'b3',
          type: 2,
          createdAt: at(5),
          completedAtMs: ms(9),
          tool: {
            name: 'run_terminal_command_v2',
            params: { command: 'pnpm test', cwd: repo },
            result: { exitCode: 1 },
            status: 'error',
            additionalData: { startedAtMs: ms(5) },
          },
        },
        {
          id: 'b4',
          type: 2,
          createdAt: at(10),
          tool: {
            name: 'task_v2',
            callId: 'call-task',
            params: { description: 'Explore tests', subagentType: 'explore' },
            result: { agentId: 'x', isBackground: false },
            additionalData: { subagentComposerId: 'cursor-corpus-sub' },
          },
        },
      ],
    },
    {
      id: 'cursor-corpus-sub',
      folder: repo,
      createdAt: ms(11),
      lastUpdatedAt: ms(20),
      isSubagent: true,
      subagentType: 'explore',
      parentId: 'cursor-corpus',
      bubbles: [
        { id: 's1', type: 1, createdAt: at(11) },
        {
          id: 's2',
          type: 2,
          createdAt: at(12),
          tool: { name: 'ripgrep_raw_search', params: { pattern: 'describe', path: 'test' } },
        },
      ],
    },
  ])
  const dbPath = join(h.home, 'sessions.db')
  scan(repo, h, dbPath)
  const db = openSessionsDb(dbPath)
  let sql = ''
  try {
    const csv = readFileSync(
      join(PACKAGE_DIR, 'test/fixtures/sessions/cursor-usage-export.csv'),
      'utf8',
    )
    storeCursorUsage(db, parseCursorUsageCsv(csv), {
      start: Date.parse('2026-11-01T00:00:00.000Z'),
      end: Date.parse('2026-11-30T23:59:59.999Z'),
    })
    if (store.name === 'sessions.db') sql = dumpDb(db)
  } finally {
    db.close()
  }
  if (store.name !== 'sessions.db') {
    const evidence = store.open(join(h.home, store.name))
    try {
      sql = dumpDb(evidence)
    } finally {
      evidence.close()
    }
  }
  // Temporary paths would make every dump differ; a reader only compares them with each other.
  sql = sql
    .replaceAll(claudeProjectSlug(repo), claudeProjectSlug('/corpus/repo'))
    .replaceAll(repo, '/corpus/repo')
    .replaceAll(h.home, '/corpus/home')
  const version = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')).version
  const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  const header = [
    `-- ${/^[aeiou]/.test(store.name) ? 'An' : 'A'} ${store.name} corpus entry${values.note ? ` (${values.note})` : ''}, written by reeval ${version} at ${sha}.`,
    "-- Don't regenerate it: pnpm schema:check opens it to prove databases of this shape still load.",
  ]
  mkdirSync(store.corpus, { recursive: true })
  writeFileSync(out, `${header.join('\n')}\n${sql}`)
  process.stdout.write(`wrote ${relative(PACKAGE_DIR, out)}\n`)
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}
