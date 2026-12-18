// The decisions and facts the docs drift checks (`scripts/docs-drift.mjs`) hold the docs to. A
// public surface the docs leave out is a docs bug: UNDOCUMENTED names only surfaces users are not
// meant to reach, each with a category the checks prove from the source.

/**
 * Surfaces the docs leave out, as `{ category, reason, ...proof }`. The categories are closed, and
 * each needs a proof the checks verify:
 *
 * - `internal`: `hiddenBy` (hidden commands or flags), `internalTag` (`@internal` in the TSDoc
 *   above `needle` in `file`, or a comment there that opens with `Internal`), `setBy` (files where reeval sets the variable for a process it
 *   starts) or `testOnly` (set only by tests and scripts and named in no user-facing file).
 * - `hosted`: `hiddenBy`, `internalTag`, or `hostedOrigin` (`module` holds one of reeval's hosted
 *   origins, and runs the command or reads the variable).
 * - `experimental`: an `experimental_` name or `experimentalTag` (`@experimental` above `needle`).
 * - `removed`: `migration`, a file that throws a message naming it.
 * - `separate-package`: `documentedIn`, a file of another package that names it.
 */
export const UNDOCUMENTED = {
  /** Non-hidden `cli-spec.ts` commands with no `reeval <command>` section on the CLI page. */
  commands: {
    try: {
      category: 'hosted',
      reason:
        'Opens an evaluation shared on the hosted playground at try.reeval.ai, which the docs leave out.',
      hostedOrigin: { module: 'packages/reeval/src/try.ts', origin: 'https://try.reeval.ai' },
    },
  },
  /** `reevalConfigDataSchema` keys with no row in the Options table of `config.mdx`. */
  configKeys: {
    cloud: {
      category: 'hosted',
      reason: 'Sends runs to the hosted cloud, as the hidden `--cloud` flag does.',
      hiddenBy: ['--cloud'],
    },
  },
  /** `EVAL_OPTION_KEYS` with no row in the `defineEval` options table. */
  evalOptions: {},
  /** `EXIT` codes in `src/cli.ts` with no row in the CLI page's exit code table. */
  exitCodes: {
    4: {
      category: 'hosted',
      reason: 'Only a hosted cloud run (`--cloud`) returns it.',
      hiddenBy: ['--cloud'],
    },
  },
  /** `REEVAL_*` variables the source reads that no docs page names. */
  envVars: {
    REEVAL_BACKGROUND: setBy('packages/reeval/src/trial/capture.ts'),
    REEVAL_ENGINE: setBy('packages/reeval/src/background.ts'),
    REEVAL_EXEC_ID: setBy(
      'packages/sandbox-docker/src/session.ts',
      'packages/sandbox-docker/src/shells.ts',
      'packages/reeval/src/sandbox/vercel-session.ts',
    ),
    REEVAL_FAKE_EXEC: setBy('packages/reeval/src/sandbox/fake.ts'),
    REEVAL_GOOSE_ENV: setBy('packages/harness-goose/src/goose-harness.ts'),
    REEVAL_OPENCODE_ENV: setBy('packages/harness-opencode/src/opencode-harness.ts'),
    REEVAL_OPENCODE_MCP_SERVERS: setBy('packages/harness-opencode/src/opencode-harness.ts'),
    REEVAL_PROJECT_ROOT: setBy('packages/reeval/src/language-runner/adapter.ts'),
    REEVAL_RUNNER: setBy('packages/reeval/src/language-runner/transport.ts'),
    REEVAL_RUNNER_PROTOCOL: setBy('packages/reeval/src/language-runner/transport.ts'),
    REEVAL_TUNNEL_SECRET: setBy(
      'packages/sandbox-docker/src/egress/gateway.ts',
      'packages/reeval/src/sandbox/vercel.ts',
    ),
    REEVAL_FOREGROUND_TUI: testOnly(),
    REEVAL_IN_PROCESS_WORKER: testOnly(),
    REEVAL_PYTHON_SDK: testOnly(),
    REEVAL_RAW_TRAJECTORY: testOnly(),
    REEVAL_SKIP_WORKSPACE_ARCHIVE: testOnly(),
    'REEVAL_TEST_*': testOnly(),
    REEVAL_EVENTS_HEARTBEAT: {
      category: 'internal',
      reason: 'Paces the heartbeat in an events stream, which only hidden flags write.',
      hiddenBy: ['--events', '--events-file', '--events-url'],
    },
    REEVAL_DEV_CLI: {
      category: 'internal',
      reason: 'Carries a development build of reeval in a hosted cloud bundle.',
      hiddenBy: ['--cloud'],
    },
    REEVAL_CLOUD_URL: hosted('The hosted cloud address.', 'login', 'link', '--cloud'),
    REEVAL_TOKEN: hosted('The hosted cloud token that `reeval login` stores.', 'login', '--cloud'),
    REEVAL_NO_KEYCHAIN: hosted('Keeps `reeval login` credentials out of the keychain.', 'login'),
    REEVAL_SECRETS_FILE: hosted('The secrets a hosted cloud run receives.', 'bundle', '--cloud'),
    REEVAL_VM_TOKEN: hosted('Authorizes hosted cloud machines.', '--cloud'),
    REEVAL_VM_URL: hosted('The hosted cloud machine service.', '--cloud'),
    REEVAL_PLAN_TARGET: hosted('Where a hosted cloud run plans its trials.', '--cloud'),
    REEVAL_PLAYGROUND: {
      category: 'internal',
      reason: 'Set where reeval runs inside a browser playground, which has no loopback servers.',
      internalTag: { file: 'packages/reeval/src/env.ts', needle: "= 'REEVAL_PLAYGROUND'" },
    },
    REEVAL_PLAYGROUND_URL: {
      category: 'hosted',
      reason: 'Points `reeval try` at another playground than try.reeval.ai.',
      hostedOrigin: { module: 'packages/reeval/src/try.ts', origin: 'https://try.reeval.ai' },
    },
    REEVAL_PROFILE: {
      category: 'removed',
      reason: 'Replaced by `REEVAL_SUITE`.',
      migration: 'packages/reeval/src/config.ts',
    },
    REEVAL_PYTHON: python('packages/reeval-python/README.md'),
    REEVAL_BINARY: python('packages/reeval-python/src/reeval_python/cli.py'),
    REEVAL_DOWNLOAD: python('packages/reeval-python/src/reeval_python/cli.py'),
    REEVAL_OFFLINE: python('packages/reeval-python/src/reeval_python/cli.py'),
    REEVAL_VERSION: python('packages/reeval-python/src/reeval_python/cli.py'),
  },
}

