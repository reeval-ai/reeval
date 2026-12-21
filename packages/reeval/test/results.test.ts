// What a result means: gate policies, lift with its interval, and what a
// fingerprint covers. Pure functions here; the CLI behavior is in options.test.ts and
// history-compare.test.ts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { EngineEval } from '../src/engine/node.ts'
import { defineEnvironment } from '../src/environment.ts'
import { TimeoutError } from '../src/errors.ts'
import {
  bodyHash,
  canonicalJson,
  caseHash,
  caseJson,
  optionsHash,
  sourcesPart,
} from '../src/eval-source.ts'
import { allPass, anyPass, minLift, passRate, resolveEvalGates } from '../src/gate.ts'
import { fingerprintOf, judgmentKey, rerollRecord } from '../src/history/assemble.ts'
import { foldCases } from '../src/history/cases.ts'
import { priceRecord } from '../src/history/cost.ts'
import { familiesOf } from '../src/history/families.ts'
import { mergeOutcome } from '../src/history/outcome.ts'
import { runnerInfo } from '../src/history/provenance.ts'
import type { EvalEntry, FamilyLift, FingerprintParts, RunRecord } from '../src/history/types.ts'
import { sha256 } from '../src/ids.ts'
import { patchForJudge } from '../src/judge/patch.ts'
import {
  allTrialsCrashedNote,
  cellDiagnosticNotes,
  containsZero,
  familySmallSample,
  liftInterval,
  mcnemar,
  meanInterval,
  meanPassMap,
  PAIRED_MIN,
  pairedLiftInterval,
  partialCrashNote,
  passAtKMap,
  passHatKMap,
  runsToSettle,
  SINGLE_VALID_TRIAL_NOTE,
  signedRank,
  simplePassAtK,
  simplePassHatK,
  smallSample,
  t975,
  unbiasedPassAtK,
  unbiasedPassHatK,
  unbiasedPassKWarning,
  wilson,
} from '../src/stats.ts'
import { reclassifyTimeout, recordFailure } from '../src/trial/record.ts'
import type { Trial } from '../src/trial/state.ts'
import type { BlindPair, EvalRecord, FakeExplainModel, FakeVote, Outcome } from '../src/types.ts'
import { colors } from '../src/ui/colors.ts'
import { evalBlock } from '../src/ui/layout.ts'
import { EFFORT_MIN_TRIALS, effortVerdict } from '../src/view/effort.ts'
import {
  cellMetrics,
  cellOutcome,
  evalCellMetrics,
  evaluateGates,
  scoresOf,
} from '../src/view/gate.ts'
import { gateColumnHeader, scorePercent } from '../src/view/report/format.ts'
import type { CaseResult, CellResult, EvalResult } from '../src/view/suite.ts'

const near = (actual: number, expected: number, what: string) =>
  assert.ok(Math.abs(actual - expected) < 5e-4, `${what}: ${actual} is not ${expected}`)

/** One family case: variant passes, variant counted, baseline passes, baseline counted. */
type FamilyCase = [number, number, number, number]

/** The pooled lift of variant cell `v` over baseline `c` across `cases`. */
function familyLift(cases: FamilyCase[]): FamilyLift {
  const trials = (cell: string, pass: number, counted: number) =>
    Array.from({ length: counted }, (_, i) => ({
      cell,
      outcome: i < pass ? 'pass' : 'fail',
      activity: { tools: 1, fileEdits: 0 },
      timings: { agentMs: 1000 },
      finalState: { changedFiles: [], files: {} },
    }))
  const evals = cases.map(
    ([vPass, vCounted, cPass, cCounted], i) =>
      ({
        file: 'family.eval.ts',
        family: { id: 'family', name: 'family', case: i, cases: cases.length },
        gates: [],
        cells: [
          {
            key: 'v',
            role: 'variant',
            agent: { id: 'cursor', kind: 'cursor', model: 'm' },
            sandbox: 'docker',
          },
          {
            key: 'c',
            role: 'baseline',
            agent: { id: 'cursor', kind: 'cursor', model: 'm' },
            sandbox: 'docker',
          },
        ],
        trials: [...trials('v', vPass, vCounted), ...trials('c', cPass, cCounted)],
      }) as unknown as EvalEntry,
  )
  const [family] = familiesOf(evals, () => undefined)
  const lift = family?.lifts[0]
  assert.ok(lift, 'the family has a lift')
  return lift
}

describe('Wilson interval for one pass rate', () => {
  // Reference values: Wilson score interval, 95%, as in Newcombe (1998) table I.
  const cases: Array<[number, number, number, number]> = [
    [0, 10, 0, 0.2775],
    [10, 10, 0.7225, 1],
    [5, 10, 0.2366, 0.7634],
    [8, 10, 0.4902, 0.9433],
    [1, 29, 0.0061, 0.1713],
  ]
  for (const [pass, n, low, high] of cases) {
    test(`${pass}/${n} is [${low}, ${high}]`, () => {
      const i = wilson(pass, n)
      near(i.low, low, 'low')
      near(i.high, high, 'high')
    })
  }

  test('no trials says nothing: [0, 1]', () => {
    assert.deepEqual(wilson(0, 0), { low: 0, high: 1 })
  })
})

describe("Newcombe's interval for lift, from two Wilson intervals", () => {
  test("Newcombe's worked example: 56/70 vs 48/80 is 0.2 in [0.0524, 0.3339]", () => {
    const d = liftInterval({ pass: 56, n: 70 }, { pass: 48, n: 80 })
    near(d.points, 0.2, 'points')
    near(d.low, 0.0524, 'low')
    near(d.high, 0.3339, 'high')
  })

  test('n/n against 0/n, both ways: the interval mirrors, and stays inside [-1, 1]', () => {
    const up = liftInterval({ pass: 5, n: 5 }, { pass: 0, n: 5 })
    const down = liftInterval({ pass: 0, n: 5 }, { pass: 5, n: 5 })
    assert.equal(up.points, 1)
    assert.equal(up.high, 1)
    near(up.low, 1 - Math.SQRT2 * (1 - wilson(5, 5).low), 'low')
    assert.equal(down.points, -1)
    near(down.low, -up.high, 'mirrored low')
    near(down.high, -up.low, 'mirrored high')
  })

  test('equal rates are centered on 0, and a single run each is too few to tell', () => {
    const same = liftInterval({ pass: 3, n: 5 }, { pass: 3, n: 5 })
    assert.equal(same.points, 0)
    near(same.low, -same.high, 'symmetric')
    const one = liftInterval({ pass: 1, n: 1 }, { pass: 0, n: 1 })
    assert.ok(one.low < 0 && one.high > 0, `1/1 vs 0/1 spans 0: [${one.low}, ${one.high}]`)
  })

  test('twin: a single Wilson interval on the difference would be wrong', () => {
    // Treating 56/70 − 48/80 as one proportion gives a different (and meaningless) interval.
    const wrong = wilson(Math.round(0.2 * 70), 70)
    assert.ok(Math.abs(wrong.low - 0.0524) > 0.01, 'the check tells the two methods apart')
  })
})

