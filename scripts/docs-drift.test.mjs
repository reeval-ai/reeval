// `pnpm docs:test`: the drift checks pass on the docs as they are and catch each kind of drift
// in a copy of a real page. The script runs this file with plain `node`: `node --test` in a
// package script makes knip treat every *.test.js in the workspace as an entry.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { driftProblems, variableNames } from './docs-drift.mjs'
import { UNDOCUMENTED } from './docs-drift-map.mjs'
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

/** The problems with the allowlist entry `group.name` set to `entry`, or removed when undefined. */
function problemsWith(group, name, entry) {
  const entries = { ...UNDOCUMENTED[group], [name]: entry }
  if (entry === undefined) delete entries[name]
  return driftProblems(root, mdxFiles, { allowlist: { ...UNDOCUMENTED, [group]: entries } })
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

test('a variable the source reads, the docs never name and nothing allowlists', async () => {
  only(
    await problemsWith('envVars', 'REEVAL_ENGINE', undefined),
    /reads REEVAL_ENGINE, which docs\/ never names/,
  )
})

test('the variable scan counts env reads and exact string literals, not identifiers or prose', () => {
  assert.deepEqual(
    variableNames(
      "const REEVAL_BASE_ARG = 'REEVAL_BASE'; env.REEVAL_SUITE; env?.REEVAL_UI; 'Set REEVAL_X first'",
    ),
    ['REEVAL_BASE', 'REEVAL_SUITE', 'REEVAL_UI'],
  )
})

test('an allowlist category outside the closed set, such as not documented yet', async () => {
  only(
    await problemsWith('envVars', 'REEVAL_ENGINE', {
      category: 'todo',
      reason: 'Not documented yet.',
    }),
    /UNDOCUMENTED\.envVars\.REEVAL_ENGINE has category todo, which is not one of internal, hosted/,
  )
})

test('a hosted entry whose surface is not hidden', async () => {
  only(
    await problemsWith('configKeys', 'cloud', {
      category: 'hosted',
      reason: 'Hosted.',
      hiddenBy: ['--suite'],
    }),
    /UNDOCUMENTED\.configKeys\.cloud is hosted, but --suite is not hidden/,
  )
})

test('a public command allowlisted as hosted by hidden help', async () => {
  only(
    await problemsWith('commands', 'try', {
      category: 'hosted',
      reason: 'Hosted.',
      hiddenBy: ['try'],
    }),
    /UNDOCUMENTED\.commands\.try is hosted, but try is not hidden/,
  )
})

test('a hosted origin outside the hosted services reeval talks to', async () => {
  only(
    await problemsWith('commands', 'try', {
      ...UNDOCUMENTED.commands.try,
      hostedOrigin: { module: 'packages/reeval/src/try.ts', origin: 'https://docs.reeval.ai' },
    }),
    /UNDOCUMENTED\.commands\.try names https:\/\/docs\.reeval\.ai, which is not one of/,
  )
})

test('a hosted origin in a module the command does not run', async () => {
  only(
    await problemsWith('commands', 'try', {
      ...UNDOCUMENTED.commands.try,
      hostedOrigin: {
        module: 'packages/reeval/src/cloud-run.ts',
        origin: 'https://cloud.reeval.ai',
      },
    }),
    /UNDOCUMENTED\.commands\.try needs reeval try to run packages\/reeval\/src\/cloud-run\.ts/,
  )
})

test('an internal tag on a comment that does not say internal', async () => {
  only(
    await problemsWith('envVars', 'REEVAL_ENGINE', {
      category: 'internal',
      reason: 'Internal.',
      internalTag: { file: 'packages/reeval/src/background.ts', needle: "= 'REEVAL_ENGINE'" },
    }),
    /UNDOCUMENTED\.envVars\.REEVAL_ENGINE needs @internal above = 'REEVAL_ENGINE'/,
  )
})

test('an internal variable the named file does not set', async () => {
  only(
    await problemsWith('envVars', 'REEVAL_ENGINE', {
      category: 'internal',
      reason: 'Set by reeval.',
      setBy: ['packages/reeval/src/cli.ts'],
    }),
    /says packages\/reeval\/src\/cli\.ts sets REEVAL_ENGINE, which it does not/,
  )
})

test('an experimental entry with no @experimental marker', async () => {
  only(
    await problemsWith('configKeys', 'cloud', {
      category: 'experimental',
      reason: 'Experimental.',
      experimentalTag: { file: 'packages/reeval/src/types.ts', needle: 'cloud?: boolean' },
    }),
    /needs @experimental above cloud\?: boolean in packages\/reeval\/src\/types\.ts/,
  )
})

test('a removed variable the named file does not refuse', async () => {
  only(
    await problemsWith('envVars', 'REEVAL_PROFILE', {
      category: 'removed',
      reason: 'Removed.',
      migration: 'packages/reeval/src/cli.ts',
    }),
    /needs packages\/reeval\/src\/cli\.ts to throw a message naming REEVAL_PROFILE/,
  )
})

test('a separate-package variable the named file does not name', async () => {
  only(
    await problemsWith('envVars', 'REEVAL_BINARY', {
      category: 'separate-package',
      reason: 'Python.',
      documentedIn: 'packages/reeval-python/README.md',
    }),
    /needs packages\/reeval-python\/README\.md to name REEVAL_BINARY/,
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
