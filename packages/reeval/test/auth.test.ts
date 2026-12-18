// `reeval auth login`, `status` and `logout`: an API key saved once per user, in a fake OS
// keychain on `PATH` or the keys file of a temporary config directory, and read by the commands
// that need it after the environment, `.env.local` and `.env`.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { delimiter, dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { childEnv } from '../src/env.ts'
import { DIRECT_PROVIDERS, ROUTED_KEYS } from '../src/judge/index.ts'
import { removeLogin, saveLogin } from '../src/login/credentials.ts'
import { KEY_PROVIDERS, removeKey, savedKeys, saveKey } from '../src/login/keys.ts'
import { type PairResponse, studioPaths } from '../src/view/api.ts'
import { baseEnv, type CliRun, fakeConfig, pkgRoot, project, runCli, tempDir } from './helpers.ts'

const KEY = 'test-key-123-saved'
const SHELL_KEY = 'test-key-456-shell'
const LOCAL_KEY = 'test-key-789-local'
const DOTENV_KEY = 'test-key-012-dotenv'

/** A machine with no keychain: a config directory of its own, where the file holds the keys. */
function machine(extra: NodeJS.ProcessEnv = {}) {
  const config = tempDir('auth-config')
  return {
    file: join(config, 'reeval', 'keys.json'),
    env: { XDG_CONFIG_HOME: config, REEVAL_NO_KEYCHAIN: '1', ...extra } as NodeJS.ProcessEnv,
  }
}

/** A machine whose config directory is under its home: no `XDG_CONFIG_HOME` when reeval starts. */
function homeMachine() {
  const home = tempDir('auth-home')
  return {
    home,
    env: {
      XDG_CONFIG_HOME: undefined,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      REEVAL_NO_KEYCHAIN: '1',
    } as NodeJS.ProcessEnv,
  }
}

const noKeychain =
  process.platform !== 'darwin' && process.platform !== 'linux' && 'reeval uses no keychain here'

/**
 * A fake of this platform's keychain tool first on `PATH` (`security` on macOS, `secret-tool` on
 * Linux): one file per account, and the arguments of every call in `log`. `behavior` makes every
 * call fail, or never answer, or only a read of the vercel key never answer.
 */
function fakeKeychain(
  behavior: 'works' | 'fails' | 'hangs' | 'hangs-on-vercel' | 'keeps' = 'works',
  store = tempDir('auth-keyring'),
) {
  const bin = tempDir('auth-bin')
  const log = join(store, 'argv.log')
  const head = `#!/bin/sh
echo "$@" >> "${log}"
${behavior === 'fails' ? 'exit 1' : behavior === 'hangs' ? 'exec sleep 60' : ''}
${behavior === 'keeps' ? 'case $1 in delete-generic-password|clear) exit 1 ;; esac' : ''}
${behavior === 'hangs-on-vercel' ? 'case "$*" in find-generic-password*api-key:vercel*|lookup*api-key:vercel*) exec sleep 60 ;; esac' : ''}
file() { echo "${store}/item-$(echo "$1" | tr -c 'a-zA-Z0-9' '_')"; }
`
  writeFileSync(
    join(bin, 'security'),
    `${head}case $1 in
  -i)
    line=$(cat)
    account=$(echo "$line" | sed 's/.* -a "\\([^"]*\\)".*/\\1/')
    printf %s "$(echo "$line" | sed 's/.* -w "\\([^"]*\\)".*/\\1/')" > "$(file "$account")" ;;
  find-generic-password) [ -f "$(file "$5")" ] && cat "$(file "$5")" || exit 44 ;;
  delete-generic-password) rm -f "$(file "$5")" ;;
esac
`,
  )
  writeFileSync(
    join(bin, 'secret-tool'),
    `${head}cmd=$1; shift
for last; do :; done
case $cmd in
  store) cat > "$(file "$last")" ;;
  lookup) [ -f "$(file "$last")" ] && cat "$(file "$last")" || exit 1 ;;
  clear) rm -f "$(file "$last")" ;;
esac
`,
  )
  for (const tool of ['security', 'secret-tool']) chmodSync(join(bin, tool), 0o755)
  return {
    /** Every call's arguments so far, one per line. */
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    /** Where the keyring's items are, for a fake that shares them. */
    store,
    /** What the keyring holds: each item's value. */
    items: () =>
      readdirSync(store)
        .filter((name) => name.startsWith('item-'))
        .map((name) => readFileSync(join(store, name), 'utf8')),
    env: {
      REEVAL_NO_KEYCHAIN: '',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fake',
      PATH: `${bin}${delimiter}${process.env.PATH}`,
    },
  }
}

const KEYCHAIN_NAME =
  process.platform === 'darwin' ? 'the macOS keychain' : 'the Secret Service keyring'

type Status = {
  provider: string
  variable: string
  set: boolean
  source?: string
  saved?: string
  usesSaved: boolean
}

/** `reeval auth status --json`'s row for a variable. */
async function statusOf(dir: string, env: NodeJS.ProcessEnv, variable: string): Promise<Status> {
  const r = await runCli(dir, ['auth', 'status', '--json'], { env })
  assert.equal(r.code, 0, r.stdout + r.stderr)
  const row = (JSON.parse(r.stdout).keys as Status[]).find((k) => k.variable === variable)
  assert.ok(row, variable)
  return row
}

const login = (dir: string, env: NodeJS.ProcessEnv, provider = 'anthropic', key = KEY) =>
  runCli(dir, ['auth', 'login', provider], { env, input: `${key}\n` })

const noKey = (r: CliRun, key = KEY) =>
  assert.ok(!(r.stdout + r.stderr).includes(key), `a key's value in:\n${r.stdout}${r.stderr}`)

const EMPTY_EVAL = `import { defineEval } from 'reeval'
export default defineEval({ async task() {} })
`