describe("paired lift over a pooled family's cases", () => {
  // Reference values: Newcombe (1998), "… based on paired data", table III, method 10.
  const cases: Array<[number, number, number, number, number, number]> = [
    [36, 12, 2, 0, 0.0569, 0.3404],
    [20, 12, 2, 16, 0.0562, 0.3292],
    [18, 12, 2, 18, 0.0562, 0.329],
    [30, 0, 0, 24, -0.0358, 0.0358],
  ]
  for (const [both, variantOnly, baselineOnly, neither, low, high] of cases) {
    test(`Newcombe method 10: ${both}, ${variantOnly}, ${baselineOnly}, ${neither} is [${low}, ${high}]`, () => {
      const i = pairedLiftInterval({ both, variantOnly, baselineOnly, neither })
      near(
        i.points,
        (variantOnly - baselineOnly) / (both + variantOnly + baselineOnly + neither),
        'points',
      )
      near(i.low, low, 'low')
      near(i.high, high, 'high')
    })
  }

  test('the paired interval is narrower than the independent one on the same rates', () => {
    const paired = pairedLiftInterval({ both: 20, variantOnly: 12, baselineOnly: 2, neither: 16 })
    const independent = liftInterval({ pass: 32, n: 50 }, { pass: 22, n: 50 })
    assert.ok(paired.high - paired.low < independent.high - independent.low)
  })

  test("McNemar's exact p is the sign test on the discordant pairs", () => {
    near(mcnemar(12, 2), 0.0129, 'StatsDirect: 12 vs 2')
    const six = mcnemar(6, 0)
    assert.ok(Math.abs(six - 2 * 0.5 ** PAIRED_MIN) < 1e-12, 'six discordant pairs reach p < 0.05')
    assert.ok(mcnemar(5, 0) > 0.05)
    assert.ok(Math.abs(mcnemar(5, 0) - 0.0625) < 1e-12)
    assert.ok(Math.abs(mcnemar(10, 2) - 0.0386) < 1e-4)
    assert.equal(mcnemar(0, 0), 1)
  })

  test("McNemar's p stays finite from 1,024 discordant pairs", () => {
    const even = mcnemar(512, 512)
    assert.ok(Math.abs(even - 1) < 1e-6, `512 vs 512: ${even}`)
    const close = mcnemar(1500, 1400)
    assert.ok(Math.abs(close - 0.066) < 1e-3, `SciPy: 1500 vs 1400 is 0.066, not ${close}`)
    assert.ok(Number.isFinite(mcnemar(600, 500)))
    const lopsided = mcnemar(1100, 5)
    assert.ok(lopsided > 0 && lopsided < 1e-300, `1100 vs 5: ${lopsided}`)
  })

  test('an interval that touches 0 contains it', () => {
    assert.equal(containsZero(-0.5, 0.5), true)
    assert.equal(containsZero(-0.883, 0), true)
    assert.equal(containsZero(0, 0.2), true)
    assert.equal(containsZero(0, 0), true)
    assert.equal(containsZero(0.001, 0.2), false)
    assert.equal(containsZero(-0.2, -0.001), false)
  })

  test('a family interval rounded to end at 0 is within noise', () => {
    // Eight cases at one trial a side: the variant wins one, the baseline six, one both fail.
    const family = familyLift([
      [1, 1, 0, 1],
      ...Array.from({ length: 6 }, (): FamilyCase => [0, 1, 1, 1]),
      [0, 1, 0, 1],
    ])
    assert.ok(family.interval.hi === 0, `rounds to end at 0: ${family.interval.hi}`)
    assert.equal(family.verdict, 'noise')
    assert.equal(family.withinNoise, true)
  })

  test('equal family differences tie in the signed-rank p, whichever counts made them', () => {
    // −1/3 and +1/3 share the smallest rank; as 0/3 − 1/3 and 3/3 − 2/3 they'd differ by an ulp.
    const thirds = familyLift([
      [0, 3, 0, 3],
      [0, 3, 0, 3],
      [0, 3, 0, 3],
      [0, 3, 1, 3],
      [2, 3, 0, 3],
      [3, 3, 2, 3],
    ])
    assert.equal(thirds.p, 0.75)
    const mixed = familyLift([
      [1, 2, 1, 3],
      [2, 3, 1, 2],
      [0, 2, 1, 3],
      [3, 3, 2, 3],
      [1, 3, 1, 3],
      [2, 2, 1, 2],
    ])
    assert.equal(mixed.p, 0.375, 'unequal counted: the sixths tie, and so do the thirds')
    const same = familyLift(Array.from({ length: 6 }, (): FamilyCase => [1, 3, 1, 3]))
    assert.equal(same.p, null, 'every difference zero')
  })

  test('the t interval over per-case differences', () => {
    const i = meanInterval([1, 0, 1, 1, 0.5])
    near(i.mean, 0.7, 'mean')
    near(i.low, 0.7 - 2.776 * 0.2, 'low')
    near(i.high, 0.7 + 2.776 * 0.2, 'high')
    assert.equal(meanInterval([1]).low, Number.NEGATIVE_INFINITY, 'one case bounds nothing')
    assert.equal(t975(30), 2.042)
    near(t975(1000), 1.962, 'Cornish–Fisher above the table')
  })

  test('the signed-rank p: exact, with mid-ranks, and normal above 20', () => {
    assert.deepEqual(signedRank([1, 2, 3, 4, 5, 6]), { p: 2 / 64, sign: 1 })
    assert.deepEqual(signedRank([-1, -2, -3, -4, -5, -6]), { p: 2 / 64, sign: -1 }, 'two-sided')
    assert.equal(signedRank([0, 0]), null, 'every difference zero')
    assert.deepEqual(signedRank([1, -1]), { p: 1, sign: 0 })
    const many = signedRank(Array.from({ length: 25 }, (_, i) => i + 1))
    assert.ok(many && many.p < 0.001 && many.sign === 1, `25 positive differences: ${many?.p}`)
  })

  test("a family's effort direction is the signed-rank test's, even when most cases tie", () => {
    // Thirteen cases: seven use the same tool calls on both sides, six use one fewer on the
    // variant. The median difference is 0; the six non-zero differences all say fewer.
    const evals = Array.from({ length: 13 }, (_, i) => {
      const trial = (cell: string, tools: number) => ({
        cell,
        outcome: 'pass',
        activity: { tools, fileEdits: 0 },
        timings: { agentMs: 1000 },
        finalState: { changedFiles: [], files: {} },
      })
      return {
        file: 'family.eval.ts',
        family: { id: 'family', name: 'family', case: i, cases: 13 },
        gates: [],
        cells: [
          {
            key: 'v',
            role: 'variant',
            agent: { id: 'cursor', kind: 'cursor', model: 'm' },
            sandbox: 'docker',
          },
          {
            key: 'c',
            role: 'baseline',
            agent: { id: 'cursor', kind: 'cursor', model: 'm' },
            sandbox: 'docker',
          },
        ],
        trials: [trial('v', i < 6 ? 2 : 3), trial('c', 3)],
      } as unknown as EvalEntry
    })
    const tools = familiesOf(evals, () => undefined)[0]?.lifts[0]?.effort.tools
    assert.equal(tools?.p, 0.031)
    assert.equal(tools?.verdict, 'fewer')
  })
})

describe('a small sample, and the runs that settle one', () => {
  const side = (pass: number, n: number) => ({ pass, n })
  test('below 4 counted a side, or an interval past 20 points that still holds 0', () => {
    assert.equal(smallSample(side(3, 3), side(0, 3)), true, 'fewer than 4 a side')
    assert.equal(
      smallSample(side(4, 4), side(0, 4)),
      false,
      'exactly 4, and the interval excludes 0',
    )
    assert.equal(smallSample(side(0, 4), side(0, 4)), true, 'a tie at 4 reaches 49 points')
    assert.equal(smallSample(side(8, 16), side(8, 16)), true)
    assert.equal(smallSample(side(16, 16), side(16, 16)), false)
    assert.equal(smallSample(side(25, 50), side(25, 50)), false)
    assert.equal(smallSample(side(12, 12), side(11, 12)), true, 'a near tie still reaches past 20')
  })
  test("a family's is its cases: fewer than PAIRED_MIN, or a wide interval", () => {
    assert.equal(familySmallSample(PAIRED_MIN - 1, -0.05, 0.05), true)
    assert.equal(familySmallSample(40, -0.088, 0.088), false, 'agreeing cases settle it')
    assert.equal(familySmallSample(12, -0.25, 0.25), true)
    assert.equal(familySmallSample(12, 0.3, 0.9), false, 'a wide interval that excludes 0')
  })
  test('runsToSettle finds the first n a side where the same rates stop being small', () => {
    assert.equal(runsToSettle(0, 0, 4), 16)
    assert.equal(runsToSettle(1, 1, 4), 16)
    const half = runsToSettle(0.5, 0.5, 4)
    assert.ok(half > 40 && half < 50, `50% settles in the 40s, got ${half}`)
    assert.equal(runsToSettle(0, 0, 30), 30, 'never below from')
  })
})

