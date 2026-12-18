// Dashboard tab of the `reeval sessions` TUI: a grid of summary boxes (session log, friction,
// thrash, one-shot rate, long turns, token usage, context, optimize findings, session specs), each
// opening into a full list. Pure:
// builds rows from a snapshot and renders lines, with no React or Ink imports.
import stringWidth from 'string-width'
import { formatDuration, plural } from '../text.ts'
import { type Colors, stripAnsi } from '../ui/colors.ts'
import {
  branchCost,
  branchCostWithNote,
  branchLabel,
  SHIP_LABELS,
  thrashTotal,
  YIELD_CATEGORIES,
} from './branches.ts'
import type { DismissReason } from './dismissals.ts'
import { findingLines } from './finding-view.ts'
import { frictionDetailLines, frictionFinding, frictionRowKey, frictionShown } from './friction.ts'
import type { ThrashKind } from './insights.ts'
import type { OneShotRate } from './one-shot.ts'
import { type Finding, type FindingCost, GROUP_TITLES } from './optimize.ts'
import { localDate, localDateTime } from './period.ts'
import { type CostTotalSource, costSourceNote, totalCostSource } from './pricing.ts'
import { checkTally, type SessionsReport } from './report.ts'
import type { SpecRate } from './spec.ts'
import { SESSION_HARNESSES, type SessionCostSource, type SessionHarness } from './types.ts'

export type DashboardBoxId =
  | 'sessions'
  | 'friction'
  | 'thrash'
  | 'oneShot'
  | 'longTurns'
  | 'tokens'
  | 'context'
  | 'branches'
  | 'yield'
  | 'optimize'
  | 'specs'

export const DASHBOARD_BOXES: readonly DashboardBoxId[] = [
  'sessions',
  'friction',
  'thrash',
  'oneShot',
  'longTurns',
  'tokens',
  'context',
  'branches',
  'yield',
  'optimize',
  'specs',
]

/**
 * The key that selects the box at `index` on the grid: `1`-`9`, then `0` for the tenth.
 * Boxes after the tenth have no key and are reached with the arrows.
 */
export function dashboardBoxKey(index: number): string | null {
  if (index >= 0 && index < 9) return String(index + 1)
  return index === 9 ? '0' : null
}

/** Terminal width from which the grid shows two boxes per row. */
export const DASHBOARD_TWO_COLUMN_WIDTH = 110
/** Rows each box shows in the grid; the full list is one Enter away. */
export const DASHBOARD_BOX_ROWS = 5

export type DashboardRow = {
  /** Stable across refreshes, so a selection follows its item when rows reorder. */
  key: string
  /** Columns shown in the box and the full list. */
  cells: string[]
  /** Extra lines shown when the row is expanded in the full list. */
  detail: string[]
  /** The session Enter opens, when the row belongs to one. */
  sessionId: string | null
  /** Optional 0..1 share drawn as a bar in the box. */
  share?: number
  /** A prompt to hand an agent: `p` copies it, `a` opens `claude` with it. */
  prompt?: string | null
  /** The key `f` (fixed) and `x` (not a problem) dismiss the row by. */
  dismissKey?: string
  /** The harnesses behind the row's finding, most sessions first: `a` starts the first on PATH. */
  harnesses?: SessionHarness[]
  /** Wrap the detail lines to the width instead of cutting them. */
  wrapDetail?: boolean
}

export type DashboardTable = {
  headers: string[]
  /** Which columns are right-aligned. */
  numeric: boolean[]
  rows: DashboardRow[]
}

export type DashboardBox = DashboardTable & {
  id: DashboardBoxId
  title: string
  /** One line under the title: totals or the threshold in use. */
  summary: string
  /** Shown when there are no rows. */
  empty: string
  /** The opened list, when it differs from the box's own rows (one row per session, say). */
  list?: DashboardTable
}

export type DashboardState = {
  box: DashboardBoxId
  /** The box opened into its full list, or null on the grid. */
  open: DashboardBoxId | null
  /** Key of the selected row in the opened list; the first row when it is gone. */
  row: string | null
  expanded: ReadonlySet<string>
}

export const initialDashboardState = (): DashboardState => ({
  box: 'sessions',
  open: null,
  row: null,
  expanded: new Set<string>(),
})

/** The table an opened box lists. */
export const listOf = (box: DashboardBox): DashboardTable => box.list ?? box

/** Index of the selected row in the opened list. */
export function selectedRowIndex(box: DashboardBox | undefined, state: DashboardState): number {
  return Math.max(0, box ? listOf(box).rows.findIndex((r) => r.key === state.row) : -1)
}

const formatNum = (n: number) => n.toLocaleString('en-US')

const compactNum = (n: number): string =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e4
        ? `${(n / 1e3).toFixed(1)}K`
        : formatNum(n)

/** `$1.234`, with a `~` in front of an estimate; `—` with no cost. */
const money = (n: number | null, source?: CostTotalSource | null): string =>
  n === null ? '—' : `${source === 'estimated' ? '~' : ''}$${n.toFixed(n >= 10 ? 2 : 3)}`

/** A box summary's total, saying when part of it is estimated. */
const moneyTotal = (n: number, source: CostTotalSource | null): string =>
  source === 'mixed' ? `${money(n)} (${costSourceNote(source)})` : money(n, source)

const shortDuration = (ms: number): string =>
  ms >= 60_000 ? formatDuration(ms) : `${(ms / 1000).toFixed(1)}s`

const shortId = (id: string) => id.slice(0, 8)

const THRASH_LABELS = {
  retry_loop: 'retry loop',
  edit_fail_cycle: 'edit/fail',
  reread: 're-read',
} as const

