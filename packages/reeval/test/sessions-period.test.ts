// Tests for `reeval sessions` periods: local-day boundaries, the previous period a comparison
// uses, the compare math, `--period` and `--compare`, and the dashboard's `t` and `c` keys.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { sessionsCommand } from '../src/sessions/command.ts'
import { openSessionsDb, upsertSessionWithEvents } from '../src/sessions/db.ts'
import {
  comparePeriods,
  costEstimateNote,
  cyclePeriod,
  formatComparison,
  formatComparisonMarkdown,
  formatMetricDelta,
  formatMetricValue,
  metricTrend,
  type PeriodComparison,
  type PeriodMetric,
  type PeriodMetricKey,
  type PeriodWindow,
  previousWindow,
  scopeWindow,
} from '../src/sessions/period.ts'
import type { CostTotalSource } from '../src/sessions/pricing.ts'
import type { SessionsReport } from '../src/sessions/report.ts'
import {
  createInitialTuiState,
  loadTuiSnapshot,
  reduceTuiKey,
  renderTuiFrame,
  type TuiState,
} from '../src/sessions/tui-model.ts'
import type { SessionRecord } from '../src/sessions/types.ts'
import { colors, stripAnsi } from '../src/ui/colors.ts'
import { type SessionsHome, scan, sessionsHome, writeClaudeSession } from './support/sessions.ts'

const dirs: string[] = []
let savedDbEnv: string | undefined
let h: SessionsHome

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-period-db-'))
  dirs.push(dbDir)
  process.env.REEVAL_SESSIONS_DB = join(dbDir, 'sessions.db')
  h = sessionsHome()
  dirs.push(h.home)
  h.env.REEVAL_SESSIONS_DB = process.env.REEVAL_SESSIONS_DB
})