describe('the effort verdict', () => {
  test('its direction is the rank test’s, even when the medians are equal', () => {
    const variant = [0, 0, 0, 0, 1, 1, 1, 1, 1, 1]
    const baseline = [1, 1, 1, 1, 1, 1, 100, 100, 100, 100]
    const fewer = effortVerdict(variant, baseline)
    assert.equal(fewer.verdict, 'fewer')
    assert.ok((fewer.p ?? 1) < 0.05, `p ${fewer.p}`)
    assert.equal(effortVerdict(baseline, variant).verdict, 'more')
    assert.equal(effortVerdict([1, 1, 1, 2, 2], [1, 1, 2, 2, 2]).verdict, 'noise')
  })

  test('whether it can be tested depends on the ties, not only the counts', () => {
    const win = effortVerdict([1, 2, 3], [4, 4, 4, 4])
    assert.equal(win.verdict, 'fewer', 'one extreme ordering, not two: 1/35')
    assert.ok(Math.abs((win.p ?? 1) - 1 / 35) < 1e-9)
    assert.equal(effortVerdict([2, 2, 2, 3], [2, 2, 3, 3]).verdict, 'insufficient', 'floor 10/70')
    assert.equal(effortVerdict([2, 2, 2, 2], [2, 2, 2, 2]).verdict, 'insufficient')
    const flat = effortVerdict(Array(20).fill(5), Array(20).fill(5))
    assert.equal(flat.verdict, 'insufficient', 'the normal approximation, all tied')
    assert.ok(!Number.isNaN(flat.p))
    const ties = effortVerdict([...Array(19).fill(5), 6], Array(20).fill(5))
    assert.equal(ties.verdict, 'insufficient', 'the normal approximation, nearly all tied')
    assert.equal(effortVerdict([1, 2, 3], [4, 5, 6]).verdict, 'insufficient', 'untied 3 vs 3')
    const four = effortVerdict([1, 2, 3, 4], [5, 6, 7, 8])
    assert.equal(four.verdict, 'fewer')
    assert.ok(Math.abs((four.p ?? 1) - 2 / 70) < 1e-9, 'untied 4 vs 4 is 2/70')
    assert.equal(EFFORT_MIN_TRIALS, 4)
  })
})

describe('mergeOutcome and abort classification', () => {
  const failed = (errorName?: string, message = 'Eval timed out after 1s'): EngineEval =>
    ({ state: 'failed', errors: [message], errorName }) as EngineEval

  test('without a record, TimeoutError is a timeout and a "timed out" message is not', () => {
    assert.equal(mergeOutcome(failed('TimeoutError'), null).error?.kind, 'timeout')
    assert.equal(
      mergeOutcome(failed(undefined, 'setup step 1/1 "sleep" timed out after 1s'), null).error
        ?.kind,
      'assertion',
    )
  })

  test('a skipped trial keeps a staged pass, so a resume does not turn it into skipped', () => {
    const record = {
      outcome: 'pass',
      error: null,
    } as EvalRecord
    assert.deepEqual(mergeOutcome({ state: 'skipped', errors: [] } as EngineEval, record), {
      outcome: 'pass',
      error: null,
    })
    assert.deepEqual(mergeOutcome({ state: 'skipped', errors: [] } as EngineEval, null), {
      outcome: 'skipped',
      error: null,
    })
  })

  test("the worker's record wins, including an infra error whose message says timed out", () => {
    const record = {
      outcome: 'infra_error',
      error: { kind: 'infra', message: 'setup step timed out after 1s' },
    } as EvalRecord
    assert.deepEqual(mergeOutcome(failed('TimeoutError'), record), {
      outcome: 'infra_error',
      error: record.error,
    })
  })

  test('a passed engine state keeps a reclassified infra_error from the worker record', () => {
    const record = {
      outcome: 'infra_error',
      error: {
        kind: 'infra',
        message: 'Turn 0 ended with an error: The API rejected GEMINI_API_KEY',
        turn: { index: 0, kind: 'config' },
      },
    } as EvalRecord
    assert.deepEqual(mergeOutcome({ state: 'passed', errors: [] } as EngineEval, record), {
      outcome: 'infra_error',
      error: record.error,
    })
    assert.deepEqual(mergeOutcome({ state: 'passed', errors: [] } as EngineEval, null), {
      outcome: 'pass',
      error: null,
    })
  })

  test('recordFailure classifies an abort by TimeoutError, not the message', () => {
    const trial = (signal: AbortSignal) =>
      ({
        record: { error: null, judgements: [], outcome: 'pass' },
        signal,
        judgeThrown: new Set(),
      }) as unknown as Trial

    const timeout = new AbortController()
    timeout.abort(new TimeoutError('Eval timed out after 1s'))
    const timedOut = trial(timeout.signal)
    recordFailure(timedOut, new Error('ignored'), false, [])
    assert.deepEqual(timedOut.record.error, { kind: 'timeout', message: 'The eval timed out' })

    const cancel = new AbortController()
    cancel.abort(Object.assign(new Error('The run was canceled'), { name: 'AbortError' }))
    const canceled = trial(cancel.signal)
    recordFailure(canceled, new Error('ignored'), false, [])
    assert.deepEqual(canceled.record.error, {
      kind: 'aborted',
      message: 'The run was canceled',
    })

    const setup = new AbortController()
    setup.abort(new Error('setup step 1/1 "sleep" timed out after 1s'))
    const other = trial(setup.signal)
    recordFailure(other, new Error('setup timed out'), false, [])
    assert.deepEqual(other.record.error, { kind: 'aborted', message: 'The run was canceled' })
  })

  test("a timeout while the provider failed every model call of the turn is the provider's", () => {
    const timeout = { kind: 'timeout', message: 'The eval timed out' }
    const trial = (statuses: (number | null)[], before = 1) =>
      ({
        record: { error: { ...timeout }, judgements: [], outcome: 'fail' },
        turnCalls: { turn: 1, before },
        sandbox: { modelCalls: () => statuses.map((status) => ({ status })) },
      }) as unknown as Trial
    const outage = trial([200, 429, 503, null, 429])
    reclassifyTimeout(outage)
    assert.equal(outage.record.outcome, 'infra_error')
    assert.deepEqual(outage.record.error, {
      kind: 'infra',
      message:
        'The eval timed out while the model provider failed every model call in turn 1 (HTTP 429 ×2, HTTP 503)',
      turn: { index: 1, kind: 'transport' },
      provider: { cause: 'rate_limit', status: 429 },
    })
    const fivexx = trial([200, 500])
    reclassifyTimeout(fivexx)
    assert.equal(fivexx.record.error?.kind, 'infra')
    assert.equal(fivexx.record.error?.provider, undefined, 'a 500 names no stop')
    for (const [statuses, why] of [
      [[200, 500, 200], 'a stream the timeout cut counts as answered'],
      [[200, null], 'no call answered: one long streamed call'],
      [[200, 500, 400], 'a bad request is not an outage'],
      [[200, 401, 401], 'nor is a refused key'],
      [[500], 'the failed call was an earlier turn'],
    ] as const) {
      const a = trial([...statuses])
      reclassifyTimeout(a)
      assert.deepEqual(a.record.error, timeout, why)
      assert.equal(a.record.outcome, 'fail', why)
    }
    const between = { ...trial([500, 500], 0), turnCalls: undefined } as unknown as Trial
    reclassifyTimeout(between)
    assert.deepEqual(between.record.error, timeout, 'no turn cut off')
    const failed = trial([200, 500])
    failed.record.error = { kind: 'assertion', message: 'expected' }
    reclassifyTimeout(failed)
    assert.equal(failed.record.error.kind, 'assertion', 'only a timeout')
  })
})