function sessionsBox(r: SessionsReport): DashboardBox {
  const byDay = new Map<
    string,
    {
      sessions: number
      turns: number
      cost: number
      priced: boolean
      sources: Array<SessionCostSource | null>
    }
  >()
  for (const s of r.sessions) {
    const day = localDate(s.startedAt)
    const d = byDay.get(day) ?? { sessions: 0, turns: 0, cost: 0, priced: false, sources: [] }
    d.sessions++
    d.turns += s.turns
    if (s.costUsd !== null) {
      d.cost += s.costUsd
      d.priced = true
      d.sources.push(s.costSource)
    }
    byDay.set(day, d)
  }
  const days = [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0]))
  const most = Math.max(1, ...days.map(([, d]) => d.sessions))
  const dayRows: DashboardRow[] = days.map(([day, d]) => ({
    key: `day:${day}`,
    cells: [
      day,
      formatNum(d.sessions),
      formatNum(d.turns),
      d.priced ? money(d.cost, totalCostSource(d.sources)) : '—',
    ],
    detail: r.sessions
      .filter((s) => localDate(s.startedAt) === day)
      .map((s) => `${shortId(s.sessionId)}  ${s.title}`),
    sessionId: r.sessions.find((s) => localDate(s.startedAt) === day)?.sessionId ?? null,
    share: d.sessions / most,
  }))
  return {
    id: 'sessions',
    title: 'Session log',
    summary: [
      plural(r.totalSessions, 'session'),
      r.medianDurationMs !== null ? `median ${formatDuration(r.medianDurationMs)} active` : null,
      r.totalCostUsd !== null ? moneyTotal(r.totalCostUsd, r.totalCostSource) : null,
    ]
      .filter(Boolean)
      .join('  ·  '),
    headers: ['Day', 'Sessions', 'Turns', 'Cost'],
    numeric: [false, true, true, true],
    rows: dayRows,
    list: {
      headers: ['Started', 'Turns', 'Cost', 'Session'],
      numeric: [false, true, true, false],
      rows: r.sessions.map((s) => ({
        key: s.sessionId,
        cells: [
          localDateTime(s.startedAt),
          formatNum(s.turns),
          money(s.costUsd, s.costSource),
          s.title,
        ],
        detail: [
          `${shortId(s.sessionId)}  ${s.harness}  ${s.model ?? 'unknown model'}`,
          `${plural(s.toolCalls, 'tool call')}, ${plural(s.toolErrors, 'error')}${s.durationMs !== null ? `, ${formatDuration(s.durationMs)} active` : ''}`,
          ...(s.source === 'hook'
            ? ["Recorded by reeval's old hooks; no transcript left to read"]
            : []),
        ],
        sessionId: s.sessionId,
      })),
    },
    empty: 'No sessions recorded yet. Start a Claude Code or Cursor session in this repository.',
  }
}

/** A friction row's finding keys: what `f`, `x` and `a` act on. */
const linkKeys = (
  f: Finding | null,
  r: SessionsReport,
): Pick<DashboardRow, 'dismissKey' | 'harnesses'> =>
  f ? { dismissKey: f.id, harnesses: harnessesOf(f, r) } : {}

/** The key hints of an opened row that acts on a finding; `launch` names what `a` opens. */
export function rowActionHint(row: DashboardRow, launch: string | null): string {
  return [
    row.prompt ? 'p copy agent prompt' : null,
    row.prompt && launch ? `a open in ${launch}` : null,
    row.dismissKey ? 'f fixed' : null,
    row.dismissKey ? 'x not a problem' : null,
  ]
    .filter(Boolean)
    .join('  ·  ')
}

/** A finding's harnesses, most sessions behind it first; with none, the window's, by sessions. */
function harnessesOf(f: Finding, r: SessionsReport): SessionHarness[] {
  const count = new Map<SessionHarness, number>()
  for (const s of f.sessions) count.set(s.harness, (count.get(s.harness) ?? 0) + 1)
  if (!count.size) {
    for (const h of SESSION_HARNESSES) {
      if (r.harnessSplit[h].count) count.set(h, r.harnessSplit[h].count)
    }
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([h]) => h)
}

function frictionBox(r: SessionsReport): DashboardBox {
  const items = r.insights.friction
  const findings = r.optimize.findings
  const dismissed = r.insights.frictionDismissed
  return {
    id: 'friction',
    title: 'Friction',
    summary: [
      items.length
        ? `${plural(items.length, 'failure')} recurring across sessions`
        : 'the same failure recurring across sessions',
      dismissed ? `${dismissed} dismissed` : null,
    ]
      .filter(Boolean)
      .join('  ·  '),
    headers: ['Fails', 'Sess', 'Command / tool', 'Error'],
    numeric: [true, true, false, false],
    rows: items.map((f) => ({
      key: frictionRowKey(f),
      cells: [
        formatNum(f.failures),
        formatNum(f.sessions),
        f.fingerprint,
        frictionShown(f).error[0] ?? '—',
      ],
      detail: [
        ...frictionDetailLines(f, findings),
        `${f.failureKind ? `Kind: ${f.failureKind}  ·  ` : ''}seen on ${plural(f.days, 'day')}, last ${f.lastSeen.slice(0, 16).replace('T', ' ')}  ·  sessions: ${f.sessionIds.map(shortId).join(', ')}`,
      ],
      sessionId: f.sessionIds[0] ?? null,
      prompt: frictionFinding(f, findings)?.agentPrompt ?? null,
      ...linkKeys(frictionFinding(f, findings), r),
      wrapDetail: true,
    })),
    empty: dismissed
      ? `No failure has recurred since ${plural(dismissed, 'item')} were dismissed.`
      : 'No failure has recurred.',
  }
}

/** A thrash kind's finding id prefix in optimize. */
const THRASH_FINDING: Record<ThrashKind, string> = {
  retry_loop: 'retry-loop',
  edit_fail_cycle: 'edit-fail-cycle',
  reread: 'reread',
}

