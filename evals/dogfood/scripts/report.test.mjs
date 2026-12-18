import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chanceOfDrop, countResults, label, NIGHTS, report } from './report.mjs'

const SCRIPT = join(import.meta.dirname, 'report.mjs')

const trials = (evalName, passed, total) =>
  Array.from({ length: total }, (_, i) => ({
    eval: evalName,
    trial: i + 1,
    graders: i < passed,
    ok: i < passed,
    why: 'nothing done: fail; solution: pass',
  }))

const nights = (count, passed, total) =>
  Array.from({ length: count }, (_, i) => ({
    runId: `night-${i}`,
    counts: { docs: { passed, total } },
  }))

test('chanceOfDrop is the one-sided Fisher exact p-value', () => {
  // C(28,21) / C(32,21): every pass in the baseline.
  assert.ok(
    Math.abs(chanceOfDrop({ passed: 0, total: 4 }, { passed: 21, total: 28 }) - 0.009177) < 1e-6,
  )
  assert.ok(
    Math.abs(chanceOfDrop({ passed: 3, total: 4 }, { passed: 21, total: 28 }) - 0.7045) < 1e-4,
  )
  assert.equal(chanceOfDrop({ passed: 4, total: 4 }, { passed: 21, total: 28 }), 1)
  assert.equal(chanceOfDrop({ passed: 0, total: 4 }, { passed: 0, total: 28 }), 1)
})

const PROTO = '__proto__'

test('countResults needs the graders and the check to pass, and keeps prototype keys apart', () => {
  const counts = countResults([
    { eval: 'docs', graders: true, ok: true },
    { eval: 'docs', graders: true, ok: false },
    { eval: 'docs', graders: false, ok: true },
    { eval: PROTO, graders: true, ok: true },
  ])
  assert.deepEqual({ ...counts.docs }, { passed: 1, total: 3 })
  assert.deepEqual({ ...counts[PROTO] }, { passed: 1, total: 1 })
  assert.equal(Object.getPrototypeOf(counts), null)
})

test('a drop is worse and the run stays out of the baseline', () => {
  const { markdown, dropped, baseline } = report(
    { runId: 'run', results: trials('docs', 0, 4) },
    nights(7, 3, 4),
  )
  assert.equal(dropped, true)
  assert.match(markdown, /\| `docs` \| 0\/4 \(0%\) \| 21\/28 \(75%\) \| \*\*worse\*\* \|/)
  assert.deepEqual(baseline, nights(7, 3, 4))
})

test('a run within noise joins the baseline, which keeps the last nights', () => {
  const { dropped, baseline } = report(
    { runId: 'run', results: trials('docs', 2, 4) },
    nights(NIGHTS, 3, 4),
  )
  assert.equal(dropped, false)
  assert.equal(baseline.length, NIGHTS)
  assert.equal(baseline.at(-1).runId, 'run')
  assert.equal(baseline[0].runId, 'night-1')
})

test('a re-run ignores and replaces its own earlier entry', () => {
  const earlier = [...nights(6, 3, 4), { runId: 'run', counts: { docs: { passed: 0, total: 4 } } }]
  const { markdown, baseline } = report({ runId: 'run', results: trials('docs', 3, 4) }, earlier)
  assert.match(markdown, /18\/24 \(75%\)/)
  assert.match(markdown, /Main, last 6 nightly runs/)
  assert.equal(baseline.filter((night) => night.runId === 'run').length, 1)
  assert.deepEqual(baseline.at(-1).counts.docs, { passed: 3, total: 4 })
})

test('no baseline yet', () => {
  const { markdown, dropped, baseline } = report(
    { runId: 'run', results: trials('docs', 0, 4) },
    [],
  )
  assert.equal(dropped, false)
  assert.match(markdown, /\| `docs` \| 0\/4 \(0%\) \| none yet \| \|/)
  assert.equal(baseline.length, 1)
})

test('names and reasons from the run cannot break out of the Markdown', () => {
  const { markdown } = report(
    {
      runId: 'run',
      results: [
        { eval: 'a`|<b>', trial: '1</details>', graders: false, ok: false, why: '```\n# hi' },
      ],
    },
    [],
  )
  assert.equal(label('a`|<b> c'), 'a___b__c')
  assert.match(markdown, /\| `a___b_` \|/)
  assert.match(markdown, /a___b_ 1_\/details_: failed a required grader\n'''\n# hi/)
  assert.equal(markdown.match(/```/g).length, 2)
})

test('the CLI exits 0, 2 on a drop and 1 on a crash', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dogfood-report-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const results = join(dir, 'results.json')
  const baseline = join(dir, 'baseline.jsonl')
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, results, baseline, ...args])

  writeFileSync(results, JSON.stringify({ runId: 'first', results: trials('docs', 3, 4) }))
  assert.equal(run('--append').status, 0)
  assert.equal(readFileSync(baseline, 'utf8').trim().split('\n').length, 1)

  writeFileSync(
    baseline,
    `${nights(7, 3, 4)
      .map((n) => JSON.stringify(n))
      .join('\n')}\n`,
  )
  writeFileSync(results, JSON.stringify({ runId: 'drop', results: trials('docs', 0, 4) }))
  const dropped = run('--append')
  assert.equal(dropped.status, 2)
  assert.match(String(dropped.stdout), /\*\*worse\*\*/)
  assert.doesNotMatch(readFileSync(baseline, 'utf8'), /"drop"/)

  writeFileSync(results, '{')
  assert.equal(run().status, 1)
})
