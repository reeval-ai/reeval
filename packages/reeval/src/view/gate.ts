// Gate evaluation and per-cell metrics. Browser-safe, so the studio scores runs as the CLI does.
import { gatesLabel } from '../gate.ts'
import type {
  CellMetrics,
  CellRecord,
  FingerprintParts,
  ScoreSummary,
  TrialRecord,
} from '../history/types.ts'
import { meanPassMap, median, type PassKMapOptions, passAtKMap, passHatKMap } from '../stats.ts'
import type { GateResult, Outcome, ResolvedGate } from '../types.ts'

/** The gate's part of a fingerprint: omitted for a single eval-level `allPass()`. */
export const gatePart = (gates: readonly ResolvedGate[]): Pick<FingerprintParts, 'gate'> => {
  if (gates.length === 1 && gates[0]?.kind === 'all-pass') return {}
  return { gate: gates.length ? gatesLabel(gates) : 'none' }
}

/** Any failure fails; then infra errors; then all-skipped; else pass. */
export function worstOutcome(outcomes: Outcome[]): Outcome {
  if (outcomes.includes('fail')) return 'fail'
  if (outcomes.includes('infra_error')) return 'infra_error'
  if (outcomes.length > 0 && outcomes.every((o) => o === 'skipped')) return 'skipped'
  return outcomes.length ? 'pass' : 'skipped'
}

/** How the counted trials scored; a trial without a score counts 1 for a pass, 0 for a fail. */
export function scoresOf(trials: ReadonlyArray<Pick<TrialRecord, 'outcome' | 'score'>>) {
  const counted = trials.filter((a) => a.outcome === 'pass' || a.outcome === 'fail')
  if (!counted.length) return { meanScore: null } satisfies ScoreSummary
  const sum = counted.reduce((s, a) => s + (a.score ?? (a.outcome === 'pass' ? 1 : 0)), 0)
  return {
    meanScore: sum / counted.length,
  } satisfies ScoreSummary
}

/** Each measure's mean over the summaries that have it; null where none does. */
export function meanScores(summaries: ReadonlyArray<ScoreSummary | undefined>): ScoreSummary {
  const xs = summaries.flatMap((s) => (s?.meanScore == null ? [] : [s.meanScore]))
  return { meanScore: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null }
}

/** The cells an eval's pass gates apply to: the variants on a compare, else every cell. */
export const targetCells = <C extends Pick<CellRecord, 'role'>>(cells: readonly C[]): C[] =>
  cells.some((c) => c.role === 'variant') ? cells.filter((c) => c.role === 'variant') : [...cells]

/** Whether `cell`'s failures gate its eval (never a baseline in a `compare` eval). */
export const cellIsGated = (
  cells: readonly Pick<CellRecord, 'role'>[],
  cell: Pick<CellRecord, 'role'>,
  evalGated: boolean,
): boolean => evalGated && (cell.role === 'variant' || !cells.some((c) => c.role === 'variant'))

export const passRateOf = (outcomes: Outcome[]) => {
  const pass = outcomes.filter((o) => o === 'pass').length
  const counted = pass + outcomes.filter((o) => o === 'fail').length
  return counted ? pass / counted : null
}

const meanNums = (xs: readonly number[]): number | null =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null

const micro = (usd: number) => Math.round(usd * 1e6) / 1e6

/** Total known USD cost (agent + judge calls) for one trial; null when neither is reported. */
export function trialCostUsd(t: TrialRecord): number | null {
  const judgeCalls = [...t.judgements, ...(t.grades ?? []).flatMap((g) => g.judge?.calls ?? [])]
  const hasAgent = t.cost !== undefined
  const hasJudge = judgeCalls.some((j) => j.cost !== undefined)
  if (!hasAgent && !hasJudge) return null
  const agent = t.cost?.usd ?? 0
  const judge = judgeCalls.reduce((s, j) => s + (j.cost?.usd ?? 0), 0)
  return agent + judge
}

const countedTrials = (trials: readonly TrialRecord[]) =>
  trials.filter(
    (t) => (t.outcome === 'pass' || t.outcome === 'fail') && t.error?.kind !== 'aborted',
  )