/**
 * What a row that belongs to a finding adds: the finding's title, fix and keys, so the row offers
 * the same prompt and dismissal as the finding does in Optimize. Nothing for a row with none.
 */
function findingLink(
  f: Finding | undefined,
  r: SessionsReport,
): Pick<DashboardRow, 'prompt' | 'dismissKey' | 'wrapDetail' | 'harnesses'> & { lines: string[] } {
  if (!f) return { lines: [] }
  return {
    lines: [`Finding: ${f.title}`, `Fix: ${f.fix}`],
    prompt: f.agentPrompt,
    dismissKey: f.id,
    harnesses: harnessesOf(f, r),
    wrapDetail: true,
  }
}

/** The finding behind a session (and turn): the first of `rules` whose sessions include it. */
function findingFor(
  r: SessionsReport,
  rules: readonly Finding['rule'][],
  sessionId: string,
  turn?: number,
): Finding | undefined {
  return r.optimize.findings.find(
    (f) =>
      rules.includes(f.rule) &&
      f.sessions.some((x) => x.sessionId === sessionId && (turn === undefined || x.turn === turn)),
  )
}

function thrashBox(r: SessionsReport): DashboardBox {
  const items = r.insights.thrash
  return {
    id: 'thrash',
    title: 'Thrash',
    summary: items.length
      ? `${plural(items.length, 'loop')} found: retries, edit/fail cycles, re-reads`
      : 'retries, edit/fail cycles and re-reads',
    headers: ['Kind', 'Sess', 'Max', 'Target'],
    numeric: [false, true, true, false],
    rows: items.map((t) => {
      const { lines, ...link } = findingLink(
        r.optimize.findings.find((f) => f.id === `${THRASH_FINDING[t.kind]}:${t.target}`),
        r,
      )
      return {
        key: `${t.kind}:${t.target}`,
        cells: [THRASH_LABELS[t.kind], formatNum(t.sessions), `${t.maxRepeats}×`, t.target],
        detail: [
          ...(lines.length ? [] : [t.hint]),
          `${plural(t.occurrences, 'time')} in ${plural(t.sessions, 'session')}`,
          `Sessions: ${t.sessionIds.map(shortId).join(', ')}`,
          ...lines,
        ],
        sessionId: t.sessionIds[0] ?? null,
        ...link,
      }
    }),
    empty: 'No loops found.',
  }
}

function oneShotBox(r: SessionsReport): DashboardBox {
  const o = r.insights.oneShot
  const pct = (n: number | null) => (n === null ? '—' : `${n}%`)
  const checked = (r: OneShotRate) => r.editTurns - r.uncheckedTurns
  const detail = (r: OneShotRate) =>
    `${formatNum(r.oneShotTurns)} of ${plural(checked(r), 'checked edit turn')} one-shot` +
    (r.uncheckedTurns ? `, ${formatNum(r.uncheckedTurns)} unchecked left out` : '')
  const rateRows: DashboardRow[] = [
    ...o.byModel.map((m) => ({
      key: `model:${m.model}`,
      cells: [pct(m.ratePct), formatNum(checked(m)), 'model', m.model],
      detail: [detail(m)],
      sessionId: null,
      share: (m.ratePct ?? 0) / 100,
    })),
    ...o.byTaskType
      .filter((t) => t.editTurns > 0)
      .map((t) => ({
        key: `task:${t.taskType}`,
        cells: [pct(t.ratePct), formatNum(checked(t)), 'task', t.taskType],
        detail: [`${detail(t)}, ${plural(t.turns, 'turn')} of this type in all`],
        sessionId: null,
        share: (t.ratePct ?? 0) / 100,
      })),
  ]
  return {
    id: 'oneShot',
    title: 'One-shot rate',
    summary: o.editTurns
      ? [
          `${pct(o.ratePct)} of ${plural(checked(o), 'checked edit turn')}`,
          o.uncheckedTurns ? `${formatNum(o.uncheckedTurns)} unchecked left out` : null,
          o.mixedModelTurns ? `${formatNum(o.mixedModelTurns)} mixed-model left out` : null,
        ]
          .filter(Boolean)
          .join('  ·  ')
      : 'checked edit turns where no file needed touching again after a check',
    headers: ['Rate', 'Turns', 'By', 'Name'],
    numeric: [true, true, false, false],
    rows: rateRows,
    list: {
      headers: ['Rate', 'Turns', 'By', 'Name'],
      numeric: [true, true, false, false],
      rows: [
        ...rateRows,
        ...o.retriedTurns.map((t) => ({
          key: `retried:${t.sessionId}#${t.turn}`,
          cells: [
            `${t.retries}×`,
            '—',
            'retried',
            `${shortId(t.sessionId)}#${t.turn} ${t.taskType}: ${t.files.join(', ')}`,
          ],
          detail: [
            `Touched again after a check: ${t.files.join(', ')}`,
            ...(t.title ? [`Session: ${t.title}`] : []),
          ],
          sessionId: t.sessionId,
        })),
      ],
    },
    empty: 'No edit turns recorded.',
  }
}

