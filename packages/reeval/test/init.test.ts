// `reeval init`: from an empty directory to a project that plans on every real agent it offers, with
// an environment its eval runs in (or, --bare, the config alone), rendering a file tree and
// auto-installing dependencies. In a project with a config it stops before asking; otherwise it
// only adds, merging into or skipping what's there, and a second run changes nothing.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { describe, test } from 'node:test'
import { UsageError } from '../src/errors.ts'
import { agentFor } from '../src/harness/agents.ts'
import {
  askHarness,
  configSource,
  type DependencyInstaller,
  defaultInstall,
  detectPackageManager,
  helloWorldConfigSource,
  helloWorldEvalSource,
  INIT_HARNESSES,
  type InitAction,
  type InitIO,
  initCommand,
  initHelloWorldCommand,
  type PackageManager,
  planHelloWorld,
  planInit,
  renderInitTree,
} from '../src/init.ts'
import { noSignals, pkgRoot, runCli, tempDir } from './helpers.ts'

const { name: pkg, version } = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))

/** An empty directory where `import '<pkg>'` resolves to this package, as after an install. */
async function empty(name: string, sub = '') {
  const root = tempDir(name)
  await mkdir(join(root, 'node_modules', ...pkg.split('/').slice(0, -1)), { recursive: true })
  await symlink(pkgRoot, join(root, 'node_modules', pkg), 'dir')
  const dir = join(root, sub)
  return { root, dir, read: (path: string) => readFileSync(join(dir, path), 'utf8') }
}

const FILES = [
  'reeval.config.ts',
  'evals/environments.ts',
  'evals/greet.eval.ts',
  '.gitignore',
  'package.json',
  'tsconfig.json',
]
const BARE = ['reeval.config.ts', '.gitignore', 'package.json']
const HELLO_WORLD = ['reeval.config.ts', 'evals/hello-world.eval.ts', '.gitignore', 'package.json']

const planOf = async (dir: string, args: string[] = []) => {
  const r = await runCli(dir, ['run', '--dry-run', '--json', ...args])
  assert.equal(r.code, 0, r.stderr)
  return JSON.parse(r.stdout)
}

/** A fake package manager binary on PATH so CLI tests verify auto-install without network I/O. */
async function fakePmOnPath(
  name: 'npm' | 'pnpm' | 'yarn' | 'bun',
  mode: 'ok' | 'fail' | 'pnpm-err' | 'hang',
  logFile?: string,
) {
  const bin = tempDir(`init-${name}-${mode}`)
  const logLine = logFile
    ? `require('node:fs').appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), pid: process.pid }) + '\\n');\n`
    : ''
  const script =
    mode === 'ok'
      ? `${logLine}process.exit(0)\n`
      : mode === 'pnpm-err'
        ? `${logLine}process.stdout.write('Scope: all 1 workspace projects\\n'); process.stderr.write('ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/reeval: Not Found\\n'); process.exit(1)\n`
        : mode === 'hang'
          ? `${logLine}setInterval(() => {}, 10_000)\n`
          : `${logLine}process.stderr.write('${name} error: offline registry\\n'); process.exit(1)\n`
  await writeFile(join(bin, `${name}.cjs`), script)
  await writeFile(join(bin, name), `#!/bin/sh\nexec node "$(dirname "$0")/${name}.cjs" "$@"\n`)
  await chmod(join(bin, name), 0o755)
  await writeFile(join(bin, `${name}.cmd`), `@node "%~dp0${name}.cjs" %*\r\n`)
  return { PATH: `${bin}${delimiter}${process.env.PATH}` }
}

function captureIo(
  cwd: string,
  options: {
    install?: DependencyInstaller
    env?: NodeJS.ProcessEnv
    input?: Readable & { isTTY?: boolean }
  } = {},
): { io: InitIO; stdout: () => string } {
  const lines: string[] = []
  const output = new Writable({
    write: (_chunk, _enc, done) => done(),
  })
  return {
    io: {
      out: (line) => lines.push(line),
      input: options.input ?? Object.assign(Readable.from([]), { isTTY: false }),
      output,
      cwd,
      env: options.env ?? {},
      install: options.install,
    },
    stdout: () => `${lines.join('\n')}\n`,
  }
}

/** A config on the fake agent and sandbox, for checking the scaffolded eval passes without keys. */
const fakeConfig = `import { defineConfig } from '${pkg}'
import { fakeAgent } from '${pkg}/agent'
import { fakeSandbox } from '${pkg}/sandbox'

export default defineConfig({
  include: ['evals/**/*.eval.ts'],
  agents: fakeAgent({
    files: { 'greet.js': 'export const greet = (name) => \`Hello, \${name}!\`\\n' },
  }),
  sandbox: fakeSandbox(),
})
`

describe('renderInitTree', () => {
  test('renders nested directories and files with box-drawing characters and no descriptions', () => {
    const actions: InitAction[] = [
      { path: 'reeval.config.ts', action: 'create', note: 'agent cursor:composer-2.5' },
      { path: 'evals/environments.ts', action: 'create', note: 'environment greeter' },
      { path: 'evals/greet.eval.ts', action: 'create', note: 'one eval' },
      { path: '.gitignore', action: 'create', note: 'node_modules/, .reeval/, .env*' },
      { path: 'package.json', action: 'create', note: 'script eval, devDependency reeval' },
      { path: 'tsconfig.json', action: 'create', note: 'for editors' },
    ]
    assert.deepEqual(renderInitTree(actions), [
      '├── evals/',
      '│   ├── environments.ts',
      '│   └── greet.eval.ts',
      '├── .gitignore',
      '├── package.json',
      '├── reeval.config.ts',
      '└── tsconfig.json',
    ])
  })

  test('renders vertical guides across deeply nested directories and handles Windows separators', () => {
    const actions: InitAction[] = [
      { path: 'a\\b\\c.ts', action: 'create', note: '' },
      { path: 'a/d.ts', action: 'create', note: '' },
      { path: 'z.ts', action: 'create', note: '' },
    ]
    assert.deepEqual(renderInitTree(actions), [
      '├── a/',
      '│   ├── b/',
      '│   │   └── c.ts',
      '│   └── d.ts',
      '└── z.ts',
    ])
  })

  test('marks non-create actions concisely in normal and --dry-run modes', () => {
    const actions: InitAction[] = [
      { path: 'reeval.config.ts', action: 'overwrite', note: 'agent cursor' },
      { path: 'evals/hello-world.eval.ts', action: 'skip', note: 'exists: left as it is' },
      { path: '.gitignore', action: 'update', note: '.env*' },
      { path: 'package.json', action: 'create', note: 'script eval' },
    ]
    assert.deepEqual(renderInitTree(actions), [
      '├── evals/',
      '│   └── hello-world.eval.ts (skipped)',
      '├── .gitignore (updated)',
      '├── package.json',
      '└── reeval.config.ts (overwritten)',
    ])
    assert.deepEqual(renderInitTree(actions, { dry: true }), [
      '├── evals/',
      '│   └── hello-world.eval.ts (skip)',
      '├── .gitignore (update)',
      '├── package.json',
      '└── reeval.config.ts (overwrite)',
    ])
  })
})