/** Per-cell pass, score, pass@k, pass^k, and passing/all-trial effort & cost metrics. */
export function cellMetrics(
  trials: readonly TrialRecord[],
  cellCost?: CellRecord['cost'],
  passOpts?: PassKMapOptions,
): CellMetrics {
  const counted = countedTrials(trials)
  const passing = counted.filter((t) => t.outcome === 'pass')
  const n = counted.length
  const c = passing.length

  const stepsOf = (list: readonly TrialRecord[]) =>
    median(list.flatMap((t) => (t.activity.llmCalls != null ? [t.activity.llmCalls] : [])))

  const countedCosts = counted.flatMap((t) => {
    const usd = trialCostUsd(t)
    return usd === null ? [] : [usd]
  })
  const costUsd = countedCosts.length ? micro(meanNums(countedCosts) as number) : null

  const allTrialCosts = trials.flatMap((t) => {
    const usd = trialCostUsd(t)
    return usd === null ? [] : [usd]
  })
  const totalKnownUsd =
    cellCost?.agent !== undefined || cellCost?.judge !== undefined
      ? (cellCost.agent?.usd ?? 0) + (cellCost.judge?.usd ?? 0)
      : allTrialCosts.length > 0
        ? allTrialCosts.reduce((a, b) => a + b, 0)
        : null
  const costPerSuccess = c > 0 && totalKnownUsd !== null ? micro(totalKnownUsd / c) : null

  return {
    passRate: n ? c / n : null,
    meanScore: scoresOf(counted).meanScore,
    passAtK: passAtKMap(n, c, passOpts),
    passHatK: passHatKMap(n, c, passOpts),
    steps: stepsOf(counted),
    passingSteps: stepsOf(passing),
    toolCalls: median(counted.map((t) => t.activity.tools)),
    passingToolCalls: median(passing.map((t) => t.activity.tools)),
    durationMs: median(counted.map((t) => t.durationMs)),
    passingDurationMs: median(passing.map((t) => t.durationMs)),
    costUsd,
    costPerSuccess,
  }
}

/**
 * Resolved cell metrics for an eval cell: uses stored `cell.metrics` unless aborted trials need
 * excluding or `cell.metrics` is absent, and averages per-case `passAtK` / `passHatK` maps on
 * multi-case evals instead of pooling heterogeneous cases.
 */
export function evalCellMetrics(
  e: { cases?: ReadonlyArray<{ key: string; cells?: ReadonlyArray<{ key: string }> }> },
  cell: Pick<CellRecord, 'metrics' | 'cost'> & { key?: string },
  ran: readonly TrialRecord[],
  passOpts?: PassKMapOptions,
): CellMetrics {
  if (!ran.some((a) => a.error?.kind === 'aborted') && cell.metrics) return cell.metrics
  const base = cellMetrics(ran, cell.cost, passOpts)
  if (!e.cases || e.cases.length <= 1) return base
  const participating = e.cases.filter(
    (k) => !k.cells || !cell.key || k.cells.some((c) => c.key === cell.key),
  )
  const perCase = participating.map((k) => {
    const mine = ran.filter((a) => a.case === k.key)
    return { metrics: cellMetrics(mine, undefined, passOpts), weight: countedTrials(mine).length }
  })
  return {
    ...base,
    passAtK: meanPassMap(perCase.map((p) => ({ map: p.metrics.passAtK, weight: p.weight }))),
    passHatK: meanPassMap(perCase.map((p) => ({ map: p.metrics.passHatK, weight: p.weight }))),
  }
}

/** Whether a single pass gate passes for a cell. */
export function cellPassesGate(
  cell: Pick<CellRecord, 'pass' | 'fail' | 'passRate' | 'rate'>,
  gate: Exclude<ResolvedGate, { kind: 'min-lift' }>,
): boolean {
  const counted = cell.pass + cell.fail
  if (counted === 0) return false
  if (gate.kind === 'all-pass') {
    return cell.fail === 0
  }
  if (gate.kind === 'any-pass') {
    return cell.pass > 0
  }
  const rate = cell.rate?.rate ?? cell.passRate
  return rate !== null && rate >= gate.rate
}

/** Whether a `min-lift` gate passes for a single lift lower bound. */
export const liftPassesMin = (lo: number, min: number): boolean => (min === 0 ? lo > 0 : lo >= min)

/**
 * Outcome of one cell under the eval's resolved gates.
 * In `compare`, baselines aren't gated by pass/lift gates and report their own trial summary.
 */
export function cellOutcome(
  outcomes: Outcome[],
  gates: readonly ResolvedGate[],
  options: {
    role?: CellRecord['role']
    hasVariants?: boolean
    rate?: number
    liftLo?: number
  } = {},
): Outcome {
  const isBaselineInCompare = options.role === 'baseline' && options.hasVariants
  if (isBaselineInCompare || gates.length === 0) return worstOutcome(outcomes)
  const pass = outcomes.filter((o) => o === 'pass').length
  const fail = outcomes.filter((o) => o === 'fail').length
  const counted = pass + fail
  if (counted === 0) return worstOutcome(outcomes)

  const rate = pass / counted
  const cell = {
    pass,
    fail,
    passRate: rate,
    rate: options.rate !== undefined ? ({ rate: options.rate } as CellRecord['rate']) : undefined,
  }

  for (const g of gates) {
    if (g.kind === 'min-lift') {
      if (options.liftLo !== undefined && !liftPassesMin(options.liftLo, g.min)) return 'fail'
    } else if (!cellPassesGate(cell, g)) {
      return 'fail'
    }
  }
  return 'pass'
}