function longTurnsBox(r: SessionsReport): DashboardBox {
  const { longTurns, thresholds } = r.insights
  const basis =
    thresholds.longTurnBasis === 'relative'
      ? `slowest 10% of ${formatNum(thresholds.turnsSampled)} turns`
      : 'fixed until 20 turns are recorded'
  return {
    id: 'longTurns',
    title: 'Long turns',
    summary: `>= ${shortDuration(thresholds.longTurnMs)} (${basis})`,
    headers: ['Active', 'Model', 'Slowest call', 'Turn'],
    numeric: [true, true, false, false],
    rows: longTurns.map((t) => {
      const { lines, ...link } = findingLink(
        findingFor(r, ['model-heavy-turns', 'slow-command'], t.sessionId, t.turn),
        r,
      )
      return {
        key: `${t.sessionId}#${t.turn}`,
        cells: [
          shortDuration(t.activeMs),
          shortDuration(t.modelMs),
          t.slowest ? `${t.slowest.label} (${shortDuration(t.slowest.durationMs)})` : '—',
          `${shortId(t.sessionId)}#${t.turn}`,
        ],
        detail: [
          `Tools ${shortDuration(t.toolMs)} across ${plural(t.toolCalls, 'call')}${t.toolErrors ? `, ${plural(t.toolErrors, 'error')}` : ''}; model ${shortDuration(t.modelMs)}`,
          t.tokens === null ? 'Tokens unknown' : `${compactNum(t.tokens)} tokens`,
          ...(t.title ? [`Session: ${t.title}`] : []),
          ...lines,
        ],
        sessionId: t.sessionId,
        ...link,
      }
    }),
    empty: 'No turn crossed the threshold.',
  }
}

/** Billed minus recorded Cursor tokens, when a cursor.com usage export is stored. */
function cursorGap(r: SessionsReport): string | null {
  const cmp = r.cursorUsage?.comparison
  if (!cmp) return r.cursorUsage?.sync?.error ? 'cursor.com download failed' : null
  const n = cmp.gap.totalTokens
  return `cursor.com billed ${n >= 0 ? '+' : '-'}${compactNum(Math.abs(n))} tok vs recorded`
}

function tokensBox(r: SessionsReport): DashboardBox {
  const t = r.insights.tokens
  // Bars follow the list's order: cost when any session is priced, tokens otherwise.
  const byCost = t.topSessions.some((s) => s.costUsd !== null)
  const weight = (s: (typeof t.topSessions)[number]) => (byCost ? (s.costUsd ?? 0) : s.tokens)
  const most = Math.max(Number.EPSILON, ...t.topSessions.map(weight))
  return {
    id: 'tokens',
    title: 'Token usage',
    summary: [
      `${compactNum(t.totalTokens)} tok`,
      `cache hit ${t.cacheHitPct}%`,
      t.costUsd !== null ? moneyTotal(t.costUsd, t.costSource) : null,
      t.medianTurn1InputTokens !== null
        ? `first call ~${compactNum(t.medianTurn1InputTokens)}`
        : null,
      cursorGap(r),
    ]
      .filter(Boolean)
      .join('  ·  '),
    headers: ['Cost', 'Tokens', 'Turns', 'Session'],
    numeric: [true, true, true, false],
    rows: t.topSessions.map((s) => {
      const { lines, ...link } = findingLink(
        findingFor(r, ['compaction', 'low-cache-hit'], s.sessionId),
        r,
      )
      return {
        key: s.sessionId,
        cells: [
          money(s.costUsd, s.costSource),
          compactNum(s.tokens),
          formatNum(s.turns),
          s.title ?? shortId(s.sessionId),
        ],
        detail: [
          `${shortId(s.sessionId)}  ${s.model ?? 'unknown model'}${s.subagentCount ? `  ·  ${plural(s.subagentCount, 'subagent')}` : ''}`,
          ...t.topTurns
            .filter((x) => x.sessionId === s.sessionId)
            .slice(0, 3)
            .map(
              (x) =>
                `Turn ${x.turn}: ${compactNum(x.tokens)} tok (${compactNum(x.outputTokens)} out, ${compactNum(x.cacheReadTokens)} cache read)`,
            ),
          ...lines,
        ],
        sessionId: s.sessionId,
        share: weight(s) / most,
        ...link,
      }
    }),
    empty: 'No token usage recorded.',
  }
}

/** A finding's headline cost: USD where priced, else time, else tokens. */
function primaryCost(cost: FindingCost): string {
  const est = cost.basis === 'estimated' ? '~' : ''
  if (cost.usd !== null) return `${est}$${cost.usd.toFixed(cost.usd >= 10 ? 2 : 3)}`
  if (cost.timeMs !== null) return `${est}${shortDuration(cost.timeMs)}`
  if (cost.tokens !== null) return `${est}${compactNum(cost.tokens)} tok`
  return '—'
}

function contextBox(r: SessionsReport): DashboardBox {
  const ct = r.contextTokens
  const eager = [ct.medianEagerClaude, ct.medianEagerCursor].filter((n): n is number => n !== null)
  const items = r.optimize.findings.filter((f) => f.area === 'context')
  return {
    id: 'context',
    title: 'Context',
    summary: [
      eager.length ? `eager ~${compactNum(Math.max(...eager))}/turn` : null,
      `lazy read ~${compactNum(ct.medianLazyRead)} / ${compactNum(ct.latestLazyAvailable)}`,
      plural(items.length, 'finding'),
    ]
      .filter(Boolean)
      .join('  ·  '),
    headers: ['USD', 'Tokens', 'Finding'],
    numeric: [true, true, false],
    rows: items.map((f) => ({
      key: f.id,
      cells: [
        f.cost.usd === null ? '—' : primaryCost({ ...f.cost, timeMs: null }),
        f.cost.tokens === null ? '—' : `~${compactNum(f.cost.tokens)}`,
        f.title,
      ],
      detail: findingLines(f, { friction: r.insights.friction, prompt: 'inline' }),
      sessionId: null,
      prompt: f.agentPrompt,
      dismissKey: f.id,
      harnesses: harnessesOf(f, r),
      wrapDetail: true,
    })),
    empty: 'No context findings.',
  }
}

const GROUP_SHORT = { 'fix-now': 'fix now', habits: 'habit', fyi: 'fyi' } as const

