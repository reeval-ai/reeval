// The result layouts `reeval run`, summary.md and `reeval show` print, and `reeval compare`'s: each
// layout rendered from corpus runs and held to its golden, test/fixtures/output/<name>.txt
// (REEVAL_UPDATE_SNAPSHOTS=1 rewrites them; review the diff), and the rules every layout keeps.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  COMPARE_GOLDENS,
  type CompareGolden,
  GOLDENS,
  goldenCompare,
  goldenRender,
  goldenSuite,
  OUTPUT_DIR,
} from '../scripts/output/goldens.ts'
import { corpusEntries } from '../scripts/schema/corpus.ts'
import { renderSummary } from '../src/history/summary.ts'
import type { RunRecord } from '../src/history/types.ts'
import { FORBIDDEN_OUTPUT, runReportMarkdown } from '../src/renderer/markdown.ts'
import { fenced } from '../src/text.ts'
import { colors, stripAnsi } from '../src/ui/colors.ts'
import { type CompareInput, compareTally, renderCompare } from '../src/ui/compare-layout.ts'
import { layout, render, tallyLine } from '../src/ui/layout.ts'
import { formatCompactTokens } from '../src/usage.ts'
import { cellMetrics } from '../src/view/gate.ts'
import { readableRecord } from '../src/view/record.ts'
import { buildRunReport } from '../src/view/report/build.ts'
import { type SuiteTally, suiteResult, whatHappenedOf } from '../src/view/suite.ts'

const UPDATE = !!process.env.REEVAL_UPDATE_SNAPSHOTS
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))

const rendered = (name: string) => {
  const g = GOLDENS.find((x) => x.name === name)
  assert.ok(g, name)
  return goldenRender(g)
}

const comparedText = (g: CompareGolden, input = goldenCompare(g)) =>
  renderCompare(input, { color: false, verbose: !!g.verbose })

const compareGolden = (name: string) => {
  const g = COMPARE_GOLDENS.find((x) => x.name === name)
  assert.ok(g, name)
  return g
}

describe('output goldens', () => {
  for (const g of [...GOLDENS, ...COMPARE_GOLDENS]) {
    test(g.name, () => {
      const lines = COMPARE_GOLDENS.includes(g as CompareGolden)
        ? comparedText(g as CompareGolden)
        : rendered(g.name)
      const text = `${lines.join('\n')}\n`
      const file = join(OUTPUT_DIR, `${g.name}.txt`)
      if (UPDATE) {
        mkdirSync(OUTPUT_DIR, { recursive: true })
        writeFileSync(file, text)
      }
      assert.ok(existsSync(file), `no golden ${file}; run with REEVAL_UPDATE_SNAPSHOTS=1`)
      assert.equal(text, readFileSync(file, 'utf8'))
    })
  }
})

