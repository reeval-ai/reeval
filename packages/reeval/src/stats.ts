// Uncertainty for pass rates and lift. Trials are few (2–10 is typical), so intervals are wide;
// the point is to say so, not to hide it behind a single number.

/** Two-sided 95%. */
const Z = 1.959964

export type Interval = { low: number; high: number }

/**
 * The Wilson score interval for `pass` successes out of `n`. Unlike the normal approximation it
 * stays inside [0, 1] and is sensible at 0/n and n/n. With no trials it's [0, 1].
 */
export function wilson(pass: number, n: number): Interval {
  if (n === 0) return { low: 0, high: 1 }
  const p = pass / n
  const z2 = Z * Z
  const denominator = 1 + z2 / n
  const center = (p + z2 / (2 * n)) / denominator
  const half = (Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) }
}

/**
 * The difference of two pass rates (variant minus baseline), with Newcombe's hybrid score
 * interval: each rate's Wilson interval combined, so it inherits Wilson's behavior at 0 and 1.
 */
export function liftInterval(
  variant: { pass: number; n: number },
  baseline: { pass: number; n: number },
): Interval & { points: number } {
  const p1 = variant.n ? variant.pass / variant.n : 0
  const p2 = baseline.n ? baseline.pass / baseline.n : 0
  const a = wilson(variant.pass, variant.n)
  const b = wilson(baseline.pass, baseline.n)
  const points = p1 - p2
  return {
    points,
    low: points - Math.sqrt((p1 - a.low) ** 2 + (b.high - p2) ** 2),
    high: points + Math.sqrt((a.high - p1) ** 2 + (p2 - b.low) ** 2),
  }
}

/** A 95% interval is within noise when it contains 0; touching 0 does not exclude it. */
export const containsZero = (low: number, high: number) => low <= 0 && high >= 0

/** Rounded to three places, as the record stores rates and points. */
export const round3 = (x: number) => Math.round(x * 1000) / 1000

/** Rounded to three places without collapsing strictly interior rates (`0 < x < 1`) to 0 or 1. */
const roundRate = (x: number) => {
  const r = round3(x)
  if (x > 0 && r === 0) return 0.001
  if (x < 1 && r === 1) return 0.999
  return r
}

/** Linear-interpolated quantile (`q` from 0 to 1) of unsorted numbers; null for none. */
export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const at = (sorted.length - 1) * q
  const lo = Math.floor(at)
  const hi = Math.ceil(at)
  const a = sorted[lo] as number
  const b = sorted[hi] as number
  return a + (b - a) * (at - lo)
}

export const median = (values: readonly number[]) => quantile(values, 0.5)

/** Above this many ways to split the pooled values, the normal approximation stands in. */
const EXACT_LIMIT = 200_000

const choose = (n: number, k: number) => {
  let r = 1
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i
  return Math.round(r)
}

/**
 * Two-sided Mann–Whitney (Wilcoxon rank-sum) p-value for `xs` against `ys`: exact, by every split
 * of the pooled values, with mid-ranks for ties; the normal approximation with a tie correction
 * above `EXACT_LIMIT` splits. `sign` is the sign of `xs`'s rank sum minus its expectation: below 0,
 * `xs` ranks lower. `floor` is the smallest p any split of these pooled values could give, so ties
 * count: `[2, 2, 2, 3]` against `[2, 2, 3, 3]` can never go below 10/70. Null when either side is
 * empty.
 */
