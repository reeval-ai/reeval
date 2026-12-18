// One way to show a finding, shared by the dashboard's Optimize and Context boxes and the text
// `reeval sessions optimize` prints, so the views can't drift.
import { formatDuration, plural } from '../text.ts'
import { frictionShown } from './friction.ts'
import { type FrictionItem, frictionKey } from './insights.ts'
import {
  type Finding,
  type FindingCost,
  formatFindingCost,
  GROUP_TITLES,
  type OptimizeReport,
} from './optimize.ts'

/** What narrows a report: `reeval sessions optimize` flags that recompute the same findings. */
export type OptimizeScopeFlags = {
  harness?: string | undefined
  period?: string | undefined
  since?: string | undefined
}

export type FindingViewOptions = {
  /** The friction items behind friction findings: their kept evidence holds the real error text. */
  friction: readonly FrictionItem[]
  /** `inline` shows the agent prompt's lines; otherwise the command that prints it. */
  prompt: 'inline' | { scope: OptimizeScopeFlags }
  /** Most files and sessions listed before a `+N more` line; all when unset. */
  max?: number
}

/** `s` as one shell word. */
export function shellWord(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

/** The command that prints a finding's agent prompt, with the flags that found it. */
export function findingPromptCommand(id: string, scope: OptimizeScopeFlags): string {
  const flags = [
    scope.harness ? `--harness ${shellWord(scope.harness)}` : null,
    scope.since ? `--since ${shellWord(scope.since)}` : null,
    scope.period ? `--period ${shellWord(scope.period)}` : null,
  ].filter(Boolean)
  return ['reeval sessions optimize --prompt', shellWord(id), ...flags].join(' ')
}

/** The friction item behind a friction finding whose evidence kept its real error, else the first. */
export function frictionItemOf(f: Finding, friction: readonly FrictionItem[]): FrictionItem | null {
  if (!f.frictionKeys?.length) return null
  const items = friction.filter((i) =>
    f.frictionKeys?.includes(frictionKey(i.kind, i.fingerprint, i.errorSig)),
  )
  return items.find((i) => frictionShown(i).kept) ?? items[0] ?? null
}

const costLine = (cost: FindingCost) => {
  const c = formatFindingCost(cost)
  return c ? `${c} (${cost.basis})` : cost.basis
}

/**
 * A finding's lines, unindented: severity, cost and id; what happened; the real error a friction
 * finding's evidence kept; its files, commands and sessions; the fix; and its agent prompt.
 */
export function findingLines(f: Finding, o: FindingViewOptions): string[] {
  const lines = [`${f.severity} · ${costLine(f.cost)} · ${f.id}`, f.detail]
  const item = frictionItemOf(f, o.friction)
  if (item) {
    const shown = frictionShown(item)
    if (shown.ran && shown.ran !== item.fingerprint) lines.push(`Ran: ${shown.ran}`)
    for (const [i, l] of shown.error.entries()) lines.push(`${i ? '       ' : 'Error: '}${l}`)
  }
  const cap = <T>(list: readonly T[]) => (o.max === undefined ? list : list.slice(0, o.max))
  for (const file of cap(f.files)) {
    const fc = formatFindingCost({
      tokens: file.tokens,
      usd: file.usd,
      timeMs: null,
      basis: f.cost.basis,
    })
    lines.push(`  ${file.path}${fc ? `  ${fc}` : ''}${file.note ? `  (${file.note})` : ''}`)
  }
  if (f.files.length > cap(f.files).length) {
    lines.push(`  +${plural(f.files.length - cap(f.files).length, 'more file')}`)
  }
  for (const c of f.commands) lines.push(`  $ ${c}`)
  const sessions = cap(f.sessions)
  for (const x of sessions) {
    const turn = x.turn !== null ? ` turn ${x.turn}` : ''
    lines.push(`  ${x.harness} ${x.sessionId.slice(0, 8)}${turn}`)
  }
  if (f.sessionCount > sessions.length) {
    lines.push(`  +${plural(f.sessionCount - sessions.length, 'more session')}`)
  }
  lines.push(`Fix: ${f.fix}`)
  if (f.agentPrompt) {
    if (o.prompt === 'inline') {
      lines.push('Agent prompt:', ...f.agentPrompt.split('\n').map((l) => `  ${l}`))
    } else {
      lines.push(`Agent prompt: ${findingPromptCommand(f.id, o.prompt.scope)}`)
    }
  }
  return lines
}

/** The text `reeval sessions optimize` prints when it doesn't open the TUI. */
export function formatOptimizeReport(
  r: OptimizeReport,
  header: {
    repoRoot: string
    window: string
    sessions: number
    friction: readonly FrictionItem[]
    scope: OptimizeScopeFlags
  },
): string {
  const s = r.summary
  const lines = [
    `reeval sessions optimize: ${header.repoRoot}`,
    `${header.window}, ${plural(header.sessions, 'session')}`,
    '',
  ]
  if (!r.findings.length) {
    lines.push(
      header.sessions
        ? 'No findings. Nothing in these sessions points at a fix.'
        : 'No sessions recorded in this window.',
    )
    return lines.join('\n')
  }
  const totals = [
    s.usd !== null ? `~$${s.usd.toFixed(2)}` : null,
    s.timeMs ? `${formatDuration(s.timeMs)} active time` : null,
  ].filter(Boolean)
  lines.push(
    [
      s.grade && s.score !== null ? `Setup grade ${s.grade} (${s.score}/100)` : null,
      `${plural(s.findings, 'finding')}${totals.length ? ` accounting for ${totals.join(' and ')}` : ''}`,
      `${s.measured} measured, ${s.estimated} estimated`,
      r.dismissed.length ? `${r.dismissed.length} dismissed` : null,
    ]
      .filter(Boolean)
      .join('  ·  '),
  )
  for (const group of ['fix-now', 'habits', 'fyi'] as const) {
    const list = r.findings.filter((f) => f.group === group)
    if (!list.length) continue
    lines.push('', `${GROUP_TITLES[group]} (${list.length})`)
    for (const f of list) {
      lines.push('', `  ${f.title}`)
      const view = findingLines(f, {
        friction: header.friction,
        prompt: { scope: header.scope },
        max: 5,
      })
      lines.push(...view.map((l) => `    ${l}`))
    }
  }
  return lines.join('\n')
}
