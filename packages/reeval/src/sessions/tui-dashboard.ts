// Dashboard tab of the `reeval sessions` TUI: a grid of summary boxes (session log, friction,
// thrash, long turns, token usage, context), each opening into a full list. Pure: builds rows from
// a snapshot and renders lines, with no React or Ink imports.
import { formatDuration, plural } from '../text.ts'
import { type Colors, stripAnsi } from '../ui/colors.ts'
import type { SessionsReport } from './report.ts'

export type DashboardBoxId = 'sessions' | 'friction' | 'thrash' | 'longTurns' | 'tokens' | 'context'

export const DASHBOARD_BOXES: readonly DashboardBoxId[] = [
  'sessions',
  'friction',
  'thrash',
  'longTurns',
  'tokens',
  'context',
]

/** Terminal width from which the grid shows two boxes per row. */
export const DASHBOARD_TWO_COLUMN_WIDTH = 110
/** Rows each box shows in the grid; the full list is one Enter away. */
export const DASHBOARD_BOX_ROWS = 5

export type DashboardRow = {
  /** Columns shown in the box and the full list. */
  cells: string[]
  /** Extra lines shown when the row is expanded in the full list. */
  detail: string[]
  /** The session Enter opens, when the row belongs to one. */
  sessionId: string | null
  /** Optional 0..1 share drawn as a bar in the box. */
  share?: number
}

export type DashboardBox = {
  id: DashboardBoxId
  title: string
  /** One line under the title: totals or the threshold in use. */
  summary: string
  headers: string[]
  /** Which columns are right-aligned. */
  numeric: boolean[]
  rows: DashboardRow[]
  /** Shown when there are no rows. */
  empty: string
}

export type DashboardState = {
  box: DashboardBoxId
  /** The box opened into its full list, or null on the grid. */
  open: DashboardBoxId | null
  row: number
  expanded: ReadonlySet<number>
}

export const initialDashboardState = (): DashboardState => ({
  box: 'sessions',
  open: null,
  row: 0,
  expanded: new Set<number>(),
})

const formatNum = (n: number) => n.toLocaleString('en-US')

const compactNum = (n: number): string =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e4
        ? `${(n / 1e3).toFixed(1)}K`
        : formatNum(n)

const money = (n: number | null): string => (n === null ? '—' : `$${n.toFixed(n >= 10 ? 2 : 3)}`)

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
    { sessions: number; turns: number; cost: number; priced: boolean }
  >()
  for (const s of r.sessions) {
    const day = s.startedAt.slice(0, 10)
    const d = byDay.get(day) ?? { sessions: 0, turns: 0, cost: 0, priced: false }
    d.sessions++
    d.turns += s.turns
    if (s.costUsd !== null) {
      d.cost += s.costUsd
      d.priced = true
    }
    byDay.set(day, d)
  }
  const days = [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0]))
  const most = Math.max(1, ...days.map(([, d]) => d.sessions))
  const dayRows: DashboardRow[] = days.map(([day, d]) => ({
    cells: [day, formatNum(d.sessions), formatNum(d.turns), d.priced ? money(d.cost) : '—'],
    detail: r.sessions
      .filter((s) => s.startedAt.startsWith(day))
      .map((s) => `${shortId(s.sessionId)}  ${s.title}`),
    sessionId: r.sessions.find((s) => s.startedAt.startsWith(day))?.sessionId ?? null,
    share: d.sessions / most,
  }))
  return {
    id: 'sessions',
    title: 'Session log',
    summary: [
      plural(r.totalSessions, 'session'),
      r.medianDurationMs !== null ? `median ${formatDuration(r.medianDurationMs)}` : null,
      r.totalCostUsd !== null ? money(r.totalCostUsd) : null,
    ]
      .filter(Boolean)
      .join('  ·  '),
    headers: ['Day', 'Sessions', 'Turns', 'Cost'],
    numeric: [false, true, true, true],
    rows: dayRows,
    empty: 'No sessions recorded yet. Run `reeval sessions init`.',
  }
}

