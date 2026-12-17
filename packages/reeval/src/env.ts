import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { KEY_PROVIDERS, keyStore, readSavedKey, savedKeySource, savedKeys } from './login/keys.ts'
import { registerSecret } from './redact.ts'
import { pinStartEnv } from './startup.ts'
import { withoutBom } from './text.ts'

/**
 * Security-sensitive opt-in flags that must come from the caller's process environment, never from
 * a repository's `.env` or `.env.local` file.
 */
const ENV_FILE_BLOCKLIST = new Set(['REEVAL_ALLOW_HOST_SANDBOX'])

/** Where each variable `loadEnvFiles` set came from: `.env.local`, `.env`, or a saved key's store. */
const sources = new Map<string, string>()

/** A saved key's store didn't answer, or the file isn't readable: this process asks no more. */
let savedKeysOff = false

/**
 * Where a variable's value came from, as `reeval doctor` and `reeval auth status` name it: the
 * environment, `.env.local`, `.env`, or `reeval auth login` with the key's store.
 */
export const envSource = (name: string): string => sources.get(name) ?? 'the environment'

/**
 * Sets each `reeval auth login` key in the variables of its provider that are unset or empty, so
 * the keychain is asked only for a key no other source has. Never in CI, and a store that fails or
 * doesn't answer leaves the variables as they were, with one line on stderr.
 */
function loadSavedKeys(): void {
  if (savedKeysOff || inCI()) return
  const off = (why: string) => {
    savedKeysOff = true
    process.stderr.write(`reeval: ${why}, so the keys reeval auth login saved aren't used.\n`)
  }
  let saved: ReturnType<typeof savedKeys>
  try {
    saved = savedKeys()
  } catch (error) {
    off(`couldn't read the credentials file (${(error as Error).message})`)
    return
  }
  for (const [provider, stored] of Object.entries(saved)) {
    const unset = (KEY_PROVIDERS[provider] ?? []).filter((name) => !process.env[name])
    if (!unset.length) continue
    const key = readSavedKey(provider, stored)
    if (key === undefined) {
      off(`${keyStore(stored)} didn't answer`)
      return
    }
    if (!key) continue
    registerSecret(key)
    for (const name of unset) {
      process.env[name] = key
      sources.set(name, savedKeySource(stored))
    }
  }
}

/**
 * Loads .env.local, then .env, from the config file's directory (the current one only without a
 * config), so `reeval run` from a subdirectory reads the project's, then the keys `reeval auth
 * login` saved. None overrides a variable that's already set, so the environment wins over
 * .env.local, which wins over .env, which wins over a saved key. Returns the files it read.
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
  loadSavedKeys()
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
