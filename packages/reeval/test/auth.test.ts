// `reeval auth login`, `status` and `logout`: an API key saved once per user, in a fake OS
// keychain on `PATH` or the keys file of a temporary config directory, and read by the commands
// that need it after the environment, `.env.local` and `.env`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
import { delimiter, dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { childEnv } from '../src/env.ts'
import { DIRECT_PROVIDERS, ROUTED_KEYS } from '../src/judge/index.ts'
import { removeLogin, saveLogin } from '../src/login/credentials.ts'
import { KEY_PROVIDERS, removeKey, savedKeys, saveKey } from '../src/login/keys.ts'
import { type CliRun, fakeConfig, pkgRoot, project, runCli, tempDir } from './helpers.ts'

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
})