describe('detectPackageManager', () => {
  test('detects lockfiles in dir or ancestors', async () => {
    const cases: Array<[string, PackageManager['name'], string, string]> = [
      ['pnpm-lock.yaml', 'pnpm', 'pnpm install', 'pnpm reeval'],
      ['yarn.lock', 'yarn', 'yarn install', 'yarn reeval'],
      ['bun.lock', 'bun', 'bun install', 'bunx reeval'],
      ['bun.lockb', 'bun', 'bun install', 'bunx reeval'],
      ['package-lock.json', 'npm', 'npm install', 'npx reeval'],
    ]
    for (const [lockfile, expected, install, exec] of cases) {
      const root = tempDir(`pm-lock-${lockfile}`)
      const nested = join(root, 'packages', 'sub')
      await mkdir(nested, { recursive: true })
      await writeFile(join(root, lockfile), '')
      const pm = detectPackageManager(nested, {})
      assert.equal(pm.name, expected, lockfile)
      assert.equal(pm.install, install, lockfile)
      assert.equal(pm.exec, exec, lockfile)
    }
  })

  test('detects package.json packageManager field before walking up to ancestor lockfiles', async () => {
    const root = tempDir('pm-field')
    await writeFile(join(root, 'package-lock.json'), '{}')
    const sub = join(root, 'app')
    await mkdir(sub, { recursive: true })
    await writeFile(
      join(sub, 'package.json'),
      JSON.stringify({ name: 'app', packageManager: 'pnpm@10.33.3+sha512.abc' }),
    )
    assert.equal(detectPackageManager(sub, {}).name, 'pnpm')

    const yarnDir = tempDir('pm-field-yarn')
    await writeFile(join(yarnDir, 'package.json'), JSON.stringify({ packageManager: 'yarn@4.5.0' }))
    assert.equal(detectPackageManager(yarnDir, {}).name, 'yarn')

    const bunDir = tempDir('pm-field-bun')
    await writeFile(join(bunDir, 'package.json'), JSON.stringify({ packageManager: 'bun@1.2.0' }))
    assert.equal(detectPackageManager(bunDir, {}).name, 'bun')
  })

  test('falls back to npm_config_user_agent and then npm', () => {
    const dir = tempDir('pm-ua')
    assert.equal(
      detectPackageManager(dir, {
        npm_config_user_agent: 'pnpm/10.33.3 npm/? node/v24.0.0 linux x64',
      }).name,
      'pnpm',
    )
    assert.equal(
      detectPackageManager(dir, {
        npm_config_user_agent: 'yarn/4.5.0 npm/? node/v24.0.0 darwin arm64',
      }).name,
      'yarn',
    )
    assert.equal(
      detectPackageManager(dir, {
        npm_config_user_agent: 'bun/1.2.4 npm/? node/v24.0.0 linux x64',
      }).name,
      'bun',
    )
    assert.equal(
      detectPackageManager(dir, {
        npm_config_user_agent: 'npm/10.9.2 node/v24.0.0 linux x64',
      }).name,
      'npm',
    )
    assert.equal(detectPackageManager(dir, {}).name, 'npm')
  })

  test('ignores unreadable or directory package.json entries in ancestor directories', async () => {
    const root = tempDir('pm-bad-pkg-dir')
    await mkdir(join(root, 'package.json'))
    const sub = join(root, 'child')
    await mkdir(sub, { recursive: true })
    assert.equal(
      detectPackageManager(sub, { npm_config_user_agent: 'pnpm/10.33.3 npm/?' }).name,
      'pnpm',
    )
  })
})

describe('defaultInstall', () => {
  test('surfaces ERR_PNPM_* lines in failure details and aborts cleanly on timeout', async () => {
    const pnpmDir = tempDir('default-install-pnpm-err')
    const pnpmPm = detectPackageManager(pnpmDir, { npm_config_user_agent: 'pnpm/10.33.3 npm/?' })
    const errResult = await defaultInstall(pnpmPm, pnpmDir, {
      env: await fakePmOnPath('pnpm', 'pnpm-err'),
    })
    assert.equal(errResult.ok, false)
    if (!errResult.ok) {
      assert.match(errResult.detail, /exit 1: ERR_PNPM_FETCH_404/)
    }

    const hangDir = tempDir('default-install-timeout')
    const logFile = join(hangDir, 'hang.log')
    const npmPm = detectPackageManager(hangDir, {})
    const timedOut = await defaultInstall(npmPm, hangDir, {
      env: await fakePmOnPath('npm', 'hang', logFile),
      timeoutMs: 150,
    })
    assert.equal(timedOut.ok, false)
    if (!timedOut.ok) {
      assert.match(timedOut.detail, /timed out after 1s; run npm install manually/)
    }
    const logged = JSON.parse(readFileSync(logFile, 'utf8').trim()) as { pid: number }
    assert.throws(() => process.kill(logged.pid, 0), 'timed-out child process was killed')
  })

  test('kills the child package manager on SIGINT/SIGTERM without leaving an orphan', {
    skip: noSignals,
  }, async () => {
    const p = await empty('default-install-signal')
    const logFile = join(p.root, 'sig.log')
    const env = await fakePmOnPath('npm', 'hang', logFile)
    let cliPid = 0
    let poll: ReturnType<typeof setInterval> | undefined
    try {
      const result = await runCli(p.dir, ['init', '--yes', '--bare'], {
        env,
        onOutput: (stdout, pid) => {
          if (!stdout.includes('Installing dependencies with npm...')) return false
          cliPid = pid
          poll = setInterval(() => {
            if (!existsSync(logFile)) return
            clearInterval(poll)
            try {
              process.kill(cliPid, 'SIGTERM')
            } catch {}
          }, 20)
          return true
        },
        deadlineMs: 5_000,
      })
      assert.equal(result.code, null, 'CLI terminated by SIGTERM')
    } finally {
      clearInterval(poll)
    }
    assert.ok(cliPid > 0)
    const logged = JSON.parse(readFileSync(logFile, 'utf8').trim()) as { pid: number }
    assert.throws(() => process.kill(logged.pid, 0), 'child package manager exited on SIGTERM')
  })
})

