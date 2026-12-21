// Time periods for `reeval sessions` (`--period`, the dashboard's `t` key) and the comparison of
// a period with the one before it (`--compare`, the dashboard's `c` key). Boundaries are local
// calendar days, so "today" starts at local midnight and "this month" on the 1st.
import { UsageError } from '../errors.ts'
import { type CostTotalSource, costSourceNote, formatCostUsd } from './pricing.ts'
import type { SessionsReport } from './report.ts'

export const SESSION_PERIODS = ['today', '7d', '30d', 'month', 'all'] as const
export type SessionPeriod = (typeof SESSION_PERIODS)[number]

const PERIOD_LABELS: Record<SessionPeriod, string> = {
  today: 'Today',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  month: 'This month',
  all: 'All time',
}

/** The previous window stops at the current one's elapsed time, and each label says so. */
const PREVIOUS_LABELS: Record<Exclude<SessionPeriod, 'all'>, string> = {
  today: 'Yesterday to this time',
  '7d': 'Previous 7 days to the same time',
  '30d': 'Previous 30 days to the same time',
  month: 'Last month to the same day and time',
}

export function isSessionPeriod(value: string): value is SessionPeriod {
  return (SESSION_PERIODS as readonly string[]).includes(value)
}

export function parseSessionPeriod(value: string): SessionPeriod {
  if (isSessionPeriod(value)) return value
  throw new UsageError(`--period must be one of ${SESSION_PERIODS.join(', ')} (got "${value}")`)
}

export function periodLabel(period: SessionPeriod): string {
  return PERIOD_LABELS[period]
}

/** The next (or, with `step` -1, previous) period in `SESSION_PERIODS`, wrapping round. */
export function cyclePeriod(period: SessionPeriod | null, step: 1 | -1): SessionPeriod {
  if (period === null) return step === 1 ? 'today' : 'all'
  const n = SESSION_PERIODS.length
  return SESSION_PERIODS[(SESSION_PERIODS.indexOf(period) + step + n) % n] as SessionPeriod
}

/**
 * The sessions a report covers: a named period or a `--since` duration. `--since` windows are
 * rolling (now minus the duration); named periods start on a local day.
 */
export type SessionsScope = { period: SessionPeriod } | { sinceMs: number; sinceLabel: string }

/** Whether two scopes select the same sessions. */
export function sameScope(a: SessionsScope, b: SessionsScope): boolean {
  if ('period' in a) return 'period' in b && a.period === b.period
  return 'sinceMs' in b && a.sinceMs === b.sinceMs
}

