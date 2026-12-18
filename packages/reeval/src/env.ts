import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { pinStartEnv, userEnv } from './startup.ts'
import { withoutBom } from './text.ts'

/**
 * Security-sensitive opt-in flags that must come from the caller's process environment, never from
 * a repository's `.env` or `.env.local` file.
 */
const ENV_FILE_BLOCKLIST = new Set(['REEVAL_ALLOW_HOST_SANDBOX'])

/**
 * The variables `userEnv` reads to find this user's credentials. A child `reeval` keeps its own
 * copy of them as it starts, so `childEnv` gives it this process's copy.
 */
const USER_ENV_VARS = [
  'XDG_CONFIG_HOME',
  'APPDATA',
  'HOME',
  'USERPROFILE',
  'REEVAL_NO_KEYCHAIN',
  'DBUS_SESSION_BUS_ADDRESS',
  'PATH',
]

/**
 * The environment a child `reeval` starts with: this process's, with `extra`. The variables that
 * say where the user's credentials are have the values this process started with, not a project
 * `.env` file's.
 */
export function childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const user = userEnv()
  for (const name of USER_ENV_VARS) {
    if (user[name] === undefined) delete env[name]
    else env[name] = user[name]
  }
  return { ...env, ...extra }
}

/**
 * Loads .env.local, then .env, from the config file's directory (the current one only without a
 * config), so `reeval run` from a subdirectory reads the project's. Neither overrides a variable
 * that's already set, so the environment wins over .env.local, which wins over .env. Returns the
 * files it read.
 */
export function loadEnvFiles(configPath: string | undefined): string[] {
  const dir = configPath ? dirname(configPath) : resolve('.')
  const read: string[] = []
  for (const name of ['.env.local', '.env']) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    for (const [key, value] of Object.entries(parseEnv(withoutBom(readFileSync(path, 'utf8'))))) {
      if (ENV_FILE_BLOCKLIST.has(key)) continue
      process.env[key] ??= value
    }
    read.push(path)
  }
  pinStartEnv()
  return read
}

/** `CI` is set to anything but `false`: records by default, forbids `.only`, names CI authors. */
export const inCI = (env: NodeJS.ProcessEnv = process.env): boolean =>
  !!env.CI && env.CI !== 'false'

/** Internal control knob: running in a browser playground where loopback servers aren't reachable. */
export const PLAYGROUND_ENV = 'REEVAL_PLAYGROUND'

/**
 * Whether reeval is running in a browser playground: `REEVAL_PLAYGROUND` set to a non-empty value
 * other than `0` or `false`.
 */
export function inPlayground(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[PLAYGROUND_ENV]
  return Boolean(value) && value !== '0' && value !== 'false'
}
