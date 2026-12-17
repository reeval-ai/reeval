// `reeval auth login`, `status` and `logout`: an API key saved once per user, in a fake OS
// keychain on `PATH` or the credentials file of a temporary config directory, and read by every
// command after the environment, `.env.local` and `.env`.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { describe, test } from 'node:test'
import { DIRECT_PROVIDERS, ROUTED_KEYS } from '../src/judge/index.ts'
import { removeLogin, saveLogin } from '../src/login/credentials.ts'
import { KEY_PROVIDERS, removeKey, savedKeys, saveKey } from '../src/login/keys.ts'
import { type CliRun, fakeConfig, project, runCli, tempDir } from './helpers.ts'

const KEY = 'test-key-123-saved'
const SHELL_KEY = 'test-key-456-shell'
const LOCAL_KEY = 'test-key-789-local'
const DOTENV_KEY = 'test-key-012-dotenv'

/** A machine with no keychain: a config directory of its own, where the file holds the keys. */
function machine(extra: NodeJS.ProcessEnv = {}) {
  const config = tempDir('auth-config')
  return {
    file: join(config, 'reeval', 'credentials.json'),
    env: { XDG_CONFIG_HOME: config, REEVAL_NO_KEYCHAIN: '1', ...extra } as NodeJS.ProcessEnv,
  }
}

const noKeychain =
  process.platform !== 'darwin' && process.platform !== 'linux' && 'reeval uses no keychain here'

/**
 * A fake of this platform's keychain tool first on `PATH` (`security` on macOS, `secret-tool` on
 * Linux): one file per account, and the arguments of every call in `log`. `behavior` makes every
 * call fail, or never answer.
 */
function fakeKeychain(behavior: 'works' | 'fails' | 'hangs' = 'works') {
  const bin = tempDir('auth-bin')
  const store = tempDir('auth-keyring')
  const log = join(store, 'argv.log')
  const head = `#!/bin/sh
echo "$@" >> "${log}"
${behavior === 'fails' ? 'exit 1' : behavior === 'hangs' ? 'exec sleep 60' : ''}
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
      /reeval: couldn't read the credentials file \(.*isn't JSON.*\), so the keys reeval auth login saved aren't used\./,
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

  test("a run's trial reads the saved key as it reads one from .env, masked in its output and record", async () => {
    const m = machine()
    const p = await project('auth-run', {
      'reeval.config.ts': fakeConfig(),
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
    assert.match(without.stdout + without.stderr, /ANTHROPIC_API_KEY is not set in the trial/)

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

  test('saved keys and a cloud sign-in share the file, and removing one keeps the other', async () => {
    const m = machine()
    const base = new URL('https://cloud.example.test')
    await saveLogin(base, 'session-token', { email: 'ada@example.com' }, m.env)
    assert.equal(await saveKey('openai', KEY, m.env), m.file)
    await removeLogin(base, m.env)
    assert.equal(savedKeys(m.env).openai?.key, KEY)
    await saveLogin(base, 'session-token', { email: 'ada@example.com' }, m.env)
    assert.equal(await removeKey('openai', m.env), true)
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(m.file, 'utf8')).logins), [base.origin])
    assert.equal(await removeKey('openai', m.env), false)
    await removeLogin(base, m.env)
    assert.ok(!existsSync(m.file))
  })
})