function optimizeBox(r: SessionsReport): DashboardBox {
  const s = r.optimize.summary
  return {
    id: 'optimize',
    title: 'Optimize',
    summary: r.optimize.findings.length
      ? [
          s.grade ? `grade ${s.grade}` : null,
          ...(['fix-now', 'habits', 'fyi'] as const)
            .filter((g) => s.byGroup[g] > 0)
            .map((g) => `${s.byGroup[g]} ${GROUP_TITLES[g].toLowerCase()}`),
          s.usd !== null ? `~$${s.usd.toFixed(2)}` : null,
          s.timeMs ? shortDuration(s.timeMs) : null,
          r.optimize.dismissed.length ? `${r.optimize.dismissed.length} dismissed` : null,
        ]
          .filter(Boolean)
          .join('  ·  ')
      : 'ranked findings with a fix for each',
    headers: ['Group', 'Cost', 'Finding'],
    numeric: [false, true, false],
    rows: r.optimize.findings.map((f) => ({
      key: f.id,
      cells: [GROUP_SHORT[f.group], primaryCost(f.cost), f.title],
      detail: findingLines(f, { friction: r.insights.friction, prompt: 'inline' }),
      sessionId: null,
      prompt: f.agentPrompt,
      dismissKey: f.id,
      harnesses: harnessesOf(f, r),
      wrapDetail: true,
    })),
    empty: 'No findings.',
  }
}

function branchesBox(r: SessionsReport): DashboardBox {
  const b = r.branches
  const most = Math.max(Number.EPSILON, ...b.branches.map((x) => x.costUsd ?? 0))
  return {
    id: 'branches',
    title: 'By branch',
    summary: b.branches.length
      ? `${plural(b.branches.length, 'branch', 'branches')}  ·  start branch per session`
      : 'spend, friction and thrash per branch',
    headers: ['Cost', 'Sess', 'Shipped', 'Branch'],
    numeric: [true, true, false, false],
    rows: b.branches.map((x) => ({
      key: `branch:${x.branch ?? ''}`,
      cells: [branchCost(x), formatNum(x.sessions), SHIP_LABELS[x.shipped], branchLabel(x.branch)],
      detail: [
        `Cost: ${branchCostWithNote(x)}`,
        `${plural(x.sessions, 'session')}${x.worktreeSessions ? ` (${x.worktreeSessions} in worktrees)` : ''}, ${plural(x.turns, 'turn')}, ${formatDuration(x.activeMs)} active`,
        `${compactNum(x.tokens)} tok${x.tokensUnknown ? ` (+${plural(x.tokensUnknown, 'session')} unknown)` : ''}  ·  ${plural(x.toolErrors, 'failed call')} of ${formatNum(x.toolCalls)} (${x.toolErrorRatePct}%)  ·  ${plural(thrashTotal(x), 'loop')}`,
        `Yield: ${
          YIELD_CATEGORIES.filter((c) => x.yield[c] > 0)
            .map((c) => `${x.yield[c]} ${c}`)
            .join(', ') || '—'
        }`,
      ],
      sessionId: x.sessionIds[0] ?? null,
      share: (x.costUsd ?? 0) / most,
    })),
    empty: 'No sessions recorded yet.',
  }
}

function yieldBox(r: SessionsReport): DashboardBox {
  const y = r.branches.yield
  const shortTitle = (s: { title: string | null; sessionId: string }) =>
    s.title ?? shortId(s.sessionId)
  return {
    id: 'yield',
    title: 'Yield',
    summary: y
      ? `productive ${y.summary.productive.costPct}% of cost  ·  timestamp window vs ${y.defaultBranch}`
      : (r.branches.notes[1] ?? 'sessions whose commits shipped'),
    headers: ['Cost', 'Share', 'Sess', 'Category'],
    numeric: [true, true, true, false],
    rows: y
      ? YIELD_CATEGORIES.map((c) => ({
          key: `yield:${c}`,
          cells: [
            branchCost(y.summary[c]),
            `${y.summary[c].costPct}%`,
            formatNum(y.summary[c].sessions),
            c,
          ],
          detail: [
            `Cost: ${branchCostWithNote(y.summary[c])}`,
            ...y.sessions
              .filter((s) => s.category === c)
              .map((s) => `${shortId(s.sessionId)}  ${shortTitle(s)}`),
          ],
          sessionId: null,
          share: y.summary[c].costPct / 100,
        }))
      : [],
    list: {
      headers: ['Category', 'Cost', 'Commits', 'Session'],
      numeric: [false, true, true, false],
      rows: (y?.sessions ?? []).map((s) => ({
        key: s.sessionId,
        cells: [
          s.category,
          branchCost(s),
          formatNum(s.commits),
          `${branchLabel(s.branch)}  ${shortTitle(s)}`,
        ],
        detail: [
          `${shortId(s.sessionId)}  ${plural(s.commits, 'commit')}, ${formatNum(s.commitsOnDefault)} on ${y?.defaultBranch}${s.rescuedBy ? '  ·  shipped through a squash merge' : ''}`,
          ...(s.commitShas.length
            ? [`Commits: ${s.commitShas.map((sha) => sha.slice(0, 7)).join(', ')}`]
            : []),
        ],
        sessionId: s.sessionId,
      })),
    },
    empty: y ? 'No sessions recorded yet.' : (r.branches.notes[1] ?? 'No yield.'),
  }
}

const rate = (r: SpecRate) => `${r.failing}/${r.of} (${r.pct}%)`