/**
 * Variable families the source reads by prefix, each with the `file` and `needle` that read it.
 * The docs name the family, and any name under its prefix counts as read.
 */
export const VARIABLE_FAMILIES = {
  REEVAL_OTEL_: {
    file: 'packages/reeval/src/cli.ts',
    needle: "otelEnv(process.env, 'REEVAL_')",
  },
}

/**
 * Documented defaults that differ from the CLI's own `--help` text, keyed `command --flag`. Each
 * is a known gap in the help text, which the docs get right.
 */
export const HELP_DEFAULT_GAPS = {
  'run --concurrency':
    'The help says 8; `defaultConcurrency` in src/config.ts caps it by CPUs and memory, as the docs say.',
}

/** Flags of other programs that the docs show bare, so the parser check skips them. */
export const OTHER_PROGRAMS_FLAGS = {
  'no-install': 'npx',
  thinking: 'pi',
  'external-links': 'docs.page',
}

/** Inline code that starts with `reeval` but quotes its output rather than running a command. */
export const QUOTED_OUTPUT = {
  'reeval has no baseline': 'The error for `import { baseline }`, quoted in the skill.',
}

/** Pages that show `reeval` terminal output, checked against the output goldens. */
export const OUTPUT_PAGES = [
  'docs/getting-started/quickstart.mdx',
  'docs/getting-started/workflow.mdx',
  'docs/guides/ci-and-gates.mdx',
  'docs/guides/comparing-variants.mdx',
  'docs/guides/inspecting-results.mdx',
]

/**
 * Output fragments the renderer prints with fixed wording. Each fragment a page shows must match
 * one in a golden (packages/reeval/test/fixtures/output/) once numbers, durations and run ids are
 * normalized.
 */
