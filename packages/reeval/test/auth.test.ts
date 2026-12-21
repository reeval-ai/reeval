// Where reeval finds a user's credentials: the config directory and the keychain's settings, as
// the environment the process started with sets them, not as a project's `.env` does.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { childEnv } from '../src/env.ts'
import { pkgRoot } from './helpers.ts'

describe("where a user's credentials are", () => {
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
})
