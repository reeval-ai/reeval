// Warns, without failing, when a pull request changes a source in SOURCE_MAP (scripts/docs-drift-map.mjs)
// but none of the pages that describe it. `docs: none` in the PR body silences it.
//
//   node scripts/docs-touched.mjs [base]   # base defaults to HEAD^1, a PR merge commit's base
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { sourcesFor } from './docs-drift.mjs'
import { DOCS_NONE } from './docs-drift-map.mjs'

/** For each changed source whose pages all stayed unchanged: the source and those pages. */
export function untouchedPages(changed, body = '') {
  if (body.toLowerCase().includes(DOCS_NONE)) return []
  const touched = new Set(changed)
  const stale = []
  for (const path of changed) {
    const pages = [...new Set(sourcesFor(path).flatMap((entry) => entry.pages))]
    if (pages.length > 0 && !pages.some((page) => touched.has(page))) stale.push({ path, pages })
  }
  return stale
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const base = process.argv[2] ?? 'HEAD^1'
  const diff = spawnSync('git', ['diff', '--name-only', base, 'HEAD'], { encoding: 'utf8' })
  if (diff.status !== 0) {
    console.log(`docs-touched: skipped, git diff ${base} failed: ${diff.stderr.trim()}`)
    process.exit(0)
  }
  const stale = untouchedPages(diff.stdout.split('\n').filter(Boolean), process.env.PR_BODY ?? '')
  for (const { path, pages } of stale) {
    console.log(
      `::warning file=${path},title=Docs may be stale::${path} changed and none of its pages did: check ${pages.join(', ')}, or write "${DOCS_NONE}" in the PR body`,
    )
  }
  if (stale.length === 0)
    console.log('docs-touched: every changed source has a changed page, or none is mapped')
}