function frictionBox(r: SessionsReport): DashboardBox {
  const items = r.insights.friction
  return {
    id: 'friction',
    title: 'Friction',
    summary: items.length
      ? `${plural(items.length, 'failure')} recurring across sessions`
      : 'the same failure recurring across sessions',
    headers: ['Fails', 'Sess', 'Command / tool', 'Error'],
    numeric: [true, true, false, false],
    rows: items.map((f) => ({
      cells: [formatNum(f.failures), formatNum(f.sessions), f.fingerprint, f.errorSig ?? '—'],
      detail: [
        f.hint,
        ...(f.errorSig ? [`Error: ${f.errorSig}`] : []),
        ...(f.sampleCommand ? [`Last: ${f.sampleCommand}`] : []),
        `Seen on ${plural(f.days, 'day')}, last ${f.lastSeen.slice(0, 16).replace('T', ' ')}`,
        `Sessions: ${f.sessionIds.map(shortId).join(', ')}`,
      ],
      sessionId: f.sessionIds[0] ?? null,
    })),
    empty: 'No failure has recurred.',
  }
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
    rows: items.map((t) => ({
      cells: [THRASH_LABELS[t.kind], formatNum(t.sessions), `${t.maxRepeats}×`, t.target],
      detail: [
        t.hint,
        `${plural(t.occurrences, 'time')} in ${plural(t.sessions, 'session')}`,
        `Sessions: ${t.sessionIds.map(shortId).join(', ')}`,
      ],
      sessionId: t.sessionIds[0] ?? null,
    })),
    empty: 'No loops found.',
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
    rows: longTurns.map((t) => ({
      cells: [
        shortDuration(t.activeMs),
        shortDuration(t.modelMs),
        t.slowest ? `${t.slowest.label} (${shortDuration(t.slowest.durationMs)})` : '—',
        `${shortId(t.sessionId)}#${t.turn}`,
      ],
      detail: [
        `Tools ${shortDuration(t.toolMs)} across ${plural(t.toolCalls, 'call')}${t.toolErrors ? `, ${plural(t.toolErrors, 'error')}` : ''}; model ${shortDuration(t.modelMs)}`,
        `${compactNum(t.tokens)} tokens`,
        ...(t.title ? [`Session: ${t.title}`] : []),
      ],
      sessionId: t.sessionId,
    })),
    empty: 'No turn crossed the threshold.',
  }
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
      t.costUsd !== null ? money(t.costUsd) : null,
      t.medianTurn1InputTokens !== null
        ? `first call ~${compactNum(t.medianTurn1InputTokens)}`
        : null,
    ]
      .filter(Boolean)
      .join('  ·  '),
    headers: ['Cost', 'Tokens', 'Turns', 'Session'],
    numeric: [true, true, true, false],
    rows: t.topSessions.map((s) => ({
      cells: [
        money(s.costUsd),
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
      ],
      sessionId: s.sessionId,
      share: weight(s) / most,
    })),
    empty: 'No token usage recorded.',
  }
}

function contextBox(r: SessionsReport): DashboardBox {
  const ct = r.contextTokens
  const eager = [ct.medianEagerClaude, ct.medianEagerCursor].filter((n): n is number => n !== null)
  return {
    id: 'context',
    title: 'Context',
    summary: [
      eager.length ? `eager ~${compactNum(Math.max(...eager))}` : null,
      `lazy read ~${compactNum(ct.medianLazyRead)} / ${compactNum(ct.latestLazyAvailable)}`,
      `${formatNum(r.deadAssets.length)} unread`,
    ]
      .filter(Boolean)
      .join('  ·  '),
    headers: ['Reads', 'Sess', 'Tokens', 'Path'],
    numeric: [true, true, true, false],
    rows: [
      ...r.topReadDocs.map((d) => ({
        cells: [formatNum(d.reads), `${d.sessionPct}%`, `~${compactNum(d.estTokensTotal)}`, d.path],
        detail: [`${d.kind}, read in ${plural(d.sessions, 'session')}`],
        sessionId: null,
      })),
      ...r.deadAssets.map((d) => ({
        cells: ['0', '0%', `~${compactNum(d.lazyTokens)}`, d.path],
        detail: [`${d.kind}, never read in this window`],
        sessionId: null,
      })),
    ],
    empty: 'No context files found.',
  }
}

