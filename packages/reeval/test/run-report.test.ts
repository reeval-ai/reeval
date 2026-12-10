import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { corpusEntries } from '../scripts/schema/corpus.ts'
import { rerollRecord } from '../src/history/assemble.ts'
import type { RunRecord } from '../src/history/types.ts'
import { FORBIDDEN_OUTPUT, runReportMarkdown } from '../src/renderer/markdown.ts'
import {
  allTrialsCrashedNote,
  partialCrashNote,
  SINGLE_VALID_TRIAL_NOTE,
  unbiasedPassKWarning,
} from '../src/stats.ts'
import type { CompareRow } from '../src/view/compare.ts'
import { NewerSchemaError, readableRecord } from '../src/view/record.ts'
import {
  buildRunReport,
  REPORT_VERSION,
  readableRunReport,
  runReportSchema,
  trialAnchor,
  trialAnchorId,
} from '../src/view/report/index.ts'

function loadCorpusRun(name: string): RunRecord {
  const file = corpusEntries()
    .find((e) => e.name === name)
    ?.runs.at(-1)?.file
  assert.ok(file, `${name} has a run`)
  return readableRecord(JSON.parse(readFileSync(file, 'utf8')) as RunRecord)
}

function cloneRecord(name: string): RunRecord {
  return structuredClone(loadCorpusRun(name))
}

