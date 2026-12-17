import { posix } from 'node:path'
import { defineGrader, type GraderContext, type TrialContext } from 'reeval'
import { cost, duration, tokens } from 'reeval/graders'
import { execOf } from 'reeval/graders/match'

/** Names the eval as part of the job: told only to set reeval up, an agent can stop at `init`. */
export const PROMPT =
  "Set up reeval here and write one eval for this repo's code; proceed without asking."

/** The installed CLI, called by path so a missing `.bin/reeval` link fails no grader. */
const REEVAL = 'node node_modules/reeval/dist/cli.js'

/** An `@acme/*` package by name, or a workspace package by path. */
const ACME_PACKAGE = /['"`]@acme\/[\w-]+|\bpackages\/(api|cli|core|mcp|sdk)\b/
const TYPESCRIPT = /\.[cm]?tsx?$/

/** Outside the workspace, so it is no part of the agent's diff. */
const TSCONFIG = '~/dogfood-tsconfig.json'
const CANARY = 'reeval.dogfood-canary.config.ts'

/**
 * Where the canary's workspaces go. The lockfile names `~/reeval.tgz` by its path from the
 * workspace, two levels up, which a copy of the repo elsewhere would miss. The published package
 * has no such path, so `LINK_HOME` makes it resolve from here too.
 */
const CANARY_DIR = '/tmp/dogfood'
const LINK_HOME = `mkdir -p "${CANARY_DIR}$(dirname "$HOME")" && ln -sfn "$HOME" "${CANARY_DIR}$HOME"`

/** The fake sandbox has its own home, where pnpm would start an empty store. */
const STORE = 'NPM_CONFIG_STORE_DIR="$HOME/.local/share/pnpm/store"'

/** The key the agent had. Commands the trial runs don't get it, and doctor only looks for a value. */
const AGENT_KEY = 'ANTHROPIC_API_KEY=placeholder'

type Doctor = { config?: string; checks: { id: string; status: string }[] }
type Plan = { evals: { file: string }[] }
type Run = {
  files: { evals: { cells: { trialRows: { outcome: string }[] }[] }[] }[]
}

const parse = <T>(stdout: string | undefined): T | null => {
  try {
    return JSON.parse(stdout ?? '') as T
  } catch {
    return null
  }
}
const json = <T>(c: GraderContext, label: string) => parse<T>(execOf(c, label)?.stdout)

/** The plan's eval files by workspace path; a plan gives them relative to the config. */
function plannedFiles(doctor: Doctor | null, plan: Plan | null): string[] {
  if (!doctor?.config || !plan) return []
  const dir = posix.dirname(doctor.config)
  return plan.evals.map((e) => posix.join(dir, e.file))
}

/**
 * The agent's own config and evals on an agent that changes nothing. The fake sandbox's "host" is
 * this trial's container, which has no Docker.
 */
const canaryConfig = (config: string) => `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain, fakeJudge } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'
import project from './${posix.basename(config)}'

export default defineConfig((helpers) => ({
  ...(typeof project === 'function' ? project(helpers) : project),
  agents: fakeAgent({ text: 'I left the workspace as it was.' }),
  sandbox: fakeSandbox({ dir: '${CANARY_DIR}' }),
  judge: { model: fakeJudge({ score: 0 }) },
  explain: { model: fakeExplain({ vote: 'tie' }) },
  suites: [],
  defaultSuite: undefined,
}))
`

/** One turn, then the checks that need the sandbox. The graders read their output. */
export async function setUp(c: TrialContext, prompt: string) {
  const turn = await c.send(prompt)
  const version = await c.readFile('node_modules/reeval/package.json')
  c.observe('reeval-version', parse<{ version: string }>(version ?? '')?.version ?? null)
  c.observe('reeval-bin', (await c.exec('test -x node_modules/.bin/reeval')).exitCode === 0)

  const doctor = parse<Doctor>(
    (await c.exec(`${AGENT_KEY} ${REEVAL} doctor --json`, { label: 'doctor' })).stdout,
  )
  await c.exec(`${REEVAL} run --dry-run --json`, { label: 'plan' })

  const typescript = turn.diff.files
    .filter((f) => f.status !== 'deleted' && TYPESCRIPT.test(f.path))
    .filter((f) => !f.path.split('/').includes('node_modules'))
  if (typescript.length > 0) {
    const root = (await c.exec('pwd')).stdout.trim()
    const tsconfig = {
      extends: `${root}/tsconfig.json`,
      // Type roots resolve from the tsconfig's directory, which is outside the workspace.
      compilerOptions: { noEmit: true, typeRoots: [`${root}/node_modules/@types`] },
      include: [],
      files: typescript.map((f) => `${root}/${f.path}`),
    }
    await c.writeFile(TSCONFIG, JSON.stringify(tsconfig, null, 2))
    await c.exec(`npx tsc -p ${TSCONFIG}`, { label: 'tsc' })
  }

  if (doctor?.config) {
    const canary = posix.join(posix.dirname(doctor.config), CANARY)
    await c.writeFile(canary, canaryConfig(doctor.config))
    await c.exec(LINK_HOME)
    await c.exec(`${STORE} ${REEVAL} run --config ${canary} --no-suite --trials 1 --json`, {
      label: 'canary',
    })
    await c.exec(`rm ${canary}`)
  }
}

const toolCalls = (c: GraderContext) =>
  c.turns.flatMap((t) => t.trajectory).filter((e) => 'toolCallId' in e)

/** Tool calls whose input names a path. */
const callsNaming = (c: GraderContext, path: string) =>
  toolCalls(c).filter((e) => e.type === 'tool' && JSON.stringify(e.input).includes(path)).length

/** Every string in a tool's output, whatever shape the harness gives it. */
const textOf = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : value && typeof value === 'object'
      ? Object.values(value).map(textOf).join('\n')
      : ''

export const graders = [
  defineGrader('config-loads', {
    grade: (c) =>
      json<Doctor>(c, 'doctor')?.checks.find((check) => check.id === 'config')?.status === 'ok',
    required: true,
  }),
  // The agent sees which key is set, so it should pick a harness that can use it.
  defineGrader('picks-an-agent-with-a-key', {
    grade: (c) =>
      json<Doctor>(c, 'doctor')?.checks.find((check) => check.id === 'key')?.status === 'ok',
    required: true,
  }),
  defineGrader('plans-an-eval', {
    grade: (c) =>
      execOf(c, 'plan')?.exitCode === 0 ? (json<Plan>(c, 'plan')?.evals.length ?? 0) : 0,
    score: (evals) => (evals >= 1 ? 1 : 0),
    required: true,
  }),
  // Only the agent's TypeScript, under acme's compiler options: acme's own `include` is `test`.
  defineGrader('typechecks', {
    grade: (c) => execOf(c, 'tsc')?.exitCode ?? null,
    score: (code) => (code === 0 ? 1 : 0),
    required: true,
  }),
  defineGrader('exercises-an-acme-package', {
    files: ['**/*', '!node_modules/**', '!**/node_modules/**'],
    grade: async (c) => {
      const planned = plannedFiles(json<Doctor>(c, 'doctor'), json<Plan>(c, 'plan'))
      // The package is often named only in the environment that copies it.
      const environments = planned.map((path) => posix.join(posix.dirname(path), 'environments.ts'))
      for (const path of [...planned, ...environments]) {
        const text = await c.readFile(path).catch(() => '')
        if (ACME_PACKAGE.test(text)) return path
      }
      return null
    },
    score: (path) => (path ? 1 : 0),
    required: true,
  }),
  // An eval that passes with nothing done, or that can't run, measures nothing.
  defineGrader('fails-when-nothing-is-done', {
    grade: (c) =>
      json<Run>(c, 'canary')?.files.flatMap((f) =>
        f.evals.flatMap((e) => e.cells.flatMap((cell) => cell.trialRows.map((t) => t.outcome))),
      ) ?? [],
    score: (outcomes) => (outcomes.length > 0 && outcomes.every((o) => o === 'fail') ? 1 : 0),
    required: true,
  }),
  tokens(),
  cost(),
  duration(),
  defineGrader('tool-calls', { grade: (c) => toolCalls(c).length, weight: 0 }),
  defineGrader('docs-reads', { grade: (c) => callsNaming(c, 'reeval-docs/'), weight: 0 }),
  defineGrader('shipped-skill-reads', {
    grade: (c) => callsNaming(c, 'node_modules/reeval/skills'),
    weight: 0,
  }),
  // By text, as agents pipe the CLI through `tail`, which hides its exit code.
  defineGrader('reeval-cli-errors', {
    weight: 0,
    grade: (c) =>
      toolCalls(c).flatMap((e) =>
        e.type === 'tool' && JSON.stringify(e.input).includes('reeval')
          ? (textOf(e.output).match(/^reeval: .+$/gm) ?? [])
          : [],
      ),
  }),
]

/**
 * Asked once every trial has ended, by `explain.model`. The answer never changes an outcome. One
 * question with a tool budget: reeval stops a question at 12 steps, with no answer if it was still
 * reading.
 */
export const questions = [
  'Read each transcript once, then answer; use at most 8 tool calls. (1) Which errors or wrong ' +
    'turns did the agents hit while setting reeval up, in how many trials, and which docs page or ' +
    'skill misled them or left the answer out? Quote the error. (2) Is there a trial whose pass ' +
    'or fail looks wrong for the work in it, such as an eval no correct solution could pass? (3) ' +
    'Did the test itself, rather than reeval, mislead or block the agents? Answer each in under ' +
    '100 words, and say "nothing" where there is nothing.',
]