afterEach(() => {
  if (savedDbEnv === undefined) delete process.env.REEVAL_SESSIONS_DB
  else process.env.REEVAL_SESSIONS_DB = savedDbEnv
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

/** Local time, so the boundaries hold in any time zone. */
const local = (y: number, m: number, d: number, h = 0, min = 0) =>
  new Date(y, m - 1, d, h, min).toISOString()

describe('period windows', () => {
  const now = new Date(2026, 11, 9, 15, 30) // 2026-12-09 15:30 local

  test('today starts at local midnight, and yesterday stops at the same time of day', () => {
    assert.deepEqual(scopeWindow({ period: 'today' }, now), {
      label: 'Today',
      from: local(2026, 12, 9),
      to: null,
    })
    assert.deepEqual(previousWindow({ period: 'today' }, now), {
      label: 'Yesterday to this time',
      from: local(2026, 12, 8),
      to: local(2026, 12, 8, 15, 30),
    })
  })

  test('7d and 30d count today as their last local day', () => {
    assert.equal(scopeWindow({ period: '7d' }, now).from, local(2026, 12, 3))
    assert.deepEqual(previousWindow({ period: '7d' }, now), {
      label: 'Previous 7 days to the same time',
      from: local(2026, 11, 26),
      to: local(2026, 12, 2, 15, 30),
    })
    assert.equal(scopeWindow({ period: '30d' }, now).from, local(2026, 11, 10))
    assert.deepEqual(previousWindow({ period: '30d' }, now), {
      label: 'Previous 30 days to the same time',
      from: local(2026, 10, 11),
      to: local(2026, 11, 9, 15, 30),
    })
  })

  test('this month starts on the 1st, and last month is cut to the same span', () => {
    assert.equal(scopeWindow({ period: 'month' }, now).from, local(2026, 12, 1))
    assert.deepEqual(previousWindow({ period: 'month' }, now), {
      label: 'Last month to the same day and time',
      from: local(2026, 11, 1),
      to: local(2026, 11, 9, 15, 30),
    })
    // March 31 reaches past the end of February: the previous span stops at March 1.
    const lateMarch = new Date(2026, 2, 31, 12)
    assert.deepEqual(previousWindow({ period: 'month' }, lateMarch), {
      label: 'Last month to the same day and time',
      from: local(2026, 2, 1),
      to: local(2026, 3, 1),
    })
    // January steps back into the previous year.
    assert.equal(
      previousWindow({ period: 'month' }, new Date(2026, 0, 5))?.from,
      local(2025, 12, 1),
    )
  })

  test('all is unbounded and has nothing before it', () => {
    assert.deepEqual(scopeWindow({ period: 'all' }, now), {
      label: 'All time',
      from: null,
      to: null,
    })
    assert.equal(previousWindow({ period: 'all' }, now), null)
  })

  test('a --since window compares with the same duration just before it', () => {
    const scope = { sinceMs: 2 * 86_400_000, sinceLabel: '2d' }
    const start = new Date(now.getTime() - 2 * 86_400_000).toISOString()
    assert.deepEqual(scopeWindow(scope, now), { label: 'since 2d', from: start, to: null })
    assert.deepEqual(previousWindow(scope, now), {
      label: 'previous 2d',
      from: new Date(now.getTime() - 4 * 86_400_000).toISOString(),
      to: start,
    })
  })

  test('t cycles forward and T back, wrapping round', () => {
    assert.equal(cyclePeriod('today', 1), '7d')
    assert.equal(cyclePeriod('all', 1), 'today')
    assert.equal(cyclePeriod('today', -1), 'all')
    assert.equal(cyclePeriod(null, 1), 'today')
  })
})

/** The fields of a report a comparison reads. */
function report(over: {
  sessions: number
  medianTurns?: number
  activeMs?: number
  toolCalls?: number
  errorRate?: number
  friction?: number
  thrash?: number
  tokens?: number
  cost?: number | null
  costSource?: CostTotalSource | null
  cacheHit?: number
  turns?: number
}): SessionsReport {
  return {
    totalSessions: over.sessions,
    medianTurns: over.medianTurns ?? 0,
    totalActiveMs: over.activeMs ?? 0,
    activeTimeUnknown: 0,
    totalToolCalls: over.toolCalls ?? 0,
    toolErrorRatePct: over.errorRate ?? 0,
    totalCostUsd: over.cost ?? null,
    totalCostSource: over.costSource ?? null,
    insights: {
      thresholds: { longTurnMs: 0, longTurnBasis: 'fixed', turnsSampled: over.turns ?? 0 },
      friction: Array.from({ length: over.friction ?? 0 }),
      thrash: Array.from({ length: over.thrash ?? 0 }),
      longTurns: [],
      tokens: { totalTokens: over.tokens ?? 0, cacheHitPct: over.cacheHit ?? 0 },
    },
  } as unknown as SessionsReport
}

/** The metrics by key; a comparison always has all nine. */
const byKey = (c: PeriodComparison) =>
  Object.fromEntries(c.metrics.map((x) => [x.key, x])) as Record<PeriodMetricKey, PeriodMetric>

const win = (label: string): PeriodWindow => ({ label, from: null, to: null })

describe('compare math', () => {
  const cmp = comparePeriods(
    {
      window: win('Previous 7 days to the same time'),
      report: report({
        sessions: 4,
        medianTurns: 6,
        activeMs: 3_600_000,
        toolCalls: 100,
        errorRate: 10,
        friction: 2,
        thrash: 0,
        tokens: 1000,
        cost: 2,
        cacheHit: 50,
        turns: 20,
      }),
    },
    {
      window: win('Last 7 days'),
      report: report({
        sessions: 6,
        medianTurns: 6,
        activeMs: 5_400_000,
        toolCalls: 50,
        errorRate: 4,
        friction: 3,
        thrash: 1,
        tokens: 2500,
        cost: 1.5,
        cacheHit: 62.5,
        turns: 30,
      }),
    },
  )
  const m = byKey(cmp)

  test('deltas are B − A with the relative change from A', () => {
    assert.deepEqual(
      cmp.metrics.map((x) => x.key),
      [
        'sessions',
        'medianTurns',
        'activeMs',
        'toolErrorRatePct',
        'friction',
        'thrash',
        'tokens',
        'costUsd',
        'cacheHitPct',
      ],
    )
    assert.equal(m.sessions?.delta, 2)
    assert.equal(m.sessions?.deltaPct, 50)
    assert.equal(m.medianTurns?.delta, 0)
    assert.equal(m.activeMs?.delta, 1_800_000)
    assert.equal(m.tokens?.deltaPct, 150)
    assert.equal(m.costUsd?.delta, -0.5)
    assert.equal(m.costUsd?.deltaPct, -25)
  })

  test('rates change in percentage points, with no relative change', () => {
    assert.equal(m.toolErrorRatePct?.delta, -6)
    assert.equal(m.toolErrorRatePct?.deltaPct, null)
    assert.equal(formatMetricDelta(m.toolErrorRatePct), '-6.0pp')
    assert.equal(formatMetricDelta(m.cacheHitPct), '+12.5pp')
  })

  test('a rise from zero has no percentage, and fewer errors is an improvement', () => {
    assert.equal(m.thrash?.deltaPct, null)
    assert.equal(formatMetricDelta(m.thrash), '+1 (new)')
    assert.equal(formatMetricDelta(m.sessions), '+2 (+50%)')
    assert.equal(formatMetricDelta(m.activeMs), '+30m (+50%)')
    assert.equal(formatMetricDelta(m.medianTurns), '±0')
    assert.equal(metricTrend(m.toolErrorRatePct), 'good')
    assert.equal(metricTrend(m.friction), 'bad')
    assert.equal(metricTrend(m.cacheHitPct), 'good')
    assert.equal(metricTrend(m.sessions), null)
  })

  test('each side keeps its sample size', () => {
    assert.deepEqual(
      [cmp.a.sessions, cmp.a.turns, cmp.a.toolCalls, cmp.b.sessions, cmp.b.turns],
      [4, 20, 100, 6, 30],
    )
    const text = formatComparison(cmp)
    assert.match(
      text,
      /A {2}Previous 7 days to the same time: now → now · 4 sessions, 20 timed turns, 100 tool calls/,
    )
    assert.doesNotMatch(text, /Active time leaves out/, 'no session has an unknown time')
    assert.match(
      text,
      /A covers the same elapsed time as B\. Sessions count in the window they started in\./,
    )
    assert.match(text, /Few sessions on one side/)
  })

  test('a side with nothing to measure shows — instead of a made-up change', () => {
    const empty = comparePeriods(
      { window: win('A'), report: report({ sessions: 0, cost: null }) },
      { window: win('B'), report: report({ sessions: 3, toolCalls: 10, errorRate: 20, cost: 1 }) },
    )
    const e = byKey(empty)
    const keys: PeriodMetricKey[] = ['medianTurns', 'toolErrorRatePct', 'costUsd', 'cacheHitPct']
    for (const key of keys) {
      assert.equal(e[key]?.a, null, key)
      assert.equal(e[key]?.delta, null, key)
      assert.equal(formatMetricDelta(e[key]), '—')
    }
    assert.equal(e.sessions?.delta, 3)
  })
})

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-period-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
}

/** Writes and scans a short Claude Code session with one failing command at `day` 10:00 UTC. */
function recordSession(repo: string, id: string, day: string): void {
  const rows = [
    { type: 'user', timestamp: `${day}T10:00:00Z`, message: { role: 'user', content: id } },
    {
      type: 'assistant',
      requestId: `${id}-r1`,
      timestamp: `${day}T10:00:05Z`,
      message: {
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 3000 },
        content: [{ type: 'tool_use', id: `${id}-a`, name: 'Bash', input: { command: 'false' } }],
      },
    },
    {
      type: 'user',
      timestamp: `${day}T10:01:00Z`,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `${id}-a`, is_error: true, content: 'x' }],
      },
    },
  ]
  writeClaudeSession(
    h,
    repo,
    id,
    rows.map((r) => ({ ...r, sessionId: id, cwd: repo })),
  )
  scan(repo, h)
}