function specsBox(r: SessionsReport): DashboardBox {
  const many = r.specs.length > 1
  const errorRows: DashboardRow[] = r.specErrors.map((e) => ({
    key: `spec-error:${e.file}`,
    cells: ['—', 'error', e.file],
    detail: [e.message],
    sessionId: null,
  }))
  const checkRows = r.specs.flatMap((sp) =>
    Object.entries(sp.byCheck).map(([name, ch]) => {
      const scored = ch.passed + ch.failed
      return {
        row: {
          key: `check:${sp.specName}:${name}`,
          cells: [`${ch.failed}/${scored}`, ch.kind, many ? `${sp.specName} · ${name}` : name],
          detail: [
            `${ch.slices ? `Slices: ${ch.slices.join(', ')}` : 'Every session'}  ·  ${checkTally(ch)}`,
            ...(ch.message ? [ch.message] : []),
            ...(ch.failingSessions.length
              ? [`Failed: ${ch.failingSessions.map(shortId).join(', ')}`]
              : []),
          ],
          sessionId: ch.failingSessions[0] ?? null,
          share: scored ? ch.failed / scored : 0,
        } satisfies DashboardRow,
        failed: ch.failed,
      }
    }),
  )
  checkRows.sort((a, b) => b.failed - a.failed)
  const titles = new Map(r.sessions.map((s) => [s.sessionId, s.title]))
  const failing = r.specs.flatMap((sp) =>
    sp.verdicts
      .filter((v) => v.commission.length || v.omission.length)
      .map((v) => ({
        key: `failing:${sp.specName}:${v.sessionId}`,
        cells: [
          v.slice,
          [...v.commission, ...v.omission].join(', '),
          `${many ? `${sp.specName} · ` : ''}${titles.get(v.sessionId) ?? shortId(v.sessionId)}`,
        ],
        detail: [
          `${shortId(v.sessionId)}  ${v.harness}`,
          ...v.checks.map(
            (c) =>
              `${c.status.padEnd(13)}${c.kind.padEnd(12)}${c.check}${c.message ? `: ${c.message}` : ''}`,
          ),
        ],
        sessionId: v.sessionId,
      })),
  )
  return {
    id: 'specs',
    title: 'Session specs',
    summary: r.specs.length
      ? r.specs
          .map(
            (sp) =>
              `${many ? `${sp.specName}: ` : ''}commission ${rate(sp.commission)}  ·  omission ${rate(sp.omission)}`,
          )
          .join('  |  ')
      : r.specErrors.length
        ? `${plural(r.specErrors.length, 'spec file')} failed to load`
        : 'checks from evals/**/*.session.ts',
    headers: ['Failed', 'Kind', 'Check'],
    numeric: [true, false, false],
    rows: [...errorRows, ...checkRows.map((c) => c.row)],
    list: {
      headers: ['Slice', 'Failed', 'Session'],
      numeric: [false, false, false],
      rows: [...errorRows, ...failing],
    },
    empty:
      'No session specs. Add evals/<name>.session.ts exporting defineSessionSpec from reeval/sessions.',
  }
}

/** Builds every dashboard box from a report. */
export function buildDashboardBoxes(r: SessionsReport): DashboardBox[] {
  return [
    sessionsBox(r),
    frictionBox(r),
    thrashBox(r),
    oneShotBox(r),
    longTurnsBox(r),
    tokensBox(r),
    contextBox(r),
    branchesBox(r),
    yieldBox(r),
    optimizeBox(r),
    specsBox(r),
  ]
}

export const dashboardColumns = (width: number | undefined): number =>
  width !== undefined && width >= DASHBOARD_TWO_COLUMN_WIDTH ? 2 : 1

export type DashboardKey = {
  input: string
  upArrow?: boolean
  downArrow?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  return?: boolean
  escape?: boolean
  /** Terminal width, to know how the grid wraps. */
  columns?: number
}

/** Something an opened row asks the app to do outside the TUI's state. */
export type DashboardAct =
  /** `harness`: the one `a` would start for the row, so the notice can point at it. */
  | { type: 'copyPrompt'; prompt: string; harness: SessionHarness | null }
  | { type: 'launchAgent'; prompt: string; harness: SessionHarness }
  | { type: 'dismiss'; key: string; reason: DismissReason }

export type DashboardAction =
  | { kind: 'state'; state: DashboardState }
  | { kind: 'openSession'; sessionId: string }
  | { kind: 'act'; act: DashboardAct }

/** The selected row of the opened list; undefined on the grid. */
export function selectedRow(
  state: DashboardState,
  boxes: readonly DashboardBox[],
): DashboardRow | undefined {
  if (state.open === null) return undefined
  const box = boxes.find((b) => b.id === state.open)
  return box ? listOf(box).rows[selectedRowIndex(box, state)] : undefined
}