export const OUTPUT_FRAGMENTS = [
  { name: 'gate failure', pattern: /gate: \w+\([^)]*\) failed/ },
  { name: 'lift cell', pattern: /[+−-]?\d+ pts · [a-z ]+?(?=\s{2}|$)/ },
  { name: 'difference line', pattern: /difference [+−-]?\d+ points, 95% interval \S+/ },
]

/**
 * Source paths and the pages and skill references that describe them. A pull request that
 * changes a source and none of its pages gets a warning naming them (`scripts/docs-touched.mjs`).
 */
export const SOURCE_MAP = [
  {
    sources: ['packages/reeval/src/cli-spec.ts', 'packages/reeval/src/cli.ts'],
    pages: ['docs/api-reference/cli.mdx', 'skills/reeval/references/cli.md'],
  },
  {
    sources: [
      'packages/reeval/src/contract/config.ts',
      'packages/reeval/src/config.ts',
      'packages/reeval/src/suite.ts',
    ],
    pages: [
      'docs/api-reference/config.mdx',
      'docs/api-reference/gates-and-suites.mdx',
      'skills/reeval/references/config.md',
    ],
  },
  {
    sources: ['packages/reeval/src/options.ts', 'packages/reeval/src/evaluate.ts'],
    pages: ['docs/api-reference/define-eval.mdx', 'skills/reeval/references/evals.md'],
  },
  {
    sources: ['packages/reeval/src/environment.ts', 'packages/reeval/src/environment/**'],
    pages: [
      'docs/api-reference/define-environment.mdx',
      'docs/guides/environments.mdx',
      'skills/reeval/references/environments.md',
    ],
  },
  {
    sources: [
      'packages/reeval/src/graders.ts',
      'packages/reeval/src/judge.ts',
      'packages/reeval/src/judge/**',
    ],
    pages: ['docs/api-reference/graders.mdx', 'docs/guides/grading-trials.mdx'],
  },
  {
    sources: ['packages/reeval/src/history/files.ts', 'packages/reeval/src/regrade.ts'],
    pages: [
      'docs/guides/inspecting-results.mdx',
      'docs/guides/grading-trials.mdx',
      'docs/getting-started/workflow.mdx',
      'docs/api-reference/config.mdx',
      'skills/reeval/references/cli.md',
    ],
  },
  {
    sources: ['packages/reeval/src/gate.ts', 'packages/reeval/src/suite.ts'],
    pages: ['docs/api-reference/gates-and-suites.mdx', 'docs/guides/ci-and-gates.mdx'],
  },
  {
    sources: [
      'packages/reeval/src/harness/**',
      'packages/reeval/src/agent.ts',
      'packages/reeval/src/gateway.ts',
    ],
    pages: ['docs/api-reference/agents.mdx'],
  },
  {
    sources: ['packages/reeval/src/sandbox/**', 'packages/reeval/src/egress.ts'],
    pages: [
      'docs/api-reference/sandboxes.mdx',
      'docs/guides/sandboxes-and-secrets.mdx',
      'docs/architecture/egress-and-brokering.mdx',
    ],
  },
  {
    sources: ['packages/reeval/src/stats.ts', 'packages/reeval/src/view/effort.ts'],
    pages: ['docs/architecture/statistics.mdx', 'skills/reeval/references/compare.md'],
  },
  {
    sources: ['packages/reeval/src/ui/**', 'packages/reeval/src/view/**'],
    pages: OUTPUT_PAGES,
  },
  {
    sources: ['.github/actions/reeval/action.yml'],
    pages: ['docs/api-reference/cli.mdx', 'docs/guides/ci-and-gates.mdx'],
  },
]

/** The phrase in a pull request body that silences the docs-touched warning. */
export const DOCS_NONE = 'docs: none'

function setBy(...files) {
  return { category: 'internal', reason: 'Set by reeval for a process it starts.', setBy: files }
}

function testOnly() {
  return { category: 'internal', reason: 'Set only by reeval tests and scripts.', testOnly: true }
}

function hosted(reason, ...hiddenBy) {
  return { category: 'hosted', reason, hiddenBy }
}

function python(documentedIn) {
  return { category: 'separate-package', reason: 'Read by the Python launcher.', documentedIn }
}