/** Two sessions in the last 7 days of `NOW` and one in the 7 days before. */
function recordedRepo(): string {
  const repo = makeRepo()
  recordSession(repo, 'sess-new1', '2026-12-01')
  recordSession(repo, 'sess-new2', '2026-12-03')
  recordSession(repo, 'sess-old1', '2026-11-25')
  return repo
}

const NOW = Date.parse('2026-12-05T12:00:00Z')

describe('estimated costs in a comparison', () => {
  test('an estimated cost shows ~, and a note names each side that has estimates', () => {
    const cmp = comparePeriods(
      { window: win('A'), report: report({ sessions: 5, cost: 1, costSource: 'mixed' }) },
      { window: win('B'), report: report({ sessions: 5, cost: 2, costSource: 'estimated' }) },
    )
    const cost = byKey(cmp).costUsd
    assert.equal(formatMetricValue(cost, 'a'), '$1.00')
    assert.equal(formatMetricValue(cost, 'b'), '~$2.00')
    const note = 'Cost is part estimated from tokens in A and estimated from tokens in B.'
    assert.equal(costEstimateNote(cmp), note)
    assert.ok(formatComparison(cmp).includes(note))
    assert.ok(formatComparisonMarkdown(cmp).includes('| Cost | $1.00 | ~$2.00 | +$1.00 (+100%) |'))
  })

  test('recorded costs on both sides need no note', () => {
    const cmp = comparePeriods(
      { window: win('A'), report: report({ sessions: 5, cost: 1, costSource: 'recorded' }) },
      { window: win('B'), report: report({ sessions: 5, cost: 2, costSource: 'recorded' }) },
    )
    assert.equal(formatMetricValue(byKey(cmp).costUsd, 'b'), '$2.00')
    assert.equal(costEstimateNote(cmp), null)
  })
})