/** Moves around the grid and the opened box's list. */
export function reduceDashboardKey(
  state: DashboardState,
  boxes: readonly DashboardBox[],
  key: DashboardKey,
  /** The harness `a` starts for a row; null when none of its harnesses' CLIs is on PATH. */
  launchFor: (row: DashboardRow) => SessionHarness | null = () => null,
): DashboardAction {
  const same = { kind: 'state', state } as const
  const to = (next: DashboardState): DashboardAction => ({ kind: 'state', state: next })
  if (state.open === null) {
    const cols = dashboardColumns(key.columns)
    const idx = Math.max(0, DASHBOARD_BOXES.indexOf(state.box))
    const go = (next: number): DashboardAction =>
      next >= 0 && next < DASHBOARD_BOXES.length
        ? to({ ...state, box: DASHBOARD_BOXES[next] as DashboardBoxId })
        : same
    const keyed = DASHBOARD_BOXES.findIndex((_, i) => dashboardBoxKey(i) === key.input)
    if (keyed >= 0) return go(keyed)
    if (key.input === 'o') return go(DASHBOARD_BOXES.indexOf('optimize'))
    if (key.downArrow || key.input === 'j') return go(idx + cols)
    if (key.upArrow || key.input === 'k') return go(idx - cols)
    const right = key.rightArrow || key.input === 'l'
    const left = key.leftArrow || key.input === 'h'
    if (cols > 1 && right) return idx % cols < cols - 1 ? go(idx + 1) : same
    if (cols > 1 && left) return idx % cols > 0 ? go(idx - 1) : same
    if (key.return || key.input === ' ' || (cols === 1 && right)) {
      const box = boxes.find((b) => b.id === state.box)
      const first = box ? (listOf(box).rows[0]?.key ?? null) : null
      return to({ ...state, open: state.box, row: first, expanded: new Set() })
    }
    return same
  }

  const box = boxes.find((b) => b.id === state.open)
  const rows = box ? listOf(box).rows : []
  const idx = selectedRowIndex(box, state)
  const current = rows[idx]
  if (key.escape || key.leftArrow || key.input === 'h') {
    if (current && state.expanded.has(current.key)) {
      const expanded = new Set(state.expanded)
      expanded.delete(current.key)
      return to({ ...state, row: current.key, expanded })
    }
    return to({ ...state, open: null, row: null, expanded: new Set() })
  }
  if (key.downArrow || key.input === 'j') {
    return to({ ...state, row: rows[Math.min(rows.length - 1, idx + 1)]?.key ?? null })
  }
  if (key.upArrow || key.input === 'k') {
    return to({ ...state, row: rows[Math.max(0, idx - 1)]?.key ?? null })
  }
  const toggle = () => {
    if (!current) return same
    const expanded = new Set(state.expanded)
    if (expanded.has(current.key)) expanded.delete(current.key)
    else expanded.add(current.key)
    return to({ ...state, row: current.key, expanded })
  }
  if (key.rightArrow || key.input === ' ' || key.input === 'l') return toggle()
  if (current?.prompt && key.input === 'p') {
    return {
      kind: 'act',
      act: { type: 'copyPrompt', prompt: current.prompt, harness: launchFor(current) },
    }
  }
  const harness = current?.prompt && key.input === 'a' ? launchFor(current) : null
  if (current?.prompt && harness) {
    return { kind: 'act', act: { type: 'launchAgent', prompt: current.prompt, harness } }
  }
  if (current?.dismissKey && (key.input === 'f' || key.input === 'x')) {
    return {
      kind: 'act',
      act: {
        type: 'dismiss',
        key: current.dismissKey,
        reason: key.input === 'f' ? 'fixed' : 'not-a-problem',
      },
    }
  }
  if (key.return) {
    return current?.sessionId ? { kind: 'openSession', sessionId: current.sessionId } : toggle()
  }
  return same
}

/** Terminal columns a string takes, ignoring color codes (wide characters count as two). */
const cols = (s: string): number => stringWidth(s)

const segmenter = new Intl.Segmenter()

/** Pads or truncates `text` to exactly `width` terminal columns. Truncation drops colors. */
function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const w = cols(text)
  if (w <= width) return text + ' '.repeat(width - w)
  let out = ''
  let used = 0
  for (const { segment } of segmenter.segment(stripAnsi(text))) {
    const sw = cols(segment)
    if (used + sw > width - 1) break
    out += segment
    used += sw
  }
  return `${out}…${' '.repeat(Math.max(0, width - used - 1))}`
}

/**
 * `text` wrapped at spaces to `width` columns, continuation lines indented like the first line's
 * text after its leading spaces and any `Label: ` prefix. A word longer than the width is cut.
 */
export function wrapLine(text: string, width: number): string[] {
  if (width <= 0 || cols(text) <= width) return [text]
  const lead = /^(\s*(?:\d+\.\s|[A-Z][\w ]{0,14}:\s)?)/.exec(text)?.[1] ?? ''
  const indent = ' '.repeat(Math.min(cols(lead), Math.floor(width / 2)))
  const out: string[] = []
  let line = ''
  for (const word of text.slice(lead.length).split(/( +)/)) {
    if (!word) continue
    const head = out.length ? indent : lead
    if (cols(head + line + word) > width && line.trim()) {
      out.push(head + line.trimEnd())
      line = word.trim() ? word : ''
    } else {
      line += word
    }
  }
  if (line.trim()) out.push((out.length ? indent : lead) + line.trimEnd())
  return out
}

function fitStart(text: string, width: number): string {
  const w = cols(text)
  return w >= width ? fit(text, width) : `${' '.repeat(width - w)}${text}`
}

/** Column widths that fit `width`: numeric columns keep their natural width, text shares the rest. */
function columnWidths(
  table: DashboardTable,
  rows: readonly DashboardRow[],
  width: number,
): number[] {
  const gap = 2
  const natural = table.headers.map((h, i) =>
    Math.max(cols(h), ...rows.map((r) => cols(r.cells[i] ?? ''))),
  )
  const fixed = natural.map((w, i) => (table.numeric[i] ? w : 0))
  const textCols = natural.map((_, i) => !table.numeric[i])
  const spare = Math.max(
    0,
    width - fixed.reduce((a, b) => a + b, 0) - gap * Math.max(0, table.headers.length - 1),
  )
  const textTotal = natural.filter((_, i) => textCols[i]).reduce((a, b) => a + b, 0)
  if (textTotal <= spare) return natural
  // Shrink text columns: short ones keep their width, the longest take what's left.
  const widths = [...fixed]
  let remaining = spare
  const order = natural
    .map((w, i) => ({ w, i }))
    .filter(({ i }) => textCols[i])
    .sort((a, b) => a.w - b.w)
  let left = order.length
  for (const { w, i } of order) {
    const share = Math.floor(remaining / left)
    widths[i] = Math.max(4, Math.min(w, share))
    remaining -= widths[i] as number
    left--
  }
  return widths
}

function renderRowCells(
  table: DashboardTable,
  cells: readonly string[],
  widths: readonly number[],
): string {
  return cells
    .map((cell, i) =>
      table.numeric[i] ? fitStart(cell, widths[i] ?? 0) : fit(cell, widths[i] ?? 0),
    )
    .join('  ')
}