export function mannWhitney(
  xs: readonly number[],
  ys: readonly number[],
): { p: number; sign: number; floor: number } | null {
  const n1 = xs.length
  const n2 = ys.length
  if (n1 === 0 || n2 === 0) return null
  const pooled = [...xs, ...ys].map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v)
  const ranks = new Array<number>(pooled.length)
  for (let i = 0; i < pooled.length; ) {
    let j = i
    while (j + 1 < pooled.length && pooled[j + 1]?.v === pooled[i]?.v) j++
    for (let k = i; k <= j; k++) ranks[pooled[k]?.i as number] = (i + j) / 2 + 1
    i = j + 1
  }
  const n = n1 + n2
  const expected = (n1 * (n + 1)) / 2
  const deviation = ranks.slice(0, n1).reduce((a, b) => a + b, 0) - expected
  const sign = Math.sign(deviation)
  const observed = Math.abs(deviation)
  if (choose(n, n1) > EXACT_LIMIT) {
    const counts = new Map<number, number>()
    for (const { v } of pooled) counts.set(v, (counts.get(v) ?? 0) + 1)
    const ties = [...counts.values()].reduce((a, t) => a + t ** 3 - t, 0)
    const variance = ((n1 * n2) / 12) * (n + 1 - ties / (n * (n - 1)))
    if (variance <= 0) return { p: 1, sign, floor: 1 }
    const pOf = (d: number) =>
      Math.min(1, 2 * (1 - normalCdf(Math.max(0, d - 0.5) / Math.sqrt(variance))))
    // The most extreme rank sum gives `xs` the lowest n1 ranks or the highest.
    const sorted = pooled.map(({ i }) => ranks[i] as number)
    const sum = (rs: number[]) => rs.reduce((a, b) => a + b, 0)
    const widest = Math.max(
      Math.abs(sum(sorted.slice(0, n1)) - expected),
      Math.abs(sum(sorted.slice(n - n1)) - expected),
    )
    return { p: pOf(observed), sign, floor: pOf(widest) }
  }
  let extreme = 0
  let widest = 0
  let atWidest = 0
  let total = 0
  const pick = (start: number, left: number, sum: number) => {
    if (left === 0) {
      total++
      const d = Math.abs(sum - expected)
      if (d >= observed - 1e-9) extreme++
      if (d > widest + 1e-9) {
        widest = d
        atWidest = 1
      } else if (d >= widest - 1e-9) atWidest++
      return
    }
    for (let i = start; i <= n - left; i++) pick(i + 1, left - 1, sum + (ranks[i] as number))
  }
  pick(0, n1, 0)
  return { p: extreme / total, sign, floor: atWidest / total }
}

/**
 * The smallest two-sided p an exact rank test can reach with these group sizes and no ties: for
 * planning `trials` before there's data. On data, `mannWhitney`'s `floor` counts the ties.
 */
export const minimumP = (n1: number, n2: number) =>
  n1 === 0 || n2 === 0 ? 1 : Math.min(1, 2 / choose(n1 + n2, n1))

/**
 * Discordant pairs (or cases) before a paired verdict can be anything but `insufficient`: at 6,
 * the exact sign test's smallest two-sided p is 2 · 0.5⁶ = 0.031, the first below 0.05.
 */
export const PAIRED_MIN = 6

/**
 * The trials a side a compare defaults to and the plan suggests. It doesn't gate the effect: a lift
 * always reads as its observed direction, and whether its interval excludes 0 decides whether it
 * holds. At 4 a side, a 4/4 against 0/4 split happens by chance about 7% of the time when nothing
 * changed.
 */
export const COMPARE_TRIALS = 4

/** The most trials a side `trialsToHold` searches before it calls a difference too small to settle. */
export const TRIALS_TO_HOLD_MAX = 200

/**
 * The fewest trials a side at which a difference at these observed rates would hold: the
 * Newcombe interval excludes 0. Null when the rates are equal (no run count separates them) or
 * when even `TRIALS_TO_HOLD_MAX` doesn't.
 */
export function trialsToHold(variantRate: number, baselineRate: number, from = 1): number | null {
  if (variantRate === baselineRate) return null
  for (let n = Math.max(1, from); n <= TRIALS_TO_HOLD_MAX; n++) {
    const { low, high } = liftInterval(
      { pass: Math.round(variantRate * n), n },
      { pass: Math.round(baselineRate * n), n },
    )
    if (!containsZero(low, high)) return n
  }
  return null
}

/**
 * How far either way an interval that spans 0 may reach before its sample stops being small:
 * within ±20 points, a `same` or a difference within noise rules out any lift worth acting on.
 */
export const SMALL_SAMPLE_MARGIN = 0.2

/** An interval that spans 0 and still reaches past `SMALL_SAMPLE_MARGIN` either way. */
export const widerThanMargin = (low: number, high: number) =>
  containsZero(low, high) && Math.max(-low, high) > SMALL_SAMPLE_MARGIN

/**
 * Whether a pass-rate contrast rests on a small sample: either side counted fewer than
 * `COMPARE_TRIALS`, or the interval on the difference spans 0 and still reaches past
 * `SMALL_SAMPLE_MARGIN`. The observed direction shows either way; this says not to trust it far.
 */
export function smallSample(variant: { pass: number; n: number }, baseline: typeof variant) {
  if (Math.min(variant.n, baseline.n) < COMPARE_TRIALS) return true
  const { low, high } = liftInterval(variant, baseline)
  return widerThanMargin(low, high)
}

