// The API keys `reeval auth login` saves once per user, for every project: each in the OS keychain
// when there is one, else in the credentials file (mode 0600), which also records where each key
// is. A command reads them as it loads the environment (`env.ts`), after the shell, `.env.local`
// and `.env`, into the variables each provider's key goes in, so every reader of a host key gets a
// saved one as it gets any other.
import { UsageError } from '../errors.ts'
import {
  credentialsPath,
  readCredentials,
  readCredentialsSync,
  writeCredentials,
} from './credentials.ts'
import { keychain } from './keychain.ts'
import type { StoredKey } from './types.ts'

/**
 * The providers `reeval auth login` takes, each with the variables its key goes in. Google's one
 * key is read under either name, by its AI SDK package and by the harnesses that take a Gemini
 * key.
 */
export const KEY_PROVIDERS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  cursor: ['CURSOR_API_KEY'],
  google: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  'typesafe-ai': ['TYPESAFE_AI_API_KEY'],
  vercel: ['AI_GATEWAY_API_KEY'],
  xai: ['XAI_API_KEY'],
}

/** A provider's keychain account, which no platform's origin (a sign-in's account) can be. */
const keyAccount = (provider: string) => `api-key:${provider}`

/** Where a saved key is, as the CLI names it: `the macOS keychain`, or the credentials file. */
export const keyStore = (stored: StoredKey, env: NodeJS.ProcessEnv = process.env): string =>
  stored.store === 'keychain' ? (keychain(env)?.name ?? 'the OS keychain') : credentialsPath(env)

/** How `reeval doctor` and `reeval auth status` name a saved key as a variable's source. */
export const savedKeySource = (stored: StoredKey, env: NodeJS.ProcessEnv = process.env): string =>
  `reeval auth login (${keyStore(stored, env)})`

/** The saved keys by provider, from the file alone: where each is, and no keychain call. */
export const savedKeys = (env: NodeJS.ProcessEnv = process.env): Record<string, StoredKey> =>
  readCredentialsSync(env).keys ?? {}

/**
 * A saved key's value, without yielding: null when its store no longer has it, undefined when
 * the keychain didn't answer.
 */
export function readSavedKey(
  provider: string,
  stored: StoredKey,
  env: NodeJS.ProcessEnv = process.env,
): string | null | undefined {
  if (stored.store === 'file') return stored.key || null
  const chain = keychain(env)
  return chain ? chain.read(keyAccount(provider)) : null
}

/**
 * Saves the provider's key, replacing any it had: in the keychain when it takes it, else in the
 * file. Returns where the key went, as `reeval auth login` names it.
 */
export async function saveKey(
  provider: string,
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const doc = await readCredentials(env)
  const account = keyAccount(provider)
  const chain = keychain(env)
  const kept = chain && (await chain.set(account, key)) && (await chain.get(account)) === key
  if (chain && !kept) await chain.delete(account)
  const stored: StoredKey = {
    store: kept ? 'keychain' : 'file',
    ...(kept ? {} : { key }),
    savedAt: new Date().toISOString(),
  }
  doc.keys = { ...doc.keys, [provider]: stored }
  await writeCredentials(doc, env)
  return keyStore(stored, env)
}

/** Removes the provider's saved key from the file and the keychain; false when it had none. */
export async function removeKey(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const doc = await readCredentials(env)
  const { [provider]: stored, ...rest } = doc.keys ?? {}
  if (!stored) return false
  if (stored.store === 'keychain') await keychain(env)?.delete(keyAccount(provider))
  doc.keys = rest
  await writeCredentials(doc, env)
  return true
}

/** The provider `reeval auth login` or `logout` was given, or a refusal that lists them. */
export function keyProvider(command: string, name: string | undefined): string {
  if (name !== undefined && Object.hasOwn(KEY_PROVIDERS, name)) return name
  const providers = Object.keys(KEY_PROVIDERS).join(', ')
  throw new UsageError(
    name === undefined
      ? `reeval auth ${command} needs a provider: ${providers}`
      : `reeval auth ${command} takes a provider's name (${providers}), and got something else. A key is never an argument: reeval auth login asks for it.`,
  )
}