type GateEvalCell = Pick<CellRecord, 'role' | 'pass' | 'fail' | 'passRate' | 'outcome'> & {
  key?: string
  scores?: CellRecord['scores']
  rate?: CellRecord['rate']
  lift?: { interval?: { lo: number }; lo?: number }
}

/**
 * Evaluates every resolved gate on an eval's cells (and pooled family lifts, when present).
 * Pass gates apply to variant cells in `compare`, or to all cells otherwise.
 */
export function evaluateGates(
  gates: readonly ResolvedGate[],
  cells: readonly GateEvalCell[],
  lifts?: readonly { interval: { lo: number } }[],
  opts?: {
    pooled?: boolean
    /** Per-cell case cells for folded multi-case evals, so `any-pass` requires every counted case to pass. */
    caseCells?: ReadonlyMap<string, ReadonlyArray<Pick<CellRecord, 'pass' | 'fail'>>>
  },
): { gated: boolean; results: GateResult[]; outcome: Outcome } {
  const hasVariants = cells.some((c) => c.role === 'variant')
  const targets = targetCells(cells)
  const countedTargets = targets.filter((c) => c.pass + c.fail > 0)
  const anyTargetCrashed = targets.some((c) => c.pass + c.fail === 0 && c.outcome === 'infra_error')
  const liftLoOf = (c: GateEvalCell): number | undefined => c.lift?.interval?.lo ?? c.lift?.lo
  const anyPassRate = (c: GateEvalCell): number => {
    const perCase = c.key ? opts?.caseCells?.get(c.key) : undefined
    if (perCase?.length) {
      const countedCases = perCase.filter((k) => k.pass + k.fail > 0)
      if (!countedCases.length) return 0
      return countedCases.filter((k) => k.pass > 0).length / countedCases.length
    }
    return c.pass > 0 ? 1 : 0
  }
  const results: GateResult[] = gates.map((g) => {
    if (g.kind === 'min-lift') {
      if (opts?.pooled && !lifts?.length) {
        return { ...g, outcome: anyTargetCrashed ? 'fail' : 'skipped', actual: null }
      }
      const los = lifts?.length
        ? lifts.map((l) => l.interval.lo)
        : countedTargets.flatMap((c) => {
            const lo = liftLoOf(c)
            return lo !== undefined ? [lo] : []
          })
      if (los.length === 0) {
        return { ...g, outcome: anyTargetCrashed ? 'fail' : 'skipped', actual: null }
      }
      const actual = Math.min(...los)
      const allHaveLift = lifts?.length
        ? true
        : countedTargets.every((c) => liftLoOf(c) !== undefined)
      const passed = !anyTargetCrashed && allHaveLift && los.every((lo) => liftPassesMin(lo, g.min))
      return { ...g, outcome: passed ? 'pass' : 'fail', actual }
    }
    if (countedTargets.length === 0) {
      return { ...g, outcome: anyTargetCrashed ? 'fail' : 'skipped', actual: null }
    }
    const rates = countedTargets.flatMap((c) => {
      const r = g.kind === 'any-pass' ? anyPassRate(c) : (c.rate?.rate ?? c.passRate)
      return r !== null ? [r] : []
    })
    const actual = rates.length ? Math.min(...rates) : null
    const passed =
      !anyTargetCrashed &&
      countedTargets.every((c) =>
        g.kind === 'any-pass' ? anyPassRate(c) >= 1 : cellPassesGate(c, g),
      )
    return { ...g, outcome: passed ? 'pass' : 'fail', actual }
  })

  const gated = gates.length > 0
  const nonBaselineOutcomes = cells.map((c) =>
    hasVariants && c.role === 'baseline' && c.outcome === 'fail' ? 'pass' : c.outcome,
  )
  if (!gated) {
    return { gated: false, results: [], outcome: worstOutcome(nonBaselineOutcomes) }
  }
  if (countedTargets.length === 0) {
    return { gated: true, results, outcome: worstOutcome(nonBaselineOutcomes) }
  }
  if (results.some((r) => r.outcome === 'fail')) {
    return { gated: true, results, outcome: 'fail' }
  }
  if (cells.some((c) => c.outcome === 'infra_error')) {
    return { gated: true, results, outcome: 'infra_error' }
  }
  return { gated: true, results, outcome: 'pass' }
}