const BAR_WIDTH = 8

function bar(share: number | undefined, c: Colors): string {
  if (share === undefined) return ' '.repeat(BAR_WIDTH + 1)
  const filled = share > 0 ? Math.max(1, Math.round(share * BAR_WIDTH)) : 0
  return `${c.teal('█'.repeat(filled))}${c.dim('░'.repeat(BAR_WIDTH - filled))} `
}

/** One bordered box at exactly `width` columns. */
export function renderDashboardBox(
  box: DashboardBox,
  width: number,
  selected: boolean,
  c: Colors,
  index: number,
): string[] {
  const inner = Math.max(10, width - 4)
  const border = selected ? (s: string) => c.brand(s) : (s: string) => c.dim(s)
  const boxKey = dashboardBoxKey(index)
  const label = fit(` ${boxKey ? `${boxKey} ` : ''}${box.title} `, Math.max(0, width - 3))
  const top = `${border('╭─')}${selected ? c.bold(c.brand(label)) : c.bold(label)}${border('─'.repeat(Math.max(0, width - 3 - cols(label))))}${border('╮')}`
  const line = (content: string) => `${border('│')} ${fit(content, inner)} ${border('│')}`
  const out = [top, line(c.dim(box.summary))]
  const shown = box.rows.slice(0, DASHBOARD_BOX_ROWS)
  if (!shown.length) {
    out.push(line(c.muted(box.empty)))
    for (let i = 1; i < DASHBOARD_BOX_ROWS + 1; i++) out.push(line(''))
  } else {
    const hasBars = shown.some((r) => r.share !== undefined)
    const widths = columnWidths(box, shown, inner - (hasBars ? BAR_WIDTH + 1 : 0))
    out.push(
      line(
        `${hasBars ? ' '.repeat(BAR_WIDTH + 1) : ''}${c.dim(renderRowCells(box, box.headers, widths))}`,
      ),
    )
    for (const r of shown) {
      out.push(line(`${hasBars ? bar(r.share, c) : ''}${renderRowCells(box, r.cells, widths)}`))
    }
    for (let i = shown.length; i < DASHBOARD_BOX_ROWS; i++) out.push(line(''))
  }
  // The box's own rows left out; its opened list may count something else (sessions, not days).
  const more = box.rows.length - shown.length
  const footer = more > 0 ? ` +${more} more ` : ''
  out.push(
    `${border('╰')}${border('─'.repeat(Math.max(0, width - 3 - footer.length)))}${c.dim(footer)}${border('─╯')}`,
  )
  return out
}

export type DashboardLine = { text: string; itemId?: string }

/** The grid of boxes, or the opened box's full list. */
export function renderDashboardLines(
  state: DashboardState,
  boxes: readonly DashboardBox[],
  width: number,
  c: Colors,
): DashboardLine[] {
  if (state.open !== null) {
    const box = boxes.find((b) => b.id === state.open)
    return box ? renderDashboardList(box, state, width, c) : []
  }
  const perRow = dashboardColumns(width)
  const boxWidth = perRow === 2 ? Math.floor((width - 3) / 2) : width - 2
  const lines: DashboardLine[] = []
  for (let i = 0; i < boxes.length; i += perRow) {
    const group = boxes.slice(i, i + perRow)
    const rendered = group.map((b, j) =>
      renderDashboardBox(b, boxWidth, b.id === state.box, c, i + j),
    )
    const itemId = `box:${group.find((b) => b.id === state.box)?.id ?? group[0]?.id}`
    const height = Math.max(...rendered.map((r) => r.length))
    for (let k = 0; k < height; k++) {
      lines.push({
        text: ` ${rendered.map((r) => r[k] ?? ' '.repeat(boxWidth)).join(' ')}`,
        itemId,
      })
    }
  }
  return lines
}

/** The viewport item id of the dashboard's selection. */
export function dashboardFocusId(state: DashboardState, boxes: readonly DashboardBox[]): string {
  if (state.open === null) return `box:${state.box}`
  const box = boxes.find((b) => b.id === state.open)
  const row = box ? listOf(box).rows[selectedRowIndex(box, state)] : undefined
  return row ? `row:${row.key}` : 'row:'
}

function renderDashboardList(
  box: DashboardBox,
  state: DashboardState,
  width: number,
  c: Colors,
): DashboardLine[] {
  const table = listOf(box)
  const inner = Math.max(20, width - 6)
  const lines: DashboardLine[] = [
    { text: fit(`  ${c.bold(c.brand(box.title))}  ${c.dim(box.summary)}`, width - 1) },
    { text: '' },
  ]
  if (!table.rows.length) {
    lines.push({ text: `  ${c.muted(fit(box.empty, inner))}` })
    return lines
  }
  const widths = columnWidths(table, table.rows, inner)
  lines.push({ text: `    ${c.dim(renderRowCells(table, table.headers, widths))}` })
  const selected = selectedRowIndex(box, state)
  table.rows.forEach((r, i) => {
    const sel = i === selected
    const exp = state.expanded.has(r.key)
    const itemId = `row:${r.key}`
    const ptr = sel ? c.blue('❯') : ' '
    const caret = c.dim(exp ? '▾' : '▸')
    const cells = renderRowCells(table, r.cells, widths)
    lines.push({ text: `  ${ptr}${caret} ${sel ? c.bold(cells) : cells}`, itemId })
    if (exp) {
      const room = inner - 4
      for (const d of r.detail) {
        for (const part of r.wrapDetail ? wrapLine(d, room) : [d]) {
          lines.push({ text: `       ${c.muted(fit(part, room))}`, itemId })
        }
      }
    }
  })
  return lines
}
