// The dogfood result as Markdown, on stdout: this run beside main's last nightly runs. A trial
// counts when it passes every required grader and its eval tells a solution from no work.
//
// Usage: node evals/dogfood/scripts/report.mjs <results.json> <baseline.jsonl> [--append]
//   results.json     from check-evals.mjs --json
//   baseline.jsonl   main's earlier runs, one a line; may not exist yet
//   --append         add this run to the baseline, as the nightly does, unless it dropped
// Exits 2 when an eval's pass rate dropped by more than chance explains; 1 is a crash.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/** The nightly runs compared against, and kept. */
export const NIGHTS = 7
const ALPHA = 0.05

/** Each eval's trials and how many of them passed. */
export function countResults(results) {
  const counts = Object.create(null)
  for (const r of results) {
    counts[r.eval] ??= { passed: 0, total: 0 }
    counts[r.eval].total++
    if (r.graders && r.ok) counts[r.eval].passed++
  }
  return counts
}

const choose = (n, k) => {
  let c = 1
  for (let i = 1; i <= k; i++) c = (c * (n - k + i)) / i
  return c
}

/** Fisher's exact test, one-sided: the chance of this few passes if nothing changed. */
export function chanceOfDrop(run, base) {
  const passed = run.passed + base.passed
  const total = run.total + base.total
  let p = 0
  for (let k = Math.max(0, passed - base.total); k <= run.passed; k++)
    p += (choose(run.total, k) * choose(base.total, passed - k)) / choose(total, passed)
  return p
}

/** An eval's name as it goes into Markdown: it comes from a file the job can't vouch for. */
export const label = (name) => String(name).replace(/[^\w.:/-]/g, '_')

const rate = ({ passed, total }) => `${passed}/${total} (${Math.round((100 * passed) / total)}%)`

/**
 * The report on one run against the baseline's nights, whether a pass rate dropped, and the
 * baseline to keep: this run added unless it dropped, so a broken main stays red.
 */
export function report({ runId, results }, baseline) {
  // A re-run job restores the cache its first attempt saved, with this run in it.
  const earlier = baseline.filter((night) => night.runId !== runId)
  const counts = countResults(results)
  let dropped = false
  const rows = Object.entries(counts).map(([name, run]) => {
    const base = { passed: 0, total: 0 }
    for (const night of earlier) {
      base.passed += night.counts[name]?.passed ?? 0
      base.total += night.counts[name]?.total ?? 0
    }
    if (base.total === 0) return `| \`${label(name)}\` | ${rate(run)} | none yet | |`
    const worse = chanceOfDrop(run, base) < ALPHA
    dropped ||= worse
    return `| \`${label(name)}\` | ${rate(run)} | ${rate(base)} | ${worse ? '**worse**' : 'within noise'} |`
  })

  // The text comes from what an agent wrote, so it stays inside a code block.
  const failures = results
    .filter((r) => !(r.graders && r.ok))
    .map((r) => {
      const why = [...(r.graders ? [] : ['failed a required grader']), r.why].join('\n')
      return `${label(r.eval)} ${label(r.trial)}: ${why.replaceAll('`', "'").slice(0, 500)}`
    })

  const nights =
    earlier.length === 0
      ? 'Main, nightly runs'
      : earlier.length === 1
        ? 'Main, last nightly run'
        : `Main, last ${earlier.length} nightly runs`

  let markdown = `## Dogfood: can an agent set reeval up?

| Agent gets | This run | ${nights} | |
|---|---|---|---|
${rows.join('\n')}

A trial passes when the agent sets reeval up and writes an eval that fails with no work done and passes with a correct solution.`
  if (failures.length > 0)
    markdown += `

<details><summary>Why ${failures.length} of ${results.length} trials failed</summary>

\`\`\`text
${failures.join('\n\n')}
\`\`\`

</details>`

  const next = dropped ? earlier : [...earlier, { runId, counts }].slice(-NIGHTS)
  return { markdown, dropped, baseline: next }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { append: { type: 'boolean' } },
  })
  const [resultsPath, baselinePath] = positionals
  const run = JSON.parse(readFileSync(resultsPath, 'utf8'))
  const baseline = existsSync(baselinePath)
    ? readFileSync(baselinePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : []
  const { markdown, dropped, baseline: next } = report(run, baseline)
  console.log(markdown)
  if (values.append)
    writeFileSync(baselinePath, `${next.map((night) => JSON.stringify(night)).join('\n')}\n`)
  process.exit(dropped ? 2 : 0)
}
