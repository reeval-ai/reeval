// Pricing `reeval sessions` from tokens: the math, the price sources and their order, model-id
// matching, pricing when sessions are read (never when scanned), and the `cost_source` migration.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { storeCursorUsage } from '../src/sessions/cursor-usage.ts'
import {
  getSession,
  listSessions,
  openSessionsDb,
  upsertSessionWithEvents,
} from '../src/sessions/db.ts'
import {
  BUNDLED_PRICES,
  estimateCostUsd,
  loadSessionPricer,
  pricingModelId,
  refreshSessionPrices,
  totalCostSource,
  usageCostUsd,
} from '../src/sessions/pricing.ts'
import { buildSessionsReport, formatSessionsReport } from '../src/sessions/report.ts'
import { buildDashboardBoxes } from '../src/sessions/tui-dashboard.ts'
import type { ModelUsage, SessionRecord } from '../src/sessions/types.ts'
import {
  type SessionsHome,
  scan,
  sessionsHome,
  writeClaudeSession,
  writeCursorStore,
} from './support/sessions.ts'

const cacheHome = mkdtempSync(join(tmpdir(), 'reeval-sessions-pricing-cache-'))
process.env.XDG_CACHE_HOME = cacheHome
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
const modelsDevCache = join(cacheHome, 'reeval', 'models-dev-prices.json')

const dirs: string[] = []
let savedDbEnv: string | undefined
let h: SessionsHome

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dir = mkdtempSync(join(tmpdir(), 'reeval-sessions-pricing-'))
  dirs.push(dir)
  process.env.REEVAL_SESSIONS_DB = join(dir, 'sessions.db')
  h = sessionsHome()
  dirs.push(h.home)
  h.env.REEVAL_SESSIONS_DB = process.env.REEVAL_SESSIONS_DB
})