describe('reeval init', () => {
  test('an empty directory, --yes: an environment and an eval in it that passes', async () => {
    const p = await empty('init-yes')
    const init = await runCli(p.dir, ['init', '--yes'], { env: await fakePmOnPath('npm', 'ok') })
    assert.equal(init.code, 0, init.stderr)
    assert.equal(
      init.stdout,
      [
        'reeval init · .',
        '├── evals/',
        '│   ├── environments.ts',
        '│   └── greet.eval.ts',
        '├── .gitignore',
        '├── package.json',
        '├── reeval.config.ts',
        '└── tsconfig.json',
        '',
        'Installing dependencies with npm...',
        '',
        'Next:',
        '  npx reeval doctor  checks Docker, sandbox image, and keys',
        '  npx reeval run     the eval on Cursor, with CURSOR_API_KEY in .env.local',
        '',
      ].join('\n'),
    )
    assert.doesNotMatch(init.stdout, /Docker is running|Docker isn't|image build/)
    assert.match(p.read('evals/environments.ts'), /export const greeter = defineEnvironment\(/)
    assert.match(p.read('evals/greet.eval.ts'), /import \{ greeter \} from '\.\/environments\.ts'/)
    assert.match(p.read('evals/greet.eval.ts'), /environment: greeter/)
    assert.match(p.read('evals/greet.eval.ts'), /export default defineEval/)
    assert.match(
      p.read('reeval.config.ts'),
      /^ {2}explain: \{ model: 'google\/gemini-3\.8-flash' \},$/m,
    )
    const dry = await runCli(p.dir, ['run', '--dry-run'])
    assert.equal(dry.code, 0, dry.stderr)
    const cell = (await planOf(p.dir)).evals[0]?.cells[0]
    assert.equal(cell?.environment, 'greeter')
    assert.deepEqual(cell?.files, ['package.json'])
    const manifest = JSON.parse(p.read('package.json'))
    assert.deepEqual(manifest.scripts, { eval: 'reeval run' })
    assert.deepEqual(manifest.devDependencies, { [pkg]: `^${version}` })
    assert.equal(
      p.read('.gitignore'),
      'node_modules/\n\n# reeval: scratch runs and debug data; local keys\n.reeval/\n.env*\n',
    )

    const real = await runCli(p.dir, ['run'])
    assert.equal(real.code, 2)
    assert.match(real.stderr, /Missing credentials: CURSOR_API_KEY/)
    await writeFile(join(p.dir, 'fake.config.ts'), fakeConfig)
    const run = await runCli(p.dir, ['run', '--config', 'fake.config.ts'])
    assert.equal(run.code, 0, run.stdout + run.stderr)
    assert.match(
      run.stdout,
      /^evals\/greet\.eval\.ts\n└─ · greet {2}100% \(1\/1\) {2}report-only$/m,
    )
  })

  test('--bare writes only the config and its essentials', async () => {
    const p = await empty('init-bare')
    const init = await runCli(p.dir, ['init', '--agent', 'codex', '--bare', '--no-install'])
    assert.equal(init.code, 0, init.stderr)
    assert.match(
      init.stdout,
      /^reeval init · \.\n├── \.gitignore\n├── package\.json\n└── reeval\.config\.ts\n\nSkipped dependency install \(--no-install\)\.\n\nNext:\n/,
    )
    assert.doesNotMatch(init.stdout, /environments\.ts|greet\.eval\.ts/)
    assert.ok(!existsSync(join(p.dir, 'evals')), 'no evals/ directory')
    assert.match(init.stdout, /run +the evals you write in evals\/ on Codex, with OPENAI_API_KEY/)
    assert.match(p.read('reeval.config.ts'), /include: \['evals\/\*\*\/\*\.eval\.ts'\]/)
    const again = await runCli(p.dir, ['init', '--agent', 'codex', '--bare'])
    assert.equal(again.code, 0, again.stderr)
    assert.match(
      again.stdout,
      /^reeval init · \.\n├── \.gitignore \(skipped\)\n├── package\.json \(skipped\)\n└── reeval\.config\.ts \(skipped\)\n\nNext:\n/,
    )
  })

  test("the config names the key of the analysis model's provider", () => {
    const keyLine = (src: string) =>
      src.match(/reeval explain describes a run with an LLM, using (.+)\.$/m)?.[1]
    assert.equal(keyLine(configSource(pkg, 'cursor')), 'GOOGLE_GENERATIVE_AI_API_KEY')
    const anthropic = configSource(pkg, 'cursor', 'anthropic/claude-sonnet-5')
    assert.equal(keyLine(anthropic), 'ANTHROPIC_API_KEY')
    assert.match(anthropic, /^ {2}explain: \{ model: 'anthropic\/claude-sonnet-5' \},$/m)
    assert.equal(keyLine(configSource(pkg, 'codex', 'openai/gpt-5.5')), 'OPENAI_API_KEY')
  })

  test('auto-install: runs detected PM, omits install on success, notes failure and keeps install in Next', async () => {
    // Auto-install succeeds with pnpm detected from lockfile.
    const pnpmDir = tempDir('init-auto-pnpm')
    await writeFile(join(pnpmDir, 'pnpm-lock.yaml'), '')
    const calls: Array<{ pm: PackageManager; dir: string }> = []
    const okCap = captureIo(pnpmDir, {
      install: async (pm, dir) => {
        calls.push({ pm, dir })
        return { ok: true }
      },
    })
    assert.equal(await initCommand({ yes: true, bare: true }, [], okCap.io), 0)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.pm.name, 'pnpm')
    assert.equal(calls[0]?.dir, pnpmDir)
    assert.match(okCap.stdout(), /\n\nInstalling dependencies with pnpm\.\.\.\n\nNext:\n/)
    assert.doesNotMatch(okCap.stdout(), /pnpm install/)
    assert.match(okCap.stdout(), /pnpm reeval doctor +checks Docker, sandbox image, and keys/)

    // Auto-install fails: surfaces concise note and keeps `<pm> install` in Next.
    const failDir = tempDir('init-auto-fail')
    await writeFile(join(failDir, 'yarn.lock'), '')
    const failCap = captureIo(failDir, {
      install: async () => ({ ok: false, detail: 'exit 1: network unreachable' }),
    })
    assert.equal(await initCommand({ yes: true, bare: true }, [], failCap.io), 0)
    assert.match(
      failCap.stdout(),
      /\n\nInstalling dependencies with yarn\.\.\.\nCould not install dependencies \(exit 1: network unreachable\)\.\n\nNext:\n {2}yarn install\n {2}yarn reeval doctor/,
    )

    // CLI end-to-end: spawns detected package manager and handles failure gracefully.
    const cliFail = await empty('init-cli-install-fail')
    const logFile = join(cliFail.root, 'pm.log')
    const r = await runCli(cliFail.dir, ['init', '--yes', '--bare'], {
      env: await fakePmOnPath('npm', 'fail', logFile),
    })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /Could not install dependencies \(exit 1: npm error: offline registry\)/)
    assert.match(r.stdout, /\n\nNext:\n {2}npm install\n {2}npx reeval doctor/)
    const logged = JSON.parse(readFileSync(logFile, 'utf8').trim())
    assert.equal(logged.cwd, cliFail.dir)
    assert.deepEqual(logged.argv, ['install'])
  })

  test('skips auto-install when already installed, with --no-install, or with --dry-run', async () => {
    // Already installed (listed in package.json AND in node_modules): no installer call, no install in Next.
    const installed = await empty('init-install-done')
    await writeFile(
      join(installed.dir, 'package.json'),
      JSON.stringify({ devDependencies: { [pkg]: 'file:../reeval.tgz' } }),
    )
    let called = 0
    const doneCap = captureIo(installed.dir, {
      install: async () => {
        called++
        return { ok: true }
      },
    })
    assert.equal(await initCommand({ yes: true, bare: true }, [], doneCap.io), 0)
    assert.equal(called, 0)
    assert.doesNotMatch(doneCap.stdout(), /Installing dependencies|Skipped dependency install/)
    assert.match(doneCap.stdout(), /\n\nNext:\n {2}npx reeval doctor /)
    assert.doesNotMatch(doneCap.stdout(), /npm install/)

    // Listed in package.json, but NOT in node_modules: installer runs.
    const listed = tempDir('init-install-listed')
    await writeFile(
      join(listed, 'package.json'),
      JSON.stringify({ devDependencies: { [pkg]: '*' } }),
    )
    const listedCap = captureIo(listed, {
      install: async () => {
        called++
        return { ok: true }
      },
    })
    assert.equal(await initCommand({ yes: true, bare: true }, [], listedCap.io), 0)
    assert.equal(called, 1)
    assert.doesNotMatch(listedCap.stdout(), /npm install/)

    // --dry-run: never invokes installer, keeps install in Next.
    const dryDir = tempDir('init-install-dry')
    const dryCap = captureIo(dryDir, {
      install: async () => {
        called++
        return { ok: true }
      },
    })
    assert.equal(await initCommand({ yes: true, bare: true, 'dry-run': true }, [], dryCap.io), 0)
    assert.equal(called, 1)
    assert.doesNotMatch(dryCap.stdout(), /Installing dependencies|Skipped dependency install/)
    assert.match(dryCap.stdout(), /\n\nNext:\n {2}npm install\n {2}npx reeval doctor/)

    // --no-install: never invokes installer, notes skip, keeps install in Next.
    const skipDir = tempDir('init-install-skip')
    const skipCap = captureIo(skipDir, {
      install: async () => {
        called++
        return { ok: true }
      },
    })
    assert.equal(
      await initCommand({ yes: true, bare: true, 'no-install': true }, [], skipCap.io),
      0,
    )
    assert.equal(called, 1)
    assert.match(
      skipCap.stdout(),
      /\n\nSkipped dependency install \(--no-install\)\.\n\nNext:\n {2}npm install\n {2}npx reeval doctor/,
    )
  })

  for (const h of INIT_HARNESSES) {
    test(`--agent ${h.kind} plans ${h.kind} and pr, and names no fake agent`, async () => {
      const p = await empty(`init-${h.kind}`)
      const init = await runCli(p.dir, ['init', '--agent', h.kind, '--no-install'])
      assert.equal(init.code, 0, init.stderr)
      const key = agentFor({ harness: h.kind, model: h.model } as never).credential
      assert.match(init.stdout, new RegExp(`with ${key} in \\.env\\.local`))
      const written = FILES.map(p.read).join('\n')
      assert.doesNotMatch(`${init.stdout}${init.stderr}${written}`, /fake/i)
      const cell = (doc: { evals: Array<{ cells: Array<{ harness: string }> }> }) =>
        doc.evals[0]?.cells[0]?.harness
      const plan = await planOf(p.dir)
      assert.equal(cell(plan), `${h.kind}:${h.model.split('/').at(-1)}`)
      const pr = await planOf(p.dir, ['--suite', 'pr'])
      assert.equal(pr.suite?.name ?? pr.suite, 'pr')
      assert.equal(pr.images[0]?.harness, h.kind)
      const fake = await runCli(p.dir, ['run', '--dry-run', '--suite', 'fake'])
      assert.equal(fake.code, 2, 'no fake suite')
    })
  }

  test('does not print Docker status lines in init output', async () => {
    const p = await empty('init-no-docker-line')
    const r = await runCli(p.dir, ['init', '--yes', '--no-install'])
    assert.equal(r.code, 0, r.stderr)
    assert.doesNotMatch(r.stdout, /Docker is running|Docker isn't|Docker didn't|Docker couldn't/)
    assert.match(r.stdout, /npx reeval run .*\n$/)
  })

  test('a second reeval init changes nothing', async () => {
    const p = await empty('init-twice')
    await runCli(p.dir, ['init', '--agent', 'pi', '--no-install'])
    const before = FILES.map(p.read)
    const again = await runCli(p.dir, ['init', '--agent', 'pi'])
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /environments\.ts \(skipped\)/)
    assert.match(again.stdout, /greet\.eval\.ts \(skipped\)/)
    assert.match(again.stdout, /\.gitignore \(skipped\)/)
    assert.match(again.stdout, /package\.json \(skipped\)/)
    assert.match(again.stdout, /reeval\.config\.ts \(skipped\)/)
    assert.match(again.stdout, /tsconfig\.json \(skipped\)/)
    assert.deepEqual(FILES.map(p.read), before)
  })

  test('a project with a config: refuses before asking, until --force replaces only the config', async () => {
    const p = await empty('init-set-up')
    const mine = 'export default {}\n'
    await writeFile(join(p.dir, 'reeval.config.ts'), mine)
    await mkdir(join(p.dir, 'evals'))
    await writeFile(join(p.dir, 'evals/greet.eval.ts'), '// mine\n')
    const refusal =
      /^reeval: reeval is already set up in \.: reeval\.config\.ts exists and isn't the one reeval init writes\. Nothing was written\. Pass --force to replace it; init never overwrites another file\.\n$/
    for (const args of [['--yes'], ['--yes', '--bare'], ['--agent', 'codex']]) {
      const refused = await runCli(p.dir, ['init', ...args, '--no-install'])
      assert.equal(refused.code, 2, args.join(' '))
      assert.match(refused.stderr, refusal)
    }
    assert.equal(p.read('reeval.config.ts'), mine)
    for (const file of FILES.slice(1)) {
      if (file !== 'evals/greet.eval.ts') assert.ok(!existsSync(join(p.dir, file)), file)
    }

    // In a terminal it stops before the question, not after it.
    let asked = ''
    const output = new Writable({
      write: (chunk, _, done) => {
        asked += chunk
        done()
      },
    })
    const input = Object.assign(Readable.from(['2\n']), { isTTY: true })
    await assert.rejects(
      initCommand({}, [], { out: () => {}, input, output, cwd: p.dir }),
      (e) => e instanceof UsageError && /already set up/.test(e.message),
    )
    assert.equal(asked, '', 'no question asked')

    const forced = await runCli(p.dir, ['init', '--yes', '--force', '--no-install'])
    assert.equal(forced.code, 0, forced.stderr)
    assert.match(forced.stdout, /reeval\.config\.ts \(overwritten\)/)
    assert.match(forced.stdout, /greet\.eval\.ts \(skipped\)/)
    assert.match(p.read('reeval.config.ts'), /cursor\(\{ model: 'composer-2\.5' \}\)/)
    assert.equal(p.read('evals/greet.eval.ts'), '// mine\n', '--force never overwrites an eval')

    // A config init wrote is its own answer: no question, and -y doesn't swap the agent.
    const pi = await empty('init-set-up-pi')
    await runCli(pi.dir, ['init', '--agent', 'pi', '--no-install'])
    const again = await runCli(pi.dir, ['init', '--yes'])
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /reeval\.config\.ts \(skipped\)/)
    assert.match(again.stdout, /npx reeval run +the eval on pi/)

    // Another config name can't be replaced: reeval.config.ts would shadow it or clash with it.
    for (const other of ['reeval.config.mjs', 'reeval.yaml']) {
      const o = await empty(`init-other-${other}`)
      await writeFile(join(o.dir, other), other.endsWith('yaml') ? 'include: []\n' : mine)
      const shadowed = await runCli(o.dir, ['init', '--yes', '--force', '--no-install'])
      assert.equal(shadowed.code, 2)
      assert.match(
        shadowed.stderr,
        new RegExp(
          `already set up in \\.: ${other.replace('.', '\\.')} is its config\\. Nothing was written\\. To start again with reeval\\.config\\.ts, delete it first\\.`,
        ),
      )
      assert.ok(!existsSync(join(o.dir, 'reeval.config.ts')))
    }
  })

  test('.gitignore: appends only the missing entries, in its own line endings', async () => {
    const p = await empty('init-gitignore')
    // No trailing newline, CRLF, and .reeval written without its slash.
    await writeFile(join(p.dir, '.gitignore'), 'dist/\r\n.env.local\r\n/.reeval')
    const r = await runCli(p.dir, ['init', '--yes', '--bare', '--no-install'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /\.gitignore \(updated\)$/m)
    assert.equal(
      p.read('.gitignore'),
      'dist/\r\n.env.local\r\n/.reeval\r\n\r\n# reeval: scratch runs and debug data; local keys\r\n.env*\r\n',
    )
    const again = await runCli(p.dir, ['init', '--yes', '--bare'])
    assert.match(again.stdout, /\.gitignore \(skipped\)$/m)
    assert.equal((p.read('.gitignore').match(/\.env\*/g) ?? []).length, 1, 'no duplicate')

    const lf = await empty('init-gitignore-lf')
    await writeFile(join(lf.dir, '.gitignore'), 'node_modules\n')
    await runCli(lf.dir, ['init', '--yes', '--no-install'])
    assert.equal(
      lf.read('.gitignore'),
      'node_modules\n\n# reeval: scratch runs and debug data; local keys\n.reeval/\n.env*\n',
    )
  })

  test('evals/: an existing file is skipped and said so, never overwritten', async () => {
    const emptyEvals = await empty('init-evals-empty')
    await mkdir(join(emptyEvals.dir, 'evals'))
    const fresh = await runCli(emptyEvals.dir, ['init', '--yes', '--no-install'])
    assert.equal(fresh.code, 0, fresh.stderr)
    assert.match(fresh.stdout, /├── environments\.ts$/m)
    assert.match(fresh.stdout, /└── greet\.eval\.ts$/m)

    // Its own eval: skipped, and the environment is still added beside it.
    const own = await empty('init-evals-own')
    await mkdir(join(own.dir, 'evals'))
    await writeFile(join(own.dir, 'evals/greet.eval.ts'), '// mine\n')
    const r = await runCli(own.dir, ['init', '--yes', '--force', '--no-install'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /└── greet\.eval\.ts \(skipped\)$/m)
    assert.match(r.stdout, /├── environments\.ts$/m)
    assert.match(r.stdout, /npx reeval run +the evals in evals\/ on Cursor/)
    assert.equal(own.read('evals/greet.eval.ts'), '// mine\n')

    // Its own environments.ts without greeter: both skipped, so no eval imports what isn't there.
    const env = await empty('init-evals-env')
    await mkdir(join(env.dir, 'evals'))
    await writeFile(join(env.dir, 'evals/environments.ts'), 'export const other = 1\n')
    const skipped = await runCli(env.dir, ['init', '--yes', '--no-install'])
    assert.equal(skipped.code, 0, skipped.stderr)
    assert.match(skipped.stdout, /├── environments\.ts \(skipped\)$/m)
    assert.match(skipped.stdout, /└── greet\.eval\.ts \(skipped\)$/m)
    assert.equal(env.read('evals/environments.ts'), 'export const other = 1\n')
    assert.ok(!existsSync(join(env.dir, 'evals/greet.eval.ts')))

    // One that exports greeter: the eval is added, and plans in it.
    const withGreeter = await empty('init-evals-greeter')
    await mkdir(join(withGreeter.dir, 'evals'))
    const greeter = `import { defineEnvironment } from '${pkg}'\nexport const greeter = defineEnvironment('greeter', {})\n`
    await writeFile(join(withGreeter.dir, 'evals/environments.ts'), greeter)
    const used = await runCli(withGreeter.dir, ['init', '--yes', '--no-install'])
    assert.match(used.stdout, /└── greet\.eval\.ts$/m)
    assert.equal((await planOf(withGreeter.dir)).evals[0]?.cells[0]?.environment, 'greeter')
  })

  test('package.json: adds the script and devDependency in its own layout, every other byte kept', async () => {
    const p = await empty('init-package')
    // Tabs, an inline object, a scripts object with no eval, and no trailing newline.
    const tabs =
      '{\n\t"name": "mine",\n\t"scripts": {\n\t\t"test": "node --test"\n\t},\n\t"devDependencies": { "typescript": "^5" }\n}'
    await writeFile(join(p.dir, 'package.json'), tabs)
    const r = await runCli(p.dir, ['init', '--yes', '--no-install'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /package\.json \(updated\)$/m)
    assert.equal(
      p.read('package.json'),
      `{\n\t"name": "mine",\n\t"scripts": {\n\t\t"test": "node --test",\n\t\t"eval": "reeval run"\n\t},\n\t"devDependencies": { "typescript": "^5", "${pkg}": "^${version}" }\n}`,
    )

    // No scripts or devDependencies: added as new members, nested in its indentation.
    const bare = await empty('init-package-bare')
    await writeFile(
      join(bare.dir, 'package.json'),
      '{\n    "name": "mine",\n    "private": true\n}\n',
    )
    await runCli(bare.dir, ['init', '--yes', '--no-install'])
    assert.equal(
      bare.read('package.json'),
      `{\n    "name": "mine",\n    "private": true,\n    "scripts": {\n        "eval": "reeval run"\n    },\n    "devDependencies": {\n        "${pkg}": "^${version}"\n    }\n}\n`,
    )
    await writeFile(join(bare.dir, 'package.json'), '{}')
    await runCli(bare.dir, ['init', '--yes', '--no-install'])
    assert.deepEqual(JSON.parse(bare.read('package.json')), {
      scripts: { eval: 'reeval run' },
      devDependencies: { [pkg]: `^${version}` },
    })

    // Its own eval script and reeval dependency stay.
    const own = await empty('init-own')
    const mine = `${JSON.stringify({ scripts: { eval: 'vitest' }, dependencies: { [pkg]: '1.0.0' } }, null, 2)}\n`
    await writeFile(join(own.dir, 'package.json'), mine)
    const kept = await runCli(own.dir, ['init', '--yes'])
    assert.match(kept.stdout, /package\.json \(skipped\)$/m)
    assert.equal(own.read('package.json'), mine)

    // npm reads a package.json that starts with a byte-order mark, and the mark stays.
    const marked = await empty('init-package-bom')
    await writeFile(join(marked.dir, 'package.json'), '\uFEFF{ "name": "mine" }')
    const bom = await runCli(marked.dir, ['init', '--yes', '--no-install'])
    assert.equal(bom.code, 0, bom.stderr)
    assert.equal(
      marked.read('package.json'),
      `\uFEFF{ "name": "mine", "scripts": { "eval": "reeval run" }, "devDependencies": { "${pkg}": "^${version}" } }`,
    )

    await writeFile(join(own.dir, 'package.json'), '{ nope')
    const bad = await runCli(own.dir, ['init', '--yes', '--force', '--no-install'])
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /package\.json isn't valid JSON/)
  })

  test('.env.local and tsconfig.json: left alone when already present', async () => {
    const p = await empty('init-tsconfig')
    const env = 'CURSOR_API_KEY=abc\n'
    const own = '{\n  // mine\n  "compilerOptions": { "strict": true },\n}\n'
    await writeFile(join(p.dir, '.env.local'), env)
    await writeFile(join(p.dir, 'tsconfig.json'), own)
    const r = await runCli(p.dir, ['init', '--yes', '--no-install'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /└── tsconfig\.json \(skipped\)$/m)
    assert.doesNotMatch(r.stdout, /[├└]── \.env\.local/)
    assert.equal(p.read('.env.local'), env)
    assert.equal(p.read('tsconfig.json'), own)

    // One that allows .ts imports, through extends, is also skipped cleanly.
    const ok = await empty('init-tsconfig-ok')
    await writeFile(
      join(ok.dir, 'base.json'),
      '{ "compilerOptions": { "rewriteRelativeImportExtensions": true } }\n',
    )
    await writeFile(join(ok.dir, 'tsconfig.json'), '{ "extends": "./base.json" }\n')
    const fine = await runCli(ok.dir, ['init', '--yes', '--no-install'])
    assert.match(fine.stdout, /└── tsconfig\.json \(skipped\)$/m)

    // --bare writes no tsconfig.json.
    const bare = await empty('init-tsconfig-bare')
    await runCli(bare.dir, ['init', '--yes', '--bare', '--no-install'])
    assert.ok(!existsSync(join(bare.dir, 'tsconfig.json')))
  })

  test('--dry-run plans and writes nothing; a dir argument is created', async () => {
    const p = await empty('init-dry', 'a b/evals project')
    const dry = await runCli(p.root, ['init', 'a b/evals project', '--yes', '--dry-run'])
    assert.equal(dry.code, 0, dry.stderr)
    assert.match(
      dry.stdout,
      /^reeval init · a b\/evals project \(nothing written: --dry-run\)\n├── evals\/\n│ {3}├── environments\.ts\n│ {3}└── greet\.eval\.ts\n├── \.gitignore\n├── package\.json\n├── reeval\.config\.ts\n└── tsconfig\.json\n\nNext:\n/,
    )
    assert.ok(!existsSync(join(p.root, 'a b')))
    const real = await runCli(p.root, ['init', 'a b/evals project', '--agent', 'goose'], {
      env: await fakePmOnPath('npm', 'ok'),
    })
    assert.equal(real.code, 0, real.stderr)
    assert.match(real.stdout, /\n\nNext:\n {2}cd a b\/evals project\n {2}npx reeval doctor/)
    // Nothing it writes names this machine's paths, so the project works on Windows too.
    for (const file of FILES) {
      const text = p.read(file)
      assert.doesNotMatch(text, /\b[A-Za-z]:[\\/]/, file)
      assert.ok(!text.includes(p.root), file)
    }
    assert.equal((await runCli(p.dir, ['run', '--dry-run'])).code, 0)
  })

  test('without a terminal it needs --yes or --agent; a bad --agent is exit 2', async () => {
    const p = await empty('init-tty')
    const r = await runCli(p.dir, ['init'])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /no terminal to ask in\. Pass --agent <name> or --yes\./)
    for (const name of ['gemini', 'none', 'fake']) {
      const bad = await runCli(p.dir, ['init', '--agent', name])
      assert.equal(bad.code, 2)
      assert.match(
        bad.stderr,
        new RegExp(`--agent must be one of cursor, claude-code, .*grok-build \\(got ${name}\\)`),
      )
    }
    assert.ok(!existsSync(join(p.dir, 'reeval.config.ts')))
  })

  test('the prompt takes a number, a name or Enter, and asks again', async () => {
    const ask = async (input: string) => {
      let out = ''
      const output = new Writable({
        write: (chunk, _, done) => {
          out += chunk
          done()
        },
      })
      return { choice: await askHarness(Readable.from([input]), output), out }
    }
    const first = await ask('\n')
    assert.equal(first.choice, 'cursor')
    assert.doesNotMatch(first.out, /fake|none/i)
    assert.equal((await ask('2\n')).choice, 'claude-code')
    const choices = INIT_HARNESSES.length
    assert.equal((await ask(`${choices}\n`)).choice, INIT_HARNESSES.at(-1)?.kind)
    const again = await ask(`${choices + 1}\nClaude Code\n`)
    assert.equal(again.choice, 'claude-code')
    assert.match(again.out, new RegExp(`Answer 1 to ${choices}, or one of cursor, claude-code`))
    assert.match(again.out, /1\) Cursor +cursor:composer-2\.5, CURSOR_API_KEY/)
    await assert.rejects(ask(''), (e) => e instanceof UsageError && /no answer/.test(e.message))
  })

  test('plans with / paths on every platform', () => {
    const plan = (bare: boolean) =>
      planInit({ dir: tempDir('init-plan'), choice: 'goose', force: false, pkg, version, bare })
    assert.deepEqual(
      plan(false).actions.map((a) => a.path),
      FILES,
    )
    assert.deepEqual(
      plan(true).actions.map((a) => a.path),
      BARE,
    )
    assert.deepEqual(plan(false).conflicts, [])
  })
})

describe('reeval init hello-world', () => {
  const helloFakeConfig = (
    script: string,
    inputTokens = 1000,
  ) => `import { defineConfig } from '${pkg}'
import { fakeAgent } from '${pkg}/agent'
import { fakeSandbox } from '${pkg}/sandbox'

export default defineConfig({
  include: ['evals/**/*.eval.ts'],
  agents: fakeAgent({
    files: { 'hello.js': ${JSON.stringify(script)} },
    usage: { input: ${inputTokens}, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: null },
  }),
  sandbox: fakeSandbox(),
})
`

  test('scaffolds a minimal Claude Code starter whose eval passes and catches regressions', async () => {
    const p = await empty('init-hello-world')
    const init = await runCli(p.dir, ['init', 'hello-world'], {
      env: await fakePmOnPath('npm', 'ok'),
    })
    assert.equal(init.code, 0, init.stderr)
    assert.equal(
      init.stdout,
      [
        'reeval init hello-world · .',
        '├── evals/',
        '│   └── hello-world.eval.ts',
        '├── .gitignore',
        '├── package.json',
        '└── reeval.config.ts',
        '',
        'Installing dependencies with npm...',
        '',
        'Next:',
        '  npx reeval doctor  checks Docker, sandbox image, and keys',
        '  npx reeval run     the eval on Claude Code, with ANTHROPIC_API_KEY in .env.local',
        '',
      ].join('\n'),
    )
    assert.ok(!existsSync(join(p.dir, 'evals/environments.ts')), 'no environments.ts')
    assert.ok(!existsSync(join(p.dir, 'tsconfig.json')), 'no tsconfig.json')
    assert.equal(p.read('reeval.config.ts'), helloWorldConfigSource(pkg, 'claude-code'))
    assert.equal(p.read('evals/hello-world.eval.ts'), helloWorldEvalSource(pkg))

    const plan = await planOf(p.dir)
    assert.equal(plan.evals.length, 1)
    assert.equal(plan.evals[0]?.cells[0]?.harness, 'claude-code:claude-sonnet-5')

    const real = await runCli(p.dir, ['run'])
    assert.equal(real.code, 2)
    assert.match(real.stderr, /Missing credentials: ANTHROPIC_API_KEY/)

    await writeFile(
      join(p.dir, 'fake-pass.config.ts'),
      helloFakeConfig("console.log('hello world')\n"),
    )
    const pass = await runCli(p.dir, ['run', '--config', 'fake-pass.config.ts'])
    assert.equal(pass.code, 0, pass.stdout + pass.stderr)
    assert.match(pass.stdout, /hello-world.*100% \(1\/1\).*allPass\(\)/)

    await writeFile(
      join(p.dir, 'fake-wrong-output.config.ts'),
      helloFakeConfig("console.log('goodbye')\n"),
    )
    const wrongOutput = await runCli(p.dir, ['run', '--config', 'fake-wrong-output.config.ts'])
    assert.equal(wrongOutput.code, 1, wrongOutput.stdout + wrongOutput.stderr)

    await writeFile(
      join(p.dir, 'fake-over-tokens.config.ts'),
      helloFakeConfig("console.log('hello world')\n", 250_000),
    )
    const overTokens = await runCli(p.dir, ['run', '--config', 'fake-over-tokens.config.ts'])
    assert.equal(overTokens.code, 1, overTokens.stdout + overTokens.stderr)
  })

  test('auto-installs via injected installer and handles failure and --dry-run', async () => {
    const okDir = tempDir('init-hw-install-ok')
    const calls: string[] = []
    const okCap = captureIo(okDir, {
      env: { npm_config_user_agent: 'bun/1.2.4 npm/? node/v24.0.0' },
      install: async (pm) => {
        calls.push(pm.install)
        return { ok: true }
      },
    })
    assert.equal(await initHelloWorldCommand({}, [], okCap.io), 0)
    assert.deepEqual(calls, ['bun install'])
    assert.doesNotMatch(okCap.stdout(), /bun install/)
    assert.match(okCap.stdout(), /bunx reeval doctor +checks Docker, sandbox image, and keys/)

    const failDir = tempDir('init-hw-install-fail')
    const failCap = captureIo(failDir, {
      install: async () => ({ ok: false, detail: 'npm not found on PATH' }),
    })
    assert.equal(await initHelloWorldCommand({}, [], failCap.io), 0)
    assert.match(
      failCap.stdout(),
      /Could not install dependencies \(npm not found on PATH\)\.\n\nNext:\n {2}npm install\n/,
    )

    const dryDir = tempDir('init-hw-install-dry')
    const dryCap = captureIo(dryDir, {
      install: async () => {
        calls.push('should-not-run')
        return { ok: true }
      },
    })
    assert.equal(await initHelloWorldCommand({ 'dry-run': true }, [], dryCap.io), 0)
    assert.deepEqual(calls, ['bun install'])
    assert.match(dryCap.stdout(), /\n\nNext:\n {2}npm install\n {2}npx reeval doctor/)
  })

  test('is idempotent and supports --agent, dir, --dry-run, --no-install, and --force', async () => {
    const p = await empty('init-hello-world-twice')
    assert.equal(
      (await runCli(p.dir, ['init', 'hello-world', '--agent', 'cursor', '--no-install'])).code,
      0,
    )
    assert.match(p.read('reeval.config.ts'), /cursor\(\{ model: 'composer-2\.5' \}\)/)
    const before = HELLO_WORLD.map(p.read)

    const again = await runCli(p.dir, ['init', 'hello-world'])
    assert.equal(again.code, 0, again.stderr)
    assert.match(
      again.stdout,
      /^reeval init hello-world · \.\n├── evals\/\n│ {3}└── hello-world\.eval\.ts \(skipped\)\n├── \.gitignore \(skipped\)\n├── package\.json \(skipped\)\n└── reeval\.config\.ts \(skipped\)\n\nNext:\n/,
    )
    assert.match(again.stdout, /npx reeval run +the eval on Cursor/)
    assert.deepEqual(HELLO_WORLD.map(p.read), before)

    const sub = await empty('init-hello-world-dir', 'demo')
    const dry = await runCli(sub.root, ['init', 'hello-world', 'demo', '--dry-run'])
    assert.equal(dry.code, 0, dry.stderr)
    assert.match(dry.stdout, /^reeval init hello-world · demo \(nothing written: --dry-run\)\n/)
    assert.ok(!existsSync(sub.dir))

    const demoLog = join(sub.root, 'demo-pm.log')
    const created = await runCli(sub.root, ['init', 'hello-world', 'demo'], {
      env: await fakePmOnPath('npm', 'ok', demoLog),
    })
    assert.equal(created.code, 0, created.stderr)
    assert.match(created.stdout, /\n\nNext:\n {2}cd demo\n {2}npx reeval doctor/)
    assert.equal(sub.read('reeval.config.ts'), helloWorldConfigSource(pkg, 'claude-code'))
    const demoLogged = JSON.parse(readFileSync(demoLog, 'utf8').trim()) as {
      cwd: string
      argv: string[]
    }
    assert.equal(demoLogged.cwd, sub.dir)
    assert.deepEqual(demoLogged.argv, ['install'])

    const custom = await empty('init-hello-world-force')
    await writeFile(join(custom.dir, 'reeval.config.ts'), 'export default {}\n')
    await mkdir(join(custom.dir, 'evals'))
    await writeFile(join(custom.dir, 'evals/hello-world.eval.ts'), '// mine\n')
    const refused = await runCli(custom.dir, ['init', 'hello-world', '--no-install'])
    assert.equal(refused.code, 2)
    assert.match(refused.stderr, /already set up/)

    const forced = await runCli(custom.dir, ['init', 'hello-world', '--force', '--no-install'])
    assert.equal(forced.code, 0, forced.stderr)
    assert.match(forced.stdout, /reeval\.config\.ts \(overwritten\)/)
    assert.match(forced.stdout, /hello-world\.eval\.ts \(skipped\)/)
    assert.equal(custom.read('evals/hello-world.eval.ts'), '// mine\n')
  })

  test('planHelloWorld uses / paths and rejects unknown flags via CLI', async () => {
    const plan = planHelloWorld({ dir: tempDir('init-hw-plan'), force: false, pkg, version })
    assert.deepEqual(
      plan.actions.map((a) => a.path),
      HELLO_WORLD,
    )
    assert.deepEqual(plan.conflicts, [])

    const p = await empty('init-hw-flags')
    const bare = await runCli(p.dir, ['init', 'hello-world', '--bare'])
    assert.equal(bare.code, 2)
    assert.match(bare.stderr, /--bare isn't an option of reeval init hello-world/)
  })
})
