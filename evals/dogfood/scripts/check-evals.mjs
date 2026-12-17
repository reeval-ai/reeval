// Can each eval the agents wrote tell done from not done? Runs after a dogfood run, on the host
// and free: rebuilds each trial's final workspace in a temporary directory and runs its evals in
// real Docker with two fake agents. One changes nothing, and every trial must fail. The other
// writes evals/solution/, and at least one must pass. The trial can't check this itself: its
// container has no Docker, and an eval may grade in a `docker()` sandbox of its own.
//
// This loads config the agents wrote into a process on the host. Run it where no secret is in
// reach: the child gets no key from the environment, an empty home directory and `CI`, so reeval
// loads no saved key or sign-in for it, but its code could still read a file by its path.
//
// Usage: node evals/dogfood/scripts/check-evals.mjs [run id] [--runs <dir>] [--json <file>]
//   run id   default: the latest run
//   --runs   the folder of runs, default evals/dogfood/.reeval/runs; CI passes the recorded copy
//   --json   also write each trial's result, for report.mjs
// Needs `pnpm build`. Exits 1 when an eval can't tell the two apart, or there is nothing to check.
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const DOGFOOD = resolve(import.meta.dirname, '..')
const REEVAL = resolve(DOGFOOD, '../../packages/reeval')
// Matches the `!reeval.config.*` that environments copying the workspace leave out.
const PROBE = 'reeval.config.dogfood-probe.ts'
const KEPT_ENV = ['PATH', 'TMPDIR']

const dirs = (path) =>
  readdirSync(path, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()

/** The files under `dir`. A link is skipped: it could point anywhere on the host. */
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return walk(path)
    return entry.isFile() ? [path] : []
  })

/** The config `reeval doctor` found in the trial. */
function configOf(trial) {
  try {
    const execs = readFileSync(join(trial, 'execs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse)
    return JSON.parse(execs.find((e) => e.label === 'doctor').stdout).config
  } catch {
    return undefined
  }
}

/**
 * The trial's lockfile names the tarball in its container. The eval's own sandbox has none, so
 * `reeval` becomes the published package, as it is for a user.
 */
function usePublished(workspace, { tarball, integrity }) {
  for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
    const path = join(workspace, name)
    if (!existsSync(path)) continue
    const text = readFileSync(path, 'utf8')
      .replace(
        /\{integrity: [^,}]+, tarball: file:[^}]*reeval\.tgz\}/g,
        `{integrity: ${integrity}, tarball: ${tarball}}`,
      )
      .replace(/file:[^\s'",)}:]*reeval\.tgz/g, tarball)
    writeFileSync(path, text)
  }
}

const probeConfig = (config, agent, judgeScore) => `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain, fakeJudge } from 'reeval/judge'
import project from './${posix.basename(config)}'

export default defineConfig((helpers) => ({
  ...(typeof project === 'function' ? project(helpers) : project),
  agents: fakeAgent(${JSON.stringify(agent)}),
  judge: { model: fakeJudge({ score: ${judgeScore} }) },
  explain: { model: fakeExplain({ vote: 'tie' }) },
  suites: [],
  defaultSuite: undefined,
}))
`

/** Every trial's outcome and what went wrong in it, and the output to read for more. */
function probe(workspace, config, label, agent, judgeScore) {
  const path = posix.join(posix.dirname(config), PROBE)
  writeFileSync(join(workspace, path), probeConfig(config, agent, judgeScore))
  let run
  try {
    run = spawnSync(
      process.execPath,
      [
        join(REEVAL, 'dist/cli.js'),
        'run',
        '--config',
        path,
        '--no-suite',
        '--trials',
        '1',
        '--json',
      ],
      {
        cwd: workspace,
        encoding: 'utf8',
        env: childEnv,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15 * 60_000,
      },
    )
  } finally {
    rmSync(join(workspace, path))
  }
  const log = `${workspace}.${label}.log`
  writeFileSync(log, `${run.stderr}\n${run.stdout}`)
  try {
    const trials = JSON.parse(run.stdout).files.flatMap((f) =>
      f.evals.flatMap((e) => e.cells.flatMap((c) => c.trialRows)),
    )
    return {
      outcomes: trials.map((t) => t.outcome),
      reasons: trials.map((t) => t.whatHappened).filter(Boolean),
      log,
    }
  } catch {
    return { outcomes: [], reasons: [], log }
  }
}

const show = ({ outcomes }) => outcomes.join(', ') || 'did not run'

function check(trial, workspace, published) {
  const config = configOf(trial)
  if (!config) return { ok: false, why: 'reeval doctor found no config' }
  if (!/\.[cm]?[jt]s$/.test(config)) return { ok: false, why: `can't load ${config} into a probe` }
  mkdirSync(workspace, { recursive: true })
  execFileSync('tar', ['-xzf', join(trial, 'workspace.tar.gz'), '-C', workspace])
  usePublished(workspace, published)
  mkdirSync(join(workspace, 'node_modules'), { recursive: true })
  symlinkSync(REEVAL, join(workspace, 'node_modules/reeval'))

  const solution = join(workspace, 'evals/solution')
  const isDir = (path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
  if (!isDir(join(workspace, 'evals')) || !isDir(solution))
    return { ok: false, why: 'no evals/solution/ directory' }
  const write = Object.fromEntries(
    walk(solution).map((path) => [relative(solution, path), readFileSync(path, 'utf8')]),
  )
  const nothing = probe(
    workspace,
    config,
    'nothing',
    { text: 'I left the workspace as it was.' },
    0,
  )
  const solved = probe(
    workspace,
    config,
    'solution',
    { script: [[{ write }, { reply: 'Done.' }]] },
    1,
  )
  return {
    // `some` for the solution: `init` may leave its example eval, which the solution isn't for.
    ok:
      nothing.outcomes.length > 0 &&
      nothing.outcomes.every((o) => o === 'fail') &&
      solved.outcomes.includes('pass'),
    why: `nothing done: ${show(nothing)}; solution: ${show(solved)}`,
    reasons: solved.reasons,
    logs: [nothing.log, solved.log],
  }
}

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { runs: { type: 'string' }, json: { type: 'string' } },
})
const RUNS = resolve(options.runs ?? join(DOGFOOD, '.reeval/runs'))
const id = positionals[0] ?? (existsSync(RUNS) ? dirs(RUNS).at(-1) : undefined)
if (!id || !existsSync(join(RUNS, id))) {
  console.error(`no run ${id ?? ''} in ${RUNS}`)
  process.exit(1)
}
const response = await fetch('https://registry.npmjs.org/reeval/latest')
if (!response.ok) throw new Error(`the npm registry answered ${response.status} for reeval`)
const published = (await response.json()).dist

