// `pnpm docs:test`: the drift checks pass on the docs as they are and catch each kind of drift
// in a copy of a real page. The script runs this file with plain `node`: `node --test` in a
// package script makes knip treat every *.test.js in the workspace as an entry.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { driftProblems } from './docs-drift.mjs'
import { untouchedPages } from './docs-touched.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mdxFiles = readdirSync(join(root, 'docs'), { recursive: true })
  .filter((f) => f.endsWith('.mdx'))
  .map((f) => join(root, 'docs', f))

const page = (path) => readFileSync(join(root, path), 'utf8')

/** The problems with `path` edited by `edit`, which must change the page. */
async function problemsAfter(path, edit) {
  const before = page(path)
  const after = edit(before)
  assert.notEqual(after, before, `the edit must change ${path}`)
  return driftProblems(root, mdxFiles, { edits: { [path]: after } })
}

const only = (problems, pattern) => {
  assert.equal(problems.length, 1, problems.join('\n'))
  assert.match(problems[0], pattern)
}

test('the docs and skills have no drift', async () => {
  assert.deepEqual(await driftProblems(root, mdxFiles), [])
})

test('a flag the command parses but the section leaves out', async () => {
  only(
    await problemsAfter('docs/api-reference/cli.mdx', (t) =>
      t.replace('| `--push-only` | Upload without pulling. |\n', ''),
    ),
    /^docs\/api-reference\/cli\.mdx:\d+ .*--push-only/,
  )
})

test('a flag the command does not parse', async () => {
  only(
    await problemsAfter('docs/api-reference/cli.mdx', (t) =>
      t.replace('| `--push-only` | Upload without pulling. |\n', '$&| `--force` | Overwrite. |\n'),
    ),
    /^docs\/api-reference\/cli\.mdx:\d+ .*--force/,
  )
})

test('a default that differs from the help', async () => {
  only(
    await problemsAfter('docs/api-reference/cli.mdx', (t) =>
      t.replace('The HTTP port. Default: `4986`.', 'The HTTP port. Default: `4000`.'),
    ),
    /^docs\/api-reference\/cli\.mdx:\d+ --port defaults to/,
  )
})

test('a public command with no section', async () => {
  only(
    await problemsAfter('docs/api-reference/cli.mdx', (t) =>
      t.replace('## `reeval sync`', '## Sync'),
    ),
    /command reeval sync has no section/,
  )
})

test('a command that does not exist', async () => {
  only(
    await problemsAfter(
      'docs/guides/ci-and-gates.mdx',
      (t) => `${t}\n\`\`\`bash\nnpx reeval rerun\n\`\`\`\n`,
    ),
    /^docs\/guides\/ci-and-gates\.mdx:\d+ shows reeval rerun, which is not a command/,
  )
})

test('a config key with no row', async () => {
  only(
    await problemsAfter('docs/api-reference/config.mdx', (t) =>
      t.replace(/^\| `exports` \|.*\n/m, ''),
    ),
    /config key exports has no row/,
  )
})

test('an action input default that differs from action.yml', async () => {
  only(
    await problemsAfter('docs/guides/ci-and-gates.mdx', (t) =>
      t.replace("| `history` | `'cache'` |", "| `history` | `'none'` |"),
    ),
    /^docs\/guides\/ci-and-gates\.mdx:\d+ action input history defaults to 'cache'/,
  )
})

test('an environment variable no source reads', async () => {
  only(
    await problemsAfter(
      'docs/guides/ci-and-gates.mdx',
      (t) => `${t}\nSet \`REEVAL_NO_SUCH_SWITCH\`.\n`,
    ),
    /REEVAL_NO_SUCH_SWITCH, which no source reads/,
  )
})

test('a statistic that disagrees with src/stats.ts', async () => {
  only(
    await problemsAfter('docs/architecture/statistics.mdx', (t) =>
      t.replaceAll('fewer than 4 trials', 'fewer than 5 trials'),
    ),
    /^docs\/architecture\/statistics\.mdx:1 must say "fewer than 4 trials" \(from COMPARE_TRIALS\)/,
  )
})

test('summary columns no output golden prints', async () => {
  only(
    await problemsAfter('docs/getting-started/quickstart.mdx', (t) =>
      t.replace('tokens (med)  cost / pass', 'tokens (med)  cost per pass'),
    ),
    /^docs\/getting-started\/quickstart\.mdx:\d+ shows summary columns/,
  )
})

test('a changed source warns only when none of its pages changed', () => {
  const stats = 'packages/reeval/src/stats.ts'
  const [warning] = untouchedPages([stats])
  assert.equal(warning.path, stats)
  assert.ok(warning.pages.includes('docs/architecture/statistics.mdx'))
  assert.deepEqual(untouchedPages([stats, 'docs/architecture/statistics.mdx']), [])
  assert.deepEqual(untouchedPages([stats], 'Refactor only.\n\ndocs: none'), [])
  assert.deepEqual(untouchedPages(['packages/reeval/test/stats.test.ts']), [])
})