describe('buildRunReport', () => {
  test('parses with runReportSchema and emits clean GFM for every corpus entry', () => {
    for (const entry of corpusEntries()) {
      const file = entry.runs.at(-1)?.file
      if (!file) continue
      const record = readableRecord(JSON.parse(readFileSync(file, 'utf8')) as RunRecord)
      const report = buildRunReport(record, { links: { base: './' } })
      assert.doesNotThrow(() => runReportSchema.parse(report), entry.name)
      const md = runReportMarkdown(report)
      for (const forbidden of FORBIDDEN_OUTPUT) {
        assert.doesNotMatch(md, forbidden.pattern, `${entry.name}: ${forbidden.name}`)
      }
      assert.equal([...md.matchAll(/^# /gm)].length, 1, `${entry.name}: one H1`)
      assert.doesNotMatch(md, /\blinesAdded\b/, `${entry.name}: no measure enum keys`)
      assert.doesNotMatch(md, /\b(private|product)[ -]?study\b/i)
    }
  })

  test('single-eval filter promotes the eval name to H1 and omits the roster', () => {
    const record = loadCorpusRun('with-layouts')
    const key = record.evals[0]?.key
    assert.ok(key)
    const report = buildRunReport(record, { evals: [key], links: { base: './' } })
    assert.equal(report.single, true)
    assert.equal(report.evals.length, 1)
    assert.equal(report.roster.length, 0)
    const md = runReportMarkdown(report)
    assert.match(
      md,
      new RegExp(`^# ${report.header.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm'),
    )
    assert.doesNotMatch(md, /^## .+\n\n`[^`]+`\. /m)
    assert.doesNotMatch(md, /^## Coding harness roster/m)
  })

  test('regression headline leads with worse/fixed and prior-run context', () => {
    const head = cloneRecord('with-layouts')
    const prior = cloneRecord('with-layouts')
    prior.runId = 'prior-run-id'
    prior.startedAt = '2026-01-02T12:00:00.000Z'
    prior.git = {
      sha: 'abcdef1234567890',
      branch: 'main',
      dirty: false,
      diffHash: null,
      remote: 'https://example.com/demo.git',
      worktreePatch: null,
    }
    prior.author = 'fixture-author'
    const evalKey = head.evals[0]!.key
    const rows: CompareRow[] = [
      {
        id: evalKey,
        status: 'regressed',
        base: 'pass',
        head: 'fail',
        gate: { base: 'all', head: 'all', rescored: 'pass' },
        perCell: [
          {
            key: 'cell',
            base: { pass: 2, fail: 0, lift: null, effort: null },
            head: { pass: 0, fail: 2, lift: null, effort: null },
          },
        ],
      },
    ]
    const report = buildRunReport(head, {
      evals: [evalKey],
      links: { base: './' },
      prior: {
        record: prior,
        rows,
        changes: [
          {
            field: 'judgeModel',
            label: 'judge model',
            base: 'a',
            head: 'b',
            outsideFingerprint: false,
          },
        ],
      },
    })
    assert.doesNotThrow(() => runReportSchema.parse(report))
    const primary = report.evals[0]!.headline.primary
    assert.equal(primary.kind, 'regression')
    if (primary.kind !== 'regression') return
    assert.equal(primary.worse, 1)
    assert.equal(primary.fixed, 0)
    assert.ok(primary.lead)
    assert.equal(primary.lead?.prior, '2 of 2')
    assert.equal(primary.lead?.current, '0 of 2')
    assert.equal(report.evals[0]!.headline.fairness, 'too-few-trials')
    assert.ok(report.integrity.some((i) => i.kind === 'fairness-floor'))
    const block = report.evals[0]!.primary
    assert.equal(block?.kind, 'regression')
    if (block?.kind === 'regression') {
      assert.equal(block.prior.runId, 'prior-run-id')
      assert.equal(block.prior.gitSha, 'abcdef1234567890')
      assert.ok(block.whatChanged.some((line) => /judge model/.test(line)))
    }
    const md = runReportMarkdown(report)
    assert.match(md, /\*\*1 worse: .+2 of 2 to 0 of 2\*\*/)
    assert.match(md, /Changes since 2026-01-02, abcdef1(?:, main)?, prior-run-id/)
    assert.match(md, /Prior run by fixture-author/)
    assert.match(md, /What changed/)
  })

  test('graded evals lead with their result against the gate, as reeval run prints it', () => {
    const report = buildRunReport(loadCorpusRun('with-layouts'), { links: { base: './' } })
    assert.doesNotThrow(() => runReportSchema.parse(report))
    const primary = (name: string) => report.evals.find((e) => e.name === name)?.headline.primary
    assert.equal(primary('choose')?.kind, 'gate')
    assert.equal(primary('explains-why-greet-js-fails')?.kind, 'gate')
    assert.equal(primary('greets-in-french')?.kind, 'gate')
    const md = runReportMarkdown(report)
    assert.match(md, /passRate\(0\.8\)/)
    const section = report.evals.find((e) => e.name === 'explains-why-greet-js-fails')!
    assert.equal(section.gated, true)
    assert.ok(section.gates.length > 0)
    assert.equal(section.gates[0]?.source, 'eval')
    assert.ok(section.cells.length > 0)
    assert.ok(section.cells[0]?.agent.harness)
    assert.ok(section.cells[0]?.metrics.passRate)
    const failingTrial = report.trials.find((t) => t.evalId === section.id && t.outcome === 'fail')
    assert.ok(failingTrial)
    assert.ok(
      failingTrial.whatHappened.length > 0,
      'failing trial carries deterministic whatHappened',
    )
    assert.ok(failingTrial.agent.harness)
    assert.ok(failingTrial.finalState)
    const passingTrial = report.trials.find((t) => t.outcome === 'pass')
    assert.ok(passingTrial)
    assert.equal(passingTrial.whatHappened, '', 'passing trial leaves whatHappened blank')
    const checksOnly = cloneRecord('with-layouts')
    const target = checksOnly.evals.find(
      (e) => e.name === 'greets-in-the-house-style-on-each-agent',
    )!
    for (const t of target.trials) {
      t.grades = []
      t.assertions = [
        { label: 'wrote greet.js', matcher: 'toHaveFile', status: 'pass', reason: null },
      ]
    }
    const checksReport = buildRunReport(checksOnly, { links: { base: './' } })
    assert.equal(
      checksReport.evals.find((e) => e.name === 'greets-in-the-house-style-on-each-agent')?.headline
        .primary.kind,
      'pass-rate',
      'an eval its assertions alone score keeps its pass rate',
    )
  })

  test('pass-rate headlines name found/used outcomes from discovery matchers', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => !ev.compare && ev.outcome !== 'skipped') ?? record.evals[0]!
    for (const a of e.trials) {
      a.grades = []
      a.assertions = [
        {
          label: 'used skill',
          matcher: 'toHaveCalledSkill',
          status: 'pass',
          soft: false,
        },
      ]
    }
    const report = buildRunReport(record, { evals: [e.key], links: { base: './' } })
    const primary = report.evals[0]!.headline.primary
    assert.equal(primary.kind, 'pass-rate')
    if (primary.kind === 'pass-rate') assert.equal(primary.outcome, 'used')
    assert.match(runReportMarkdown(report), /\*\*\d+% used\*\*/)
  })

  test('pre-satisfied checks emit integrity and keep full wording', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => !ev.compare) ?? record.evals[0]!
    const trial = e.trials.find((a) => a.outcome === 'pass' || a.outcome === 'fail')
    assert.ok(trial)
    trial.assertions = [
      {
        label: 'has index',
        matcher: 'toHaveFile',
        status: 'pass',
        soft: false,
        preSatisfied: true,
      },
      {
        label: 'skipped on baseline',
        matcher: 'toHaveCalledSkill',
        status: 'not_applicable',
        soft: true,
        reason: 'baseline has no skill',
      },
    ]
    const report = buildRunReport(record, { evals: [e.key], links: { base: './' } })
    assert.ok(report.integrity.some((i) => i.kind === 'pre-satisfied'))
    const task = report.evals[0]!.primary
    assert.equal(task?.kind, 'task')
    if (task?.kind !== 'task') return
    const pre = task.assertions.find((row) => row.label === 'has index')
    assert.ok(pre)
    assert.match(pre!.total.text, /pre-satisfied/)
    const na = task.assertions.find((row) => row.label === 'skipped on baseline')
    assert.ok(na)
    assert.equal(na!.total.reason, 'baseline has no skill')
    assert.match(na!.total.text, /baseline has no skill/)
  })

  test('diagnostic judges omit at-or-above tallies', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => !ev.compare) ?? record.evals[0]!
    for (const a of e.trials.slice(0, 2)) {
      a.judgements = [
        {
          key: '0:diag',
          label: 'clarity',
          question: 'Is the change clear?',
          verdict: 'pass',
          score: 0.8,
          threshold: 0.5,
          model: 'fake',
        },
      ]
      // No toPass assertion → diagnostic; scored threshold must not invent an at-or-above tally.
      a.assertions = []
    }
    const report = buildRunReport(record, { evals: [e.key], links: { base: './' } })
    const judgments = report.evals[0]!.judgments
    assert.ok(judgments)
    assert.equal(judgments!.scores[0]!.threshold, null)
    assert.equal(judgments!.scores[0]!.atOrAbove, null)
    const md = runReportMarkdown(report)
    assert.match(md, /diagnostic/)
    assert.doesNotMatch(md, /At or above/)
  })

  test('A/B tables name pass-rate verdicts with product labels', () => {
    const record = loadCorpusRun('with-layouts')
    const e = record.evals.find((ev) => ev.compare)
    assert.ok(e)
    const report = buildRunReport(record, { evals: [e!.key], links: { base: './' } })
    const comparison = report.evals[0]!.primary
    assert.equal(comparison?.kind, 'comparison')
    if (comparison?.kind === 'comparison') {
      assert.ok(comparison.summary.every((row) => row.verdictScope === 'pass-rate'))
    }
    const md = runReportMarkdown(report)
    assert.match(md, /Pass-rate verdict/)
    assert.doesNotMatch(md, /\| made-worse \|/)
    assert.doesNotMatch(md, /\| pass-rate \|/)
  })

  test('cost header labels agent, judge, and basis', () => {
    const record = cloneRecord('with-layouts')
    record.cost = {
      agentUsd: { usd: 1.25, basis: 'reported', source: 'fixture' },
      judgeUsd: { usd: 0.25, basis: 'estimated', source: 'fixture' },
    }
    const report = buildRunReport(record, { links: { base: './' } })
    assert.ok(report.header.cost)
    assert.equal(report.header.cost!.basis, 'mixed')
    assert.ok(report.header.cost!.agent)
    assert.ok(report.header.cost!.judge)
    assert.ok(report.header.cost!.total)
    assert.match(runReportMarkdown(report), /agent \$.+, judge \$.+ \(mixed\)/)
  })

  test('colliding trajectory paths get distinct trial hrefs', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => ev.compare && ev.trials.length >= 2)
    assert.ok(e)
    const [a, b] = e!.trials
    assert.ok(a && b)
    const shared = {
      path: 'shared/trajectory.jsonl',
      sha256: '0'.repeat(64),
      bytes: 1,
    }
    a.finalState.files.trajectory = shared
    b.finalState.files.trajectory = { ...shared }
    const report = buildRunReport(record, { evals: [e!.key], links: { base: './' } })
    const hrefs = report.trials.map((row) => row.href)
    assert.equal(new Set(hrefs).size, hrefs.length)
    assert.ok(hrefs.some((h) => h.includes('shared/trajectory.jsonl')))
    assert.ok(hrefs.includes(trialAnchor(b.key)), 'the second falls back to its anchor')
    assert.match(trialAnchor(b.key), /^#trial-[a-z0-9-]+$/)
  })

  test('trial anchors come from the stable key, the same in any report of the run, and each resolves', () => {
    const record = loadCorpusRun('with-layouts')
    const whole = buildRunReport(record)
    const lastSeq = (e: (typeof record.evals)[number]) =>
      Math.max(-1, ...e.trials.map((a) => a.seq ?? -1))
    const last = [...record.evals].sort((a, b) => lastSeq(b) - lastSeq(a))[0]
    assert.ok(last)
    const one = buildRunReport(record, { evals: [last.key] })
    const keyOf = (r: typeof whole) => new Map(r.trials.map((a) => [a.key, a]))
    const all = keyOf(whole)
    let renumbered = 0
    for (const row of one.trials) {
      const same = all.get(row.key)
      assert.ok(same, row.key)
      if (same.id !== row.id) renumbered++
      if (row.href.startsWith('#')) assert.equal(row.href, same.href, 'the anchor is the same')
    }
    assert.ok(renumbered > 0, 'the one-eval report numbers its trials from A1')
    const md = runReportMarkdown(whole)
    const targets = new Set([...md.matchAll(/<a id="([^"]+)"><\/a>/g)].map((m) => m[1]))
    assert.equal(targets.size, whole.trials.length, 'one anchor per trial, all distinct')
    for (const a of whole.trials) assert.ok(targets.has(trialAnchorId(a.key)), a.key)
    const links = [...md.matchAll(/\]\(#(trial-[^)]+)\)/g)].map((m) => m[1] as string)
    for (const link of links) assert.ok(targets.has(link), `#${link} has a target`)
    const cites = JSON.stringify(whole).match(/"id":"A\d+","key":"[^"]+"/g) ?? []
    assert.ok(cites.length > 0, 'every TrialRef carries its key')
  })

  test('text headlines disclose representative multi-answer collapse', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => !ev.compare && ev.trials.length >= 2) ?? record.evals[0]!
    e.graders = []
    e.gates = []
    e.gated = false
    e.trials = e.trials.slice(0, 2).map((a) => ({
      ...a,
      assertions: [],
      grades: [],
      judgments: [],
      observations: [],
    }))
    e.answers = e.trials.map((a, i) => ({
      mode: 'freeform' as const,
      question: i === 0 ? 'What stood out?' : 'What else stood out?',
      model: 'fake',
      answer: `Answer ${i + 1}`,
      citations: [{ trialId: a.id, reason: 'observed' }],
      toolCalls: 1,
      steps: 1,
      tokens: { input: 10, output: 5 },
      durationMs: 20,
    }))
    const report = buildRunReport(record, { evals: [e.key], links: { base: './' } })
    const primary = report.evals[0]!.headline.primary
    assert.equal(primary.kind, 'text')
    if (primary.kind === 'text') {
      assert.equal(primary.leadRole, 'representative')
      assert.ok(primary.answered.k >= 2)
    }
    assert.match(runReportMarkdown(report), /Showing 1 of \d+ answers as representative/)
  })

  test("a text headline's quote cites a real trial, or is left out when it has none", () => {
    const textReport = (unnumbered: boolean) => {
      const record = cloneRecord('with-layouts')
      const e = record.evals.find((ev) => !ev.compare && ev.trials.length >= 1) ?? record.evals[0]!
      e.graders = []
      e.gates = []
      e.gated = false
      e.trials = e.trials.slice(0, 1).map((a) => ({
        ...a,
        seq: unnumbered ? null : a.seq,
        assertions: [],
        grades: [],
        judgments: [],
        observations: [],
      }))
      e.answers = [
        {
          mode: 'freeform',
          question: 'What stood out?',
          model: 'fake',
          answer: 'The tests',
          citations: [{ trialId: e.trials[0]!.id, reason: 'observed' }],
          toolCalls: 1,
          steps: 1,
          tokens: { input: 10, output: 5 },
          durationMs: 20,
        },
      ]
      return buildRunReport(record, { evals: [e.key], links: { base: './' } })
    }
    const cited = textReport(false).evals[0]!.headline.primary
    assert.equal(cited.kind, 'text')
    if (cited.kind === 'text') {
      assert.match(cited.lead?.trial.id ?? '', /^A\d+$/)
      assert.notEqual(cited.lead?.trial.href, '#')
    }
    const report = textReport(true)
    const uncited = report.evals[0]!.headline.primary
    assert.equal(uncited.kind, 'text')
    if (uncited.kind === 'text') {
      assert.equal(uncited.lead, null)
      assert.equal(uncited.leadRole, null)
    }
    assert.doesNotMatch(JSON.stringify(report), /"A\?"/)
    assert.doesNotMatch(runReportMarkdown(report), /\]\(#\)/)
  })

  test('multi-case RunReport strips degenerate pass^k/pass@k keys and Markdown honors value !== null', () => {
    const makeMultiCaseRecord = (
      caseSpecs: Array<{ key: string; pass: number; fail: number; infra?: number }>,
    ) => {
      const record = cloneRecord('with-layouts')
      const base = record.evals.find((ev) => (ev.cases?.length ?? 0) > 1)
      assert.ok(base)
      const cellTemplate = base.cells[0]!
      const trialTemplate = base.trials[0]!
      const trials: RunRecord['evals'][number]['trials'] = []
      const cases: NonNullable<RunRecord['evals'][number]['cases']> = []
      let seq = 1
      for (const spec of caseSpecs) {
        const infra = spec.infra ?? 0
        const caseTrials: RunRecord['evals'][number]['trials'] = []
        for (let i = 0; i < spec.pass; i++) {
          caseTrials.push({
            ...trialTemplate,
            id: `${spec.key}-p-${i}`,
            seq: seq++,
            cell: cellTemplate.key,
            n: i + 1,
            case: spec.key,
            outcome: 'pass',
            error: undefined,
          })
        }
        for (let i = 0; i < spec.fail; i++) {
          caseTrials.push({
            ...trialTemplate,
            id: `${spec.key}-f-${i}`,
            seq: seq++,
            cell: cellTemplate.key,
            n: spec.pass + i + 1,
            case: spec.key,
            outcome: 'fail',
            error: undefined,
          })
        }
        for (let i = 0; i < infra; i++) {
          caseTrials.push({
            ...trialTemplate,
            id: `${spec.key}-i-${i}`,
            seq: seq++,
            cell: cellTemplate.key,
            n: spec.pass + spec.fail + i + 1,
            case: spec.key,
            outcome: 'infra_error',
            error: { kind: 'infra', message: 'boom' },
          })
        }
        trials.push(...caseTrials)
        const counted = spec.pass + spec.fail
        cases.push({
          key: spec.key,
          outcome: counted > 0 && spec.fail === 0 ? 'pass' : 'fail',
          cells: [
            {
              ...cellTemplate,
              trials: caseTrials.length,
              pass: spec.pass,
              fail: spec.fail,
              infraError: infra,
              skipped: 0,
              passRate: counted ? spec.pass / counted : null,
              outcome: counted > 0 && spec.fail === 0 ? 'pass' : 'fail',
              metrics: undefined,
            },
          ],
        })
      }
      const totalPass = caseSpecs.reduce((s, c) => s + c.pass, 0)
      const totalFail = caseSpecs.reduce((s, c) => s + c.fail, 0)
      const totalInfra = caseSpecs.reduce((s, c) => s + (c.infra ?? 0), 0)
      const totalCounted = totalPass + totalFail
      base.cases = cases
      base.trials = trials
      base.cells = [
        {
          ...cellTemplate,
          trials: trials.length,
          pass: totalPass,
          fail: totalFail,
          infraError: totalInfra,
          skipped: 0,
          passRate: totalCounted ? totalPass / totalCounted : null,
          outcome: totalCounted > 0 && totalFail === 0 ? 'pass' : 'fail',
          metrics: undefined,
        },
      ]
      return { record, key: base.key }
    }

    // 3 cases x 3 trials: per-case n=3 === k=3 is valid under unbiased -> kept and rendered
    const eq = makeMultiCaseRecord([
      { key: 'a', pass: 2, fail: 1 },
      { key: 'b', pass: 3, fail: 0 },
      { key: 'c', pass: 1, fail: 2 },
    ])
    const eqReport = buildRunReport(eq.record, { evals: [eq.key], links: { base: './' } })
    assert.equal(eqReport.reportVersion, REPORT_VERSION)
    const eqCell = eqReport.evals[0]!.cells[0]!
    assert.equal(eqCell.passed + eqCell.failed, 9)
    assert.equal(eqCell.planned, 3)
    assert.equal(eqCell.sampleN, 3)
    assert.ok(eqCell.metrics.passAtK['3']?.value != null)
    assert.ok(eqCell.metrics.passHatK['3']?.value != null)
    assert.ok(eqCell.metrics.passAtK['1'] !== undefined)
    const eqMd = runReportMarkdown(eqReport)
    assert.match(eqMd, /\| pass\^3 \| pass@3 \|/)

    // 2 cases x 5 trials: per-case n=5 -> '3' and '5' are kept
    const nonDeg = makeMultiCaseRecord([
      { key: 'a', pass: 4, fail: 1 },
      { key: 'b', pass: 3, fail: 2 },
    ])
    const nonDegReport = buildRunReport(nonDeg.record, {
      evals: [nonDeg.key],
      links: { base: './' },
    })
    const nonDegCell = nonDegReport.evals[0]!.cells[0]!
    assert.ok(nonDegCell.metrics.passAtK['3']?.value != null)
    assert.ok(nonDegCell.metrics.passHatK['3']?.value != null)
    assert.ok(nonDegCell.metrics.passAtK['5']?.value != null)
    assert.ok(nonDegCell.metrics.passHatK['5']?.value != null)
    const nonDegMd = runReportMarkdown(nonDegReport)
    assert.match(nonDegMd, /\| pass\^3 \| pass@3 \|/)

    // All-infra case on planned=5: passAtK / passHatK are empty, Markdown shows n/a + crash footnote (no unbiased estimator hint)
    const withEmpty = makeMultiCaseRecord([
      { key: 'a', pass: 4, fail: 1 },
      { key: 'b', pass: 0, fail: 0, infra: 5 },
    ])
    const emptyReport = buildRunReport(withEmpty.record, {
      evals: [withEmpty.key],
      links: { base: './' },
    })
    assert.deepEqual(emptyReport.evals[0]!.cells[0]!.metrics.passAtK, {})
    assert.deepEqual(emptyReport.evals[0]!.cells[0]!.metrics.passHatK, {})
    const emptyMd = runReportMarkdown(emptyReport)
    assert.match(emptyMd, /\| pass\^3 \| pass@3 \|/)
    assert.match(emptyMd, /\| n\/a \| n\/a \|/)
    assert.match(emptyMd, /5 of 10 trials crashed\. Metrics use 5 valid trials\./)
    assert.doesNotMatch(emptyMd, /These metrics require either the simple estimator/)

    // planned=1 per case hides pass^3 | pass@3 and skips per-eval Summary
    const single = makeMultiCaseRecord([
      { key: 'a', pass: 1, fail: 0 },
      { key: 'b', pass: 0, fail: 1 },
    ])
    const singleReport = buildRunReport(single.record, {
      evals: [single.key],
      links: { base: './' },
    })
    const singleMd = runReportMarkdown(singleReport)
    assert.doesNotMatch(singleMd, /\| pass\^3 \| pass@3 \|/)
    assert.doesNotMatch(singleMd, /^## Summary$/m)
  })
})

describe('readableRunReport', () => {
  const golden = () =>
    JSON.parse(
      readFileSync(new URL('./fixtures/summary/with-layouts/report.json', import.meta.url), 'utf8'),
    ) as Record<string, unknown>

  /** The report's `z.record` fields, whose own keys are data, not fields. */
  const RECORDS = new Set(['cells', 'counts', 'passAtK', 'passHatK'])

  /** Adds `newerField` to every object in `value`, at every depth; returns how many it marked. */
  function markEveryObject(value: unknown, record = false): number {
    if (Array.isArray(value)) return value.reduce((n, v) => n + markEveryObject(v), 0)
    if (typeof value !== 'object' || value === null) return 0
    let n = record ? 0 : 1
    for (const [k, v] of Object.entries(value)) n += markEveryObject(v, RECORDS.has(k))
    if (!record) (value as Record<string, unknown>).newerField = { from: 'a newer reeval' }
    return n
  }

  test('passes unknown fields at every level, which the strict schema refuses', () => {
    const report = golden()
    const marked = markEveryObject(report)
    assert.ok(marked > 100, `marked ${marked} objects`)
    assert.throws(() => runReportSchema.parse(report))
    const read = readableRunReport(structuredClone(report))
    assert.deepEqual(read, report, 'every unknown field is kept')
  })

  test('still refuses a missing or mistyped field', () => {
    const missing = golden()
    delete (missing.header as Record<string, unknown>).title
    assert.throws(() => readableRunReport(missing), {
      message: "This report's header.title is missing: it must be a string",
    })
    const mistyped = golden()
    ;(mistyped.trials as Array<Record<string, unknown>>)[0]!.id = 7
    assert.throws(() => readableRunReport(mistyped, 'report.json'), {
      message: "report.json's trials[0].id must be a string (got 7)",
    })
    const empty = golden()
    empty.evals = []
    assert.throws(() => readableRunReport(empty), {
      message: "This report's evals must hold at least one eval (got [])",
    })
    for (const root of [42, null, []]) {
      assert.throws(() => readableRunReport(root), {
        message: `This report must be an object (got ${JSON.stringify(root)})`,
      })
    }
    const variant = golden()
    const section = (variant.evals as Array<Record<string, unknown>>)[0]!
    section.primary = { kind: 'future-kind' }
    assert.throws(
      () => readableRunReport(variant),
      /^Error: This report's evals\[0\]\.primary[^\n]+$/,
    )
  })

  test('reads a corpus report cleanly (migrating older versions to current)', () => {
    const file = corpusEntries()
      .find((e) => e.name === 'with-layouts')
      ?.runs.at(-1)
      ?.file.replace(/\.json$/, '/report.json')
    assert.ok(file)
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { reportVersion: number }
    assert.ok(stored.reportVersion <= REPORT_VERSION)
    const read = readableRunReport(stored)
    assert.equal(read.reportVersion, REPORT_VERSION)
  })

  test('refuses a report from a newer reeval', () => {
    const newer = { ...golden(), reportVersion: REPORT_VERSION + 1 }
    assert.throws(() => readableRunReport(newer), NewerSchemaError)
    assert.throws(
      () => readableRunReport(newer),
      new RegExp(
        `This report was written by a newer reeval \\(reportVersion ${REPORT_VERSION + 1}; `,
      ),
    )
  })
})

describe('RunReport links', () => {
  test('links.base prefixes artifact links and links.record replaces the record href', () => {
    const record = loadCorpusRun('with-layouts')
    const plain = buildRunReport(record)
    assert.equal(plain.provenance.record, `../${record.runId}.json`, 'the record beside the folder')
    const base = `/runs/${record.runId}/files/`
    const hosted = buildRunReport(record, {
      links: { base, record: `/runs/${record.runId}/record` },
    })
    assert.equal(hosted.provenance.record, `/runs/${record.runId}/record`)
    const trajectories = hosted.trials.flatMap((a) => a.finalState.files.trajectory ?? [])
    assert.ok(trajectories.length > 0)
    for (const t of trajectories) assert.ok(t.startsWith(base), t)
    assert.doesNotMatch(JSON.stringify(hosted), /"\.\/[^"]+"/, 'no link is left relative to ./')
  })

  test('links.base is a folder with or without its trailing /', () => {
    const record = loadCorpusRun('with-layouts')
    const slashed = JSON.stringify(buildRunReport(record, { links: { base: 'https://h/x/' } }))
    const bare = JSON.stringify(buildRunReport(record, { links: { base: 'https://h/x' } }))
    assert.equal(bare, slashed)
    assert.match(bare, /"https:\/\/h\/x\/[a-z0-9-]+-[0-9a-f]{6}\//)
    assert.doesNotMatch(bare, /https:\/\/h\/x[^/]/)
    assert.equal(
      JSON.stringify(buildRunReport(record, { links: { base: './' } })),
      JSON.stringify(buildRunReport(record)),
      './ is the default',
    )
  })
})

describe('Markdown tables, estimators, and single-trial layout', () => {
  const checkMarkdown = (md: string) => {
    for (const { pattern, reason } of FORBIDDEN_OUTPUT) assert.doesNotMatch(md, pattern, reason)
    const h1s = md.split('\n').filter((l) => /^# /.test(l))
    assert.equal(h1s.length, 1, 'exactly one H1 heading')
  }

  /** Clone one single-case multi-trial gated eval from `with-layouts` as a single-eval record. */
  const multiTrialGatedRecord = (
    keepN: number,
    opts: { passK?: number; estimator?: 'unbiased' | 'simple' } = {},
  ) => {
    const rec = cloneRecord('with-layouts')
    const ev = rec.evals.find(
      (e) => !e.cases?.length && e.gated && e.cells.some((c) => c.trials >= 3),
    )!
    assert.ok(ev, 'with-layouts has a single-case gated multi-trial eval')
    ev.trials = ev.trials.filter((t) => t.n <= keepN)
    for (const c of ev.cells) c.trials = keepN
    rec.evals = [ev]
    rec.config.passK = opts.passK ?? 3
    rec.config.estimator = opts.estimator ?? 'unbiased'
    return rerollRecord(rec)
  }

  test('simple estimator adds (simple) suffix, computes pass^k/pass@k, and omits unbiased footnote', () => {
    const rec = multiTrialGatedRecord(2, { passK: 3, estimator: 'simple' })
    const report = buildRunReport(rec)
    const md = runReportMarkdown(report)
    checkMarkdown(md)
    assert.match(md, /\| pass\^3 \(simple\) \| pass@3 \(simple\) \|/)
    assert.doesNotMatch(md, /These metrics require either the simple estimator/)
    assert.match(md, /## Summary/)
    assert.match(md, /\| Trial \| Score \| Verdict \| Steps \| Time \| Cost \|/)
    assert.match(md, /\| Check \| Pass Rate \|/)
    assert.match(md, /## Trials/)
    assert.match(md, /\| Check \| Result \| Weight \| What happened \|/)
  })

  test('unbiased estimator with n < k prints n/a and the softer diagnostic footnote', () => {
    const rec = multiTrialGatedRecord(2, { passK: 3, estimator: 'unbiased' })
    const report = buildRunReport(rec)
    const md = runReportMarkdown(report)
    checkMarkdown(md)
    assert.match(md, /\| pass\^3 \| pass@3 \|/)
    assert.match(md, /\| n\/a \| n\/a \|/)
    assert.ok(md.includes(unbiasedPassKWarning(3)))
    const matches = md.match(/These metrics require either the simple estimator/g) ?? []
    assert.equal(matches.length, 1, 'footnote appears once per table')
  })

  test('all trials crashed prints n/a, fails the gate, and shows All N trials crashed note without n<k note', () => {
    const rec = multiTrialGatedRecord(2, { passK: 3, estimator: 'unbiased' })
    const ev = rec.evals[0]!
    for (const t of ev.trials) {
      t.outcome = 'infra_error'
      t.error = { kind: 'infra', message: 'sandbox crashed' }
    }
    const rerolled = rerollRecord(rec)
    const report = buildRunReport(rerolled)
    const md = runReportMarkdown(report)
    checkMarkdown(md)
    assert.match(md, /\| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \| FAIL \|/)
    assert.ok(md.includes(allTrialsCrashedNote(2)))
    assert.doesNotMatch(md, /These metrics require either the simple estimator/)
  })

  test('partial crash leaving 1 valid trial shows both crash and single-valid notes, for either estimator', () => {
    for (const estimator of ['unbiased', 'simple'] as const) {
      const rec = multiTrialGatedRecord(3, { passK: 3, estimator })
      const ev = rec.evals[0]!
      for (const t of ev.trials) {
        if (t.n > 1) {
          t.outcome = 'infra_error'
          t.error = { kind: 'infra', message: 'sandbox crashed' }
        }
      }
      const rerolled = rerollRecord(rec)
      const report = buildRunReport(rerolled)
      const md = runReportMarkdown(report)
      checkMarkdown(md)
      assert.ok(md.includes(partialCrashNote(2, 3, 1)))
      assert.ok(md.includes(SINGLE_VALID_TRIAL_NOTE))
      assert.doesNotMatch(md, /These metrics require either the simple estimator/)
    }
  })

  test('planned === 1 hides pass^k/pass@k columns and skips Summary (Tables 2 and 3)', () => {
    const rec = multiTrialGatedRecord(1, { passK: 3, estimator: 'unbiased' })
    const report = buildRunReport(rec)
    const md = runReportMarkdown(report)
    checkMarkdown(md)
    assert.doesNotMatch(md, /pass\^3|pass@3/)
    assert.doesNotMatch(md, /## Summary/)
    assert.doesNotMatch(md, /\| Trial \| Score \| Verdict \|/)
    assert.doesNotMatch(md, /\| Check \| Pass Rate \|/)
    assert.match(md, /## Trials/)
    assert.match(md, /\| Check \| Result \| Weight \| What happened \|/)
  })

  test('partial-credit non-required grader passes against minScore while required grader still needs 1', () => {
    const rec = multiTrialGatedRecord(1, { passK: 3, estimator: 'unbiased' })
    const ev = rec.evals[0]!
    ev.minScore = 0.8
    const t = ev.trials[0]!
    t.outcome = 'pass'
    t.score = 0.85
    t.grades = [
      {
        grader: 'quality',
        kind: 'judge',
        grade: { score: 0.85, reason: 'mostly good' },
        score: 0.85,
        weight: 1,
        required: false,
        fingerprint: { grader: 'g1', inputs: 'i1' },
        reads: { files: [], diffs: false, execs: false, turns: false, artifacts: [] },
        durationMs: 10,
      },
      {
        grader: 'must-compile',
        kind: 'code',
        grade: { score: 0.85, reason: 'warnings' },
        score: 0.85,
        weight: 0,
        required: true,
        fingerprint: { grader: 'g2', inputs: 'i2' },
        reads: { files: [], diffs: false, execs: false, turns: false, artifacts: [] },
        durationMs: 10,
      },
    ]
    const report = buildRunReport(rec)
    const grades = report.trials[0]?.grades ?? []
    assert.equal(grades.find((g) => g.grader === 'quality')?.passed, true)
    assert.equal(grades.find((g) => g.grader === 'must-compile')?.passed, false)
    const checks = report.evals[0]?.checks ?? []
    assert.equal(checks.find((c) => c.label === 'quality')?.passed, 1)
    assert.equal(checks.find((c) => c.label === 'must-compile')?.passed, 0)
  })

  test('evalSectionSchema rejects passK < 2 and Avg Score uses >99% / <1% interior formatting', () => {
    const rec = multiTrialGatedRecord(2, { passK: 3, estimator: 'unbiased' })
    const ev = rec.evals[0]!
    ev.minScore = 0.8
    ev.trials[0]!.score = 0.996
    ev.trials[1]!.score = 0.996
    const report = buildRunReport(rerollRecord(rec))
    assert.equal(report.evals[0]?.cells[0]?.metrics.avgScore.text, '>99%')

    const bad = structuredClone(report)
    bad.evals[0]!.passK = 1
    assert.equal(runReportSchema.safeParse(bad).success, false)
  })

  test('migrateRunReport7 preserves trial cell/n from key, derives avgScore and checks, and respects minScore', () => {
    const rec = multiTrialGatedRecord(2, { passK: 3, estimator: 'unbiased' })
    const ev = rec.evals[0]!
    ev.minScore = 0.8
    ev.cells = [ev.cells[0]!]
    ev.trials = ev.trials.filter((t) => t.cell === ev.cells[0]!.key)
    ev.trials[0]!.outcome = 'pass'
    ev.trials[0]!.score = 0.85
    ev.trials[0]!.grades = undefined
    ev.trials[1]!.outcome = 'pass'
    ev.trials[1]!.score = 0.95
    ev.trials[1]!.grades = undefined
    const v8 = buildRunReport(rerollRecord(rec))
    const v7 = structuredClone(v8) as unknown as Record<string, unknown>
    v7.reportVersion = 7
    const section = (v7.evals as Array<Record<string, unknown>>)[0]!
    delete section.passK
    delete section.estimator
    delete section.checks
    const cell = (section.cells as Array<Record<string, unknown>>)[0]!
    delete cell.planned
    delete cell.sampleN
    delete (cell.metrics as Record<string, unknown>).avgScore
    for (const t of v7.trials as Array<Record<string, unknown>>) {
      delete t.cell
      delete t.n
    }

    const migrated = readableRunReport(v7)
    assert.equal(migrated.reportVersion, REPORT_VERSION)
    assert.equal(migrated.evals[0]?.cells[0]?.metrics.avgScore.text, '90%')
    assert.deepEqual(
      migrated.trials.map((t) => [t.cell, t.n]),
      v8.trials.map((t) => [t.cell, t.n]),
    )
  })

  test('canceled cell renders n/a in Markdown Gate column and CANCELED in trial verdict', () => {
    const rec = multiTrialGatedRecord(1, { passK: 3, estimator: 'unbiased' })
    rec.status = 'interrupted'
    const ev = rec.evals[0]!
    ev.cells = [ev.cells[0]!]
    ev.trials = ev.trials.filter((t) => t.cell === ev.cells[0]!.key)
    for (const t of ev.trials) {
      t.outcome = 'fail'
      t.error = { kind: 'aborted', message: 'The run was canceled' }
    }
    const report = buildRunReport(rerollRecord(rec))
    const md = runReportMarkdown(report)
    assert.match(md, /\| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \|/)
    assert.doesNotMatch(md, /\| FAIL \|/)
    assert.match(md, /Verdict: CANCELED,/)
  })
})
