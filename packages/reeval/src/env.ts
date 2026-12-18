import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { KEY_PROVIDERS, keyStore, readSavedKey, savedKeySource, savedKeys } from './login/keys.ts'
import { registerSecret } from './redact.ts'
import { pinStartEnv, userEnv } from './startup.ts'
import { withoutBom } from './text.ts'

/**
 * Security-sensitive opt-in flags that must come from the caller's process environment, never from
 * a repository's `.env` or `.env.local` file.
 */
const ENV_FILE_BLOCKLIST = new Set(['REEVAL_ALLOW_HOST_SANDBOX'])

/** Where each variable `loadEnvFiles` or a saved key set came from: `.env.local`, `.env`, or a saved key's store. */
const sources = new Map<string, string>()

/** A saved key's store didn't answer, or the file isn't readable: this process asks no more. */
let savedKeysOff = false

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

/** Each saved key this process read, by provider, so a keychain is asked once for each. */
const readKeys = new Map<string, string | null>()

/**
 * Where a variable's value came from, as `reeval doctor` and `reeval auth status` name it: the
 * environment, `.env.local`, `.env`, or `reeval auth login` with the key's store.
 */
export const envSource = (name: string): string => sources.get(name) ?? 'the environment'

/**
 * The values of the `reeval auth login` keys for `names` (every saved key's variables without
 * them): a provider's, only when the environment and `.env` files set none of its variables, even
 * to an empty value. Never in CI. A store that fails or doesn't answer gives nothing more, with
 * one line on stderr.
 */
export function savedKeyVars(
  names?: Iterable<string>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const vars: Record<string, string> = {}
  if (savedKeysOff || inCI(env)) return vars
  const off = (why: string) => {
    savedKeysOff = true
    process.stderr.write(`reeval: ${why}, so the keys reeval auth login saved aren't used.\n`)
  }
  let saved: ReturnType<typeof savedKeys>
  try {
    saved = savedKeys()
  } catch (error) {
    off(`couldn't read the keys file (${(error as Error).message})`)
    return vars
  }
  const wanted = names && new Set(names)
  for (const [provider, stored] of Object.entries(saved)) {
    const all = KEY_PROVIDERS[provider] ?? []
    if (all.some((name) => env[name] !== undefined)) continue
    const targets = wanted ? all.filter((name) => wanted.has(name)) : all
    if (!targets.length) continue
    const key = readKeys.has(provider) ? readKeys.get(provider) : readSavedKey(provider, stored)
    if (key === undefined) {
      off(`${keyStore(stored)} didn't answer`)
      return vars
    }
    readKeys.set(provider, key)
    if (!key) continue
    registerSecret(key)
    for (const name of targets) {
      vars[name] = key
      sources.set(name, savedKeySource(stored))
    }
  }
  return vars
}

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
      if (ENV_FILE_BLOCKLIST.has(key) || process.env[key] !== undefined) continue
      process.env[key] = value
      sources.set(key, name)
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