/**
 * `smallSample` for a family's pooled lift, whose sample is its cases: fewer than `PAIRED_MIN`
 * paired cases, or an interval that spans 0 and still reaches past `SMALL_SAMPLE_MARGIN`. Many
 * cases that all agree are `insufficient` for McNemar but not a small sample.
 */
export const familySmallSample = (pairs: number, low: number, high: number) =>
  pairs < PAIRED_MIN || widerThanMargin(low, high)

/**
 * The fewest trials a side, from `from`, at which these observed rates would stop being a small
 * sample (`smallSample`). Equal or near rates always do, since the interval narrows toward 0: the
 * widest, two rates near 50%, settles at 45.
 */
export function runsToSettle(variantRate: number, baselineRate: number, from = 1): number {
  for (let n = Math.max(1, from); ; n++) {
    const a = { pass: Math.round(variantRate * n), n }
    const b = { pass: Math.round(baselineRate * n), n }
    if (!smallSample(a, b)) return n
  }
}

/** Binary pairs over cases: both pass, only the variant, only the baseline, neither. */
export type PairCounts = {
  both: number
  variantOnly: number
  baselineOnly: number
  neither: number
}

/**
 * The difference of two paired pass rates (variant minus baseline) with Newcombe's score interval
 * for paired proportions (his method 10): each marginal rate's Wilson interval, combined with the
 * correlation between the sides, so concordant pairs narrow the interval.
 */
export function pairedLiftInterval(c: PairCounts): Interval & { points: number } {
  const { both: a, variantOnly: b, baselineOnly: k, neither: d } = c
  const n = a + b + k + d
  if (n === 0) return { points: 0, low: -1, high: 1 }
  const p1 = (a + b) / n
  const p2 = (a + k) / n
  const v = wilson(a + b, n)
  const w = wilson(a + k, n)
  const denominator = (a + b) * (k + d) * (a + k) * (b + d)
  // Newcombe's continuity correction shrinks a positive correlation's numerator by n/2.
  const numerator = a * d - b * k > 0 ? Math.max(a * d - b * k - n / 2, 0) : a * d - b * k
  const phi = denominator === 0 ? 0 : numerator / Math.sqrt(denominator)
  const points = (b - k) / n
  const dl = Math.sqrt(
    Math.max(0, (p1 - v.low) ** 2 - 2 * phi * (p1 - v.low) * (w.high - p2) + (w.high - p2) ** 2),
  )
  const du = Math.sqrt(
    Math.max(0, (v.high - p1) ** 2 - 2 * phi * (v.high - p1) * (p2 - w.low) + (p2 - w.low) ** 2),
  )
  return { points, low: Math.max(-1, points - dl), high: Math.min(1, points + du) }
}

/** McNemar's exact test: the two-sided binomial p of the discordant pairs' split at ½. */
export function mcnemar(variantOnly: number, baselineOnly: number): number {
  const n = variantOnly + baselineOnly
  if (n === 0) return 1
  const low = Math.min(variantOnly, baselineOnly)
  // In log space: 2 ** n overflows from n = 1024, and 2 ** -n underflows to 0 above n = 1074.
  let logTerm = -n * Math.LN2
  let logTail = logTerm
  for (let i = 0; i < low; i++) {
    logTerm += Math.log((n - i) / (i + 1))
    const top = Math.max(logTail, logTerm)
    logTail = top + Math.log1p(Math.exp(Math.min(logTail, logTerm) - top))
  }
  return Math.min(1, 2 * Math.exp(logTail))
}

/** Two-sided 95% Student t quantiles for 1 to 30 degrees of freedom. */
const T975 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145,
  2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048,
  2.045, 2.042,
]

/** The two-sided 95% t quantile; above 30 degrees of freedom, the Cornish–Fisher expansion. */
export function t975(df: number): number {
  if (df < 1) return Number.POSITIVE_INFINITY
  const tabled = T975[df - 1]
  if (tabled !== undefined) return tabled
  return Z + (Z ** 3 + Z) / (4 * df) + (5 * Z ** 5 + 16 * Z ** 3 + 3 * Z) / (96 * df * df)
}

/**
 * The mean of `values` with a 95% t interval over them: with each value one case, trials
 * within a case are never counted as independent. A single value gives an unbounded interval.
 */