afterEach(() => {
  if (savedDbEnv === undefined) delete process.env.REEVAL_SESSIONS_DB
  else process.env.REEVAL_SESSIONS_DB = savedDbEnv
  delete process.env.REEVAL_PRICES
  rmSync(modelsDevCache, { force: true })
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

const usage = (over: Partial<ModelUsage>): ModelUsage => ({
  model: 'claude-opus-5-5',
  fast: false,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  ...over,
})

const near = (actual: number | null, expected: number) => {
  assert.ok(actual !== null, `expected ${expected}, got null`)
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${expected}, got ${actual}`)
}

describe('sessions pricing math', () => {
  test('prices input, output, cache reads and both cache writes, 1-hour ones at 2x input', () => {
    // Opus 5.5: $4 in, $0.20 cache read, $5 cache write, $20 out per million.
    const cost = usageCostUsd(
      usage({ input: 1000, output: 2000, cacheRead: 10_000, cacheWrite: 3000, cacheWrite1h: 2000 }),
      [4, 0.2, 5, 20],
    )
    // 1000*4 + 2000*20 + 10000*0.2 + 1000*5 (5-minute) + 2000*4*2 (1-hour)
    near(cost, (4000 + 40_000 + 2000 + 5000 + 16_000) / 1e6)
  })

  test('sums each model at its own price', () => {
    const cost = estimateCostUsd(
      [
        usage({ model: 'claude-opus-5-5', input: 1_000_000 }),
        usage({ model: 'claude-haiku-5-5', output: 1_000_000 }),
      ],
      loadSessionPricer(),
    )
    near(cost, 4 + 0.5)
  })

  test('prices a fast call at the fast price, and at the standard one when none is listed', () => {
    const pricer = loadSessionPricer()
    near(estimateCostUsd([usage({ fast: true, input: 1_000_000 })], pricer), 8)
    near(
      estimateCostUsd(
        [usage({ model: 'claude-sonnet-5-5', fast: true, input: 1_000_000 })],
        pricer,
      ),
      2,
    )
  })

  test('gives no estimate when any tokens are on an unpriced model, or there are no tokens', () => {
    const pricer = loadSessionPricer()
    assert.equal(
      estimateCostUsd(
        [usage({ input: 100 }), usage({ model: 'mystery-model-1', input: 100 })],
        pricer,
      ),
      null,
    )
    assert.equal(estimateCostUsd([usage({ model: null, input: 100 })], pricer), null)
    assert.equal(estimateCostUsd([usage({ model: 'mystery-model-1' })], pricer), null)
    assert.equal(estimateCostUsd([], pricer), null)
  })

  test('says when a total mixes recorded and estimated costs', () => {
    assert.equal(totalCostSource(['recorded', null, 'recorded']), 'recorded')
    assert.equal(totalCostSource(['estimated', 'estimated']), 'estimated')
    assert.equal(totalCostSource(['recorded', 'estimated']), 'mixed')
    assert.equal(totalCostSource([null, undefined]), null)
  })
})

describe('sessions price sources and model ids', () => {
  test('matches model ids with effort suffixes, dates, labels, dots, Bedrock and Vertex', () => {
    const pricer = loadSessionPricer()
    const sonnet = BUNDLED_PRICES['claude-sonnet-5-5']
    assert.deepEqual(pricer('claude-sonnet-5-5-high'), sonnet)
    assert.deepEqual(pricer('claude-opus-5-5[1m]'), BUNDLED_PRICES['claude-opus-5-5'])
    assert.deepEqual(pricer('claude-opus-5.5'), BUNDLED_PRICES['claude-opus-5-5'])
    assert.deepEqual(pricer('claude-haiku-4-5-20251001'), BUNDLED_PRICES['claude-haiku-4-5'])
    assert.deepEqual(pricer('composer-2.5'), BUNDLED_PRICES['composer-2.5'])
    assert.deepEqual(pricer('gpt-5-mini'), BUNDLED_PRICES['gpt-5-mini'])
    assert.equal(pricingModelId('us.anthropic.claude-opus-4-6-v1:0'), 'claude-opus-4-6')
    assert.equal(pricingModelId('claude-haiku-4-5@20251001'), 'claude-haiku-4-5')
    near(
      estimateCostUsd(
        [usage({ model: 'us.anthropic.claude-opus-4-6-v1:0', input: 1_000_000 })],
        pricer,
      ),
      5,
    )
  })

  test('never prices an unknown version at a neighbor’s price', () => {
    const pricer = loadSessionPricer()
    assert.equal(pricer('claude-opus-4-9'), null)
    assert.equal(pricer('gpt-5.9'), null)
    assert.equal(pricer('auto'), null)
  })

  test('models.dev’s cached prices win over the bundled table, which fills the gaps', () => {
    mkdirSync(join(cacheHome, 'reeval'), { recursive: true })
    writeFileSync(
      modelsDevCache,
      JSON.stringify({
        fetchedAt: '2020-01-01T00:00:00.000Z',
        table: { 'claude-opus-5-5': [1, 0.1, 1.25, 5] },
      }),
    )
    const pricer = loadSessionPricer()
    assert.deepEqual(pricer('claude-opus-5-5'), [1, 0.1, 1.25, 5], 'a stale copy is still used')
    assert.deepEqual(pricer('composer-2'), BUNDLED_PRICES['composer-2'])
  })

  test('a REEVAL_PRICES file wins over both, and REEVAL_PRICES=none prices nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-own-prices-'))
    dirs.push(dir)
    const file = join(dir, 'prices.json')
    writeFileSync(file, JSON.stringify({ 'composer-2': { input: 9, output: 9 } }))
    assert.deepEqual(loadSessionPricer({ REEVAL_PRICES: file })('composer-2'), [9, 9, 9, 9])
    assert.deepEqual(
      loadSessionPricer({ REEVAL_PRICES: file })('claude-opus-5-5'),
      BUNDLED_PRICES['claude-opus-5-5'],
    )
    assert.equal(loadSessionPricer({ REEVAL_PRICES: 'none' })('claude-opus-5-5'), null)
    // An unreadable file is skipped, never thrown.
    assert.deepEqual(
      loadSessionPricer({ REEVAL_PRICES: join(dir, 'missing.json') })('composer-2'),
      BUNDLED_PRICES['composer-2'],
    )
  })

  test('REEVAL_SESSIONS_NO_PRICE_FETCH=1 keeps the refresh off the network', async () => {
    await refreshSessionPrices({ REEVAL_SESSIONS_NO_PRICE_FETCH: '1' })
    assert.equal(existsSync(modelsDevCache), false)
  })
})

function makeRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-sessions-pricing-repo-')))
  dirs.push(repo)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  return repo
}

const userRow = (repo: string) => ({
  type: 'user',
  cwd: repo,
  timestamp: '2026-12-01T10:00:00.000Z',
  message: { role: 'user', content: 'Do the thing' },
})

const assistantRow = (requestId: string, model: string, u: Record<string, unknown>) => ({
  type: 'assistant',
  requestId,
  timestamp: '2026-12-01T10:00:05.000Z',
  message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], usage: u },
})

/** Writes a Claude Code transcript of `rows` and scans it. */
function endSession(sessionId: string, repo: string, rows: readonly unknown[]) {
  writeClaudeSession(h, repo, sessionId, rows)
  scan(repo, h)
  return storedAndRead(sessionId)
}

/** The session as the scan stored it (cost and its source, raw) and as `reeval sessions` reads it. */
function storedAndRead(sessionId: string) {
  const db = openSessionsDb()
  try {
    const stored = db
      .prepare('SELECT repo_root, cost_usd, cost_source FROM sessions WHERE session_id = ?')
      .get(sessionId) as
      | { repo_root: string; cost_usd: number | null; cost_source: string | null }
      | undefined
    assert.ok(stored, `no session ${sessionId}`)
    const read = listSessions(db, stored.repo_root).find((s) => s.sessionId === sessionId)
    assert.ok(read)
    return { stored, read }
  } finally {
    db.close()
  }
}

describe('sessions priced when read, never when scanned', () => {
  test('a Claude Code session with no cost stores its tokens and is priced per model on read', () => {
    const repo = makeRepo()
    const rows = [
      userRow(repo),
      assistantRow('req_1', 'claude-opus-5-5', {
        input_tokens: 1000,
        output_tokens: 2000,
        cache_read_input_tokens: 10_000,
        cache_creation_input_tokens: 3000,
        cache_creation: { ephemeral_1h_input_tokens: 2000, ephemeral_5m_input_tokens: 1000 },
      }),
      assistantRow('req_2', 'claude-haiku-5-5', { input_tokens: 10_000, output_tokens: 1000 }),
    ]
    const { stored, read } = endSession('cc-priced', repo, rows)
    assert.deepEqual([stored.cost_usd, stored.cost_source], [null, null])
    near(read.costUsd, 0.067 + 0.0015)
    assert.equal(read.costSource, 'estimated')
  })

  test('a recorded cost wins over the estimate', () => {
    const repo = makeRepo()
    const rows = [
      userRow(repo),
      assistantRow('req_1', 'claude-opus-5-5', { input_tokens: 1000, output_tokens: 2000 }),
      { type: 'cost-state', totalCostUSD: 0.5 },
    ]
    const { stored, read } = endSession('cc-recorded', repo, rows)
    assert.deepEqual([stored.cost_usd, stored.cost_source], [0.5, 'recorded'])
    assert.deepEqual([read.costUsd, read.costSource], [0.5, 'recorded'])
  })

  test('a session on an unpriced model has no cost', () => {
    const repo = makeRepo()
    const rows = [
      userRow(repo),
      assistantRow('req_1', 'mystery-model-1', { input_tokens: 1000, output_tokens: 2000 }),
    ]
    const { read } = endSession('cc-unpriced', repo, rows)
    assert.deepEqual([read.costUsd, read.costSource], [null, null])
  })

  test('a Cursor session whose usage export has no cost is estimated at its model on read', () => {
    const repo = makeRepo()
    const ms = Date.parse('2026-12-01T10:00:00.000Z')
    writeCursorStore(h, [
      {
        id: 'cursor-priced',
        folder: repo,
        createdAt: ms,
        lastUpdatedAt: ms + 5000,
        model: 'composer-2',
        bubbles: [
          { id: 'b1', type: 1, createdAt: new Date(ms).toISOString() },
          { id: 'b2', type: 2, createdAt: new Date(ms + 1000).toISOString() },
        ],
      },
    ])
    // Cursor keeps no tokens on disk: they come from its usage export.
    const db = openSessionsDb()
    storeCursorUsage(
      db,
      [
        {
          ts: new Date(ms + 1000).toISOString(),
          kind: 'Included',
          model: 'composer-2',
          maxMode: 'No',
          inputTokens: 1_000_000,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 1_000_000,
          costUsd: null,
          costLabel: 'Included',
        },
      ],
      { start: ms, end: ms + 10_000 },
    )
    db.close()
    scan(repo, h)
    const { stored, read } = storedAndRead('cursor-priced')
    assert.deepEqual([stored.cost_usd, stored.cost_source], [null, null])
    near(read.costUsd, 0.5 + 2.5)
    assert.equal(read.costSource, 'estimated')
  })

  test('a price change re-prices a session recorded before it', () => {
    const repo = makeRepo()
    const rows = [
      userRow(repo),
      assistantRow('req_1', 'claude-opus-5-5', { input_tokens: 1_000_000 }),
    ]
    near(endSession('cc-repriced', repo, rows).read.costUsd, 4)

    const file = join(repo, 'prices.json')
    writeFileSync(file, JSON.stringify({ 'claude-opus-5-5': { input: 1, output: 5 } }))
    process.env.REEVAL_PRICES = file
    const { read } = storedAndRead('cc-repriced')
    near(read.costUsd, 1)
    assert.equal(read.costSource, 'estimated')

    process.env.REEVAL_PRICES = 'none'
    assert.deepEqual(
      [storedAndRead('cc-repriced').read.costUsd, storedAndRead('cc-repriced').read.costSource],
      [null, null],
    )
  })
})

const row = (id: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId: id,
  repoRoot: '/repo',
  worktreePath: '/repo',
  harness: 'claude-code',
  model: 'claude-sonnet-5-5',
  title: id,
  startedAt: '2026-12-01T10:00:00.000Z',
  endedAt: '2026-12-01T10:10:00.000Z',
  durationMs: 600_000,
  gitSha: null,
  gitBranch: 'main',
  turns: 1,
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  turn1InputTokens: 1000,
  costUsd: null,
  costSource: null,
  bundleHashStart: null,
  bundleHashEnd: null,
  bundleModified: false,
  eagerTokens: 0,
  lazyTokensAvailable: 0,
  lazyTokensRead: 0,
  toolCalls: 0,
  toolErrors: 0,
  preCompacts: 0,
  subagentCount: 0,
  subagentUsage: null,
  updatedAt: '2026-12-01T10:10:00.000Z',
  ...over,
})

describe('sessions cost_source column', () => {
  test('migrating an older database marks its stored costs recorded', () => {
    const first = openSessionsDb()
    try {
      upsertSessionWithEvents(first, row('A', { costUsd: 0.2, costSource: 'recorded' }), [])
      upsertSessionWithEvents(first, row('B'), [])
      first.exec('ALTER TABLE sessions DROP COLUMN cost_source')
      first.exec('ALTER TABLE sessions DROP COLUMN model_usage')
    } finally {
      first.close()
    }

    openSessionsDb().close()
    const db = openSessionsDb()
    try {
      const raw = (id: string) =>
        (
          db.prepare('SELECT cost_source FROM sessions WHERE session_id = ?').get(id) as {
            cost_source: string | null
          }
        ).cost_source
      assert.equal(raw('A'), 'recorded')
      assert.equal(raw('B'), null)
      assert.equal(getSession(db, 'B')?.costUsd, null, 'a raw read stores no estimate')

      // Reading the sessions back prices B from its totals: Sonnet 5.5, $2 in and $10 out.
      const listed = new Map(listSessions(db, '/repo').map((s) => [s.sessionId, s]))
      assert.equal(listed.get('A')?.costSource, 'recorded')
      near(listed.get('B')?.costUsd ?? null, (1000 * 2 + 100 * 10) / 1e6)
      assert.equal(listed.get('B')?.costSource, 'estimated')
    } finally {
      db.close()
    }
  })

  test('an estimate is never stored, and a newer recorded cost replaces an older one', () => {
    const db = openSessionsDb()
    const raw = (id: string) => {
      const r = db
        .prepare('SELECT cost_usd, cost_source FROM sessions WHERE session_id = ?')
        .get(id) as { cost_usd: number | null; cost_source: string | null }
      return [r.cost_usd, r.cost_source]
    }
    try {
      upsertSessionWithEvents(db, row('A', { costUsd: 0.2, costSource: 'recorded' }), [])
      upsertSessionWithEvents(db, row('A', { costUsd: 0.9, costSource: 'estimated' }), [])
      assert.deepEqual(raw('A'), [0.2, 'recorded'])
      upsertSessionWithEvents(db, row('A', { costUsd: 0.3, costSource: 'recorded' }), [])
      assert.deepEqual(raw('A'), [0.3, 'recorded'])

      upsertSessionWithEvents(db, row('N', { costUsd: 0.9, costSource: 'estimated' }), [])
      assert.deepEqual(raw('N'), [null, null])

      // A reeval without the column stores its cost with no source.
      upsertSessionWithEvents(db, row('L', { costUsd: 0.7, costSource: 'recorded' }), [])
      db.exec("UPDATE sessions SET cost_source = NULL WHERE session_id = 'L'")
      assert.deepEqual(
        [getSession(db, 'L')?.costUsd, getSession(db, 'L')?.costSource],
        [0.7, 'recorded'],
      )
      upsertSessionWithEvents(db, row('L', { costUsd: 0.1, costSource: 'estimated' }), [])
      assert.deepEqual(raw('L'), [0.7, 'recorded'])
    } finally {
      db.close()
    }
  })

  test('a cost stored as an estimate is read as none and re-priced, and dropped on upsert', () => {
    const db = openSessionsDb()
    try {
      upsertSessionWithEvents(db, row('E'), [])
      db.exec(
        "UPDATE sessions SET cost_usd = 9.99, cost_source = 'estimated' WHERE session_id = 'E'",
      )

      assert.deepEqual(
        [getSession(db, 'E')?.costUsd, getSession(db, 'E')?.costSource],
        [null, null],
      )
      // Sonnet 5.5 at today's prices: $2 in and $10 out per million.
      const listed = listSessions(db, '/repo').find((s) => s.sessionId === 'E')
      near(listed?.costUsd ?? null, (1000 * 2 + 100 * 10) / 1e6)
      assert.equal(listed?.costSource, 'estimated')

      upsertSessionWithEvents(db, row('E'), [])
      const raw = db
        .prepare("SELECT cost_usd, cost_source FROM sessions WHERE session_id = 'E'")
        .get() as { cost_usd: number | null; cost_source: string | null }
      assert.deepEqual([raw.cost_usd, raw.cost_source], [null, null])

      upsertSessionWithEvents(db, row('R'), [])
      db.exec(
        "UPDATE sessions SET cost_usd = 0.1, cost_source = 'estimated' WHERE session_id = 'R'",
      )
      upsertSessionWithEvents(db, row('R', { costUsd: 0.4, costSource: 'recorded' }), [])
      assert.deepEqual(
        [getSession(db, 'R')?.costUsd, getSession(db, 'R')?.costSource],
        [0.4, 'recorded'],
      )
    } finally {
      db.close()
    }
  })
})

describe('sessions cost source in the report and dashboard', () => {
  test('marks estimates and says when a total mixes them with recorded costs', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-sessions-pricing-report-')))
    dirs.push(repo)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    const db = openSessionsDb()
    try {
      upsertSessionWithEvents(
        db,
        row('rec', { repoRoot: repo, worktreePath: repo, costUsd: 0.2, costSource: 'recorded' }),
        [],
      )
      // No cost stored: priced on read at Sonnet 5.5, $0.003.
      upsertSessionWithEvents(
        db,
        row('est', { repoRoot: repo, worktreePath: repo, startedAt: '2026-12-02T10:00:00.000Z' }),
        [],
      )
    } finally {
      db.close()
    }

    const report = buildSessionsReport({ cwd: repo, env: h.env })
    const json = JSON.parse(JSON.stringify(report))
    assert.equal(json.totalCostUsd, 0.203)
    assert.equal(json.totalCostSource, 'mixed')
    const bySession = new Map(
      json.sessions.map((s: { sessionId: string; costSource: string }) => [s.sessionId, s]),
    )
    assert.equal((bySession.get('rec') as { costSource: string }).costSource, 'recorded')
    assert.equal((bySession.get('est') as { costSource: string }).costSource, 'estimated')
    assert.equal(json.insights.tokens.costSource, 'mixed')

    const text = formatSessionsReport(report)
    assert.ok(text.includes('Cost: $0.203 (part estimated from tokens)'), text)
    const verbose = formatSessionsReport(
      buildSessionsReport({ cwd: repo, env: h.env, verbose: true }),
      {
        verbose: true,
      },
    )
    assert.ok(verbose.includes('~$0.003'), verbose)

    const sessionsBox = buildDashboardBoxes(report).find((b) => b.id === 'sessions')
    assert.ok(sessionsBox?.summary.includes('$0.203 (part estimated from tokens)'))
    const estRow = sessionsBox?.list?.rows.find((r) => r.key === 'est')
    assert.equal(estRow?.cells[2], '~$0.003')
  })
})
