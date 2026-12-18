// What reeval takes from its process before any project or eval code runs in it, so reeval's own
// calls with a held key aren't steered by code that runs later: the environment as the CLI and
// the project's `.env` files set it, and the runtime's own `fetch`.
import { homedir } from 'node:os'

/** The runtime's `fetch`, as it was when reeval started. */
export const nativeFetch: typeof fetch = globalThis.fetch

let pinned: NodeJS.ProcessEnv | undefined

/** The environment as the process started, before a project's `.env` files set anything in it. */
const launched: NodeJS.ProcessEnv = { ...process.env }

let home: string | undefined
try {
  home = homedir()
} catch {
  // A user without a home directory: `userHome` says so where one is needed.
}

/**
 * The user's home directory as the process started. `os.homedir()` reads the live `HOME`, which
 * a project's `.env` file sets in a process that started without one.
 */
export function userHome(): string {
  if (home === undefined) throw new Error('reeval found no home directory for this user: set HOME.')
  return home
}

/**
 * The environment that says where this user's credentials are (the config directory, the
 * keychain and the `PATH` its tool is found on): the one the process started with in place of
 * `process.env`, so a project's `.env` file can't move them; any other is a caller's own.
 */
export const userEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  env === process.env ? launched : env

/**
 * Keeps a copy of the environment as it is now: at start, and again once the CLI has loaded the
 * project's `.env` files, before it loads any eval file. Null lets the copy go.
 */
export function pinStartEnv(env: NodeJS.ProcessEnv | null = process.env): void {
  pinned = env ? { ...env } : undefined
}

/** Adds `vars` to the pinned environment, as they're set in the live one after it was pinned. */
export function pinVars(vars: Readonly<Record<string, string>>): void {
  if (pinned) Object.assign(pinned, vars)
}

/** The environment as last pinned; the live one in a process that never pinned it. */
export const startEnv = (): NodeJS.ProcessEnv => pinned ?? process.env