export function meanInterval(values: readonly number[]): Interval & { mean: number } {
  const n = values.length
  if (n === 0) return { mean: 0, low: Number.NEGATIVE_INFINITY, high: Number.POSITIVE_INFINITY }
  const mean = values.reduce((s, v) => s + v, 0) / n
  if (n === 1) return { mean, low: Number.NEGATIVE_INFINITY, high: Number.POSITIVE_INFINITY }
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)
  const half = t975(n - 1) * Math.sqrt(variance / n)
  return { mean, low: mean - half, high: mean + half }
}

/**
 * Two-sided Wilcoxon signed-rank p for paired differences: zeros dropped, mid-ranks for ties,
 * exact over every sign assignment up to 20 non-zero differences, else the normal approximation.
 * `sign` is the sign of the positive differences' rank sum minus its expectation: below 0, the
 * negative differences outrank the positive ones. Null when every difference is zero. Ties are
 * exact equality, so form each difference of two rates with one division (`(a·d − c·b) / (b·d)`),
 * never as `a/b − c/d`.
 */
export function signedRank(differences: readonly number[]): { p: number; sign: number } | null {
  const d = differences.filter((x) => x !== 0)
  const n = d.length
  if (n === 0) return null
  const sorted = d.map((v, i) => ({ a: Math.abs(v), i })).sort((x, y) => x.a - y.a)
  const ranks = new Array<number>(n)
  for (let i = 0; i < n; ) {
    let j = i
    while (j + 1 < n && sorted[j + 1]?.a === sorted[i]?.a) j++
    for (let k = i; k <= j; k++) ranks[sorted[k]?.i as number] = (i + j) / 2 + 1
    i = j + 1
  }
  const total = (n * (n + 1)) / 2
  const plus = d.reduce((s, v, i) => (v > 0 ? s + (ranks[i] as number) : s), 0)
  const sign = Math.sign(plus - total / 2)
  const observed = Math.abs(plus - total / 2)
  if (n > 20) {
    const counts = new Map<number, number>()
    for (const { a } of sorted) counts.set(a, (counts.get(a) ?? 0) + 1)
    const ties = [...counts.values()].reduce((s, t) => s + t ** 3 - t, 0)
    const variance = (n * (n + 1) * (2 * n + 1)) / 24 - ties / 48
    if (variance <= 0) return { p: 1, sign }
    const z = Math.max(0, observed - 0.5) / Math.sqrt(variance)
    return { p: Math.min(1, 2 * (1 - normalCdf(z))), sign }
  }
  let extreme = 0
  for (let mask = 0; mask < 2 ** n; mask++) {
    let sum = 0
    for (let i = 0; i < n; i++) if (mask & (1 << i)) sum += ranks[i] as number
    if (Math.abs(sum - total / 2) >= observed - 1e-9) extreme++
  }
  return { p: extreme / 2 ** n, sign }
}

export function normalCdf(z: number): number {
  // Abramowitz and Stegun 7.1.26: plenty for a p-value that's only compared with 0.05.
  const t = 1 / (1 + (0.3275911 * Math.abs(z)) / Math.SQRT2)
  const poly =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))))
  const erf = 1 - poly * Math.exp(-(z * z) / 2)
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2
}

/** Default window `k` shown in CLI and Markdown `pass^k` / `pass@k` columns. */
export const DEFAULT_PASS_K = 3

/** Default estimator used for `pass^k` and `pass@k` summary reporting. */
export const DEFAULT_PASS_ESTIMATOR = 'unbiased' as const

/** Standard window sizes reported in `metrics.passAtK` and `metrics.passHatK`. */
export const STANDARD_PASS_K = [1, 3, 5, 10] as const

/** Footnote / planner warning when the unbiased estimator has fewer valid trials than `k`. */
export function unbiasedPassKWarning(k: number): string {
  return `pass^${k} / pass@${k}: n/a. These metrics require either the simple estimator, or more trials. See https://docs.reeval.ai/architecture/statistics.`
}

/** Footnote when every trial in a cell crashed (`valid === 0` and `crashed > 0`). */
export function allTrialsCrashedNote(count: number): string {
  return `All ${count} trials crashed. See logs.`
}

/** Footnote when some trials in a cell crashed (`crashed > 0` and `valid > 0`). */
export function partialCrashNote(crashed: number, count: number, valid: number): string {
  return `${crashed} of ${count} trials crashed. Metrics use ${valid} valid trials.`
}