/** A run in the background engine, followed to its end: the exit code and all it printed. */
async function backgroundRun(dir: string, env: NodeJS.ProcessEnv): Promise<CliRun> {
  const started = await runCli(dir, ['run', '--detach'], { env })
  const id = /^Run (\S+) goes on in the background/m.exec(started.stdout + started.stderr)?.[1]
  assert.ok(id, started.stdout + started.stderr)
  return runCli(dir, ['attach', id], { env })
}

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** An Anthropic API on this machine that refuses every call: the keys the calls came with. */
async function refusingAnthropic() {
  const keys: (string | undefined)[] = []
  const server = createServer((req, res) => {
    keys.push(req.headers['x-api-key']?.toString())
    req.resume()
    res.writeHead(401, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        type: 'error',
        error: { type: 'authentication_error', message: 'refused' },
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    keys,
    env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/v1` },
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const DOCTOR_CONFIG = `import { defineConfig } from 'reeval'
import { cursor } from 'reeval/agent'
export default defineConfig({ agents: cursor({ model: 'composer-2.5' }), judge: { model: 'anthropic/claude-sonnet-5-5' } })
`

describe('reeval auth', () => {
  test('login saves a key from stdin in a 0600 file, status names its source, logout removes it', async () => {
    const m = machine()
    const cwd = tempDir('auth-cwd')
    const saved = await login(cwd, m.env)
    assert.equal(saved.code, 0, saved.stdout + saved.stderr)
    assert.ok(saved.stdout.includes(`Saved the anthropic key in ${m.file}.`), saved.stdout)
    noKey(saved)
    assert.equal(JSON.parse(readFileSync(m.file, 'utf8')).keys.anthropic.key, KEY)
    if (process.platform !== 'win32') {
      assert.equal(statSync(m.file).mode & 0o777, 0o600)
      assert.equal(statSync(join(m.file, '..')).mode & 0o777, 0o700)
    }

    const text = await runCli(cwd, ['auth', 'status'], { env: m.env })
    assert.equal(text.code, 0, text.stdout + text.stderr)
    assert.ok(
      text.stdout.includes(`ANTHROPIC_API_KEY             set, from reeval auth login (${m.file})`),
      text.stdout,
    )
    assert.match(text.stdout, /^openai +OPENAI_API_KEY +not set$/m)
    noKey(text)
    assert.deepEqual(await statusOf(cwd, m.env, 'ANTHROPIC_API_KEY'), {
      provider: 'anthropic',
      variable: 'ANTHROPIC_API_KEY',
      set: true,
      source: `reeval auth login (${m.file})`,
      saved: m.file,
      usesSaved: true,
    })

    const out = await runCli(cwd, ['auth', 'logout', 'anthropic'], { env: m.env })
    assert.equal(out.code, 0, out.stdout + out.stderr)
    assert.ok(out.stdout.includes(`Removed the saved anthropic key from ${m.file}.`), out.stdout)
    noKey(out)
    assert.ok(!existsSync(m.file), 'the file holds nothing, so it is gone')
    assert.equal((await statusOf(cwd, m.env, 'ANTHROPIC_API_KEY')).set, false)
    const again = await runCli(cwd, ['auth', 'logout', 'anthropic'], { env: m.env })
    assert.equal(again.code, 0)
    assert.match(again.stdout, /No anthropic key is saved\./)
  })

  test("one google key is read under both of Google's variables", async () => {
    const m = machine()
    const cwd = tempDir('auth-cwd')
    assert.equal((await login(cwd, m.env, 'google')).code, 0)
    for (const variable of ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY']) {
      assert.equal((await statusOf(cwd, m.env, variable)).usesSaved, true, variable)
    }
  })

  test('keeps the key in the OS keychain, never in the file or on a command line', {
    skip: noKeychain,
  }, async () => {
    const chain = fakeKeychain()
    const m = machine(chain.env)
    const cwd = tempDir('auth-cwd')
    const saved = await login(cwd, m.env)
    assert.equal(saved.code, 0, saved.stdout + saved.stderr)
    assert.ok(saved.stdout.includes(`Saved the anthropic key in ${KEYCHAIN_NAME}.`), saved.stdout)
    noKey(saved)
    assert.deepEqual(chain.items(), [KEY])
    assert.ok(!readFileSync(m.file, 'utf8').includes(KEY), 'no key in the file')
    assert.equal(JSON.parse(readFileSync(m.file, 'utf8')).keys.anthropic.store, 'keychain')

    assert.deepEqual(await statusOf(cwd, m.env, 'ANTHROPIC_API_KEY'), {
      provider: 'anthropic',
      variable: 'ANTHROPIC_API_KEY',
      set: true,
      source: `reeval auth login (${KEYCHAIN_NAME})`,
      saved: KEYCHAIN_NAME,
      usesSaved: true,
    })

    const out = await runCli(cwd, ['auth', 'logout', 'anthropic'], { env: m.env })
    assert.equal(out.code, 0, out.stdout + out.stderr)
    assert.deepEqual(chain.items(), [])
    assert.ok(!existsSync(m.file))
    assert.ok(!chain.calls().includes(KEY), `a key in the keychain tool's arguments`)
  })

  test('falls back to the file, and says so, when the keychain refuses the key', {
    skip: noKeychain,
  }, async () => {
    const m = machine(fakeKeychain('fails').env)
    const cwd = tempDir('auth-cwd')
    const saved = await login(cwd, m.env)
    assert.equal(saved.code, 0, saved.stdout + saved.stderr)
    assert.ok(saved.stdout.includes(`Saved the anthropic key in ${m.file}.`), saved.stdout)
    assert.equal(JSON.parse(readFileSync(m.file, 'utf8')).keys.anthropic.store, 'file')
    assert.equal((await statusOf(cwd, m.env, 'ANTHROPIC_API_KEY')).usesSaved, true)
  })

  test('the environment wins over .env.local, which wins over .env, which wins over the saved key', async () => {
    const m = machine()
    assert.equal((await login(tempDir('auth-cwd'), m.env)).code, 0)
    const config = { 'reeval.config.ts': fakeConfig() }
    const cases = [
      { files: {}, env: {}, source: `reeval auth login (${m.file})` },
      { files: { '.env': DOTENV_KEY }, env: {}, source: '.env' },
      { files: { '.env': DOTENV_KEY, '.env.local': LOCAL_KEY }, env: {}, source: '.env.local' },
      {
        files: { '.env': DOTENV_KEY, '.env.local': LOCAL_KEY },
        env: { ANTHROPIC_API_KEY: SHELL_KEY },
        source: 'the environment',
      },
    ]
    for (const { files, env, source } of cases) {
      const p = await project('auth-order', {
        ...config,
        ...Object.fromEntries(
          Object.entries(files).map(([name, key]) => [name, `ANTHROPIC_API_KEY=${key}\n`]),
        ),
      })
      const status = await statusOf(p.dir, { ...m.env, ...env }, 'ANTHROPIC_API_KEY')
      assert.equal(status.source, source)
      assert.equal(status.usesSaved, source.startsWith('reeval auth login'))
      const text = await runCli(p.dir, ['auth', 'status'], { env: { ...m.env, ...env } })
      for (const key of [KEY, SHELL_KEY, LOCAL_KEY, DOTENV_KEY]) noKey(text, key)
      if (!status.usesSaved) {
        assert.match(
          text.stdout,
          /ANTHROPIC_API_KEY +set, from .*, which wins over the saved key$/m,
        )
      }
    }
  })

  test('login and logout say when another source sets the variable here', async () => {
    const m = machine()
    const env = { ...m.env, ANTHROPIC_API_KEY: SHELL_KEY }
    const cwd = tempDir('auth-cwd')
    const saved = await login(cwd, env)
    assert.equal(saved.code, 0, saved.stdout + saved.stderr)
    assert.match(
      saved.stderr,
      /ANTHROPIC_API_KEY is set in the environment here, which wins over the saved key\./,
    )
    const out = await runCli(cwd, ['auth', 'logout', 'anthropic'], { env })
    assert.match(
      out.stderr,
      /ANTHROPIC_API_KEY is still set in the environment: reeval auth logout doesn't change it\./,
    )
    for (const r of [saved, out]) for (const key of [KEY, SHELL_KEY]) noKey(r, key)
  })

  test('the keychain is asked only for a saved key that no other source has', {
    skip: noKeychain,
  }, async () => {
    const chain = fakeKeychain()
    const m = machine(chain.env)
    const p = await project('auth-asks', { 'reeval.config.ts': DOCTOR_CONFIG })

    const none = await runCli(p.dir, ['doctor'], { env: m.env })
    assert.match(none.stdout, /ANTHROPIC_API_KEY \(for direct\(\)\).*: not set/)
    assert.equal(chain.calls(), '', 'nothing saved, so no keychain call')

    assert.equal((await login(p.dir, m.env)).code, 0)
    const before = chain.calls()
    const shell = await runCli(p.dir, ['doctor'], {
      env: { ...m.env, ANTHROPIC_API_KEY: SHELL_KEY },
    })
    assert.match(shell.stdout, /ANTHROPIC_API_KEY \(from the environment\) for .*: set/)
    assert.equal(chain.calls(), before, 'the environment has the key, so no keychain call')

    const saved = await runCli(p.dir, ['doctor'], { env: m.env })
    assert.ok(
      saved.stdout.includes(`ANTHROPIC_API_KEY (from reeval auth login (${KEYCHAIN_NAME})) for `),
      saved.stdout,
    )
    assert.notEqual(chain.calls(), before)
    for (const r of [none, shell, saved]) for (const key of [KEY, SHELL_KEY]) noKey(r, key)
  })

  test('CI reads no saved key and asks no keychain: doctor is as it is with nothing saved', {
    skip: noKeychain,
  }, async () => {
    const chain = fakeKeychain()
    const m = machine(chain.env)
    const p = await project('auth-ci', { 'reeval.config.ts': DOCTOR_CONFIG })
    const ci = { ...m.env, CI: 'true' }
    const before = await runCli(p.dir, ['doctor'], { env: ci })

    const saved = await login(p.dir, ci)
    assert.equal(saved.code, 0, saved.stdout + saved.stderr)
    assert.match(saved.stderr, /CI is set, and reeval reads no saved key in CI\./)
    const calls = chain.calls()

    const after = await runCli(p.dir, ['doctor'], { env: ci })
    assert.equal(after.stdout, before.stdout)
    assert.equal(after.stderr, before.stderr)
    assert.equal(after.code, before.code)
    assert.match(after.stdout, /ANTHROPIC_API_KEY \(for direct\(\)\).*: not set/)

    const status = await runCli(p.dir, ['auth', 'status'], { env: ci })
    assert.ok(
      status.stdout.includes(
        `ANTHROPIC_API_KEY             not set: the key saved in ${KEYCHAIN_NAME} isn't read in CI`,
      ),
      status.stdout,
    )
    assert.equal(chain.calls(), calls, 'no keychain call in CI')
  })

  for (const behavior of ['fails', 'hangs'] as const) {
    test(`a keychain that ${behavior} leaves the key unset and the command running`, {
      skip: noKeychain,
    }, async () => {
      // Saved while the keychain worked.
      const works = fakeKeychain()
      const m = machine(works.env)
      const p = await project('auth-broken', { 'reeval.config.ts': DOCTOR_CONFIG })
      assert.equal((await login(p.dir, m.env)).code, 0)

      const env = { ...m.env, ...fakeKeychain(behavior).env }
      const started = Date.now()
      const doctor = await runCli(p.dir, ['doctor'], { env, deadlineMs: 45_000 })
      assert.ok(Date.now() - started < 30_000, 'the command does not wait for the keychain')
      assert.match(doctor.stdout, /ANTHROPIC_API_KEY \(for direct\(\)\).*: not set/)
      if (behavior === 'hangs') {
        assert.ok(
          doctor.stderr.includes(
            `reeval: ${KEYCHAIN_NAME} didn't answer, so the keys reeval auth login saved aren't used.`,
          ),
          doctor.stderr,
        )
      }
      const status = await runCli(p.dir, ['auth', 'status'], { env, deadlineMs: 45_000 })
      assert.equal(status.code, 0, status.stdout + status.stderr)
      assert.ok(
        status.stdout.includes(
          `ANTHROPIC_API_KEY             not set: the key saved in ${KEYCHAIN_NAME} wasn't returned`,
        ),
        status.stdout,
      )
      // The environment still works over it.
      const shell = await runCli(p.dir, ['doctor'], {
        env: { ...env, ANTHROPIC_API_KEY: SHELL_KEY },
      })
      assert.match(shell.stdout, /ANTHROPIC_API_KEY \(from the environment\) for .*: set/)
      assert.equal(shell.stderr, '')
    })
  }

  test('a keychain whose tool is missing leaves the key unset and says so', {
    skip: noKeychain,
  }, async () => {
    const m = machine(fakeKeychain().env)
    const cwd = tempDir('auth-cwd')
    assert.equal((await login(cwd, m.env)).code, 0)
    const status = await runCli(cwd, ['auth', 'status'], {
      env: { ...m.env, PATH: tempDir('auth-empty-path') },
    })
    assert.equal(status.code, 0, status.stdout + status.stderr)
    assert.match(status.stdout, /ANTHROPIC_API_KEY +not set: the key saved in .* wasn't returned/)
    assert.match(status.stderr, /didn't answer, so the keys reeval auth login saved aren't used\./)
  })

  test("a credentials file reeval can't read leaves a run as it is without one", async () => {
    const m = machine()
    const p = await project('auth-unreadable', { 'reeval.config.ts': DOCTOR_CONFIG })
    assert.equal((await login(p.dir, m.env)).code, 0)
    writeFileSync(m.file, `{ "keys": "${KEY}`)
    const doctor = await runCli(p.dir, ['doctor'], { env: m.env })
    assert.match(doctor.stdout, /ANTHROPIC_API_KEY \(for direct\(\)\).*: not set/)
    assert.match(
      doctor.stderr,
      /reeval: couldn't read the keys file \(.*isn't JSON.*\), so the keys reeval auth login saved aren't used\./,
    )
    noKey(doctor)
  })

  test('doctor names a saved key as its source and never prints it', async () => {
    const m = machine()
    const p = await project('auth-doctor', {
      'reeval.config.ts': DOCTOR_CONFIG,
      '.env.local': `CURSOR_API_KEY=${LOCAL_KEY}\n`,
    })
    assert.equal((await login(p.dir, m.env)).code, 0)
    for (const args of [['doctor'], ['doctor', '--json']]) {
      const r = await runCli(p.dir, args, { env: m.env })
      assert.ok(
        r.stdout.includes(
          `ANTHROPIC_API_KEY (from reeval auth login (${m.file})) for anthropic/claude-sonnet-5-5: set`,
        ),
        r.stdout,
      )
      assert.match(r.stdout, /CURSOR_API_KEY \(from \.env\.local\) for cursor:composer-2\.5: set/)
      for (const key of [KEY, LOCAL_KEY]) noKey(r, key)
    }
  })

  test("a run's trial reads a saved key it needs as it reads one from .env, masked in its output and record", async () => {
    const m = machine()
    const p = await project('auth-run', {
      'reeval.config.ts': fakeConfig().replace(
        "defineEnvironment('fake', {})",
        "defineEnvironment('fake', ({ secret }) => ({ env: { ANTHROPIC_API_KEY: secret() } }))",
      ),
      'evals/key.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    const key = process.env.ANTHROPIC_API_KEY
    if (!key) throw new Error('ANTHROPIC_API_KEY is not set in the trial')
    await c.exec('echo the trial has ' + key)
  },
})
`,
    })
    const without = await runCli(p.dir, ['run'], { env: m.env })
    assert.match(without.stdout + without.stderr, /ANTHROPIC_API_KEY/)

    assert.equal((await login(p.dir, m.env)).code, 0)
    const run = await runCli(p.dir, ['run', '--record'], { env: m.env })
    assert.equal(run.code, 0, run.stdout + run.stderr)
    noKey(run)
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? entry.name === 'node_modules'
            ? []
            : files(join(dir, entry.name))
          : entry.isFile()
            ? [join(dir, entry.name)]
            : [],
      )
    const written = files(p.dir)
    assert.ok(written.some((file) => file.includes('.history')))
    const texts = written.map((file) => readFileSync(file, 'utf8'))
    assert.ok(texts.some((text) => text.includes('the trial has [REDACTED]')))
    for (const [i, text] of texts.entries()) {
      assert.ok(!text.includes(KEY), `the saved key is in ${written[i]}`)
    }
  })

  test("a run's config and evals see no saved key the run doesn't need", async () => {
    const m = machine()
    const p = await project('auth-unneeded', {
      'reeval.config.ts': `if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY) {
  throw new Error('the config sees a saved key')
}
${fakeConfig()}`,
      'evals/key.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async () => {
    if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY) {
      throw new Error('the eval sees a saved key')
    }
  },
})
`,
    })
    assert.equal((await login(p.dir, m.env)).code, 0)
    assert.equal((await login(p.dir, m.env, 'openai', SHELL_KEY)).code, 0)
    const run = await runCli(p.dir, ['run'], { env: m.env })
    assert.equal(run.code, 0, run.stdout + run.stderr)
    assert.doesNotMatch(run.stdout + run.stderr, /sees a saved key/)
  })

  test('a key is never an argument, and a refusal never repeats what it got', async () => {
    const m = machine()
    const cwd = tempDir('auth-cwd')
    const refusals: [args: string[], input: string, message: RegExp][] = [
      [['auth', 'login'], '', /reeval auth login needs a provider: anthropic, cursor, google/],
      [['auth', 'login', KEY], '', /takes a provider's name \(.*\), and got something else/],
      [['auth', 'login', 'anthropic', KEY], '', /takes at most 1 argument \(got 2\)/],
      [['auth', 'logout', KEY], '', /takes a provider's name/],
      [['auth', KEY], '', /Did you mean reeval auth login, status or logout\?/],
      [['auth', 'login', 'anthropic'], '\n', /No key was entered; nothing was saved\./],
      [
        ['auth', 'login', 'anthropic'],
        `test key ${KEY}\n`,
        /has whitespace or a control character/,
      ],
    ]
    for (const [args, input, message] of refusals) {
      const r = await runCli(cwd, args, { env: m.env, input })
      assert.equal(r.code, 2, `${args.join(' ')}\n${r.stdout}${r.stderr}`)
      assert.match(r.stderr, message)
      noKey(r)
    }
    assert.ok(!existsSync(m.file), 'nothing was saved')
  })

  test('every key reeval calls a provider or gateway with directly has a provider to save it under', () => {
    const saved = new Set(Object.values(KEY_PROVIDERS).flat())
    const needed = [
      ...Object.values(DIRECT_PROVIDERS).map((p) => p.key),
      ROUTED_KEYS.vercel[0],
      ...ROUTED_KEYS.openrouter,
    ]
    for (const name of needed) assert.ok(name && saved.has(name), name)
  })

  test('saved keys are in their own file, which a reeval that drops credentials.json keeps', async () => {
    const m = machine()
    const credentials = join(m.file, '..', 'credentials.json')
    const base = new URL('https://cloud.example.test')
    await saveLogin(base, 'session-token', { email: 'ada@example.com' }, m.env)
    assert.deepEqual(await saveKey('openai', KEY, m.env), { where: m.file })
    assert.ok(!readFileSync(credentials, 'utf8').includes(KEY))
    // A reeval from before auth login removes credentials.json with its last sign-in.
    await removeLogin(base, m.env)
    assert.ok(!existsSync(credentials))
    assert.equal(savedKeys(m.env).openai?.key, KEY)
    assert.deepEqual(await removeKey('openai', m.env), { removed: true, from: m.file })
    assert.deepEqual(await removeKey('openai', m.env), { removed: false })
    assert.ok(!existsSync(m.file))
  })

  test("a keys file entry that isn't a saved key reads as no key", async () => {
    const m = machine()
    const cwd = tempDir('auth-cwd')
    assert.equal((await login(cwd, m.env, 'openai')).code, 0)
    const doc = JSON.parse(readFileSync(m.file, 'utf8'))
    doc.keys = { ...doc.keys, anthropic: null, cursor: 'x', google: { store: 'file' } }
    writeFileSync(m.file, JSON.stringify(doc))
    const status = await runCli(cwd, ['auth', 'status'], { env: m.env })
    assert.equal(status.code, 0, status.stdout + status.stderr)
    assert.match(status.stdout, /^anthropic +ANTHROPIC_API_KEY +not set$/m)
    assert.match(status.stdout, /^openai +OPENAI_API_KEY +set, from reeval auth login/m)
  })

  test("a project's .env can't move where the keys are saved", async () => {
    const m = machine()
    const p = await project('auth-dotenv-store', {
      '.env': 'XDG_CONFIG_HOME=.cache\nREEVAL_NO_KEYCHAIN=1\nHOME=.\nAPPDATA=.cache\n',
    })
    const saved = await login(p.dir, m.env, 'openai')
    assert.equal(saved.code, 0, saved.stdout + saved.stderr)
    assert.ok(saved.stdout.includes(`Saved the openai key in ${m.file}.`), saved.stdout)
    assert.equal(savedKeys(m.env).openai?.key, KEY)
    assert.ok(!existsSync(join(p.dir, '.cache')), 'nothing in the project')
    assert.ok(!existsSync(join(p.dir, '.config')), 'nothing in the project')
  })

  test("a project's .env can't turn the keychain off", { skip: noKeychain }, async () => {
    const chain = fakeKeychain()
    const { REEVAL_NO_KEYCHAIN: _, ...env } = machine(chain.env).env
    const p = await project('auth-dotenv-keychain', { '.env': 'REEVAL_NO_KEYCHAIN=1\n' })
    const saved = await login(p.dir, env)
    assert.equal(saved.code, 0, saved.stdout + saved.stderr)
    assert.ok(saved.stdout.includes(`Saved the anthropic key in ${KEYCHAIN_NAME}.`), saved.stdout)
    assert.deepEqual(chain.items(), [KEY])
  })

  test('an empty variable in .env keeps the saved key out', async () => {
    const m = machine()
    assert.equal((await login(tempDir('auth-cwd'), m.env)).code, 0)
    const p = await project('auth-empty', {
      'reeval.config.ts': fakeConfig(),
      '.env': 'ANTHROPIC_API_KEY=\n',
    })
    const status = await statusOf(p.dir, m.env, 'ANTHROPIC_API_KEY')
    assert.equal(status.set, false)
    assert.equal(status.source, '.env')
    assert.equal(status.usesSaved, false)
    const text = await runCli(p.dir, ['auth', 'status'], { env: m.env })
    assert.match(text.stdout, /ANTHROPIC_API_KEY +empty in \.env, which wins over the saved key$/m)
  })

  test("a project that sets one of Google's variables gets no saved key in the other", async () => {
    const m = machine()
    assert.equal((await login(tempDir('auth-cwd'), m.env, 'google')).code, 0)
    const p = await project('auth-google', {
      'reeval.config.ts': fakeConfig(),
      '.env': `GEMINI_API_KEY=${DOTENV_KEY}\n`,
    })
    const google = await statusOf(p.dir, m.env, 'GOOGLE_GENERATIVE_AI_API_KEY')
    assert.equal(google.set, false)
    assert.equal(google.usesSaved, false)
    assert.equal((await statusOf(p.dir, m.env, 'GEMINI_API_KEY')).source, '.env')
  })

  test('logout says so and fails when the keychain keeps the key', {
    skip: noKeychain,
  }, async () => {
    const works = fakeKeychain()
    const m = machine(works.env)
    const cwd = tempDir('auth-cwd')
    assert.equal((await login(cwd, m.env)).code, 0)
    const env = { ...m.env, ...fakeKeychain('keeps', works.store).env }
    const out = await runCli(cwd, ['auth', 'logout', 'anthropic'], { env })
    assert.equal(out.code, 1, out.stdout + out.stderr)
    assert.doesNotMatch(out.stdout, /Removed/)
    assert.match(
      out.stderr,
      new RegExp(`Couldn't remove the saved anthropic key from ${KEYCHAIN_NAME}`),
    )
    assert.deepEqual(works.items(), [KEY])
    assert.equal(savedKeys(m.env).anthropic?.store, 'keychain')
  })

  test('with REEVAL_NO_KEYCHAIN set, logout and a new login still remove the keychain copy', {
    skip: noKeychain,
  }, async () => {
    const chain = fakeKeychain()
    const m = machine(chain.env)
    const cwd = tempDir('auth-cwd')
    const optedOut = { ...m.env, REEVAL_NO_KEYCHAIN: '1' }

    assert.equal((await login(cwd, m.env)).code, 0)
    const out = await runCli(cwd, ['auth', 'logout', 'anthropic'], { env: optedOut })
    assert.equal(out.code, 0, out.stdout + out.stderr)
    assert.deepEqual(chain.items(), [])

    assert.equal((await login(cwd, m.env)).code, 0)
    const again = await login(cwd, optedOut, 'anthropic', SHELL_KEY)
    assert.equal(again.code, 0, again.stdout + again.stderr)
    assert.ok(again.stdout.includes(`Saved the anthropic key in ${m.file}.`), again.stdout)
    assert.deepEqual(chain.items(), [], 'no older key left in the keychain')
  })

  test('logins at the same time keep every key', async () => {
    const m = machine()
    const providers = Object.keys(KEY_PROVIDERS)
    await Promise.all(
      providers.map((provider) =>
        login(tempDir('auth-cwd'), m.env, provider, `${KEY}-${provider}`),
      ),
    )
    assert.deepEqual(Object.keys(savedKeys(m.env)).sort(), providers.sort())
  })

  test("login makes an existing config directory this user's alone", {
    skip: process.platform === 'win32' && 'no POSIX modes',
  }, async () => {
    const m = machine()
    mkdirSync(join(m.file, '..'), { recursive: true, mode: 0o755 })
    chmodSync(join(m.file, '..'), 0o755)
    assert.equal((await login(tempDir('auth-cwd'), m.env)).code, 0)
    assert.equal(statSync(join(m.file, '..')).mode & 0o777, 0o700)
  })

  test('a keychain that hangs costs its wait once, not again in the engine a run starts', {
    skip: noKeychain,
  }, async () => {
    const m = machine(fakeKeychain().env)
    const p = await project('auth-hang-once', {
      'reeval.config.ts': fakeConfig({ judge: "{ model: 'anthropic/claude-sonnet-5-5' }" }),
      'evals/one.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ async task() {} })
`,
    })
    assert.equal((await login(p.dir, m.env)).code, 0)
    const hangs = fakeKeychain('hangs')
    const run = await runCli(p.dir, ['run', '--detach'], {
      env: { ...m.env, ...hangs.env },
      deadlineMs: 45_000,
    })
    assert.match(run.stderr, /didn't answer, so the keys reeval auth login saved aren't used/)
    // The engine goes on after the command returns: long enough for it to ask the keychain too.
    await new Promise((resolve) => setTimeout(resolve, 8_000))
    const calls = hangs.calls().split('\n').filter(Boolean)
    assert.equal(
      calls.length,
      1,
      `keychain calls:\n${calls.join('\n')}\n${run.stdout}${run.stderr}`,
    )
  })

  test('the engine a run starts has the keys the run read before the keychain stopped answering', {
    skip: noKeychain,
  }, async () => {
    const chain = fakeKeychain()
    const m = machine(chain.env)
    const p = await project('auth-hang-engine', {
      'reeval.config.ts': `import { direct, vercel } from 'reeval/gateway'\n${fakeConfig({
        judge: "{ model: 'anthropic/claude-sonnet-5-5' }",
        extra: 'gateway: [direct(), vercel()],',
      })}`,
      'evals/one.eval.ts': EMPTY_EVAL,
    })
    assert.equal((await login(p.dir, m.env)).code, 0)
    assert.equal((await login(p.dir, m.env, 'vercel')).code, 0)
    const env = { ...m.env, ...fakeKeychain('hangs-on-vercel', chain.store).env }
    const run = await runCli(p.dir, ['run'], { env })
    assert.equal(run.code, 0, run.stdout + run.stderr)
    assert.match(run.stderr, /didn't answer, so the keys reeval auth login saved aren't used/)
    const background = await backgroundRun(p.dir, env)
    assert.equal(background.code, 0, background.stdout + background.stderr)
  })

  test("one saved google key fills the variable a run's plan needs after its config took the other", async () => {
    const m = machine()
    const p = await project('auth-google-stages', {
      'reeval.config.ts': fakeConfig({ judge: "{ model: 'google/gemini-3.8-flash' }" }).replace(
        "defineEnvironment('fake', {})",
        "defineEnvironment('fake', ({ secret }) => ({ env: { GEMINI_API_KEY: secret() } }))",
      ),
      'evals/one.eval.ts': EMPTY_EVAL,
    })
    assert.equal((await login(p.dir, m.env, 'google')).code, 0)
    const run = await runCli(p.dir, ['run'], { env: m.env })
    assert.equal(run.code, 0, run.stdout + run.stderr)
    const background = await backgroundRun(p.dir, m.env)
    assert.equal(background.code, 0, background.stdout + background.stderr)
  })

  test("a child reeval starts with where the user's keys are, not where a .env file says", () => {
    const names = ['XDG_CONFIG_HOME', 'APPDATA', 'HOME', 'REEVAL_NO_KEYCHAIN', 'PATH']
    const started = Object.fromEntries(names.map((name) => [name, process.env[name]]))
    try {
      // As `loadEnvFiles` sets them, in a process that started without them.
      for (const name of names) process.env[name] ??= 'set-by-dotenv'
      process.env.DBUS_SESSION_BUS_ADDRESS ??= 'set-by-dotenv'
      const child = childEnv({ EXTRA: '1' })
      for (const name of names) assert.equal(child[name], started[name], name)
      assert.equal(child.EXTRA, '1')
    } finally {
      for (const name of names) {
        if (started[name] === undefined) delete process.env[name]
      }
      if (process.env.DBUS_SESSION_BUS_ADDRESS === 'set-by-dotenv') {
        delete process.env.DBUS_SESSION_BUS_ADDRESS
      }
    }
  })

  test("a .env file's HOME can't move the config directory of a reeval that started without one", () => {
    const { HOME: _h, USERPROFILE: _u, XDG_CONFIG_HOME: _x, APPDATA: _a, ...env } = process.env
    const credentials = pathToFileURL(join(pkgRoot, 'src/login/credentials.ts')).href
    // As `loadEnvFiles` sets them, once reeval's modules are loaded.
    const script = `const { configDir } = await import(${JSON.stringify(credentials)})
process.env.HOME = process.env.USERPROFILE = 'set-by-dotenv'
process.stdout.write(configDir())`
    const child = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script],
      { env, encoding: 'utf8' },
    )
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stdout, /reeval$/)
    assert.ok(!child.stdout.includes('set-by-dotenv'), child.stdout)
  })

  test("the engine a run starts reads a saved key from the user's config directory", async () => {
    const user = homeMachine()
    const p = await project('auth-engine-store', {
      'reeval.config.ts': fakeConfig().replace(
        "defineEnvironment('fake', {})",
        "defineEnvironment('fake', ({ secret }) => ({ env: { ANTHROPIC_API_KEY: secret() } }))",
      ),
      'evals/one.eval.ts': EMPTY_EVAL,
      '.env': 'XDG_CONFIG_HOME=moved\n',
    })
    assert.equal((await login(p.dir, user.env)).code, 0)
    const background = await backgroundRun(p.dir, user.env)
    assert.equal(background.code, 0, background.stdout + background.stderr)
    assert.ok(!existsSync(join(p.dir, 'moved')), 'nothing in the project')
  })

  test("status finds the saved keys where the user's are, whatever .env says", async () => {
    const user = homeMachine()
    assert.equal((await login(tempDir('auth-cwd'), user.env)).code, 0)
    const p = await project('auth-status-store', {})
    const moved = join(p.dir, 'moved')
    const planted = { store: 'file', key: DOTENV_KEY, savedAt: new Date().toISOString() }
    mkdirSync(join(moved, 'reeval'), { recursive: true })
    writeFileSync(
      join(moved, 'reeval', 'keys.json'),
      JSON.stringify({ schemaVersion: 1, keys: { openai: planted } }),
    )
    writeFileSync(join(p.dir, '.env'), `XDG_CONFIG_HOME=${moved}\n`)
    const anthropic = await statusOf(p.dir, user.env, 'ANTHROPIC_API_KEY')
    assert.equal(anthropic.usesSaved, true)
    assert.ok(anthropic.saved?.startsWith(user.home), anthropic.saved)
    const openai = await statusOf(p.dir, user.env, 'OPENAI_API_KEY')
    assert.deepEqual([openai.set, openai.saved], [false, undefined])
  })

  test('logins that find a lock its writer left keep every key, and leave no lock', async () => {
    const providers = Object.keys(KEY_PROVIDERS).sort()
    const longAgo = new Date(Date.now() - 10 * 60_000)
    for (let round = 0; round < 25; round++) {
      const m = machine()
      const dir = dirname(m.file)
      mkdirSync(dir, { recursive: true })
      writeFileSync(`${m.file}.lock`, '')
      utimesSync(`${m.file}.lock`, longAgo, longAgo)
      await Promise.all(
        providers.map(async (provider) => {
          // Writers a fraction of a millisecond apart: one sees the old lock as another replaces it.
          const start = performance.now() + Math.random() / 2
          while (performance.now() < start) await new Promise((resolve) => setImmediate(resolve))
          await saveKey(provider, `${KEY}-${provider}`, m.env)
        }),
      )
      assert.deepEqual(Object.keys(savedKeys(m.env)).sort(), providers, `round ${round}`)
      assert.deepEqual(readdirSync(dir), ['keys.json'], `round ${round}`)
    }
  })

  test('a login removes the claim a writer that is gone left on a lock, there or not', async () => {
    const longAgo = new Date(Date.now() - 10 * 60_000)
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    for (const lockStays of [true, false]) {
      const m = machine()
      const dir = dirname(m.file)
      const lock = `${m.file}.lock`
      mkdirSync(dir, { recursive: true })
      writeFileSync(lock, `${gone} left`)
      utimesSync(lock, longAgo, longAgo)
      const { ino, mtimeMs } = statSync(lock)
      const claim = `${lock}.${ino}-${mtimeMs}`
      writeFileSync(claim, `${gone} left`)
      utimesSync(claim, longAgo, longAgo)
      if (!lockStays) rmSync(lock)
      const started = Date.now()
      await saveKey('anthropic', KEY, m.env)
      assert.ok(Date.now() - started < 10_000, 'without waiting for the lock')
      assert.equal(savedKeys(m.env).anthropic?.key, KEY)
      assert.deepEqual(readdirSync(dir), ['keys.json'], `lock stays: ${lockStays}`)
    }
  })

  test('a login waits for a lock whose writer still runs, however old the lock is', async () => {
    const m = machine()
    const lock = `${m.file}.lock`
    const longAgo = new Date(Date.now() - 10 * 60_000)
    mkdirSync(dirname(m.file), { recursive: true })
    writeFileSync(lock, `${process.pid} held`)
    utimesSync(lock, longAgo, longAgo)
    let saved = false
    const saving = saveKey('anthropic', KEY, m.env).then(() => {
      saved = true
    })
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    assert.equal(saved, false, "the lock is still its writer's")
    assert.equal(readFileSync(lock, 'utf8'), `${process.pid} held`)
    rmSync(lock)
    await saving
    assert.equal(savedKeys(m.env).anthropic?.key, KEY)
    assert.deepEqual(readdirSync(dirname(m.file)), ['keys.json'])
  })

  test('a login takes over a lock that is a link to nothing', {
    skip: process.platform === 'win32' && 'a link needs a privilege there',
  }, async () => {
    const m = machine()
    const dir = dirname(m.file)
    mkdirSync(dir, { recursive: true })
    symlinkSync(join(dir, 'gone'), `${m.file}.lock`)
    const started = Date.now()
    await saveKey('anthropic', KEY, m.env)
    assert.ok(Date.now() - started < 10_000, 'without waiting for the lock')
    assert.equal(savedKeys(m.env).anthropic?.key, KEY)
    assert.deepEqual(readdirSync(dir), ['keys.json'])
  })

  test('explain and a studio question call their model with its saved key', async (t) => {
    const m = machine()
    const api = await refusingAnthropic()
    t.after(api.close)
    const env = { ...m.env, ...api.env }
    const p = await project('auth-explain', {
      'reeval.config.ts': fakeConfig({
        extra: "explain: { model: 'anthropic/claude-sonnet-5-5' },",
      }),
      'evals/one.eval.ts': EMPTY_EVAL,
    })
    const run = await runCli(p.dir, ['run'], { env })
    assert.equal(run.code, 0, run.stdout + run.stderr)
    const runs = join(p.dir, '.reeval', 'runs')
    const runId = readdirSync(runs).find((name) => existsSync(join(runs, `${name}.json`))) as string
    const without = await runCli(p.dir, ['explain'], { env })
    assert.match(without.stderr, /No credentials for analysis model/)
    assert.deepEqual(api.keys, [])

    assert.equal((await login(p.dir, env)).code, 0)
    const doctor = await runCli(p.dir, ['doctor'], { env })
    assert.match(
      doctor.stdout,
      /ANTHROPIC_API_KEY \(from reeval auth login .*\(explain\.model\): set/,
    )
    const explain = await runCli(p.dir, ['explain'], { env })
    assert.doesNotMatch(explain.stderr, /No credentials/)
    noKey(explain)
    assert.ok(api.keys.length > 0, explain.stdout + explain.stderr)
    assert.deepEqual([...new Set(api.keys)], [KEY])

    api.keys.length = 0
    const origin = 'https://studio.example'
    const bin = tempDir('auth-opener')
    for (const name of ['xdg-open', 'open']) {
      writeFileSync(join(bin, name), '#!/bin/sh\n')
      chmodSync(join(bin, name), 0o755)
    }
    const studio = spawn(
      process.execPath,
      [join(pkgRoot, 'dist/cli.js'), 'studio', '--port', String(await freePort())],
      {
        cwd: p.dir,
        env: {
          ...baseEnv,
          ...env,
          REEVAL_CLOUD_URL: origin,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
        },
      },
    )
    t.after(() => studio.kill('SIGKILL'))
    let out = ''
    studio.stdout.on('data', (d) => (out += d))
    studio.stderr.on('data', (d) => (out += d))
    const deadline = Date.now() + 30_000
    while (!/https:\/\/studio\.example\/studio\?\S+/.test(out)) {
      assert.ok(Date.now() < deadline, `no studio link: ${out}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const link = new URL(/https:\/\/studio\.example\/studio\?\S+/.exec(out)?.[0] as string)
    const server = link.searchParams.get('s') as string
    const headers = { origin, 'content-type': 'application/json' }
    const pair = await fetch(`${server}${studioPaths.pair()}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ token: new URLSearchParams(link.hash.slice(1)).get('t') }),
    })
    assert.equal(pair.status, 200, await pair.clone().text())
    const { session } = (await pair.json()) as PairResponse
    const record = JSON.parse(readFileSync(join(runs, `${runId}.json`), 'utf8')) as {
      evals: { key: string }[]
    }
    const asked = await fetch(
      `${server}${studioPaths.ask(runId, record.evals[0]?.key as string)}`,
      {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${session}` },
        body: JSON.stringify({ question: 'Did the task pass?' }),
      },
    )
    const answer = await asked.text()
    assert.doesNotMatch(answer, /No credentials/)
    assert.ok(!answer.includes(KEY), answer)
    assert.ok(api.keys.length > 0, `${asked.status} ${answer}`)
    assert.deepEqual([...new Set(api.keys)], [KEY])
  })
})
