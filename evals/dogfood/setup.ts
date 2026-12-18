import { posix } from 'node:path'
import { defineGrader, type GraderContext, type TrialContext } from 'reeval'
import { cost, duration, tokens } from 'reeval/graders'
import { execOf } from 'reeval/graders/match'

/**
 * Names the eval as part of the job: told only to set reeval up, an agent can stop at `init`. The
 * solution is plain files, as the docs don't show how to write a fake agent.
 */
export const PROMPT =
  "Set up reeval here and write one eval for this repo's code; proceed without asking. Put a " +
  "correct solution to the eval's task in evals/solution/: each file it adds or changes, in full, " +
  "at its path in the eval's workspace."

/** The installed CLI, called by path so a missing `.bin/reeval` link fails no grader. */
const REEVAL = 'node node_modules/reeval/dist/cli.js'

/** An `@acme/*` package by name, or a workspace package by path. */
const ACME_PACKAGE = /(?<![\w.-])@acme\/[\w-]+|\bpackages\/(api|cli|core|mcp|sdk)\b/

/** Outside the workspace, so it is no part of the agent's diff. */
const TSCONFIG = '~/dogfood-tsconfig.json'

/** The key the agent had. Commands the trial runs don't get it, and doctor only looks for a value. */
const AGENT_KEY = 'ANTHROPIC_API_KEY=placeholder'

type Doctor = { config?: string; checks: { id: string; status: string }[] }
type Plan = { evals: { file: string; skip: string | null; cells: unknown[] }[] }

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

/** One turn, then the checks that need the sandbox. The graders read their output. */
export async function setUp(c: TrialContext, prompt: string) {
  await c.send(prompt)
  const version = await c.readFile('node_modules/reeval/package.json')
  c.observe('reeval-version', parse<{ version: string }>(version ?? '')?.version ?? null)
  c.observe('reeval-bin', (await c.exec('test -x node_modules/.bin/reeval')).exitCode === 0)

  const doctor = parse<Doctor>(
    (await c.exec(`${AGENT_KEY} ${REEVAL} doctor --json`, { label: 'doctor' })).stdout,
  )
  const plan = parse<Plan>(
    (await c.exec(`${REEVAL} run --dry-run --json`, { label: 'plan' })).stdout,
  )
  const root = (await c.exec('pwd')).stdout.trim()

  const planned = plannedFiles(doctor, plan)
  if (doctor?.config && planned.length > 0) {
    const tsconfig = {
      extends: `${root}/tsconfig.json`,
      // Type roots resolve from the tsconfig's directory, which is outside the workspace.
      compilerOptions: { noEmit: true, typeRoots: [`${root}/node_modules/@types`] },
      include: [],
      // And what they import. Not every file the agent wrote: the imports of a hidden test or a
      // solution resolve in the eval's workspace, not here.
      files: [doctor.config, ...planned]
        .filter((path) => /\.[cm]?tsx?$/.test(path))
        .map((path) => `${root}/${path}`),
    }
    await c.writeFile(TSCONFIG, JSON.stringify(tsconfig, null, 2))
    await c.exec(`npx tsc -p ${TSCONFIG}`, { label: 'tsc' })
  }
}

const toolCalls = (c: GraderContext) =>
  c.turns.flatMap((t) => t.trajectory).filter((e) => 'toolCallId' in e)

/** Tool calls whose input names a path. */
const callsNaming = (c: GraderContext, path: string) =>
  toolCalls(c).filter((e) => e.type === 'tool' && (JSON.stringify(e.input) ?? '').includes(path))
    .length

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
    grade: (c) => {
      // One per key: a missing one fails for a planned harness and warns for a suite's.
      const keys = json<Doctor>(c, 'doctor')?.checks.filter((check) => check.id === 'key') ?? []
      return keys.some((k) => k.status === 'ok') && keys.every((k) => k.status !== 'fail')
    },
    required: true,
  }),
  defineGrader('plans-an-eval', {
    grade: (c) =>
      execOf(c, 'plan')?.exitCode === 0
        ? (json<Plan>(c, 'plan')?.evals.filter((e) => !e.skip && e.cells.length > 0).length ?? 0)
        : 0,
    score: (evals) => (evals >= 1 ? 1 : 0),
    required: true,
  }),
  // Only the agent's config and evals, under acme's compiler options: acme's own `include` is `test`.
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
        e.type === 'tool' && (JSON.stringify(e.input) ?? '').includes('reeval')
          ? (textOf(e.output).match(/^reeval: .+$/gm) ?? [])
          : [],
      ),
  }),
]

/**
 * Asked once every trial has ended, by `explain.model`. The answer never changes an outcome. One
 * question with a tool budget: reeval stops a question at 12 steps, with no answer if it was still
 * reading. CI asks none: a question that runs out of steps costs as much as four trials (#1300).
 */
export const questions =
  process.env.CI && process.env.CI !== 'false'
    ? []
    : [
        'Read each transcript once, then answer; use at most 8 tool calls. (1) Which errors or wrong ' +
          'turns did the agents hit while setting reeval up, in how many trials, and which docs page or ' +
          'skill misled them or left the answer out? Quote the error. (2) Is there a trial whose pass ' +
          'or fail looks wrong for the work in it, such as an eval no correct solution could pass? (3) ' +
          'Did the test itself, rather than reeval, mislead or block the agents? Answer each in under ' +
          '100 words, and say "nothing" where there is nothing.',
      ]