describe('gates', () => {
  const runs = (spec: string): Outcome[] =>
    [...spec].map((c) => ({ p: 'pass', f: 'fail', i: 'infra_error', s: 'skipped' })[c] as Outcome)
  const cases: Array<[string, Parameters<typeof cellOutcome>[1], Outcome]> = [
    ['ppppf', [allPass()], 'fail'],
    ['ppppp', [allPass()], 'pass'],
    ['ppppi', [allPass()], 'pass'],
    ['pppfi', [allPass()], 'fail'],
    ['iiiii', [allPass()], 'infra_error'],
    ['issss', [allPass()], 'infra_error'],
    ['ppppf', [passRate(0.8)], 'pass'],
    ['pppff', [passRate(0.8)], 'fail'],
    ['ppppf', [passRate(0.9)], 'fail'],
    ['ppppi', [passRate(1)], 'pass'],
    ['iiiii', [passRate(0.5)], 'infra_error'],
    ['sssss', [passRate(0.5)], 'skipped'],
    ['ppppf', [], 'fail'],
    ['ppppi', [], 'infra_error'],
    ['ffffp', [anyPass()], 'pass'],
    ['fffff', [anyPass()], 'fail'],
    ['ffffi', [anyPass()], 'fail'],
    ['iiiii', [anyPass()], 'infra_error'],
  ]
  for (const [spec, gates, outcome] of cases) {
    test(`${spec} under ${JSON.stringify(gates)} is ${outcome}`, () => {
      assert.equal(cellOutcome(runs(spec), gates), outcome)
    })
  }

  test('allPass() matches passRate(1): infra only when nothing counted', () => {
    assert.equal(cellOutcome(runs('ppppi'), [allPass()]), cellOutcome(runs('ppppi'), [passRate(1)]))
    assert.equal(cellOutcome(runs('iiiii'), [allPass()]), cellOutcome(runs('iiiii'), [passRate(1)]))
    assert.equal(cellOutcome(runs('ppppi'), [allPass()]), 'pass')
    assert.equal(cellOutcome(runs('iiiii'), [allPass()]), 'infra_error')
  })

  test("more runs don't make a steady 80% agent fail a rate gate", () => {
    for (const n of [5, 10, 20]) {
      const outcomes = runs('p'.repeat(n * 0.8) + 'f'.repeat(n * 0.2))
      assert.equal(cellOutcome(outcomes, [passRate(0.8)]), 'pass', `${n} runs`)
      assert.equal(cellOutcome(outcomes, [allPass()]), 'fail', `${n} runs under allPass()`)
    }
  })

  test('passRate(r) gates on pass / counted, never meanScore', () => {
    // 0/4 passing with partial scores of 0.79 (minScore: 0.8) has meanScore 0.79 >= 0.75,
    // but passRate is 0/4 = 0 < 0.75, so passRate(0.75) must fail.
    const zeroPassCell = {
      role: 'single' as const,
      pass: 0,
      fail: 4,
      passRate: 0,
      scores: { meanScore: 0.79 },
      outcome: 'fail' as const,
    }
    const evalZero = evaluateGates(
      [{ kind: 'pass-rate', rate: 0.75, source: 'eval' }],
      [zeroPassCell],
    )
    assert.equal(evalZero.outcome, 'fail')
    assert.equal(evalZero.results[0]?.outcome, 'fail')
    assert.equal(evalZero.results[0]?.actual, 0)

    // 4/5 passing (passRate 0.8) passes passRate(0.8) even if meanScore is lower (e.g. minScore: 0.5).
    const fourOfFive = {
      role: 'single' as const,
      pass: 4,
      fail: 1,
      passRate: 0.8,
      scores: { meanScore: 0.6 },
      outcome: 'pass' as const,
    }
    const evalPass = evaluateGates([{ kind: 'pass-rate', rate: 0.8, source: 'eval' }], [fourOfFive])
    assert.equal(evalPass.outcome, 'pass')
    assert.equal(evalPass.results[0]?.outcome, 'pass')
    assert.equal(evalPass.results[0]?.actual, 0.8)

    // Family pooled passRate also uses pass / counted, not meanScore.
    const caseEntry = (i: number) =>
      ({
        id: `a::case-${i}`,
        file: 'a.eval.ts',
        name: `case-${i}`,
        family: { id: 'a', name: 'a', case: i, cases: 2 },
        gated: true,
        gates: [{ kind: 'pass-rate', rate: 0.75, source: 'eval', outcome: 'fail' }],
        outcome: 'fail',
        cells: [
          {
            key: 'c',
            role: 'single',
            agent: { id: 'fake', harness: 'fake', model: 'm' },
            sandbox: 'fake',
            trials: 4,
            pass: 0,
            fail: 4,
            infraError: 0,
            skipped: 0,
            passRate: 0,
            scores: { meanScore: 0.79 },
            outcome: 'fail',
          },
        ],
        trials: Array.from({ length: 4 }, (_, n) => ({
          cell: 'c',
          n: n + 1,
          outcome: 'fail',
          score: 0.79,
          judgements: [],
          activity: { tools: 1, fileEdits: 0 },
          timings: { agentMs: 100 },
          finalState: { changedFiles: [], files: {} },
        })),
      }) as unknown as EvalEntry
    const [fam] = familiesOf([caseEntry(0), caseEntry(1)], () => undefined)
    assert.equal(fam?.outcome, 'fail')
    assert.equal(fam?.rates[0]?.rate, 0)
  })

  test('cellMetrics computes medians on skewed values, passing medians, pass@k, and costPerSuccess', () => {
    const mk = (
      outcome: Outcome,
      {
        llmCalls,
        tools,
        durationMs,
        costUsd,
      }: { llmCalls?: number; tools: number; durationMs: number; costUsd?: number },
    ) => ({
      outcome,
      durationMs,
      judgements: [],
      activity: { tools, fileEdits: 0, ...(llmCalls !== undefined ? { llmCalls } : {}) },
      ...(costUsd !== undefined ? { cost: { usd: costUsd, inputTokens: 0, outputTokens: 0 } } : {}),
    })

    // Skewed values: [1, 2, 100] -> median 2 (mean would be 34.33);
    // Passing trials: [1, 100] -> median 50.5;
    // Counted = 5 trials (2 pass, 3 fail) + 1 infra_error that incurred $2 cost.
    const trials = [
      mk('pass', { llmCalls: 1, tools: 2, durationMs: 100, costUsd: 1 }),
      mk('fail', { llmCalls: 2, tools: 4, durationMs: 200, costUsd: 1 }),
      mk('pass', { llmCalls: 100, tools: 100, durationMs: 10000, costUsd: 1 }),
      mk('fail', { llmCalls: 2, tools: 4, durationMs: 200, costUsd: 1 }),
      mk('fail', { llmCalls: 2, tools: 4, durationMs: 200, costUsd: 1 }),
      mk('infra_error', { llmCalls: 50, tools: 50, durationMs: 5000, costUsd: 2 }),
    ]

    const m = cellMetrics(trials as unknown as Parameters<typeof cellMetrics>[0])
    assert.equal(m.passRate, 2 / 5)
    // All counted llmCalls: [1, 2, 2, 2, 100] -> median 2
    assert.equal(m.steps, 2)
    // Passing llmCalls: [1, 100] -> median 50.5
    assert.equal(m.passingSteps, 50.5)
    // All counted tools: [2, 4, 4, 4, 100] -> median 4
    assert.equal(m.toolCalls, 4)
    // Passing tools: [2, 100] -> median 51
    assert.equal(m.passingToolCalls, 51)
    // All counted durationMs: [100, 200, 200, 200, 10000] -> median 200
    assert.equal(m.durationMs, 200)
    // Passing durationMs: [100, 10000] -> median 5050
    assert.equal(m.passingDurationMs, 5050)
    // Hypergeometric pass@k and pass^k for n=5, c=2:
    // pass@1 = 1 - C(3,1)/C(5,1) = 0.4; pass^1 = C(2,1)/C(5,1) = 0.4
    // pass@3 = 1 - C(3,3)/C(5,3) = 0.9; pass^3 = 0 (c < 3)
    // pass@5 = 1; pass^5 = 0
    near(m.passAtK[1] ?? -1, 0.4, 'pass@1')
    near(m.passAtK[3] ?? -1, 0.9, 'pass@3')
    near(m.passAtK[5] ?? -1, 1, 'pass@5')
    near(m.passHatK[1] ?? -1, 0.4, 'pass^1')
    assert.equal(m.passHatK[3], 0)
    assert.equal(m.passHatK[5], 0)
    // Total cost across all 6 trials (including $2 infra_error) = $7; 2 passes -> $3.50/success
    assert.equal(m.costPerSuccess, 3.5)

    // rerollRecord() preserves cell.cost for costPerSuccess even when trials don't carry per-trial cost.
    const rec = {
      schemaVersion: 5,
      evals: [
        {
          id: 'e',
          file: 'a.eval.ts',
          name: 'e',
          gated: true,
          gates: [{ kind: 'all-pass', source: 'eval', outcome: 'fail' }],
          outcome: 'fail',
          cells: [
            {
              key: 'c',
              role: 'single',
              agent: { id: 'fake', harness: 'fake', model: 'm' },
              sandbox: 'fake',
              trials: 3,
              pass: 1,
              fail: 1,
              infraError: 1,
              skipped: 0,
              passRate: 0.5,
              cost: { agent: { usd: 6 }, judge: { usd: 0 } },
              outcome: 'fail',
            },
          ],
          trials: [
            {
              cell: 'c',
              n: 1,
              outcome: 'pass',
              durationMs: 100,
              turns: [],
              judgements: [],
              activity: { llmCalls: 1, tools: 1, fileEdits: 0 },
              finalState: { changedFiles: [], files: {} },
            },
            {
              cell: 'c',
              n: 2,
              outcome: 'fail',
              durationMs: 200,
              turns: [],
              judgements: [],
              activity: { llmCalls: 2, tools: 2, fileEdits: 0 },
              finalState: { changedFiles: [], files: {} },
            },
            {
              cell: 'c',
              n: 3,
              outcome: 'infra_error',
              durationMs: 9000,
              turns: [],
              judgements: [],
              activity: { llmCalls: 99, tools: 99, fileEdits: 0 },
              finalState: { changedFiles: [], files: {} },
            },
          ],
        },
      ],
    } as unknown as Parameters<typeof rerollRecord>[0]
    rerollRecord(rec)
    assert.equal(rec.evals[0]?.cells[0]?.metrics?.costPerSuccess, 6)
    assert.equal(rec.evals[0]?.cells[0]?.metrics?.steps, 1.5)
    assert.equal(rec.evals[0]?.cells[0]?.metrics?.passingSteps, 1)
  })

  test('gate helpers construct the expected shapes and resolveEvalGates merges eval and suite gates', () => {
    assert.deepEqual(allPass(), { kind: 'all-pass' })
    assert.deepEqual(anyPass(), { kind: 'any-pass' })
    assert.deepEqual(passRate(0.7), { kind: 'pass-rate', rate: 0.7 })
    assert.deepEqual(minLift(0.1), { kind: 'min-lift', min: 0.1 })
    assert.deepEqual(resolveEvalGates(undefined, undefined), {
      gated: false,
      gates: [],
      droppedMinLift: false,
    })
    assert.deepEqual(resolveEvalGates(allPass(), undefined), {
      gated: true,
      gates: [{ kind: 'all-pass', source: 'eval' }],
      droppedMinLift: false,
    })
    assert.deepEqual(resolveEvalGates(allPass(), false), {
      gated: false,
      gates: [],
      droppedMinLift: false,
    })
    assert.deepEqual(
      resolveEvalGates([passRate(0.8), minLift(0.1)], undefined, { compareStripped: true }),
      {
        gated: true,
        gates: [{ kind: 'pass-rate', rate: 0.8, source: 'eval' }],
        droppedMinLift: true,
      },
    )
  })

  test('unbiasedPassHatK and passHatKMap match exact hypergeometric probabilities', () => {
    assert.equal(unbiasedPassHatK(0, 0, 1), undefined)
    assert.equal(unbiasedPassHatK(3, 2, 0), undefined)
    assert.equal(unbiasedPassHatK(3, 2, 4), undefined)
    assert.equal(unbiasedPassHatK(3, -1, 1), undefined)
    assert.equal(unbiasedPassHatK(3, 4, 1), undefined)
    assert.equal(unbiasedPassHatK(Number.NaN, 2, 1), undefined)
    assert.equal(unbiasedPassHatK(3.5, 2, 1), undefined)
    assert.equal(unbiasedPassAtK(3, -1, 1), undefined)
    assert.equal(unbiasedPassAtK(3, 4, 1), undefined)
    assert.equal(unbiasedPassAtK(Number.NaN, 2, 1), undefined)
    assert.equal(unbiasedPassAtK(3, 1.5, 1), undefined)
    assert.equal(unbiasedPassHatK(10, 2, 3), 0)
    assert.equal(unbiasedPassHatK(10, 10, 3), 1)
    near(unbiasedPassHatK(10, 4, 3) ?? -1, 4 / 120, '4/10 pass^3')
    near(unbiasedPassAtK(10, 4, 3) ?? -1, 1 - 20 / 120, '4/10 pass@3')
    near(unbiasedPassHatK(10, 9, 3) ?? -1, 84 / 120, '9/10 pass^3')
    near(unbiasedPassAtK(10, 9, 3) ?? -1, 1, '9/10 pass@3')
    near(unbiasedPassHatK(4, 3, 3) ?? -1, 0.25, '3/4 pass^3')
    assert.equal(unbiasedPassHatK(4, 2, 3), 0)

    // k === 1 short-circuits so pass^1 === pass@1 identically (no 1 - (n - 1)/n float drift)
    assert.equal(unbiasedPassAtK(80, 1, 1), unbiasedPassHatK(80, 1, 1))
    assert.equal(passAtKMap(80, 1)['1'], passHatKMap(80, 1)['1'])
    assert.equal(passAtKMap(80, 1)['1'], 0.013)

    // Interior probabilities near 0 and 1 format as <1% and >99% when unthresholded
    const highAt = passAtKMap(100, 95)
    assert.equal(highAt['3'], 0.999)
    assert.equal(scorePercent(highAt['3']!), '>99%')
    const lowHat = passHatKMap(100, 5)
    assert.equal(lowHat['3'], 0.001)
    assert.equal(scorePercent(lowHat['3']!), '<1%')
    assert.equal(passHatKMap(5, 2)['3'], 0)
    assert.equal(scorePercent(0), '0%')
    assert.equal(passAtKMap(5, 3)['3'], 1)
    assert.equal(scorePercent(1), '100%')

    assert.deepEqual(passHatKMap(0, 0), {})
    assert.deepEqual(passHatKMap(10, 4), { '1': 0.4, '3': 0.033, '5': 0, '10': 0 })
    assert.deepEqual(passAtKMap(10, 4), { '1': 0.4, '3': 0.833, '5': 0.976, '10': 1 })
    assert.deepEqual(passHatKMap(10, 9), { '1': 0.9, '3': 0.7, '5': 0.5, '10': 0 })
    assert.deepEqual(passAtKMap(10, 9), { '1': 0.9, '3': 1, '5': 1, '10': 1 })

    // meanPassMap keeps only k present in every counted case, avoiding survivorship bias
    assert.deepEqual(meanPassMap([passAtKMap(5, 0), passAtKMap(2, 2)]), { '1': 0.5 })
    assert.deepEqual(meanPassMap([passHatKMap(5, 0), passHatKMap(2, 2)]), { '1': 0.5 })
    const degradedAt = meanPassMap([...Array(9).fill(passAtKMap(2, 0)), passAtKMap(4, 4)])
    const degradedHat = meanPassMap([...Array(9).fill(passHatKMap(2, 0)), passHatKMap(4, 4)])
    assert.deepEqual(degradedAt, { '1': 0.1 })
    assert.deepEqual(degradedHat, { '1': 0.1 })
    // Any empty (0-counted-trial) case yields {} so surviving cases never fabricate suite pass^k/pass@k
    assert.deepEqual(meanPassMap([passHatKMap(5, 4), passHatKMap(4, 2), passHatKMap(0, 0)]), {})
    assert.deepEqual(
      meanPassMap([
        { map: passAtKMap(5, 4), weight: 5 },
        { map: passAtKMap(0, 0), weight: 0 },
      ]),
      {},
    )
    // Unequal-n trial weighting preserves pass^k <= passRate <= pass@k and pass^1 === pass@1
    const unequalCases: Array<[number, number, number, number]> = [
      [10, 0, 4, 4],
      [10, 10, 4, 0],
      [10, 2, 4, 3],
    ]
    for (const [n1, c1, n2, c2] of unequalCases) {
      const rate = (c1 + c2) / (n1 + n2)
      const at = meanPassMap([
        { map: passAtKMap(n1, c1), weight: n1 },
        { map: passAtKMap(n2, c2), weight: n2 },
      ])
      const hat = meanPassMap([
        { map: passHatKMap(n1, c1), weight: n1 },
        { map: passHatKMap(n2, c2), weight: n2 },
      ])
      assert.equal(hat['1'], at['1'])
      assert.ok((hat['3'] ?? 0) <= rate + 1e-3, `pass^3 ${hat['3']} <= passRate ${rate}`)
      assert.ok(rate - 1e-3 <= (at['3'] ?? 0), `passRate ${rate} <= pass@3 ${at['3']}`)
    }
  })

  test('foldCases, priceRecord, and evalCellMetrics keep pass^3 <= passRate <= pass@3 across unequal-n cases and empty cases', () => {
    const makeMember = (
      caseIndex: number,
      caseKey: string,
      passed: number,
      failed: number,
      infra = 0,
    ): EvalEntry => {
      const trials = [
        ...Array.from({ length: passed }, (_, i) => ({
          id: `${caseKey}-p-${i}`,
          seq: i + 1,
          cell: 'a',
          n: i + 1,
          case: caseKey,
          outcome: 'pass' as const,
          durationMs: 100,
          activity: { tools: 1, fileEdits: 0, llmCalls: 1 },
          turns: [],
          assertions: [],
          grades: [],
          judgements: [],
          observations: [],
        })),
        ...Array.from({ length: failed }, (_, i) => ({
          id: `${caseKey}-f-${i}`,
          seq: passed + i + 1,
          cell: 'a',
          n: passed + i + 1,
          case: caseKey,
          outcome: 'fail' as const,
          durationMs: 100,
          activity: { tools: 1, fileEdits: 0, llmCalls: 1 },
          turns: [],
          assertions: [],
          grades: [],
          judgements: [],
          observations: [],
        })),
        ...Array.from({ length: infra }, (_, i) => ({
          id: `${caseKey}-i-${i}`,
          seq: passed + failed + i + 1,
          cell: 'a',
          n: passed + failed + i + 1,
          case: caseKey,
          outcome: 'infra_error' as const,
          durationMs: 100,
          activity: { tools: 0, fileEdits: 0, llmCalls: 0 },
          turns: [],
          assertions: [],
          grades: [],
          judgements: [],
          observations: [],
        })),
      ]
      const counted = passed + failed
      return {
        key: `e.eval.ts::${caseKey}`,
        id: `suite::${caseKey}`,
        name: `suite [${caseKey}]`,
        file: 'e.eval.ts',
        group: [],
        order: caseIndex,
        family: { id: 'suite', name: 'suite', case: caseIndex, cases: 2 },
        gated: false,
        gates: [],
        outcome: counted > 0 && failed === 0 ? 'pass' : 'fail',
        compare: false,
        graders: [],
        cells: [
          {
            key: 'a',
            harness: 'fake',
            agent: 'fake',
            environment: '-',
            sandbox: 'local',
            role: 'single',
            trials: trials.length,
            pass: passed,
            fail: failed,
            infraError: infra,
            skipped: 0,
            passRate: counted ? passed / counted : null,
            outcome: counted > 0 && failed === 0 ? 'pass' : 'fail',
            fingerprintParts: {},
            metrics: cellMetrics(trials),
          },
        ],
        trials,
      } as unknown as EvalEntry
    }

    const foldPair = (a: EvalEntry, b: EvalEntry): EvalEntry =>
      foldCases({
        evals: [a, b],
        summary: { evals: 2 },
      } as unknown as RunRecord).evals[0]!

    // Unequal-n cases: case 1 = 0/10, case 2 = 4/4 -> pooled passRate = 4/14 (~0.286).
    // Trial-weighted pass^3 = pass@3 = 4/14 (~0.286) instead of unweighted 0.5 > passRate.
    const merged = foldPair(makeMember(0, 'c1', 0, 10), makeMember(1, 'c2', 4, 0))
    const m = merged.cells[0]!.metrics!
    assert.ok(m.passRate !== null)
    assert.ok((m.passHatK['3'] ?? 0) <= m.passRate + 1e-3)
    assert.ok(m.passRate - 1e-3 <= (m.passAtK['3'] ?? 0))
    assert.equal(m.passHatK['1'], m.passAtK['1'])

    // Same invariant through priceRecord and evalCellMetrics (fallback recomputation path).
    const priced = priceRecord(
      { evals: [structuredClone(merged)] } as unknown as RunRecord,
      { pricing: {} } as never,
    )
    const pm = priced.evals[0]!.cells[0]!.metrics!
    assert.deepEqual(pm.passAtK, m.passAtK)
    assert.deepEqual(pm.passHatK, m.passHatK)

    const recomputed = evalCellMetrics(merged, { key: 'a', metrics: undefined }, merged.trials)
    assert.deepEqual(recomputed.passAtK, m.passAtK)
    assert.deepEqual(recomputed.passHatK, m.passHatK)

    // All-infra empty case (0 counted) yields empty passAtK / passHatK on the merged cell.
    const withEmpty = foldPair(makeMember(0, 'c1', 4, 1), makeMember(1, 'c2', 0, 0, 5))
    assert.deepEqual(withEmpty.cells[0]!.metrics!.passAtK, {})
    assert.deepEqual(withEmpty.cells[0]!.metrics!.passHatK, {})
    const withEmptyPriced = priceRecord(
      { evals: [structuredClone(withEmpty)] } as unknown as RunRecord,
      { pricing: {} } as never,
    )
    assert.deepEqual(withEmptyPriced.evals[0]!.cells[0]!.metrics!.passAtK, {})
    assert.deepEqual(withEmptyPriced.evals[0]!.cells[0]!.metrics!.passHatK, {})
    const withEmptyRecomputed = evalCellMetrics(
      withEmpty,
      { key: 'a', metrics: undefined },
      withEmpty.trials,
    )
    assert.deepEqual(withEmptyRecomputed.passAtK, {})
    assert.deepEqual(withEmptyRecomputed.passHatK, {})
  })

  test('pooledBody dashes pass^3 | pass@3 for a degraded multi-case cell whose minCaseCounted <= 3', () => {
    const mkCell = (
      key: string,
      env: string,
      passed: number,
      failed: number,
      infraError = 0,
    ): CellResult => ({
      key,
      path: key,
      harness: 'fake',
      agent: 'fake',
      environment: env,
      sandbox: 'local',
      baseline: env === 'base',
      vs: env === 'base' ? null : 'base',
      gated: env !== 'base',
      trials: passed + failed + infraError,
      planned: passed + failed + infraError,
      sampleN: passed + failed,
      passed,
      failed,
      infraError,
      skipped: 0,
      outcome: failed === 0 && infraError === 0 ? 'pass' : 'fail',
      effect: null,
      interval: null,
      minLift: null,
      measures: null,
      checks: [],
      errors: [],
      tokens: null,
      trialRows: [],
      metrics: {
        passRate: passed + failed ? passed / (passed + failed) : null,
        meanScore: passed + failed ? passed / (passed + failed) : null,
        passAtK: passAtKMap(passed + failed, passed),
        passHatK: passHatKMap(passed + failed, passed),
        steps: null,
        passingSteps: null,
        toolCalls: null,
        passingToolCalls: null,
        durationMs: null,
        passingDurationMs: null,
        costUsd: null,
        costPerSuccess: null,
      },
    })
    const mkCase = (key: string, cells: CellResult[]): CaseResult => ({
      key,
      path: key,
      label: key,
      order: 0,
      outcome: 'pass',
      cells,
    })
    const evalResult = {
      id: 'suite',
      path: 'suite',
      group: [],
      name: 'suite',
      template: 'suite',
      order: 0,
      across: 'change',
      family: true,
      gated: false,
      gates: [],
      minScore: 1,
      passK: 3,
      estimator: 'unbiased',
      meanScore: null,
      outcome: 'pass',
      cells: null,
      cases: [
        mkCase('a', [mkCell('base', 'base', 4, 1), mkCell('var', 'var', 4, 1)]),
        mkCase('b', [mkCell('base', 'base', 4, 1), mkCell('var', 'var', 2, 0, 3)]),
      ],
      pooled: [
        {
          key: 'var',
          path: 'var',
          harness: 'fake',
          environment: 'var',
          sandbox: 'local',
          pairs: 2,
          effect: 'insufficient',
          interval: { low: -0.2, high: 0.2 },
          minLift: null,
          measures: null,
        },
      ],
      rates: null,
      scored: [],
      questions: [],
      observations: [],
      todo: false,
      notRun: false,
    } as unknown as EvalResult
    const block = evalBlock(colors(false), evalResult).join('\n')
    assert.match(
      block,
      /variant +pass rate +avg score +pass\^3 +pass@3 +steps \(med\) +time \(med\) +tokens \(med\) +cost \/ pass +vs baseline/,
    )
    assert.match(block, /base +80% \(8\/10\) +80% +40% +100%/)
    assert.match(block, /var +86% \(6\/7\) · 3 infra errors +86% +n\/a +n\/a/)
    assert.match(block, /These metrics require either the simple estimator/)
  })

  test('scores: mean score over the counted trials', () => {
    const at = (outcome: Outcome, score?: number) => ({
      outcome,
      ...(score !== undefined ? { score } : {}),
    })
    assert.deepEqual(
      scoresOf([at('pass', 0.9), at('fail', 0.3), at('infra_error'), at('skipped')]),
      { meanScore: 0.6 },
    )
    assert.deepEqual(scoresOf([at('pass'), at('pass')]), { meanScore: 1 })
    assert.deepEqual(scoresOf([at('infra_error')]), { meanScore: null })
  })

  test('evaluateGates checks cell and lift gates', () => {
    const passing = evaluateGates(
      [{ kind: 'pass-rate', rate: 0.75, source: 'eval' }],
      [{ role: 'single', pass: 3, fail: 1, passRate: 0.75, outcome: 'pass' }],
    )
    assert.equal(passing.outcome, 'pass')
    assert.equal(passing.results[0]?.outcome, 'pass')
    const failing = evaluateGates(
      [{ kind: 'pass-rate', rate: 0.8, source: 'eval' }],
      [{ role: 'single', pass: 3, fail: 1, passRate: 0.75, outcome: 'fail' }],
    )
    assert.equal(failing.outcome, 'fail')
    assert.equal(failing.results[0]?.outcome, 'fail')
  })

  test('the gate option accepts allPass(), anyPass(), passRate(r), minLift(m), false, or an array', () => {
    assert.deepEqual(resolveEvalGates(allPass(), undefined).gates, [
      { kind: 'all-pass', source: 'eval' },
    ])
    assert.deepEqual(resolveEvalGates(anyPass(), undefined).gates, [
      { kind: 'any-pass', source: 'eval' },
    ])
    assert.deepEqual(resolveEvalGates(passRate(0.8), undefined).gates, [
      { kind: 'pass-rate', rate: 0.8, source: 'eval' },
    ])
    assert.deepEqual(resolveEvalGates([passRate(0.8), minLift(0.1)], undefined).gates, [
      { kind: 'pass-rate', rate: 0.8, source: 'eval' },
      { kind: 'min-lift', min: 0.1, source: 'eval' },
    ])
    assert.deepEqual(resolveEvalGates(passRate(0.8), minLift(0.1)).gates, [
      { kind: 'pass-rate', rate: 0.8, source: 'eval' },
      { kind: 'min-lift', min: 0.1, source: 'suite' },
    ])
  })
})