/** Footnote when a multi-trial run ended with only 1 valid trial (`planned > 1` and `valid === 1`). */
export const SINGLE_VALID_TRIAL_NOTE = 'Only 1 valid trial. Rerun, or fix the crashing sandboxes.'

export type CellDiagnosticInput = {
  planned: number
  valid: number
  crashed: number
  canceled?: number
  skipped?: number
  sampleN: number
}

/**
 * Diagnostic footnotes below a summary table, following the pass@k / pass^k control flow:
 * - all trials crashed (`valid === 0 && crashed > 0` with no canceled/skipped): `All <count> trials crashed. See logs.`
 * - partial crashes (`crashed > 0` with other trials): `<crashed> of <count> trials crashed. Metrics use <valid> valid trials.`
 * - `planned > 1 && sampleN === 1` (either estimator): `Only 1 valid trial. Rerun, or fix the crashing sandboxes.`
 * - `planned > 1 && sampleN > 1 && estimator === 'unbiased' && sampleN < passK`: `unbiasedPassKWarning(passK)`
 * Deduplicated in order so multi-cell tables never repeat the same footnote.
 */
export function cellDiagnosticNotes(
  cells: readonly CellDiagnosticInput[],
  passK: number,
  estimator: 'unbiased' | 'simple',
): string[] {
  const showK = cells.some((c) => c.planned > 1)
  const notes: string[] = []
  const add = (line: string) => {
    if (!notes.includes(line)) notes.push(line)
  }
  for (const c of cells) {
    const other = (c.canceled ?? 0) + (c.skipped ?? 0)
    if (c.valid === 0) {
      if (c.crashed > 0) {
        add(
          other === 0
            ? allTrialsCrashedNote(c.crashed)
            : partialCrashNote(c.crashed, c.crashed + other, 0),
        )
      }
      continue
    }
    if (c.crashed > 0) {
      add(partialCrashNote(c.crashed, c.valid + c.crashed + other, c.valid))
    }
    if (!showK || c.planned <= 1 || c.sampleN <= 0) continue
    if (c.sampleN === 1) {
      if (c.crashed > 0) add(SINGLE_VALID_TRIAL_NOTE)
    } else if (estimator === 'unbiased' && c.sampleN < passK) {
      add(unbiasedPassKWarning(passK))
    }
  }
  return notes
}

/**
 * Unbiased estimator of pass@k: `1 - C(n - c, k) / C(n, k)` for `c` passing trials out of `n`.
 * Undefined when inputs are non-integer or `n <= 0`, `c < 0`, `c > n`, `k <= 0`, or `k > n`.
 */
export function unbiasedPassAtK(n: number, c: number, k: number): number | undefined {
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(c) ||
    !Number.isInteger(k) ||
    n <= 0 ||
    c < 0 ||
    c > n ||
    k <= 0 ||
    k > n
  )
    return undefined
  if (c === 0) return 0
  if (k === 1) return c / n
  if (n - c < k) return 1
  let prod = 1
  for (let i = 0; i < k; i++) prod *= (n - c - i) / (n - i)
  return 1 - prod
}

/**
 * Unbiased estimator of pass^k: `C(c, k) / C(n, k)` for `c` passing trials out of `n`.
 * Undefined when inputs are non-integer or `n <= 0`, `c < 0`, `c > n`, `k <= 0`, or `k > n`.
 */
export function unbiasedPassHatK(n: number, c: number, k: number): number | undefined {
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(c) ||
    !Number.isInteger(k) ||
    n <= 0 ||
    c < 0 ||
    c > n ||
    k <= 0 ||
    k > n
  )
    return undefined
  if (c < k) return 0
  if (c === n) return 1
  let prod = 1
  for (let i = 0; i < k; i++) prod *= (c - i) / (n - i)
  return prod
}

/**
 * Simple (plug-in) estimator of pass@k: `1 - (1 - c/n)^k` for `c` passing trials out of `n`.
 * Defined for integer `n >= 1`, `0 <= c <= n`, `k >= 1` (including `k > n`).
 */
export function simplePassAtK(n: number, c: number, k: number): number | undefined {
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(c) ||
    !Number.isInteger(k) ||
    n <= 0 ||
    c < 0 ||
    c > n ||
    k <= 0
  )
    return undefined
  if (c === 0) return 0
  if (c === n) return 1
  if (k === 1) return c / n
  return 1 - (1 - c / n) ** k
}