/** Builds every dashboard box from a report. */
export function buildDashboardBoxes(r: SessionsReport): DashboardBox[] {
  return [
    sessionsBox(r),
    frictionBox(r),
    thrashBox(r),
    longTurnsBox(r),
    tokensBox(r),
    contextBox(r),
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

export type DashboardAction =
  | { kind: 'state'; state: DashboardState }
  | { kind: 'openSession'; sessionId: string }

/** Moves around the grid and the opened box's list. */
export function reduceDashboardKey(
  state: DashboardState,
  boxes: readonly DashboardBox[],
  key: DashboardKey,
): DashboardAction {
  const same = { kind: 'state', state } as const
  if (state.open === null) {
    const cols = dashboardColumns(key.columns)
    const idx = Math.max(0, DASHBOARD_BOXES.indexOf(state.box))
    const go = (next: number): DashboardAction =>
      next >= 0 && next < DASHBOARD_BOXES.length
        ? { kind: 'state', state: { ...state, box: DASHBOARD_BOXES[next] as DashboardBoxId } }
        : same
    const digit = Number(key.input)
    if (Number.isInteger(digit) && digit >= 1 && digit <= DASHBOARD_BOXES.length)
      return go(digit - 1)
    if (key.downArrow || key.input === 'j') return go(idx + cols)
    if (key.upArrow || key.input === 'k') return go(idx - cols)
    if (cols > 1 && (key.rightArrow || key.input === 'l'))
      return idx % cols < cols - 1 ? go(idx + 1) : same
    if (cols > 1 && (key.leftArrow || key.input === 'h')) return idx % cols > 0 ? go(idx - 1) : same
    if (key.return || key.input === ' ' || (cols === 1 && key.rightArrow)) {
      return { kind: 'state', state: { ...state, open: state.box, row: 0, expanded: new Set() } }
    }
    return same
  }

  const box = boxes.find((b) => b.id === state.open)
  const count = box?.rows.length ?? 0
  const row = Math.min(state.row, Math.max(0, count - 1))
  if (key.escape || key.leftArrow || key.input === 'h') {
    if (key.leftArrow && state.expanded.has(row)) {
      const expanded = new Set(state.expanded)
      expanded.delete(row)
      return { kind: 'state', state: { ...state, row, expanded } }
    }
    return { kind: 'state', state: { ...state, open: null, row: 0, expanded: new Set() } }
  }
  if (key.downArrow || key.input === 'j') {
    return { kind: 'state', state: { ...state, row: Math.min(Math.max(0, count - 1), row + 1) } }
  }
  if (key.upArrow || key.input === 'k') {
    return { kind: 'state', state: { ...state, row: Math.max(0, row - 1) } }
  }
  if (key.rightArrow || key.input === ' ' || key.input === 'l') {
    if (!count) return same
    const expanded = new Set(state.expanded)
    if (expanded.has(row)) expanded.delete(row)
    else expanded.add(row)
    return { kind: 'state', state: { ...state, row, expanded } }
  }
  if (key.return) {
    const sessionId = box?.rows[row]?.sessionId
    if (sessionId) return { kind: 'openSession', sessionId }
    return reduceDashboardKey(state, boxes, { input: ' ' })
  }
  return same
}

const visLen = (s: string) => stripAnsi(s).length

function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const plain = stripAnsi(text)
  if (plain.length <= width) return text + ' '.repeat(width - plain.length)
  return `${plain.slice(0, Math.max(0, width - 1))}…`
}

function fitStart(text: string, width: number): string {
  const len = visLen(text)
  return len >= width ? fit(text, width) : `${' '.repeat(width - len)}${text}`
}

/** Column widths that fit `width`: numeric columns keep their natural width, text shares the rest. */
function columnWidths(box: DashboardBox, rows: readonly DashboardRow[], width: number): number[] {
  const gap = 2
  const natural = box.headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r.cells[i] ?? '').length)),
  )
  const fixed = natural.map((w, i) => (box.numeric[i] ? w : 0))
  const textCols = natural.map((_, i) => !box.numeric[i])
  const textCount = textCols.filter(Boolean).length
  const spare = Math.max(
    0,
    width - fixed.reduce((a, b) => a + b, 0) - gap * Math.max(0, box.headers.length - 1),
  )
  const textNatural = natural.filter((_, i) => textCols[i])
  const textTotal = textNatural.reduce((a, b) => a + b, 0)
  if (textTotal <= spare) return natural
  // Shrink text columns: short ones keep their width, the longest take what's left.
  const widths = [...fixed]
  let remaining = spare
  const order = natural
    .map((w, i) => ({ w, i }))
    .filter(({ i }) => textCols[i])
    .sort((a, b) => a.w - b.w)
  let left = textCount
  for (const { w, i } of order) {
    const share = Math.floor(remaining / left)
    widths[i] = Math.max(4, Math.min(w, share))
    remaining -= widths[i] as number
    left--
  }
  return widths
}

