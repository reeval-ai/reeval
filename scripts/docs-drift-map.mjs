// The decisions and facts the docs drift checks (`scripts/docs-drift.mjs`) hold the docs to. Every
// surface the code has and the docs leave out is named here with its reason, so a new command,
// flag, key or variable fails `pnpm docs:check` until someone documents it or records why not.

/** Public surfaces the docs leave out on purpose, each with the reason. */
export const UNDOCUMENTED = {
  /** Non-hidden `cli-spec.ts` commands with no `reeval <command>` on the CLI page. */
  commands: {
    try: 'Pulls an evaluation shared on the reeval playground, a service the docs do not cover.',
    report:
      'Support tooling, not part of the evaluation loop. The bug report issue template and `reeval --help` point to it.',
    'image list': 'Lists `boat()` and `daytona()` snapshots; the docs cover local sandboxes only.',
    'image clean':
      'Deletes `boat()` and `daytona()` snapshots; the docs cover local sandboxes only.',
  },
  /** `reevalConfigDataSchema` keys with no row in the Options table of `config.mdx`. */
  configKeys: {
    capture: 'Screenshot defaults for `c.capture()`, which the docs leave to the shipped skill.',
    decide: 'The model for `c.decide()`, which the docs leave to the shipped skill.',
    cloud: 'Runs on the hosted cloud, which the docs do not cover.',
    provider: 'Remote sandbox providers (`boat()`, `daytona()`), which the docs do not cover.',
  },
  /** `EVAL_OPTION_KEYS` with no row in the `defineEval` options table. */
  evalOptions: {
    capture: 'Screenshot defaults for `c.capture()`, which the docs leave to the shipped skill.',
  },
  /** `EXIT` codes in `src/cli.ts` with no row in the CLI page's exit code table. */
  exitCodes: {
    4: 'Only a hosted cloud run returns it, which the docs do not cover.',
  },
  /**
   * `REEVAL_*` variables the source reads that no docs page names. Grouped by reason; a variable
   * a user would set and the docs omit is a candidate for a future reference section.
   */
  envVars: {
    ...reason(
      'Set by reeval for its own processes, or read only by reeval maintainers.',
      'REEVAL_BACKGROUND',
      'REEVAL_BASE_ARG',
      'REEVAL_DEV_CLI',
      'REEVAL_ENGINE',
      'REEVAL_EVENTS_HEARTBEAT',
      'REEVAL_EXEC_ID',
      'REEVAL_FAKE_EXEC',
      'REEVAL_FOREGROUND_TUI',
      'REEVAL_IN_PROCESS_WORKER',
      'REEVAL_NO_KEYCHAIN',
      'REEVAL_PLAN_TARGET',
      'REEVAL_PROJECT_ROOT',
      'REEVAL_PYTHON_MODULE',
      'REEVAL_PYTHON_SDK',
      'REEVAL_RUNNER',
      'REEVAL_RUNNER_PROTOCOL',
      'REEVAL_SECRETS_FILE',
      'REEVAL_SKIP_WORKSPACE_ARCHIVE',
    ),
    ...reason('Read only by reeval test suites.', 'REEVAL_TEST_*'),
    ...reason(
      'Hosted cloud, sign-in and playground settings, which the docs do not cover.',
      'REEVAL_CLOUD_URL',
      'REEVAL_PLAYGROUND',
      'REEVAL_PLAYGROUND_URL',
      'REEVAL_TOKEN',
      'REEVAL_VM_TOKEN',
      'REEVAL_VM_URL',
    ),
    ...reason('Removed; setting it fails with a migration message.', 'REEVAL_PROFILE'),
    ...reason(
      'The Python launcher, which the docs do not cover.',
      'REEVAL_BINARY',
      'REEVAL_DOWNLOAD',
      'REEVAL_PYTHON',
      'REEVAL_VERSION',
    ),
    ...reason(
      'Mirrors a documented `reeval run` or history flag; the docs name the flag.',
      'REEVAL_LOG_ORDER',
      'REEVAL_LOG_PREFIX',
      'REEVAL_OFFLINE',
      'REEVAL_OUTPUT_LOGS',
      'REEVAL_UI',
    ),
    ...reason(
      'User-facing operational setting the docs omit for now; a candidate for a reference section.',
      'REEVAL_CAPTURE_BROWSER',
      'REEVAL_DEBUG',
      'REEVAL_DEFAULT_REGISTRY',
      'REEVAL_HEARTBEAT',
      'REEVAL_NO_HOST_WARNING',
      'REEVAL_NO_REPORT_HINT',
      'REEVAL_OTEL_*',
      'REEVAL_PRICES',
      'REEVAL_RAW_TRAJECTORY',
      'REEVAL_SANDBOX_LABELS',
    ),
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

function reason(why, ...names) {
  return Object.fromEntries(names.map((name) => [name, why]))
}