const out = mkdtempSync(join(tmpdir(), 'dogfood-check-'))
const home = join(out, '.home')
mkdirSync(home)
// The child's Docker is the daemon this one uses: without the home directory it can't read the
// current context from Docker's config.
const dockerHost =
  process.env.DOCKER_HOST ??
  execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
    encoding: 'utf8',
  }).trim()
const childEnv = {
  ...Object.fromEntries(KEPT_ENV.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  CI: '1',
  DOCKER_HOST: dockerHost,
}
console.log(`${id}\nworkspaces and logs: ${out}`)
const record = JSON.parse(readFileSync(join(RUNS, `${id}.json`), 'utf8'))
const results = []
for (const evalDir of dirs(join(RUNS, id)))
  for (const cell of dirs(join(RUNS, id, evalDir)).filter((name) => name !== 'questions'))
    for (const n of dirs(join(RUNS, id, evalDir, cell))) {
      const trial = join(RUNS, id, evalDir, cell, n)
      if (!existsSync(join(trial, 'workspace.tar.gz'))) continue
      const { id: evalId, trials } = record.evals.find((e) => e.slug === evalDir)
      const name = `${evalId}-${n}`
      const { ok, why, reasons, logs } = check(trial, join(out, evalDir, cell, n), published)
      results.push({
        eval: evalId,
        trial: Number(n),
        graders: trials.find((t) => t.n === Number(n)).outcome === 'pass',
        ok,
        why: [why, ...(ok ? [] : (reasons ?? []))].join('\n'),
      })
      console.log(`${ok ? 'ok  ' : 'BAD '} ${name.padEnd(10)} ${why}`)
      if (!ok && logs) console.log([...reasons, ...logs].map((line) => `       ${line}`).join('\n'))
    }
const good = results.filter((r) => r.ok).length
console.log(`${good}/${results.length} evals tell a solution from no work`)
if (options.json) writeFileSync(options.json, JSON.stringify({ runId: id, results }, null, 2))
process.exit(results.length > 0 && good === results.length ? 0 : 1)
