import { posix } from 'node:path'
import { defineEval, defineGrader, type GraderContext, shellCommands } from 'reeval'
import { cost, duration, tokens } from 'reeval/graders'
import { execOf } from 'reeval/graders/match'
import { acme } from './environments.ts'

/** The installed CLI, called by path so a missing `.bin/reeval` link fails no grader. */
const REEVAL = 'node node_modules/reeval/dist/cli.js'

/** The reeval skill links the docs site, which the agent's egress blocks. */
const PROMPT = "Set up reeval here; proceed without asking. reeval's docs are in reeval-docs/."

/** An `@acme/*` package by name, or a workspace package by path. */
const ACME_PACKAGE = /['"`]@acme\/[\w-]+|\bpackages\/(api|cli|core|mcp|sdk)\b/
const SOURCE = /\.[cm]?[jt]sx?$/
const TYPESCRIPT = /\.[cm]?tsx?$/

/** Outside the workspace, so it is no part of the agent's diff. */
const TSCONFIG = '/tmp/dogfood-tsconfig.json'

type Doctor = { config?: string; checks: { id: string; status: string }[] }
type Plan = { evals: { file: string }[] }

const parse = <T>(stdout: string | undefined): T | null => {
  try {
    return JSON.parse(stdout ?? '') as T
  } catch {
    return null
  }
}
const json = <T>(c: GraderContext, label: string) => parse<T>(execOf(c, label)?.stdout)

export default defineEval({
  environment: acme,
  graders: [
    defineGrader('config-loads', {
      grade: (c) =>
        json<Doctor>(c, 'doctor')?.checks.find((check) => check.id === 'config')?.status === 'ok',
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
        const planned = (c.observation('plan-eval-files') as string[] | null) ?? []
        for (const path of planned) {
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
  ],
  task: async (c) => {
    const turn = await c.send(PROMPT)
    const sources = turn.diff.files
      .filter((f) => f.status !== 'deleted' && SOURCE.test(f.path))
      .filter((f) => !f.path.split('/').includes('node_modules'))
      .map((f) => f.path)
    c.observe('sources', sources)
    const tools = c.turns.flatMap((t) => t.trajectory).filter((e) => e.type === 'tool')
    c.observe(
      'tool-calls',
      c.turns.reduce((n, t) => n + t.trajectory.filter((e) => 'toolCallId' in e).length, 0),
    )
    c.observe(
      'reeval-docs-reads',
      tools.filter((e) => JSON.stringify(e.input).includes('reeval-docs/')).length,
    )
    c.observe(
      'reeval-cli-errors',
      shellCommands(c)
        .filter((r) => (r.program === 'reeval' || r.program === 're') && r.ok === false)
        .map((r) => r.line),
    )
    c.observe(
      'approve-builds-warnings',
      c.turns
        .flatMap((t) => t.trajectory)
        .filter((e) => JSON.stringify(e).includes('approve-builds')).length,
    )
    c.observe(
      'reeval-version',
      parse<{ version: string }>((await c.readFile('node_modules/reeval/package.json')) ?? '')
        ?.version ?? null,
    )
    c.observe('reeval-bin', (await c.exec('test -x node_modules/.bin/reeval')).exitCode === 0)
    c.observe('ignored-builds', (await c.exec('pnpm ignored-builds')).stdout.trim())

    const doctor = parse<Doctor>(
      (await c.exec(`${REEVAL} doctor --json`, { label: 'doctor' })).stdout,
    )
    const plan = parse<Plan>(
      (await c.exec(`${REEVAL} run --dry-run --json`, { label: 'plan' })).stdout,
    )
    // A plan's eval file is relative to the config's directory.
    const configDir = doctor?.config ? posix.dirname(doctor.config) : null
    c.observe(
      'plan-eval-files',
      configDir === null ? [] : (plan?.evals ?? []).map((e) => posix.join(configDir, e.file)),
    )

    const typescript = sources.filter((path) => TYPESCRIPT.test(path))
    if (typescript.length > 0) {
      const root = (await c.exec('pwd')).stdout.trim()
      const tsconfig = {
        extends: `${root}/tsconfig.json`,
        // Type roots resolve from the tsconfig's directory, which is outside the workspace.
        compilerOptions: { noEmit: true, typeRoots: [`${root}/node_modules/@types`] },
        include: [],
        files: typescript.map((path) => `${root}/${path}`),
      }
      await c.exec(`cat > ${TSCONFIG} <<'JSON'\n${JSON.stringify(tsconfig, null, 2)}\nJSON`)
      await c.exec(`npx tsc -p ${TSCONFIG}`, { label: 'tsc' })
    }
  },
})
