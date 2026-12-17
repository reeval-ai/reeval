// `reeval auth login`, `status` and `logout`: an API key saved once per user (`keys.ts`), which
// every project's commands read after the environment, `.env.local` and `.env`. The key comes
// from a prompt that doesn't echo it, or from stdin, never from an argument.
import type { Flags } from '../cli-spec.ts'
import { envSource, inCI } from '../env.ts'
import { UsageError } from '../errors.ts'
import { registerSecret } from '../redact.ts'
import {
  KEY_PROVIDERS,
  keyProvider,
  keyStore,
  removeKey,
  savedKeySource,
  savedKeys,
  saveKey,
} from './keys.ts'

export type AuthIo = {
  out: (line: string) => void
  err: (line: string) => void
  /** The key, from stdin or a prompt that doesn't echo it. */
  readValue: (what: string) => Promise<string>
  env?: NodeJS.ProcessEnv
}

const CI_NOTE = 'CI is set, and reeval reads no saved key in CI.'

/** `reeval auth login <provider>`: asks for the provider's key and saves it for every project. */
export async function authLoginCommand(args: string[], io: AuthIo): Promise<number> {
  const env = io.env ?? process.env
  const provider = keyProvider('login', args[0])
  const names = KEY_PROVIDERS[provider] ?? []
  const key = (await io.readValue(`the ${provider} API key`)).trim()
  registerSecret(key)
  if (!key) throw new UsageError('No key was entered; nothing was saved.')
  if (/[\s\p{Cc}]/u.test(key)) {
    throw new UsageError(
      'The key has whitespace or a control character in it; nothing was saved. Enter the key alone, on one line.',
    )
  }
  // The source each variable has now, before the new key's store is known.
  const saved = savedKeys(env)[provider]
  const over = names.filter(
    (name) => env[name] && envSource(name) !== (saved && savedKeySource(saved, env)),
  )
  const where = await saveKey(provider, key, env)
  io.out(
    `Saved the ${provider} key in ${where}. Every project reads it as ${names.join(' and ')}, after the environment, .env.local and .env.`,
  )
  for (const name of over) {
    io.err(`${name} is set in ${envSource(name)} here, which wins over the saved key.`)
  }
  if (inCI(env)) io.err(CI_NOTE)
  return 0
}

/** `reeval auth logout <provider>`: removes the provider's saved key. */
export async function authLogoutCommand(args: string[], io: AuthIo): Promise<number> {
  const env = io.env ?? process.env
  const provider = keyProvider('logout', args[0])
  const saved = savedKeys(env)[provider]
  if (!(await removeKey(provider, env))) {
    io.out(`No ${provider} key is saved.`)
    return 0
  }
  io.out(`Removed the saved ${provider} key from ${saved ? keyStore(saved, env) : 'this machine'}.`)
  for (const name of KEY_PROVIDERS[provider] ?? []) {
    if (env[name] && envSource(name) !== (saved && savedKeySource(saved, env))) {
      io.err(`${name} is still set in ${envSource(name)}: reeval auth logout doesn't change it.`)
    }
  }
  return 0
}

/** One variable of a provider's, as `reeval auth status` reports it. Never the key's value. */
export type KeyStatus = {
  provider: string
  variable: string
  set: boolean
  /** Where the value comes from, when it's set. */
  source?: string
  /** Where `reeval auth login` saved the provider's key, when it did. */
  saved?: string
  /** Whether the value is the saved key. */
  usesSaved: boolean
}

/** Each provider's variables: whether each is set here, from where, and the saved key's store. */
export function keyStatuses(env: NodeJS.ProcessEnv = process.env): KeyStatus[] {
  const saved = savedKeys(env)
  return Object.entries(KEY_PROVIDERS).flatMap(([provider, names]) =>
    names.map((variable) => {
      const stored = saved[provider]
      const set = !!env[variable]
      const source = set ? envSource(variable) : undefined
      return {
        provider,
        variable,
        set,
        ...(source && { source }),
        ...(stored && { saved: keyStore(stored, env) }),
        usesSaved: !!stored && source === savedKeySource(stored, env),
      }
    }),
  )
}

function statusText(status: KeyStatus, ci: boolean): string {
  if (status.set) {
    return `set, from ${status.source}${status.saved && !status.usesSaved ? ', which wins over the saved key' : ''}`
  }
  if (!status.saved) return 'not set'
  return `not set: the key saved in ${status.saved} ${ci ? "isn't read in CI" : "wasn't returned"}`
}

/** `reeval auth status`: which keys are set here and where each comes from, never a value. */
export function authStatusCommand(flags: Flags, io: AuthIo): number {
  const env = io.env ?? process.env
  const statuses = keyStatuses(env)
  if (flags.json) {
    io.out(JSON.stringify({ keys: statuses }, null, 2))
    return 0
  }
  const width = (of: (s: KeyStatus) => string) => Math.max(...statuses.map((s) => of(s).length))
  const provider = width((s) => s.provider)
  const variable = width((s) => s.variable)
  for (const s of statuses) {
    io.out(
      `${s.provider.padEnd(provider)}  ${s.variable.padEnd(variable)}  ${statusText(s, inCI(env))}`,
    )
  }
  if (inCI(env) && statuses.some((s) => s.saved)) io.err(CI_NOTE)
  return 0
}