describe('every layout', () => {
  test('layout() picks the shape from what the eval varies, and a family keeps it', () => {
    for (const [across, kind] of [
      ['none', 'results'],
      ['change', 'measure'],
      ['harness', 'agents'],
      ['both', 'both'],
    ] as const) {
      assert.deepEqual(layout(across, false, false), { kind, family: false })
      assert.deepEqual(layout(across, true, false), { kind, family: true })
    }
  })

  test('ends with the tally, and each eval heads its block with its gate status', () => {
    for (const g of GOLDENS) {
      const lines = rendered(g.name)
      assert.match(
        lines.at(-1) ?? '',
        /^(\d+ (run errors?|evals?|passed|failed gates?( \([^)]+\))?|report-only|infra errors?|canceled|skipped)( · )?)+$/,
        g.name,
      )
      if (!g.verbose) assert.doesNotMatch(lines.join('\n'), /interval|difference/, g.name)
      const heads = lines.filter((l) => /^[✓✗·–○] /.test(l))
      assert.ok(heads.length, g.name)
      for (const head of heads) {
        assert.match(
          head,
          / {2}(gate: .+|report-only|skipped|todo|not run|infra error|canceled)/,
          head,
        )
      }
    }
  })

  test('✓ and ✗ only for a gated eval; · for one that only reports', () => {
    const text = rendered('suite').join('\n')
    assert.match(text, /^✓ writes-greet-js +gate: allPass\(\) passed$/m)
    assert.match(text, /^✓ choose +gate: passRate\(0\.6\) passed$/m)
    assert.match(text, /^✗ explains-why-greet-js-fails +gate: passRate\(0\.8\) failed$/m)
    assert.match(text, /^· greets-once +report-only$/m)
    assert.match(text, /^· adds-a-button-that-builds +report-only$/m)
    assert.doesNotMatch(text, /^[✓✗] .*report-only$/m, 'canary: never ✓ or ✗')
  })

  test('statistics only with -v', () => {
    for (const name of ['measure-a-change', 'family-with-change']) {
      assert.doesNotMatch(rendered(name).join('\n'), /interval|difference/, name)
      assert.match(rendered(`${name}-verbose`).join('\n'), /95% interval/, name)
    }
  })

  test("a check that didn't run reads not run, never 0 of N", () => {
    const g = GOLDENS.find((x) => x.name === 'measure-a-change')
    assert.ok(g)
    const suite = goldenSuite(g)
    const e = suite.files.flatMap((f) => f.evals).find((x) => x.id === 'greets-in-the-house-style')
    assert.ok(e?.cells?.length)
    for (const cell of e.cells) {
      cell.checks.push({
        path: 'exclaims',
        label: 'exclaims',
        order: 0,
        effect: null,
        judge: null,
        outcome:
          cell.environment === 'with-skill'
            ? {
                status: 'ran',
                passed: 4,
                failed: 0,
                errored: 0,
                notRun: 0,
                assertion: null,
                at: null,
              }
            : { status: 'not run' },
      })
    }
    const text = render(suite, null, { color: false, verbose: false }).join('\n')
    assert.match(text, /^ {2}exclaims +not run {2}4 of 4 +not run$/m)
    assert.doesNotMatch(text, /^ {2}exclaims +0 of/m, 'canary: not 0 of N')
  })

  test('passing and failing evals render per-cell metrics and misses list the trial breakdown', () => {
    const text = rendered('results').join('\n')
    assert.match(
      text,
      /^✓ writes-greet-js +gate: allPass\(\) passed\n {2}agent +pass rate +avg score +steps \(med\) +time \(med\) +tokens \(med\) +cost \/ pass +gate \(allPass\)\n {2}fake +100% \(1\/1\) +100% +– +88ms +– +– +PASS$/m,
    )
    assert.match(
      text,
      /^✗ greets-in-french +gate: allPass\(\) failed\n {2}agent +pass rate +avg score +steps \(med\) +time \(med\) +tokens \(med\) +cost \/ pass +gate \(allPass\)\n {2}fake +0% \(0\/1\) +0% +– +133ms +– +– +FAIL\n {2}trial +score +result +what happened +steps +tools +time +tokens +cost\n {2}#1 +0% +Fail +greet\.js has no French greeting +– +1 +133ms +– +–\n {4}file: greet\.js\n {4}exitCode: 1\n {4}after turn 1$/m,
    )
    assert.match(text, /^ {2}#2 +50% +Fail: judge:How clearly does the… +partly /m)
    assert.match(
      rendered('results-verbose').join('\n'),
      /^✓ writes-greet-js +gate: allPass\(\) passed\n {2}agent /m,
    )
  })

  test("an EvalError's frames print only with -v; a plain error's always", () => {
    const text = rendered('results').join('\n')
    assert.match(text, /^ {4}at task \(evals\/reads-the-fixture-repo\.eval\.ts:\d+:\d+\)$/m)
    assert.doesNotMatch(text, /^ {4}at task \(evals\/greets-in-french/m)
  })

  test('the upstream providers a gateway named print under the eval; none when it named none', () => {
    const g = GOLDENS.find((x) => x.name === 'results')
    assert.ok(g)
    const suite = goldenSuite(g)
    const bare = render(suite, null, { color: false, verbose: false }).join('\n')
    assert.doesNotMatch(bare, /served by/, 'canary: no upstream, no line')
    const e = suite.files[0]?.evals.find((x) => x.cells?.length)
    const cell = e?.cells?.[0]
    assert.ok(e && cell)
    cell.upstreams = [
      { provider: 'Anthropic', calls: 12 },
      { provider: 'Amazon Bedrock', calls: 3 },
    ]
    cell.judgeUpstreams = [{ provider: 'Typesafe', calls: 2 }]
    const text = render(suite, null, { color: false, verbose: false }).join('\n')
    assert.match(
      text,
      new RegExp(
        `${e.name} .*\\n(.*\\n)*? {2}served by Anthropic 12 · Amazon Bedrock 3; judge served by Typesafe 2$`,
        'm',
      ),
    )
  })

  test('a pairwise question with all ties prints its summary row under its heading', () => {
    const g = GOLDENS.find((x) => x.name === 'measure-a-change')
    assert.ok(g)
    const suite = goldenSuite(g)
    const e = suite.files[0]?.evals[0]
    assert.ok(e)
    e.questions = [
      {
        mode: 'pairwise',
        question: 'Which reads better?',
        model: 'fake',
        costUsd: 0,
        durationMs: 10,
        tokens: { input: 0, output: 0 },
        toolCalls: 0,
        pairs: [
          {
            agentId: 'fake',
            baseline: 'plain',
            variant: 'skilled',
            baselineTrialId: 'b1',
            variantTrialId: 'v1',
            verdict: 'tie',
            reasoning: 'equivalent',
            orders: {
              ab: { pick: 'tie', reasoning: 'equivalent' },
              ba: { pick: 'tie', reasoning: 'equivalent' },
            },
          },
        ],
        summary: [
          {
            agentId: 'fake',
            baseline: 'plain',
            variant: 'skilled',
            wins: 0,
            losses: 0,
            ties: 1,
            inconsistent: 0,
            total: 1,
          },
        ],
      },
    ]
    const text = render(suite, null, { color: false, verbose: false }).join('\n')
    assert.match(
      text,
      /^ {4}Which reads better\? \(pairwise · 1 decided\)\n {6}fake · plain → skilled {2}0 wins · 0 losses · 1 tie$/m,
    )
  })

  test("a trial that didn't count reads its status in place of Pass/Fail", () => {
    const g = GOLDENS.find((x) => x.name === 'results')
    assert.ok(g)
    const suite = goldenSuite(g)
    const e = suite.files.flatMap((f) => f.evals).find((x) => x.name === 'writes-greet-js')
    const [a] = e?.scored ?? []
    assert.ok(e && a)
    e.outcome = 'canceled'
    e.scored = [
      {
        ...a,
        outcome: 'fail',
        score: null,
        error: { kind: 'aborted', message: 'The run was canceled' },
        whatHappened: 'The run was canceled',
      },
    ]
    const text = render(suite, null, { color: false, verbose: false }).join('\n')
    assert.match(text, /^○ writes-greet-js +canceled$/m)
    e.outcome = 'fail'
    e.scored = [
      a,
      {
        ...a,
        n: 2,
        outcome: 'fail',
        score: null,
        error: { kind: 'aborted', message: 'The run was canceled' },
        whatHappened: 'The run was canceled',
      },
    ]
    const missed = render(suite, null, { color: false, verbose: false }).join('\n')
    assert.match(missed, /^ {2}#2 +– +Canceled +The run was canceled /m)
    assert.doesNotMatch(missed, /^ {2}#2 +– +Fail /m, 'canary: a cancel is not a fail')
  })

  test('0-pass cells show all-trial medians and render – for cost / pass', () => {
    const g = GOLDENS.find((x) => x.name === 'results')
    assert.ok(g)
    const suite = goldenSuite(g)
    const e = suite.files.flatMap((f) => f.evals).find((x) => x.name === 'greets-in-french')
    const [cell] = e?.cells ?? []
    assert.ok(e && cell)
    cell.metrics = {
      ...cell.metrics,
      passRate: 0,
      meanScore: 0,
      steps: 4,
      passingSteps: null,
      toolCalls: 7,
      passingToolCalls: null,
      durationMs: 2500,
      passingDurationMs: null,
      costUsd: 0.04,
      costPerSuccess: 0.12,
    }
    const plain = render(suite, null, { color: false, verbose: false }).join('\n')
    assert.match(plain, /^ {2}fake +0% \(0\/1\) +0% +4 +3s +– +– +FAIL$/m)

    // Passing cell prints all-trial medians and formatted cost / pass.
    cell.passed = 1
    cell.failed = 0
    cell.outcome = 'pass'
    cell.tokens = 49_120
    cell.metrics = {
      ...cell.metrics,
      passRate: 1,
      meanScore: 1,
      steps: 3,
      passingSteps: 3,
      toolCalls: 5,
      passingToolCalls: 5,
      durationMs: 1200,
      passingDurationMs: 1200,
      costPerSuccess: 0.04,
    }
    const passingPlain = render(suite, null, { color: false, verbose: false }).join('\n')
    assert.match(passingPlain, /^ {2}fake +100% \(1\/1\) +100% +3 +1s +49k +\$0\.04 +PASS$/m)
  })

  test('formatCompactTokens formats token counts compactly across scales and rounding boundaries', () => {
    const cases: Array<[number, string]> = [
      [Number.NaN, '0'],
      [Number.POSITIVE_INFINITY, '0'],
      [Number.NEGATIVE_INFINITY, '0'],
      [-1, '0'],
      [0, '0'],
      [0.4, '0'],
      [42, '42'],
      [850, '850'],
      [999, '999'],
      [999.5, '1k'],
      [1_000, '1k'],
      [1_049, '1k'],
      [1_050, '1.1k'],
      [1_200, '1.2k'],
      [9_949, '9.9k'],
      [9_950, '10k'],
      [20_400, '20k'],
      [49_120, '49k'],
      [999_499, '999k'],
      [999_500, '1M'],
      [1_240_000, '1.2M'],
      [9_949_999, '9.9M'],
      [9_950_000, '10M'],
      [12_300_000, '12M'],
      [999_500_000, '1B'],
      [1_200_000_000, '1.2B'],
    ]
    for (const [input, expected] of cases) {
      assert.equal(formatCompactTokens(input), expected, `${input} → ${expected}`)
    }
  })

  test('tokens (med) and per-trial tokens render compact medians, 0, and – across single, multi-trial, and family tables', () => {
    const file = corpusEntries()
      .find((e) => e.name === 'with-layouts')
      ?.runs.at(-1)?.file
    assert.ok(file)
    const record = readableRecord(JSON.parse(readFileSync(file, 'utf8')) as RunRecord)

    // Single-trial cell with reported zero vs non-zero usage.
    const single = record.evals.find((e) => e.name === 'writes-greet-js')
    const zeroEval = record.evals.find((e) => e.name === 'greets-in-french')
    const multi = record.evals.find((e) => e.name === 'greets-in-the-house-style')
    const family = record.evals.find((e) => e.name === 'adds-a-button-that-builds')
    assert.ok(single && zeroEval && multi && family && family.trials.length >= 3)

    const tok = (input: number, output = 0, cacheRead = 0, cacheWrite = 0) => ({
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning: null,
    })

    single.trials[0]!.usage = tok(18_200, 1_420, 29_500, 0)
    zeroEval.trials[0]!.usage = tok(0)

    // Multi-trial cell: median across counted non-aborted trials ([10k, 20k, 1.2M] -> 20k); aborted trial excluded.
    const withDoc = multi.trials.filter((t) => t.cell.includes('with-doc'))
    assert.equal(withDoc.length, 4)
    withDoc[0]!.usage = tok(10_000)
    withDoc[1]!.usage = tok(20_000)
    withDoc[2]!.usage = tok(1_200_000)
    withDoc[3]!.usage = tok(50_000_000)
    withDoc[3]!.error = { kind: 'aborted', message: 'The run was canceled' }

    // Family cases: pooled median across 3 cases ([1_200, 49_000, 1_500_000] -> 49k).
    family.trials[0]!.usage = tok(1_200)
    family.trials[1]!.usage = tok(49_000)
    family.trials[2]!.usage = tok(1_500_000)

    const plain = render(suiteResult(record), null, { color: false, verbose: false }).join('\n')
    assert.match(plain, /^ {2}fake +100% \(1\/1\) +100% +– +88ms +49k +– +PASS$/m)
    assert.match(plain, /^ {2}fake +0% \(0\/1\) +0% +– +133ms +0 +– +FAIL$/m)
    assert.match(plain, /^ {2}#1 +0% +Fail +greet\.js has no French greeting +– +1 +133ms +0 +–$/m)
    assert.match(
      plain,
      /^ {2}with-doc +0% \(0\/3\) · 1 canceled +0% +0% +0% +– +\d+ms +20k +– +FAIL +same$/m,
    )
    assert.match(
      plain,
      /^ {2}#1 +0% +Fail: succeeded:house greeting +succeeded:house greeting scored 0% +– +1 +\d+ms +10k +–$/m,
    )
    assert.match(
      plain,
      /^ {2}#3 +0% +Fail: succeeded:house greeting +succeeded:house greeting scored 0% +– +1 +\d+ms +1\.2M +–$/m,
    )
    assert.match(plain, /^ {2}fake +67% \(2\/3\) +67% +– +150ms +49k +–$/m)
  })

  test('cellMetrics excludes aborted (canceled) trials from pass rate, pass^k, pass@k, and effort', () => {
    const mk = (
      outcome: 'pass' | 'fail',
      error?: { kind: 'aborted' | 'assertion'; message: string },
    ) => ({
      id: 't',
      cell: 'fake/-/fake',
      n: 1,
      outcome,
      durationMs: 500,
      assertions: [],
      judgements: [],
      activity: { tools: 3, llmCalls: 2, webSearches: null, webFetches: null },
      finalState: { artifacts: [], patch: null, diff: null },
      ...(error ? { error } : {}),
    })
    const onlyAborted = cellMetrics([
      mk('fail', { kind: 'aborted', message: 'The run was canceled' }),
    ] as never)
    assert.deepEqual(
      {
        passRate: onlyAborted.passRate,
        passHatK: onlyAborted.passHatK,
        passAtK: onlyAborted.passAtK,
        steps: onlyAborted.steps,
        toolCalls: onlyAborted.toolCalls,
        durationMs: onlyAborted.durationMs,
      },
      {
        passRate: null,
        passHatK: {},
        passAtK: {},
        steps: null,
        toolCalls: null,
        durationMs: null,
      },
    )
    const passAndAborted = cellMetrics([
      mk('pass'),
      mk('fail', { kind: 'aborted', message: 'The run was canceled' }),
    ] as never)
    assert.equal(passAndAborted.passRate, 1)
    assert.deepEqual(passAndAborted.passHatK, { '1': 1 })
    assert.deepEqual(passAndAborted.passAtK, { '1': 1 })
  })

  test('cellMetricsTable and cellsMarkdown render pass^3 | pass@3 for n >= 3 (including partial-crash n = 3), omit for planned === 1, and keep k=3 under anyPass()', () => {
    const mkTrials = (cell: string, pass: number, fail: number, infra = 0) => [
      ...Array.from({ length: pass }, (_, i) => ({
        id: `${cell}#p${i + 1}`,
        key: `${cell}#p${i + 1}`,
        cell,
        n: i + 1,
        outcome: 'pass' as const,
        durationMs: 100,
        timings: { setupMs: 0, agentMs: 100, checksMs: 0, judgeMs: 0 },
        turns: [],
        assertions: [],
        judgements: [],
        activity: { tools: 1, llmCalls: 1, fileEdits: 0 },
        finalState: { changedFiles: [], files: {}, artifacts: [] },
      })),
      ...Array.from({ length: fail }, (_, i) => ({
        id: `${cell}#f${i + 1}`,
        key: `${cell}#f${i + 1}`,
        cell,
        n: pass + i + 1,
        outcome: 'fail' as const,
        durationMs: 100,
        timings: { setupMs: 0, agentMs: 100, checksMs: 0, judgeMs: 0 },
        turns: [],
        assertions: [],
        judgements: [],
        activity: { tools: 1, llmCalls: 1, fileEdits: 0 },
        finalState: { changedFiles: [], files: {}, artifacts: [] },
      })),
      ...Array.from({ length: infra }, (_, i) => ({
        id: `${cell}#e${i + 1}`,
        key: `${cell}#e${i + 1}`,
        cell,
        n: pass + fail + i + 1,
        outcome: 'infra_error' as const,
        durationMs: 100,
        timings: { setupMs: 0, agentMs: 100, checksMs: 0, judgeMs: 0 },
        turns: [],
        assertions: [],
        judgements: [],
        activity: { tools: 0, llmCalls: 0, fileEdits: 0 },
        finalState: { changedFiles: [], files: {}, artifacts: [] },
      })),
    ]
    const mkCell = (
      key: string,
      env: string,
      role: 'baseline' | 'variant',
      trials: ReturnType<typeof mkTrials>,
    ) => {
      const pass = trials.filter((t) => t.outcome === 'pass').length
      const fail = trials.filter((t) => t.outcome === 'fail').length
      const infraError = trials.filter((t) => t.outcome === 'infra_error').length
      return {
        key,
        harness: 'fake',
        sandbox: 'fake',
        environment: env,
        variant: env,
        role,
        agent: { id: 'fake', harness: 'fake', model: null },
        fingerprint: key,
        fingerprintParts: {},
        environmentDigest: null,
        effort: null,
        overrides: [],
        trials: trials.length,
        pass,
        fail,
        infraError,
        skipped: 0,
        passRate: pass + fail ? pass / (pass + fail) : null,
        metrics: cellMetrics(trials as never),
        outcome: 'fail' as const,
      }
    }
    const seed = readableRecord(
      JSON.parse(
        readFileSync(corpusEntries().find((e) => e.name === 'baseline')!.runs[0]!.file, 'utf8'),
      ),
    ) as RunRecord
    const baseRecord = (
      evalCells: ReturnType<typeof mkCell>[],
      evalTrials: ReturnType<typeof mkTrials>,
      gates: Array<{
        kind: 'any-pass' | 'all-pass'
        source: 'eval'
        outcome: 'pass' | 'fail'
        actual: number
      }>,
    ) => ({
      ...seed,
      environments: [],
      evals: [
        {
          id: 'pass-k-test',
          key: 'pass-k-test',
          slug: 'pass-k-test',
          file: 'evals/pass-k.eval.ts',
          group: [],
          name: 'pass-k-test',
          fingerprint: 'fp',
          sources: [],
          tags: [],
          compare: { baseline: 'flaky', variants: ['steady', 'degraded'] },
          gated: true,
          gates,
          outcome: 'pass' as const,
          todo: false,
          passRate: 0.5,
          cells: evalCells,
          trials: evalTrials,
        },
      ],
    })

    // maxN = 10 with 4/10, 9/10, and an infra-degraded 3/3 (7 infra errors) cell under anyPass()
    const flakyTrials = mkTrials('fake/flaky/fake', 4, 6)
    const steadyTrials = mkTrials('fake/steady/fake', 9, 1)
    const degradedTrials = mkTrials('fake/degraded/fake', 3, 0, 7)
    const rec10 = baseRecord(
      [
        mkCell('fake/flaky/fake', 'flaky', 'baseline', flakyTrials),
        mkCell('fake/steady/fake', 'steady', 'variant', steadyTrials),
        mkCell('fake/degraded/fake', 'degraded', 'variant', degradedTrials),
      ],
      [...flakyTrials, ...steadyTrials, ...degradedTrials],
      [{ kind: 'any-pass', source: 'eval', outcome: 'pass', actual: 1 }],
    ) as unknown as RunRecord

    const cli10 = stripAnsi(
      render(suiteResult(rec10), null, { color: false, verbose: false }).join('\n'),
    )
    assert.match(cli10, /pass rate\s+avg score\s+pass\^3\s+pass@3/)
    assert.doesNotMatch(cli10, /pass\^10|pass@10/)
    assert.match(cli10, /flaky\s+40% \(4\/10\)\s+40%\s+3%\s+83%/)
    assert.match(cli10, /steady\s+90% \(9\/10\)\s+90%\s+70%\s+100%/)
    assert.match(cli10, /degraded\s+100% \(3\/3\) · 7 infra errors\s+100%\s+100%\s+100%/)
    assert.match(cli10, /7 of 10 trials crashed\. Metrics use 3 valid trials\./)

    const md10 = runReportMarkdown(buildRunReport(rec10))
    assert.match(md10, /\| Variant \| Pass Rate \| Avg Score \| pass\^3 \| pass@3 \|/)
    assert.match(md10, /\| flaky \| 40% \(4\/10\) \| 40% \| 3% \| 83% \|/)
    assert.match(md10, /\| steady \| 90% \(9\/10\) \| 90% \| 70% \| 100% \|/)
    assert.match(md10, /\| degraded \| 100% \(3\/3\) \| 100% \| 100% \| 100% \|/)
    assert.match(md10, /7 of 10 trials crashed\. Metrics use 3 valid trials\./)

    // planned = 1 omits both pass^3 and pass@3 columns completely
    const singleTrial = mkTrials('fake/small/fake', 1, 0)
    const rec1 = baseRecord(
      [mkCell('fake/small/fake', 'small', 'baseline', singleTrial)],
      singleTrial,
      [{ kind: 'all-pass', source: 'eval', outcome: 'pass', actual: 1 }],
    ) as unknown as RunRecord
    const cli1 = stripAnsi(
      render(suiteResult(rec1), null, { color: false, verbose: false }).join('\n'),
    )
    assert.doesNotMatch(cli1, /pass\^|pass@/)
    const md1 = runReportMarkdown(buildRunReport(rec1))
    assert.doesNotMatch(md1, /pass\^|pass@/)
  })

  test('whatHappenedOf is deterministic: blank on pass/skip, short-circuits infra/aborted, extracts reason/judgement', () => {
    const base = {
      id: 't1',
      cell: 'fake/default/fake',
      n: 1,
      outcome: 'pass' as const,
      durationMs: 10,
      assertions: [],
      judgements: [],
      activity: { tools: 0, llmCalls: 1, webSearches: null, webFetches: null },
      finalState: { artifacts: [], patch: null, diff: null },
    }
    assert.equal(whatHappenedOf(base as never), '')
    assert.equal(whatHappenedOf({ ...base, outcome: 'skipped' } as never), '')
    assert.equal(
      whatHappenedOf({
        ...base,
        outcome: 'infra_error',
        error: { kind: 'infra', message: 'container failed\ndetails' },
        grades: [{ grader: 'x', kind: 'code', score: 0, weight: 1, required: true, grade: false }],
      } as never),
      'container failed',
    )
    assert.equal(
      whatHappenedOf({
        ...base,
        outcome: 'fail',
        error: { kind: 'aborted', message: 'The run was canceled' },
        grades: [{ grader: 'x', kind: 'code', score: 0, weight: 1, required: true, grade: false }],
      } as never),
      'The run was canceled',
    )
    assert.equal(
      whatHappenedOf({
        ...base,
        outcome: 'fail',
        failure: { kind: 'throw', name: 'TypeError', reason: 'cannot read x' },
      } as never),
      'TypeError: cannot read x',
    )
    assert.equal(
      whatHappenedOf({
        ...base,
        outcome: 'fail',
        grades: [
          {
            grader: 'check',
            kind: 'fn',
            score: 0,
            weight: 1,
            required: true,
            grade: { score: 0, reason: 'missing header' },
          },
        ],
      } as never),
      'missing header',
    )
    assert.equal(
      whatHappenedOf({
        ...base,
        outcome: 'fail',
        judgements: [
          { question: 'Explains retries?', score: 0.4, threshold: 0.8, verdict: 'fail' },
        ],
      } as never),
      'Explains retries? (40% < 80%)',
    )
  })

  test('cellsMarkdown renders all-trial medians and n/a for Cost / Pass with no forbidden glyphs', () => {
    const entry = corpusEntries().find((e) => e.name === 'with-layouts')
    assert.ok(entry)
    const run = entry.runs[0]
    assert.ok(run)
    const record = structuredClone(readableRecord(JSON.parse(readFileSync(run.file, 'utf8'))))
    const target = record.evals.find((e) => e.name === 'greets-in-french')
    assert.ok(target?.cells[0])
    for (const a of target.trials) a.outcome = 'fail'
    target.cells[0].metrics = {
      passRate: 0,
      meanScore: 0,
      passAtK: { '1': 0 },
      passHatK: { '1': 0 },
      steps: 4,
      passingSteps: null,
      toolCalls: 7,
      passingToolCalls: null,
      durationMs: 2500,
      passingDurationMs: null,
      costUsd: 0.04,
      costPerSuccess: 0.08,
    }
    const md = runReportMarkdown(buildRunReport(record))
    assert.match(md, /\| fake \| 0% \(0\/1\) \| 0% \| 4 \| 3s \| n\/a \| FAIL \|/)
    for (const rule of FORBIDDEN_OUTPUT) {
      assert.doesNotMatch(md, rule.pattern, rule.name)
    }
  })

  test('the tally counts the evals, passed, failed gates, report-only, leaving zeros out', () => {
    const c = colors(false)
    const tally = (t: Partial<SuiteTally>): SuiteTally => ({
      errors: 0,
      evals: 0,
      passed: 0,
      failed: 0,
      reportOnly: 0,
      infraError: 0,
      canceled: 0,
      skipped: 0,
      failedGates: [],
      ...t,
    })
    assert.equal(
      tallyLine(
        c,
        tally({ evals: 3, passed: 1, failed: 1, failedGates: ['allPass'], reportOnly: 1 }),
      ),
      '3 evals · 1 passed · 1 failed gate (allPass) · 1 report-only',
    )
    assert.equal(
      tallyLine(c, tally({ evals: 4, passed: 1, infraError: 2, skipped: 1 })),
      '4 evals · 1 passed · 2 infra errors · 1 skipped',
    )
    assert.equal(
      tallyLine(c, tally({ errors: 1, evals: 2, passed: 2 })),
      '1 run error · 2 evals · 2 passed',
    )
    assert.equal(tallyLine(c, tally({ evals: 1, canceled: 1 })), '1 eval · 1 canceled')
    assert.equal(tallyLine(c, tally({})), 'no evals ran')
  })

  test('render is pure, and color is the only difference color makes', () => {
    const g = GOLDENS.find((x) => x.name === 'suite')
    assert.ok(g)
    const plain = render(goldenSuite(g), null, { color: false, verbose: false })
    assert.deepEqual(render(goldenSuite(g), null, { color: false, verbose: false }), plain)
    const painted = render(goldenSuite(g), null, { color: true, verbose: false })
    assert.ok(painted.some((l) => l.includes('\x1b[')))
    assert.deepEqual(painted.map(stripAnsi), plain)
  })
})

describe('catch regressions (reeval compare)', () => {
  test('ends with the tally: regressed first, zeros left out, no statistics without -v', () => {
    const full = comparedText(compareGolden('compare'))
    assert.equal(
      full.at(-1),
      "1 regressed · 1 fixed · 1 can't compare · 1 new · 1 removed · 2 same",
    )
    for (const g of COMPARE_GOLDENS.filter((x) => !x.verbose)) {
      assert.doesNotMatch(comparedText(g).join('\n'), /lift|interval|noise|×/, g.name)
    }
    assert.match(
      comparedText(compareGolden('compare-verbose')).join('\n'),
      /tools 0 → 0 \(×–\) · agent <0\.1s → <0\.1s/,
    )
    const c = colors(false)
    const row = (status: CompareInput['rows'][number]['status']) => ({
      id: status,
      status,
      base: null,
      head: null,
    })
    assert.equal(compareTally(c, [row('same'), row('fixed'), row('same')]), '1 fixed · 2 same')
    assert.equal(compareTally(c, [row('infra')]), '1 infra error')
    assert.equal(compareTally(c, []), 'no evals to compare')
    const flipped = (status: 'regressed' | 'fixed') => ({
      ...row(status),
      verdict: 'family' as const,
    })
    const rated = {
      ...row('same'),
      cases: [flipped('regressed'), flipped('fixed'), flipped('fixed')],
    }
    assert.equal(
      compareTally(c, [row('regressed'), rated]),
      '1 regressed · 1 case now fails · 2 cases now pass · 1 same',
      'an eval with cases counts once, its flipped cases after the verdicts',
    )
  })

  test('a check not run on one side is not run, never a failure; a flip shows both sides', () => {
    const mk = (
      path: string,
      order: number,
      outcome: CompareInput['head']['suite']['files'][number]['evals'][number]['cells'] extends
        | Array<{ checks: Array<infer C> }>
        | undefined
        ? C['outcome']
        : never,
    ) => ({ path, label: path, order, effect: null, judge: null, outcome })
    const ran = (passed: number, failed: number, assertion: string | null = null) => ({
      status: 'ran' as const,
      passed,
      failed,
      errored: 0,
      notRun: 0,
      assertion,
      at: null,
    })
    const regressedG = compareGolden('compare-regressed')
    const regressedInput = goldenCompare(regressedG)
    const baseCell = regressedInput.base?.suite.files
      .flatMap((f) => f.evals)
      .find((e) => e.id === 'greets-in-the-house-style')?.cells?.[0]
    const headCell = regressedInput.head.suite.files
      .flatMap((f) => f.evals)
      .find((e) => e.id === 'greets-in-the-house-style')?.cells?.[0]
    assert.ok(baseCell && headCell)
    baseCell.checks.push(mk('house greeting', 0, ran(1, 0)), mk('sign-off', 1, ran(1, 0)))
    headCell.checks.push(
      mk('house greeting', 0, ran(0, 1, 'expected command to succeed')),
      mk('sign-off', 1, { status: 'not run' }),
    )
    const regressed = comparedText(regressedG, regressedInput).join('\n')
    assert.match(regressed, /^ {2}house greeting {3}pass → fail\n {4}expected command to succeed/m)
    assert.match(regressed, /^ {2}sign-off {9}not run$/m)
    assert.doesNotMatch(regressed, /sign-off +(pass → )?fail/, 'canary: not printed as fail')
    const fixedG = compareGolden('compare-fixed')
    const fixedInput = goldenCompare(fixedG)
    const doubleBase = fixedInput.base?.suite.files
      .flatMap((f) => f.evals)
      .flatMap((e) => e.cases ?? [])
      .find((k) => k.label === 'double' || k.name === 'double')?.cells[0]
    const doubleHead = fixedInput.head.suite.files
      .flatMap((f) => f.evals)
      .flatMap((e) => e.cases ?? [])
      .find((k) => k.label === 'double' || k.name === 'double')?.cells[0]
    assert.ok(doubleBase && doubleHead)
    doubleBase.checks.push(mk('build', 0, ran(0, 1)), mk('types', 1, { status: 'not run' }))
    doubleHead.checks.push(mk('build', 0, ran(1, 0)), mk('types', 1, ran(1, 0)))
    const fixed = comparedText(fixedG, fixedInput).join('\n')
    assert.match(fixed, /^ {2}fixed {12}double\n {4}build {12}fail → pass$/m)
    assert.match(fixed, /^ {4}types {12}not run → pass$/m)
    assert.doesNotMatch(fixed, /types +fail → pass/, 'canary: not run is not fail')
  })

  test('a check not run on both sides is no change: never a flip', () => {
    const g = compareGolden('compare-regressed')
    const input = goldenCompare(g)
    for (const side of [input.base, input.head]) {
      for (const e of side?.suite.files.flatMap((f) => f.evals) ?? []) {
        for (const cell of e.cells ?? []) {
          cell.checks.push({
            ...(cell.checks[0] as (typeof cell.checks)[number]),
            label: 'never reached',
            outcome: { status: 'not run' },
          })
        }
      }
    }
    const text = comparedText(g, input).join('\n')
    assert.match(text, /^ {2}never reached {4}not run$/m)
    assert.doesNotMatch(text, /never reached +\S+ → /, 'canary: not a flip')
    const fixed = compareGolden('compare-fixed')
    const fixedInput = goldenCompare(fixed)
    for (const side of [fixedInput.base, fixedInput.head]) {
      for (const k of side?.suite.files.flatMap((f) => f.evals).flatMap((e) => e.cases ?? []) ??
        []) {
        for (const cell of k.cells) {
          cell.checks.push({
            ...(cell.checks[0] as (typeof cell.checks)[number]),
            label: 'never reached',
            outcome: { status: 'not run' },
          })
        }
      }
    }
    assert.doesNotMatch(comparedText(fixed, fixedInput).join('\n'), /never reached/)
  })

  test('unchanged evals collapse to +N same in place, and the runs print once when no block names them', () => {
    const text = comparedText(compareGolden('compare-same-collapsed'))
    assert.deepEqual(text.slice(2), ['', '+2 same', '', '2 same'])
    assert.match(text[0] ?? '', /^base {13}\S+$/)
    const full = comparedText(compareGolden('compare')).join('\n')
    assert.doesNotMatch(full, /^base /m, 'a regressed block names them')
  })

  test('a removed eval sits where base had it, beside the one renamed from it', () => {
    const text = comparedText(compareGolden('compare'))
    const at = (re: RegExp) => text.findIndex((l) => re.test(l))
    const french = at(/^\+2 same$/)
    const removed = at(/^removed {10}side-base$/)
    const added = at(/^new {14}side-head$/)
    assert.ok(french < removed && removed < added, text.join('\n'))
  })

  test('a run that did not finish is noted above the tally', () => {
    const g = compareGolden('compare')
    for (const [status, note] of [
      [
        'interrupted',
        /^head \S+ didn’t finish, so some of its evals were canceled or haven’t run yet/m,
      ],
      ['budget', /^head \S+ stopped at its duration budget, so some of its evals never ran$/m],
    ] as const) {
      const input = goldenCompare(g)
      input.head.status = status
      assert.match(comparedText(g, input).join('\n'), note)
      assert.match(
        renderCompare({ ...input, base: null }, { color: false, verbose: false }).join('\n'),
        note,
        'with no baseline too',
      )
    }
    const complete = goldenCompare(g)
    complete.head.status = 'complete'
    assert.doesNotMatch(comparedText(g, complete).join('\n'), /interrupted|budget/, 'canary')
  })

  test('with no baseline, the count reads each new eval against its gates, and names every outcome', () => {
    const g = compareGolden('compare-no-baseline')
    const input = goldenCompare(g)
    const [first, ...rest] = input.rows
    assert.ok(first)
    input.rows = [{ ...first, head: 'infra_error' }, ...rest]
    const last = comparedText(g, input).at(-1) ?? ''
    assert.match(
      last,
      /^6 new evals \(\d passed · \d failed gates?( \([^)]+\))? · 1 infra error\)$/,
    )
    input.rows = [first, ...rest]
    for (const e of input.head.suite.files.flatMap((f) => f.evals)) e.gated = false
    assert.equal(comparedText(g, input).at(-1), '6 new evals (6 report-only)')
  })

  test('a side the interrupt canceled reads canceled, not fail', () => {
    const g = compareGolden('compare')
    const input = goldenCompare(g)
    const [first, ...rest] = input.rows
    assert.ok(first)
    const row = { ...first, status: 'drift' as const, base: 'pass' as const, head: 'fail' as const }
    input.rows = [{ ...row, canceled: ['head'] }, ...rest]
    const text = comparedText(g, input).join('\n')
    assert.match(
      text,
      /^can't compare {4}.+\n( {2}changed .+\n)? {2}base {13}\S+ {2}pass\n {2}head {13}\S+ {2}canceled$/m,
    )
    input.rows = [row, ...rest]
    assert.match(
      comparedText(g, input).join('\n'),
      /^ {2}head {13}\S+ {2}fail$/m,
      'canary: a real fail still reads fail',
    )

    const none = goldenCompare(compareGolden('compare-no-baseline'))
    const [added, ...others] = none.rows
    assert.ok(added)
    none.rows = [{ ...added, head: 'fail', canceled: ['head'] }, ...others]
    const last = renderCompare(none, { color: false, verbose: false }).at(-1) ?? ''
    assert.match(
      last,
      /^6 new evals \(\d passed · (\d failed gates?( \([^)]+\))? · )?1 canceled\)$/,
    )
  })

  test('color is the only difference color makes', () => {
    const input = goldenCompare(compareGolden('compare'))
    const plain = renderCompare(input, { color: false, verbose: false })
    const painted = renderCompare(input, { color: true, verbose: false })
    assert.ok(painted.some((l) => l.includes('\x1b[')))
    assert.deepEqual(painted.map(stripAnsi), plain)
  })
})

describe('summary.md from RunReport', () => {
  const run = () => {
    const file = corpusEntries()
      .find((e) => e.name === 'with-layouts')
      ?.runs.at(-1)?.file
    assert.ok(file, 'with-layouts has a run')
    return readableRecord(JSON.parse(readFileSync(file, 'utf8')) as RunRecord)
  }

  test('renderSummary emits a GFM report with one H1 and no text dump fence', () => {
    const md = renderSummary(run())
    assert.match(md, /^# /m)
    assert.equal([...md.matchAll(/^# /gm)].length, 1)
    assert.doesNotMatch(md, /^```text$/m)
    assert.match(md, /^## Trial index/m)
    assert.match(md, /^## State/m)
  })

  test('fenced is three backticks, or one more than the longest run inside', () => {
    assert.deepEqual(fenced(['plain'], 'text'), ['```text', 'plain', '```'])
    assert.deepEqual(fenced(['a `b` ``c``']), ['```', 'a `b` ``c``', '```'])
    assert.deepEqual(fenced(['````x'], 'json'), ['`````json', '````x', '`````'])
  })
})

test('output:preview renders every corpus run and golden from src/', () => {
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', 'scripts/output/preview.ts', 'all'],
    { cwd: PACKAGE_DIR, encoding: 'utf8' },
  )
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout, /\bundefined\b|\bNaN\b|\[object Object\]/)
  for (const g of [...GOLDENS, ...COMPARE_GOLDENS]) {
    assert.match(r.stdout, new RegExp(`^── golden ${g.name}$`, 'm'))
  }
  const [base, head] = (corpusEntries().find((e) => e.name === 'with-compare')?.runs ?? []).map(
    (run) => run.file,
  )
  const two = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      'scripts/output/preview.ts',
      `${base}`,
      `${head}`,
    ],
    { cwd: PACKAGE_DIR, encoding: 'utf8' },
  )
  assert.equal(two.status, 0, two.stderr)
  assert.match(two.stdout, /^── compare .*\n\ncan't compare {4}billing/m)
  const bad = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', 'scripts/output/preview.ts', 'no-such-entry'],
    { cwd: PACKAGE_DIR, encoding: 'utf8' },
  )
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /^No corpus entry or golden no-such-entry\. Entries: /)
})