function renderRowCells(
  box: DashboardBox,
  cells: readonly string[],
  widths: readonly number[],
): string {
  return cells
    .map((cell, i) => (box.numeric[i] ? fitStart(cell, widths[i] ?? 0) : fit(cell, widths[i] ?? 0)))
    .join('  ')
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
  const label = ` ${index + 1} ${box.title} `
  const top = `${border('╭─')}${selected ? c.bold(c.brand(label)) : c.bold(label)}${border('─'.repeat(Math.max(0, width - 3 - label.length)))}${border('╮')}`
  const line = (content: string) => `${border('│')} ${fit(content, inner)} ${border('│')}`
  const out = [top, line(c.dim(box.summary))]
  const shown = box.rows.slice(0, DASHBOARD_BOX_ROWS)
  if (!shown.length) {
    out.push(line(c.muted(box.empty)))
    for (let i = 1; i < DASHBOARD_BOX_ROWS + 1; i++) out.push(line(''))
  } else {
    const barWidth = shown.some((r) => r.share !== undefined) ? 8 : 0
    const widths = columnWidths(box, shown, inner - (barWidth ? barWidth + 1 : 0))
    out.push(
      line(
        `${barWidth ? ' '.repeat(barWidth + 1) : ''}${c.dim(renderRowCells(box, box.headers, widths))}`,
      ),
    )
    for (const r of shown) {
      const bar =
        barWidth && r.share !== undefined
          ? `${c.teal('█'.repeat(Math.max(1, Math.round(r.share * barWidth))))}${c.dim('░'.repeat(barWidth - Math.max(1, Math.round(r.share * barWidth))))} `
          : barWidth
            ? ' '.repeat(barWidth + 1)
            : ''
      out.push(line(`${bar}${renderRowCells(box, r.cells, widths)}`))
    }
    for (let i = shown.length; i < DASHBOARD_BOX_ROWS; i++) out.push(line(''))
  }
  const more = box.rows.length - shown.length
  const footer = more > 0 ? ` +${more} more ` : ''
  out.push(
    `${border('╰')}${border('─'.repeat(Math.max(0, width - 2 - footer.length - 1)))}${c.dim(footer)}${border('─╯')}`,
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
  const cols = dashboardColumns(width)
  const boxWidth = cols === 2 ? Math.floor((width - 3) / 2) : width - 2
  const lines: DashboardLine[] = []
  for (let i = 0; i < boxes.length; i += cols) {
    const group = boxes.slice(i, i + cols)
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

function renderDashboardList(
  box: DashboardBox,
  state: DashboardState,
  width: number,
  c: Colors,
): DashboardLine[] {
  const lines: DashboardLine[] = [
    { text: `  ${c.bold(c.brand(box.title))}  ${c.dim(box.summary)}` },
    { text: '' },
  ]
  if (!box.rows.length) {
    lines.push({ text: `  ${c.muted(box.empty)}` })
    return lines
  }
  const inner = Math.max(20, width - 6)
  const widths = columnWidths(box, box.rows, inner)
  lines.push({ text: `    ${c.dim(renderRowCells(box, box.headers, widths))}` })
  box.rows.forEach((r, i) => {
    const sel = i === Math.min(state.row, box.rows.length - 1)
    const exp = state.expanded.has(i)
    const itemId = `row:${i}`
    const ptr = sel ? c.blue('❯') : ' '
    const caret = c.dim(exp ? '▾' : '▸')
    const cells = renderRowCells(box, r.cells, widths)
    lines.push({ text: `  ${ptr}${caret} ${sel ? c.bold(cells) : cells}`, itemId })
    if (exp) {
      for (const d of r.detail) lines.push({ text: `       ${c.muted(fit(d, inner - 4))}`, itemId })
    }
  })
  return lines
}