describe('active time in a comparison', () => {
  /** A Claude Code session at `day` 10:00 UTC: 5s of work, a 30-minute question, 10s more. */
  const recordWaiting = (repo: string, id: string, day: string) => {
    const rows = [
      { type: 'user', timestamp: `${day}T10:00:00Z`, message: { role: 'user', content: 'go' } },
      {
        type: 'assistant',
        requestId: `${id}-r1`,
        timestamp: `${day}T10:00:05Z`,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: `${id}-q`, name: 'AskUserQuestion', input: {} }],
        },
      },
      {
        type: 'user',
        timestamp: `${day}T10:30:00Z`,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `${id}-q`, content: 'a' }],
        },
      },
      {
        type: 'assistant',
        requestId: `${id}-r2`,
        timestamp: `${day}T10:30:10Z`,
        message: { role: 'assistant', content: [] },
      },
    ]
    writeClaudeSession(
      h,
      repo,
      id,
      rows.map((r) => ({ ...r, sessionId: id, cwd: repo })),
    )
  }

  /** A session hooks recorded with no active time, and no transcript to measure it from. */
  const recordUnknown = (repo: string, id: string, day: string): SessionRecord => ({
    sessionId: id,
    repoRoot: repo,
    harness: 'claude-code',
    model: null,
    startedAt: `${day}T10:00:00.000Z`,
    endedAt: `${day}T10:31:00.000Z`,
    durationMs: null,
    gitSha: null,
    gitBranch: null,
    turns: 2,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: null,
    bundleHashStart: null,
    bundleHashEnd: null,
    bundleModified: false,
    eagerTokens: 0,
    lazyTokensAvailable: 0,
    lazyTokensRead: 0,
    toolCalls: 0,
    toolErrors: 0,
    preCompacts: 0,
    updatedAt: `${day}T10:31:00.000Z`,
  })

  test('uses the times measured from transcripts, and names the sessions it leaves out', () => {
    const repo = makeRepo()
    recordWaiting(repo, 'kept', '2026-12-03')
    const db = openSessionsDb(process.env.REEVAL_SESSIONS_DB as string)
    upsertSessionWithEvents(db, recordUnknown(repo, 'gone', '2026-12-02'), [])
    upsertSessionWithEvents(db, recordUnknown(repo, 'old', '2026-11-26'), [])
    db.close()

    const snap = loadTuiSnapshot({
      cwd: repo,
      env: h.env,
      nowMs: NOW,
      scope: { period: '7d' },
      compare: true,
    })
    const cmp = snap.comparison as PeriodComparison
    const active = byKey(cmp).activeMs
    assert.equal(active.b, 15_000, 'the 30-minute answer wait is left out')
    assert.equal(active.a, null, 'every session before is unknown: nothing to measure, not 0')
    assert.deepEqual([cmp.a.activeTimeUnknown, cmp.b.activeTimeUnknown], [1, 1])
    const note = 'Active time leaves out 1 session in A and 1 in B whose active time is unknown.'
    assert.ok(formatComparison(cmp).includes(note))
    const frame = renderTuiFrame(createInitialTuiState(snap), 140, colors(false))
    assert.ok(frame.body.some((l) => stripAnsi(l.text).includes(note)))
  })
})