describe('fingerprints and keys', () => {
  test('a cell fingerprint is the hash of its parts, so each part can be compared', () => {
    const parts: FingerprintParts = {
      sources: 'a',
      harness: 'b',
      environment: null,
      image: null,
      agentCli: null,
      judge: 'c',
      context: 'd',
    }
    const hash = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
    assert.equal(fingerprintOf(parts), hash)
    assert.notEqual(fingerprintOf({ ...parts, judge: 'other' }), hash, 'twin: a part changes it')
  })

  test('judgment keys follow position and question', () => {
    assert.equal(judgmentKey(0, 'q'), judgmentKey(0, 'q'))
    assert.notEqual(judgmentKey(0, 'q'), judgmentKey(1, 'q'))
    assert.notEqual(judgmentKey(0, 'q'), judgmentKey(0, 'q?'))
    assert.match(judgmentKey(2, 'q'), /^2:[0-9a-f]{12}$/)
  })
})

describe("an eval's source", () => {
  const body = 'a'.repeat(64)

  test('canonical JSON sorts keys, drops undefined, and reads a function as its source', () => {
    assert.equal(canonicalJson({ b: 1, a: [undefined, 2], c: undefined }), '{"a":[null,2],"b":1}')
    assert.equal(canonicalJson({ f: () => 1 }), '{"f":"() => 1"}')
    const env = defineEnvironment('skilled', { files: { 'a.txt': 'a' } })
    assert.equal(canonicalJson({ env }), '{"env":{"environment":"skilled"}}')
  })

  test('the options hash leaves out tags, runs, timeout, revision and gate, and reads harnesses and sandboxes by id', () => {
    const base = optionsHash([{ pin: ['agents'] }])
    const unhashed = { tags: ['slow'], trials: 5, timeout: '2m', revision: 3, gate: allPass() }
    assert.equal(optionsHash([{ pin: ['agents'], ...unhashed }]), base)
    assert.equal(optionsHash([{}, { pin: ['agents'] }]), base, 'an option-less group adds nothing')
    assert.equal(optionsHash([{ trials: 2 }, { pin: ['agents'] }]), base, "a group's runs too")
    assert.notEqual(optionsHash([{ pin: ['trials'] }]), base, 'twin: another option changes it')
    assert.notEqual(
      optionsHash([{ pin: ['agents'] }, { pin: ['agents'] }]),
      base,
      'a group level is its own',
    )
    const at = (dir: string) => ({
      sandbox: { kind: 'docker' as const, dockerfile: join(dir, 'docker', 'Dockerfile') },
    })
    assert.equal(optionsHash([at('/one')]), optionsHash([at('/two')]), 'no host paths')
  })

  test('the sources part covers the source and revision, and 2 is not "2"', () => {
    const source = { body, options: 'b'.repeat(64) }
    const file = [{ path: 'evals/a.eval.ts', sha256: 'd'.repeat(64) }]
    const none = sourcesPart(source, undefined, file)
    assert.notEqual(sourcesPart(source, 2, file), none)
    assert.notEqual(sourcesPart(source, 2, file), sourcesPart(source, '2', file))
    assert.notEqual(sourcesPart({ ...source, case: 'c'.repeat(64) }, undefined, file), none)
    assert.equal(sourcesPart({ options: source.options, body }, undefined, []), none)
    const other = [{ path: 'evals/b.eval.ts', sha256: 'e'.repeat(64) }]
    assert.notEqual(
      sourcesPart(undefined, undefined, file),
      sourcesPart(undefined, undefined, other),
      'without a source, the eval file stands in',
    )
  })

  test('a body hashes its own source text; a bound function is refused', () => {
    const a = async () => {}
    const b = async () => {
      await Promise.resolve()
    }
    assert.notEqual(bodyHash(a, 'evals/a.eval.ts'), bodyHash(b, 'evals/b.eval.ts'))
    assert.throws(
      () => bodyHash(a.bind(null), 'evals/bound.eval.ts'),
      /evals\/bound\.eval\.ts's body is a bound or built-in function/,
    )
  })

  test("a case hashes as JSON data, and data JSON can't see is refused", () => {
    const at = 'evals/e.eval.ts case "a"'
    const hash = (item: unknown) => caseHash(caseJson(item, at), {})
    assert.equal(hash({ n: 1, s: 'x' }), hash({ s: 'x', n: 1 }))
    assert.notEqual(hash({ n: 1 }), hash({ n: 2 }), 'twin: another value')
    const env = defineEnvironment('skilled', {})
    assert.equal(hash({ env, at: new Date(0) }), hash({ env, at: new Date(0) }))
    for (const [value, what] of [
      [/hello/, 'a RegExp'],
      [new Map([['a', 1]]), 'a Map'],
      [new Set([1]), 'a Set'],
      [Number.NaN, 'NaN'],
      [Number.POSITIVE_INFINITY, 'Infinity'],
    ] as const) {
      assert.throws(
        () => caseJson({ want: value }, at),
        new RegExp(`^UsageError: evals/e\\.eval\\.ts case "a": .* \\(it holds ${what}\\)`),
      )
    }
  })

  test('a case hashes with its secrets masked, and as its text when it holds none', () => {
    const env = { DB_PASSWORD: 'hunter2hunter2' }
    const text = caseJson({ password: 'hunter2hunter2', n: 1 }, 'evals/e.eval.ts case "a"')
    assert.notEqual(caseHash(text, env), sha256(text), 'the raw case would confirm a guess')
    assert.equal(caseHash(text, env), sha256('{"n":1,"password":"[REDACTED]"}'))
    assert.equal(
      caseHash(text, env),
      caseHash(caseJson({ password: 'rotated-secret-value', n: 1 }, 'e'), {
        DB_PASSWORD: 'rotated-secret-value',
      }),
      'a rotated secret keeps the hash',
    )
    const token = `ghp_${'Q'.repeat(36)}`
    assert.equal(caseHash(JSON.stringify({ k: token }), {}), sha256('{"k":"[REDACTED]"}'))
    const plain = caseJson({ s: 'café', n: [1, 2] }, 'e')
    assert.equal(caseHash(plain, env), sha256(plain), 'a case without secrets keeps its hash')
    const declared = caseJson({ conn: 'pgpass1' }, 'e')
    assert.equal(caseHash(declared, {}, ['pgpass1']), sha256('{"conn":"[REDACTED]"}'))
    assert.equal(caseHash(declared, {}), sha256(declared), 'twin: only its secret() masks it')
  })
})