/**
 * Simple (plug-in) estimator of pass^k: `(c/n)^k` for `c` passing trials out of `n`.
 * Defined for integer `n >= 1`, `0 <= c <= n`, `k >= 1` (including `k > n`).
 */
export function simplePassHatK(n: number, c: number, k: number): number | undefined {
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(c) ||
    !Number.isInteger(k) ||
    n <= 0 ||
    c < 0 ||
    c > n ||
    k <= 0
  )
    return undefined
  if (c === 0) return 0
  if (c === n) return 1
  if (k === 1) return c / n
  return (c / n) ** k
}

export type PassKMapOptions = {
  passK?: number
  estimator?: 'unbiased' | 'simple'
}

function passKMap(
  n: number,
  c: number,
  fn: (n: number, c: number, k: number) => number | undefined,
  options?: PassKMapOptions,
): Record<string, number> {
  if (n <= 0) return {}
  const estimator = options?.estimator ?? DEFAULT_PASS_ESTIMATOR
  const extra =
    options?.passK !== undefined && Number.isInteger(options.passK) && options.passK >= 1
      ? [options.passK]
      : []
  const allKs = [...new Set([...STANDARD_PASS_K, ...extra, n])].sort((a, b) => a - b)
  const ks = estimator === 'simple' ? allKs : allKs.filter((k) => k <= n)
  const out: Record<string, number> = {}
  for (const k of ks) {
    const v = fn(n, c, k)
    if (v !== undefined) out[String(k)] = roundRate(v)
  }
  return out
}

/**
 * pass@k across the standard `k` grid (`1, 3, 5, 10`, plus configured `passK` and `n`).
 * Under `'unbiased'`, keeps `k <= n`; under `'simple'`, computes every `k` when `n >= 1`.
 * Empty when `n === 0`.
 */
export const passAtKMap = (
  n: number,
  c: number,
  options?: PassKMapOptions,
): Record<string, number> =>
  passKMap(n, c, options?.estimator === 'simple' ? simplePassAtK : unbiasedPassAtK, options)

/**
 * pass^k across the standard `k` grid (`1, 3, 5, 10`, plus configured `passK` and `n`).
 * Under `'unbiased'`, keeps `k <= n`; under `'simple'`, computes every `k` when `n >= 1`.
 * Empty when `n === 0`.
 */
export const passHatKMap = (
  n: number,
  c: number,
  options?: PassKMapOptions,
): Record<string, number> =>
  passKMap(n, c, options?.estimator === 'simple' ? simplePassHatK : unbiasedPassHatK, options)

export type WeightedPassMap = {
  map: Record<string, number> | undefined
  weight: number
}

const isWeightedPassMap = (
  e: WeightedPassMap | Record<string, number> | undefined,
): e is WeightedPassMap =>
  e !== undefined &&
  typeof e === 'object' &&
  'weight' in e &&
  typeof e.weight === 'number' &&
  'map' in e &&
  (e.map === undefined || typeof e.map === 'object')

/**
 * Trial-weighted mean per-k value across cases, keeping only `k` keys present in every case.
 * Weighting each case by its counted trials `n_i` keeps `pass^k <= passRate <= pass@k` and
 * `pass^1 == pass@1 == passRate` when `passRate` is pooled (`sum(c_i) / sum(n_i)`), while equal
 * `n_i` reduces to the unweighted case mean. Any case with `weight <= 0` or an empty map yields
 * `{}` so an empty (`n = 0`) case never fabricates suite-wide window metrics from surviving cases.
 */
export function meanPassMap(
  entries: ReadonlyArray<WeightedPassMap | Record<string, number> | undefined>,
): Record<string, number> {
  if (!entries.length) return {}
  const normalized: WeightedPassMap[] = entries.map((e) =>
    isWeightedPassMap(e) ? { map: e.map, weight: e.weight } : { map: e, weight: 1 },
  )
  if (normalized.some((e) => !e.map || e.weight <= 0 || Object.keys(e.map).length === 0)) {
    return {}
  }
  const keys = Object.keys(normalized[0]!.map!)
    .filter((k) => normalized.every((e) => e.map![k] !== undefined))
    .sort((a, b) => Number(a) - Number(b))
  const totalWeight = normalized.reduce((s, e) => s + e.weight, 0)
  if (totalWeight <= 0) return {}
  const out: Record<string, number> = {}
  for (const k of keys) {
    out[k] = roundRate(normalized.reduce((s, e) => s + e.map![k]! * e.weight, 0) / totalWeight)
  }
  return out
}