const press = (st: TuiState, ...inputs: Array<Parameters<typeof reduceTuiKey>[1]>): TuiState =>
  inputs.reduce((s, k) => reduceTuiKey(s, { columns: 140, ...k }), st)

describe('periods in the TUI', () => {
  test('every box recomputes for the chosen period', () => {
    const repo = recordedRepo()
    const all = loadTuiSnapshot({ env: h.env, cwd: repo, nowMs: NOW })
    const week = loadTuiSnapshot({ env: h.env, cwd: repo, nowMs: NOW, scope: { period: '7d' } })
    assert.equal(all.report.totalSessions, 3)
    assert.equal(week.report.totalSessions, 2)
    assert.equal(week.report.period, '7d')
    assert.equal(week.historic.length, 2)
    assert.equal(week.report.insights.thresholds.turnsSampled, 2, 'the long-turn baseline')
    assert.equal(week.comparison, null)
  })

  test('compare loads the previous period beside the chosen one', () => {
    const snap = loadTuiSnapshot({
      env: h.env,
      cwd: recordedRepo(),
      nowMs: NOW,
      scope: { period: '7d' },
      compare: true,
    })
    const sessions = snap.comparison?.metrics.find((m) => m.key === 'sessions')
    assert.deepEqual([sessions?.a, sessions?.b], [1, 2])
    assert.equal(snap.comparison?.a.label, 'Previous 7 days to the same time')
    // The sessions recorded tokens and no cost, so both sides are priced when read.
    const cost = snap.comparison?.metrics.find((m) => m.key === 'costUsd') as PeriodMetric
    assert.deepEqual(cost.source, { a: 'estimated', b: 'estimated' })
    assert.match(formatMetricValue(cost, 'b'), /^~\$/)
    const frame = renderTuiFrame(createInitialTuiState(snap), 140, colors(false))
    const note = 'Cost is estimated from tokens in A and B.'
    assert.ok(frame.body.some((l) => stripAnsi(l.text).includes(note)))
  })

  test('t and T change the period, and c opens and closes the compare view', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo(), nowMs: NOW })
    let st = createInitialTuiState(snap)
    assert.deepEqual(st.scope, { period: 'all' })
    st = press(st, { input: 't' })
    assert.deepEqual(st.scope, { period: 'today' })
    st = press(st, { input: 'T' }, { input: 'T' })
    assert.deepEqual(st.scope, { period: 'month' })
    st = press(st, { tab: true }, { input: 'c' })
    assert.equal(st.tab, 'dashboard')
    assert.equal(st.compare, true)
    st = press(st, { escape: true })
    assert.equal(st.compare, false)
    st = press(st, { input: 'c' }, { input: 'c' })
    assert.equal(st.compare, false)
    // While searching, t and c are typed into the query.
    st = press(st, { input: '/' }, { input: 't' }, { input: 'c' })
    assert.equal(st.searchQuery, 'tc')
    assert.deepEqual(st.scope, { period: 'month' })
  })

  for (const width of [60, 100, 120, 140]) {
    test(`the header and compare view show the period at ${width} columns`, () => {
      const snap = loadTuiSnapshot({
        env: h.env,
        cwd: recordedRepo(),
        nowMs: NOW,
        scope: { period: '7d' },
        compare: true,
      })
      const st = createInitialTuiState(snap)
      const frame = renderTuiFrame(st, width, colors(false))
      const text = [...frame.header, ...frame.body.map((l) => l.text), ...frame.footer].map((l) =>
        stripAnsi(l),
      )
      assert.match(text[0] ?? '', /reeval sessions \(Last 7 days\)/)
      assert.match(text[1] ?? '', /\[7d\]/)
      assert.ok(text.some((l) => l.includes('Last 7 days vs Previous 7 days to the same time')))
      assert.ok(text.some((l) => /^ {2}A {2}Previous 7 days to the same time\b/.test(l)))
      assert.ok(text.some((l) => /^ {2}B {2}Last 7 days\b/.test(l)))
      assert.ok(text.some((l) => /\d{4}-\d\d-\d\d 00:00 → \d{4}-\d\d-\d\d \d\d:\d\d/.test(l)))
      assert.ok(text.some((l) => l.includes('2 sessions · 2 timed turns')))
      assert.ok(text.some((l) => /^ {2}Sessions +1 +2 +\+1 \(\+100%\)/.test(l)))
      assert.ok(text.some((l) => l.startsWith('  A covers the same elapsed time as B.')))
      assert.ok(text.some((l) => l.includes('c/Esc close compare')))
      assert.ok(text.at(-1)?.endsWith('q quit'), 'the footer keeps q quit')
      const below = [...frame.body.map((l) => l.text), ...frame.footer].map((l) => stripAnsi(l))
      for (const line of below) assert.ok(line.length <= width, `fits ${width}: ${line}`)
    })
  }

  test('All has nothing to compare with', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo(), nowMs: NOW, compare: true })
    const frame = renderTuiFrame(createInitialTuiState(snap), 140, colors(false))
    assert.ok(frame.body.some((l) => l.text.includes('All time has no period before it')))
  })

  test('the dashboard footer lists the period, compare and versions keys', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo(), nowMs: NOW })
    const frame = renderTuiFrame(createInitialTuiState(snap), 200, colors(false))
    assert.match(
      frame.footer[1] ?? '',
      /0-9 box {2}· {2}o optimize {2}· {2}t\/T period {2}· {2}c compare {2}· {2}v versions {2}· {2}p project/,
    )
  })

  test('a narrow dashboard footer drops the minor keys before q quit is cut', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo(), nowMs: NOW })
    const footer = (width: number) =>
      stripAnsi(renderTuiFrame(createInitialTuiState(snap), width, colors(false)).footer[1] ?? '')
    assert.equal(
      footer(100),
      '  ↑↓←→ move  ·  Enter open  ·  t/T period  ·  c compare  ·  v versions  ·  p project  ·  q quit',
    )
    assert.match(footer(130), /o optimize {2}·.*Tab threads {2}· {2}q quit$/)
    assert.doesNotMatch(footer(130), /0-9 box/)
  })
})