describe('CI pull request provenance', () => {
  test('GitHub pull_request runs record the number and base branch', () => {
    const r = runnerInfo({
      CI: 'true',
      GITHUB_ACTIONS: 'true',
      GITHUB_REF: 'refs/pull/42/merge',
      GITHUB_BASE_REF: 'main',
    })
    assert.equal(r.kind, 'ci')
    assert.deepEqual(r.kind === 'ci' ? r.pr : null, { number: 42, baseRef: 'main' })
  })

  test('push runs and GitLab merge requests', () => {
    const push = runnerInfo({ CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main' })
    assert.equal(push.kind === 'ci' ? push.pr : 'x', null)
    const gl = runnerInfo({
      CI: 'true',
      GITLAB_CI: 'true',
      CI_MERGE_REQUEST_IID: '7',
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'develop',
    })
    assert.deepEqual(gl.kind === 'ci' ? gl.pr : null, { number: 7, baseRef: 'develop' })
  })
})

describe('pass@k / pass^k estimators, formatting, and gate headers', () => {
  test('unbiased and simple worked examples match 2/5 and 4/5 at k=3', () => {
    // 2/5 at k=3
    assert.equal(unbiasedPassHatK(5, 2, 3), 0)
    assert.equal(Math.round(unbiasedPassAtK(5, 2, 3) * 100), 90)
    assert.equal(Math.round(simplePassHatK(5, 2, 3) * 100), 6)
    assert.equal(Math.round(simplePassAtK(5, 2, 3) * 100), 78)

    // 4/5 at k=3: unbiased pass^3 = 40%, pass@3 = 100%; simple pass^3 = 51%, pass@3 = 99.2% -> >99%
    assert.equal(Math.round(unbiasedPassHatK(5, 4, 3) * 100), 40)
    assert.equal(unbiasedPassAtK(5, 4, 3), 1)
    assert.equal(Math.round(simplePassHatK(5, 4, 3) * 100), 51)
    const simpleAt = simplePassAtK(5, 4, 3)
    assert.ok(Math.abs(simpleAt - 0.992) < 1e-12)
    assert.equal(scorePercent(simpleAt), '>99%')
  })

  test('passAtKMap and passHatKMap support arbitrary passK and estimator modes', () => {
    // Unbiased retains n === k and omits k > n
    const unbiased = passAtKMap(3, 2, { passK: 3, estimator: 'unbiased' })
    assert.equal(unbiased['3'], 1)
    assert.equal(unbiased['5'], undefined)

    // Unbiased with n < passK omits passK
    const under = passAtKMap(2, 1, { passK: 3, estimator: 'unbiased' })
    assert.equal(under['3'], undefined)
    assert.equal(under['2'], 1)

    // Simple computes arbitrary k > n (e.g. passK: 7 with n = 5), rounded to 3 places without hitting 1
    const simpleAt = passAtKMap(5, 4, { passK: 7, estimator: 'simple' })
    const simpleHat = passHatKMap(5, 4, { passK: 7, estimator: 'simple' })
    assert.equal(simpleAt['7'], 0.999)
    assert.ok(Math.abs((simpleHat['7'] ?? 0) - simplePassHatK(5, 4, 7)!) < 1e-3)

    // Zero valid trials yields empty maps for both estimators
    assert.deepEqual(passAtKMap(0, 0, { passK: 3, estimator: 'simple' }), {})
    assert.deepEqual(passHatKMap(0, 0, { passK: 3, estimator: 'unbiased' }), {})
  })

  test('scorePercent formats extremes cleanly with and without a threshold', () => {
    assert.equal(scorePercent(0), '0%')
    assert.equal(scorePercent(0.004), '<1%')
    assert.equal(scorePercent(0.01), '1%')
    assert.equal(scorePercent(0.992), '>99%')
    assert.equal(scorePercent(1), '100%')
    assert.equal(scorePercent(0.796, 0.8), '79%')
    assert.equal(scorePercent(0.8, 0.8), '80%')
  })

  test('gateColumnHeader renders title and lower styles', () => {
    assert.equal(gateColumnHeader([]), null)
    assert.equal(gateColumnHeader([allPass()]), 'Gate (allPass)')
    assert.equal(gateColumnHeader([anyPass()], 'lower'), 'gate (anyPass)')
    assert.equal(gateColumnHeader([passRate(0.8)]), 'Gate (>= 80%)')
    assert.equal(gateColumnHeader([minLift(0.15)], 'lower'), 'gate (minLift +15 pts)')
    assert.equal(gateColumnHeader([passRate(0.8), minLift(0.1)]), 'Gate')
  })

  test('unbiasedPassKWarning and cellDiagnosticNotes follow the spec control flow', () => {
    assert.equal(
      unbiasedPassKWarning(3),
      'pass^3 / pass@3: n/a. These metrics require either the simple estimator, or more trials. See https://docs.reeval.ai/architecture/statistics.',
    )

    // All trials crashed -> stops for that cell, no n<k note
    assert.deepEqual(
      cellDiagnosticNotes([{ planned: 5, valid: 0, crashed: 5, sampleN: 0 }], 3, 'unbiased'),
      [allTrialsCrashedNote(5)],
    )

    // Partial crash leaving valid === 1 -> partial crash note + single valid trial note, no n<k note
    assert.deepEqual(
      cellDiagnosticNotes([{ planned: 5, valid: 1, crashed: 4, sampleN: 1 }], 3, 'unbiased'),
      [partialCrashNote(4, 5, 1), SINGLE_VALID_TRIAL_NOTE],
    )
    assert.deepEqual(
      cellDiagnosticNotes([{ planned: 5, valid: 1, crashed: 4, sampleN: 1 }], 3, 'simple'),
      [partialCrashNote(4, 5, 1), SINGLE_VALID_TRIAL_NOTE],
    )

    // Partial crash leaving 1 < valid < k under unbiased -> partial crash + n<k note
    assert.deepEqual(
      cellDiagnosticNotes([{ planned: 5, valid: 2, crashed: 3, sampleN: 2 }], 3, 'unbiased'),
      [partialCrashNote(3, 5, 2), unbiasedPassKWarning(3)],
    )

    // Partial crash leaving valid >= 2 under simple -> partial crash note only
    assert.deepEqual(
      cellDiagnosticNotes([{ planned: 5, valid: 2, crashed: 3, sampleN: 2 }], 3, 'simple'),
      [partialCrashNote(3, 5, 2)],
    )

    // Deliberate 1-trial run -> no pass^k / pass@k notes
    assert.deepEqual(
      cellDiagnosticNotes([{ planned: 1, valid: 1, crashed: 0, sampleN: 1 }], 3, 'unbiased'),
      [],
    )
  })

  test('evaluateGates marks gates failed when all target trials crashed', () => {
    const crashedCell = {
      role: 'single' as const,
      pass: 0,
      fail: 0,
      passRate: null,
      outcome: 'infra_error' as const,
    }
    const evaluated = evaluateGates([{ kind: 'all-pass', source: 'eval' }], [crashedCell])
    assert.equal(evaluated.gated, true)
    assert.equal(evaluated.outcome, 'infra_error')
    assert.equal(evaluated.results[0]?.outcome, 'fail')
  })
})