/** A half-open time range `[from, to)` of session start times; null ends are unbounded. */
export type PeriodWindow = {
  label: string
  from: string | null
  to: string | null
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** `YYYY-MM-DD` of an ISO time in the local time zone, the day the periods count it on. */
export function localDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** `YYYY-MM-DD HH:MM` of an ISO time in the local time zone. */
export function localDateTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace('T', ' ')
  return `${localDate(iso)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function localDay(now: Date, dayOffset: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset)
}

/** Start of a named period, in local time; null for `all`. */
function periodStart(period: SessionPeriod, now: Date): Date | null {
  if (period === 'today') return localDay(now, 0)
  if (period === '7d') return localDay(now, -6)
  if (period === '30d') return localDay(now, -29)
  if (period === 'month') return new Date(now.getFullYear(), now.getMonth(), 1)
  return null
}

/** The window a scope covers, ending now (or unbounded for `all`). */
export function scopeWindow(scope: SessionsScope, now: Date = new Date()): PeriodWindow {
  if ('sinceMs' in scope) {
    return {
      label: `since ${scope.sinceLabel}`,
      from: new Date(now.getTime() - scope.sinceMs).toISOString(),
      to: null,
    }
  }
  const start = periodStart(scope.period, now)
  return { label: periodLabel(scope.period), from: start?.toISOString() ?? null, to: null }
}

/**
 * The window a scope is compared with. A named period steps back one unit (yesterday, the 7 or
 * 30 days before, last month) and is cut to the same elapsed time as the current one, so "today
 * so far" meets "yesterday up to this time" and counts compare like for like. A `--since` window
 * takes the same duration just before it. Null for `all`, which has nothing before it.
 */
export function previousWindow(scope: SessionsScope, now: Date = new Date()): PeriodWindow | null {
  if ('sinceMs' in scope) {
    const start = now.getTime() - scope.sinceMs
    return {
      label: `previous ${scope.sinceLabel}`,
      from: new Date(start - scope.sinceMs).toISOString(),
      to: new Date(start).toISOString(),
    }
  }
  if (scope.period === 'all') return null
  const start = periodStart(scope.period, now) as Date
  const prevStart =
    scope.period === 'month'
      ? new Date(start.getFullYear(), start.getMonth() - 1, 1)
      : new Date(
          start.getFullYear(),
          start.getMonth(),
          start.getDate() - (scope.period === 'today' ? 1 : scope.period === '7d' ? 7 : 30),
        )
  // The same local days and time of day in, so a daylight-saving change between doesn't move it.
  const days = Math.round((localDay(now, 0).getTime() - start.getTime()) / 86_400_000)
  const sameSpan = new Date(
    prevStart.getFullYear(),
    prevStart.getMonth(),
    prevStart.getDate() + days,
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
    now.getMilliseconds(),
  )
  const prevEnd = Math.min(sameSpan.getTime(), start.getTime())
  return {
    label: PREVIOUS_LABELS[scope.period],
    from: prevStart.toISOString(),
    to: new Date(prevEnd).toISOString(),
  }
}

export type PeriodMetricKey =
  | 'sessions'
  | 'medianTurns'
  | 'activeMs'
  | 'toolErrorRatePct'
  | 'friction'
  | 'thrash'
  | 'tokens'
  | 'costUsd'
  | 'cacheHitPct'

export type PeriodMetric = {
  key: PeriodMetricKey
  label: string
  unit: 'count' | 'ms' | 'pct' | 'usd'
  /** The earlier window's value, the change's starting point; null with nothing to measure. */
  a: number | null
  /** The selected period's value. */
  b: number | null
  /** `b - a`; percentage points for a `pct` metric. Null when either side is null. */
  delta: number | null
  /** Relative change in percent; null for `pct` metrics and when `a` is 0 or null. */
  deltaPct: number | null
  /** Which direction is an improvement, or null when neither is. */
  better: 'up' | 'down' | null
  /** For the cost, where each side's comes from (see `totalCostSource`); absent for the others. */
  source?: { a: CostTotalSource | null; b: CostTotalSource | null }
}

/** How much each side measured, so a reader can tell a real change from a thin sample. */
export type PeriodSample = PeriodWindow & {
  sessions: number
  /** Turns with a measured active time (the long-turn baseline's sample). */
  turns: number
  toolCalls: number
  /** Sessions whose active time is unknown, which the side's Active time leaves out. */
  activeTimeUnknown: number
}

export type PeriodComparison = {
  /** The window just before the selected one, cut to the same elapsed time. */
  a: PeriodSample
  /** The selected window; each metric's change is how far it moved from `a`. */
  b: PeriodSample
  metrics: PeriodMetric[]
}

/** Fewer sessions than this on either side, and a change is more likely noise than a trend. */
export const MIN_COMPARE_SESSIONS = 5

export function thinSample(c: PeriodComparison): boolean {
  return Math.min(c.a.sessions, c.b.sessions) < MIN_COMPARE_SESSIONS
}

function sample(window: PeriodWindow, r: SessionsReport): PeriodSample {
  return {
    ...window,
    sessions: r.totalSessions,
    turns: r.insights.thresholds.turnsSampled,
    toolCalls: r.totalToolCalls,
    activeTimeUnknown: r.activeTimeUnknown,
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10
const round4 = (n: number) => Math.round(n * 1e4) / 1e4

function metric(
  key: PeriodMetricKey,
  label: string,
  unit: PeriodMetric['unit'],
  better: PeriodMetric['better'],
  a: number | null,
  b: number | null,
): PeriodMetric {
  const delta = a === null || b === null ? null : unit === 'usd' ? round4(b - a) : round1(b - a)
  const deltaPct =
    unit === 'pct' || a === null || b === null || a === 0 ? null : round1(((b - a) / a) * 100)
  return { key, label, unit, a, b, delta, deltaPct, better }
}

function values(r: SessionsReport) {
  const t = r.insights.tokens
  return {
    sessions: r.totalSessions,
    medianTurns: r.totalSessions > 0 ? r.medianTurns : null,
    activeMs:
      r.totalSessions > 0 && r.activeTimeUnknown === r.totalSessions ? null : r.totalActiveMs,
    toolErrorRatePct: r.totalToolCalls > 0 ? r.toolErrorRatePct : null,
    friction: r.insights.friction.length,
    thrash: r.insights.thrash.length,
    tokens: t.totalTokens,
    costUsd: r.totalCostUsd,
    costSource: r.totalCostSource,
    cacheHitPct: t.totalTokens > 0 ? t.cacheHitPct : null,
  }
}

/** Compares the selected period's report (`b`) with the previous period's (`a`). */
export function comparePeriods(
  a: { window: PeriodWindow; report: SessionsReport },
  b: { window: PeriodWindow; report: SessionsReport },
): PeriodComparison {
  const va = values(a.report)
  const vb = values(b.report)
  return {
    a: sample(a.window, a.report),
    b: sample(b.window, b.report),
    metrics: [
      metric('sessions', 'Sessions', 'count', null, va.sessions, vb.sessions),
      metric('medianTurns', 'Median turns', 'count', null, va.medianTurns, vb.medianTurns),
      metric('activeMs', 'Active time', 'ms', null, va.activeMs, vb.activeMs),
      metric(
        'toolErrorRatePct',
        'Tool error rate',
        'pct',
        'down',
        va.toolErrorRatePct,
        vb.toolErrorRatePct,
      ),
      metric('friction', 'Friction', 'count', 'down', va.friction, vb.friction),
      metric('thrash', 'Thrash', 'count', 'down', va.thrash, vb.thrash),
      metric('tokens', 'Tokens', 'count', null, va.tokens, vb.tokens),
      {
        ...metric('costUsd', 'Cost', 'usd', null, va.costUsd, vb.costUsd),
        source: { a: va.costSource, b: vb.costSource },
      },
      metric('cacheHitPct', 'Cache hit', 'pct', 'up', va.cacheHitPct, vb.cacheHitPct),
    ],
  }
}

/** `3h 12m`, `12m`, `42s`. */
function formatActive(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** A side's value for display: `—` when there is nothing to measure, `~$` for an estimated cost. */
export function formatMetricValue(m: PeriodMetric, side: 'a' | 'b'): string {
  const value = m[side]
  if (value === null) return '—'
  if (m.unit === 'ms') return formatActive(value)
  if (m.unit === 'pct') return `${value.toFixed(1)}%`
  if (m.unit === 'usd') return formatCostUsd(value, m.source?.[side], 2)
  return value.toLocaleString('en-US')
}

/** The change for display: `+3 (+25%)`, `-1.2pp`, `—`. */
export function formatMetricDelta(m: PeriodMetric): string {
  if (m.delta === null) return '—'
  const sign = m.delta > 0 ? '+' : m.delta < 0 ? '-' : '±'
  const abs = Math.abs(m.delta)
  const amount =
    m.unit === 'pct'
      ? `${abs.toFixed(1)}pp`
      : m.unit === 'ms'
        ? formatActive(abs)
        : m.unit === 'usd'
          ? `$${abs.toFixed(2)}`
          : abs.toLocaleString('en-US')
  if (m.unit === 'pct' || m.delta === 0) return `${sign}${amount}`
  const rel = m.deltaPct === null ? 'new' : `${m.deltaPct > 0 ? '+' : ''}${m.deltaPct}%`
  return `${sign}${amount} (${rel})`
}

/** Whether a change is an improvement, a regression, or neither. */
export function metricTrend(m: PeriodMetric): 'good' | 'bad' | null {
  if (m.better === null || m.delta === null || m.delta === 0) return null
  return m.delta > 0 === (m.better === 'up') ? 'good' : 'bad'
}

/** `2026-12-09 14:05`, local time; `now` for an open end. */
export function formatWindowEdge(iso: string | null): string {
  if (iso === null) return 'now'
  const d = new Date(iso)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** How the two sides line up, under every rendering of a comparison. */
export const COMPARE_SPAN_NOTE =
  'A covers the same elapsed time as B. Sessions count in the window they started in.'
export const COMPARE_CHANGE_NOTE =
  'Change is B − A; pp is percentage points. — means nothing to measure.'

/**
 * Which sessions Active time leaves out because their time is unknown, such as a Claude Code
 * session an older reeval recorded whose transcript is gone; null when it leaves none out.
 */
export function activeTimeUnknownNote(c: PeriodComparison): string | null {
  const sides = [
    [c.a.activeTimeUnknown, 'A'],
    [c.b.activeTimeUnknown, 'B'],
  ] as const
  const parts = sides
    .filter(([n]) => n > 0)
    .map(([n, side], i) => `${n}${i === 0 ? ` session${n === 1 ? '' : 's'}` : ''} in ${side}`)
  if (!parts.length) return null
  return `Active time leaves out ${parts.join(' and ')} whose active time is unknown.`
}

/** Which sides' Cost is all or part estimated from tokens; null when both were recorded. */
export function costEstimateNote(c: PeriodComparison): string | null {
  const source = c.metrics.find((m) => m.key === 'costUsd')?.source
  const a = costSourceNote(source?.a)
  const b = costSourceNote(source?.b)
  if (a && a === b) return `Cost is ${a} in A and B.`
  const parts = [a ? `${a} in A` : null, b ? `${b} in B` : null].filter(Boolean)
  return parts.length ? `Cost is ${parts.join(' and ')}.` : null
}

function sampleLine(s: PeriodSample): string {
  return `${formatWindowEdge(s.from)} → ${formatWindowEdge(s.to)} · ${s.sessions} sessions, ${s.turns} timed turns, ${s.toolCalls.toLocaleString('en-US')} tool calls`
}

/** The comparison as the plain-text report. */
export function formatComparison(c: PeriodComparison): string {
  const rows = c.metrics.map((m) => [
    m.label,
    formatMetricValue(m, 'a'),
    formatMetricValue(m, 'b'),
    formatMetricDelta(m),
  ])
  const head = ['', c.a.label, c.b.label, 'Change']
  const unknown = activeTimeUnknownNote(c)
  const estimated = costEstimateNote(c)
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] as string).length)))
  const line = (cells: string[]) =>
    `  ${cells.map((cell, i) => (i === 0 ? cell.padEnd(widths[i] as number) : cell.padStart(widths[i] as number))).join('   ')}`.trimEnd()
  return [
    `reeval sessions: ${c.b.label} vs ${c.a.label}`,
    '',
    `  A  ${c.a.label}: ${sampleLine(c.a)}`,
    `  B  ${c.b.label}: ${sampleLine(c.b)}`,
    '',
    line(head),
    ...rows.map(line),
    '',
    ...(thinSample(c)
      ? ['  Few sessions on one side: read the changes as noise, not a trend.']
      : []),
    ...(unknown ? [`  ${unknown}`] : []),
    ...(estimated ? [`  ${estimated}`] : []),
    `  ${COMPARE_SPAN_NOTE}`,
    `  ${COMPARE_CHANGE_NOTE}`,
  ].join('\n')
}

/** The comparison as Markdown. */
export function formatComparisonMarkdown(c: PeriodComparison): string {
  const unknown = activeTimeUnknownNote(c)
  const estimated = costEstimateNote(c)
  return [
    `# reeval sessions: ${c.b.label} vs ${c.a.label}`,
    '',
    `- **A** ${c.a.label}: ${sampleLine(c.a)}`,
    `- **B** ${c.b.label}: ${sampleLine(c.b)}`,
    '',
    `| Metric | ${c.a.label} | ${c.b.label} | Change |`,
    '| --- | ---: | ---: | ---: |',
    ...c.metrics.map(
      (m) =>
        `| ${m.label} | ${formatMetricValue(m, 'a')} | ${formatMetricValue(m, 'b')} | ${formatMetricDelta(m)} |`,
    ),
    '',
    ...(thinSample(c)
      ? ['Few sessions on one side: read the changes as noise, not a trend.', '']
      : []),
    ...(unknown ? [unknown, ''] : []),
    ...(estimated ? [estimated, ''] : []),
    COMPARE_SPAN_NOTE,
    '',
    COMPARE_CHANGE_NOTE,
  ].join('\n')
}

/** The `buildSessionsReport` options that select a window's sessions. */
export function windowReportOptions(
  scope: SessionsScope,
  window: PeriodWindow,
): { sinceIso?: string; untilIso?: string; sinceLabel?: string; period?: SessionPeriod } {
  return {
    ...(window.from ? { sinceIso: window.from } : {}),
    ...(window.to ? { untilIso: window.to } : {}),
    ...('sinceMs' in scope ? { sinceLabel: scope.sinceLabel } : { period: scope.period }),
  }
}