describe('--period and --compare', () => {
  const run = async (flags: Parameters<typeof sessionsCommand>[0]) => {
    let out = ''
    let launched: unknown = null
    await sessionsCommand(flags, [], {
      out: (s) => {
        out = s
      },
      cwd: recordedRepo(),
      launchTui: async (options) => {
        launched = options
        return 0
      },
    })
    return { out, launched }
  }

  test('refuses a bad period, --since with --period, and --compare on all', async () => {
    await assert.rejects(run({ period: 'week', json: true }), /--period must be one of today, 7d/)
    await assert.rejects(
      run({ period: '7d', since: '7d', json: true }),
      /--since and --period both set the window/,
    )
    await assert.rejects(run({ period: 'all', compare: true, json: true }), /--compare needs/)
  })

  test('--json reports the period, and --compare its comparison', async () => {
    const { out } = await run({ period: 'today', json: true })
    assert.equal(JSON.parse(out).period, 'today')
    const cmp = JSON.parse((await run({ compare: true, json: true })).out)
    assert.equal(cmp.b.label, 'Last 7 days')
    assert.equal(cmp.a.label, 'Previous 7 days to the same time')
    // Both sides carry closed ISO bounds, and A spans as long as B so far.
    for (const side of [cmp.a, cmp.b]) {
      assert.ok(!Number.isNaN(Date.parse(side.from)) && !Number.isNaN(Date.parse(side.to)))
    }
    const span = (s: { from: string; to: string }) => Date.parse(s.to) - Date.parse(s.from)
    assert.ok(Math.abs(span(cmp.a) - span(cmp.b)) <= 3_600_000, 'a daylight-saving hour at most')
    assert.equal(cmp.metrics.length, 9)
    const md = (await run({ compare: true, markdown: true })).out
    assert.match(md, /^# reeval sessions: Last 7 days vs Previous 7 days to the same time/)
    assert.match(md, /\| Metric \| Previous 7 days to the same time \| Last 7 days \| Change \|/)
    const plain = (await run({ compare: true, plain: true })).out
    assert.match(plain, /A {2}Previous 7 days to the same time: \S+ \S+ → \S+ \S+ · /)
    assert.match(plain, /Sessions count in the window they started in/)
  })
})
