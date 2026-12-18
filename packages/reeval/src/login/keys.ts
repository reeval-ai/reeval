// The API keys `reeval auth login` saves once per user, for every project: each in the OS keychain
// when there is one, else in `keys.json` (mode 0600), which also records where each key is. It is
// its own file, not part of `credentials.json`, so a reeval from before `auth login` can't drop
// it. A command reads only the keys it needs (`env.ts`), after the shell, `.env.local` and `.env`.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { UsageError } from '../errors.ts'
import { readableKeys } from '../view/record.ts'
import { configDir, writePrivateJson } from './credentials.ts'
import { keychain } from './keychain.ts'
import type { KeysFile, StoredKey } from './types.ts'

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

/** `keys.json` in reeval's config directory. */
export const keysPath = (env: NodeJS.ProcessEnv = process.env) => join(configDir(env), 'keys.json')

/**
 * How long a write waits for another one's lock, and how old a lock or a claim on one is before
 * its writer can be gone.
 */
const LOCK_WAIT_MS = 30_000
const LOCK_STALE_MS = 60_000

/** Where a saved key is, as the CLI names it: `the macOS keychain`, or the keys file. */
export const keyStore = (stored: StoredKey, env: NodeJS.ProcessEnv = process.env): string =>
  stored.store === 'keychain'
    ? (keychain(env, { optedOut: true })?.name ?? 'the OS keychain')
    : keysPath(env)

/** How `reeval doctor` and `reeval auth status` name a saved key as a variable's source. */
export const savedKeySource = (stored: StoredKey, env: NodeJS.ProcessEnv = process.env): string =>
  `reeval auth login (${keyStore(stored, env)})`

const isStoredKey = (value: unknown): value is StoredKey => {
  if (typeof value !== 'object' || value === null) return false
  const { store, key } = value as Partial<StoredKey>
  return store === 'keychain' || (store === 'file' && typeof key === 'string')
}

/** The keys file's entries for known providers, without one that isn't a saved key. */
function readKeys(env: NodeJS.ProcessEnv): KeysFile {
  const file = keysPath(env)
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, keys: {} }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new UsageError(
      `${file} isn't JSON: delete it, then reeval auth login saves the keys again`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new UsageError(
      `${file} isn't reeval's keys: delete it, then reeval auth login saves the keys again`,
    )
  }
  const doc = readableKeys(parsed as KeysFile, file)
  const entries = typeof doc.keys === 'object' && doc.keys !== null ? doc.keys : {}
  return {
    schemaVersion: 1,
    keys: Object.fromEntries(
      Object.entries(entries).filter(
        ([provider, stored]) => Object.hasOwn(KEY_PROVIDERS, provider) && isStoredKey(stored),
      ),
    ),
  }
}

async function writeKeys(doc: KeysFile, env: NodeJS.ProcessEnv): Promise<void> {
  if (Object.keys(doc.keys).length) await writePrivateJson(keysPath(env), doc)
  else await rm(keysPath(env), { force: true })
}

const tooOld = (info: { mtimeMs: number }) => Date.now() - info.mtimeMs > LOCK_STALE_MS

/** Whether the process a lock names is running: a writer that is only slow keeps its lock. */
async function writerRuns(lock: string): Promise<boolean> {
  const pid = Number.parseInt(await readFile(lock, 'utf8').catch(() => ''), 10)
  if (!(pid > 0)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A lock file as it is now, without following a link: `stale` when its writer is gone. */
async function lockState(lock: string): Promise<{ id: string; stale: boolean } | null> {
  const info = await lstat(lock).catch(() => null)
  if (!info) return null
  return {
    id: `${info.ino}-${info.mtimeMs}`,
    stale: !info.isFile() || (tooOld(info) && !(await writerRuns(lock))),
  }
}

/** Removes each claim a writer that is gone left on a lock, whether or not that lock is still there. */
async function dropOldClaims(lock: string): Promise<void> {
  const dir = dirname(lock)
  for (const name of await readdir(dir)) {
    if (!name.startsWith(`${basename(lock)}.`)) continue
    const info = await lstat(join(dir, name)).catch(() => null)
    if (info && tooOld(info)) await rm(join(dir, name), { force: true })
  }
}

/**
 * Puts this process's lock in place of one whose writer is gone. `seen` is that lock, as its
 * inode and time: the claim's name has it, so one process alone replaces a given lock, and only
 * while it is still the lock. The claim becomes the lock, so the lock is never absent for a third
 * process to create. `dropOldClaims` can remove a claim just made in place of an old one, so two
 * processes can hold one claim: whichever of them moves it, the lock is the one's that wrote it.
 */
async function takeOver(lock: string, seen: string, owner: string): Promise<boolean> {
  const claim = `${lock}.${seen}`
  try {
    await writeFile(claim, owner, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    if ((await lockState(lock))?.id !== seen) return false
    await rename(claim, lock).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    return (await readFile(lock, 'utf8').catch(() => null)) === owner
  } finally {
    await rm(claim, { force: true })
  }
}

/** Runs `change` while this process alone may write the keys file. */
async function locked<T>(env: NodeJS.ProcessEnv, change: () => Promise<T>): Promise<T> {
  const lock = `${keysPath(env)}.lock`
  const owner = `${process.pid} ${randomUUID()}`
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    await dropOldClaims(lock)
    try {
      await writeFile(lock, owner, { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const held = await lockState(lock)
    if (held?.stale && (await takeOver(lock, held.id, owner))) break
    if (Date.now() > deadline) {
      throw new UsageError(
        `Another reeval auth command holds ${lock}. Try again, or delete it if none is running.`,
      )
    }
    await sleep(25 + Math.random() * 50)
  }
  try {
    return await change()
  } finally {
    const holder = await readFile(lock, 'utf8').catch(() => null)
    if (holder === owner) await rm(lock, { force: true })
  }
}

/** The saved keys by provider, from the file alone: where each is, and no keychain call. */
export const savedKeys = (env: NodeJS.ProcessEnv = process.env): Record<string, StoredKey> =>
  readKeys(env).keys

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

/** Where `saveKey` put the key, and the store of an older copy it couldn't remove, if any. */
export type Saved = { where: string; stale?: string }

/**
 * Saves the provider's key, replacing any it had: in the keychain when it takes it, else in the
 * file, and removes an older copy from the keychain when the key goes in the file.
 */
export function saveKey(
  provider: string,
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Saved> {
  return locked(env, async () => {
    const doc = readKeys(env)
    const previous = doc.keys[provider]
    const account = keyAccount(provider)
    const chain = keychain(env)
    const kept = !!chain && (await chain.set(account, key)) && (await chain.get(account)) === key
    let stale: string | undefined
    if (!kept && (chain || previous?.store === 'keychain')) {
      const any = keychain(env, { optedOut: true })
      if (any && !(await any.delete(account))) stale = any.name
    }
    const stored: StoredKey = {
      store: kept ? 'keychain' : 'file',
      ...(kept ? {} : { key }),
      savedAt: new Date().toISOString(),
    }
    doc.keys[provider] = stored
    await writeKeys(doc, env)
    return { where: keyStore(stored, env), ...(stale && { stale }) }
  })
}

/** What `removeKey` did: nothing was saved, the key is gone from `from`, or `failed` kept it. */
export type Removed = { removed: false } | { removed: true; from: string } | { failed: string }

/**
 * Removes the provider's saved key from the file and the keychain. A key the keychain holds stays
 * saved when the keychain doesn't remove it, so `reeval auth status` still names it.
 */
export function removeKey(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Removed> {
  return locked(env, async () => {
    const doc = readKeys(env)
    const stored = doc.keys[provider]
    if (!stored) return { removed: false }
    const account = keyAccount(provider)
    const from = keyStore(stored, env)
    if (stored.store === 'keychain') {
      const chain = keychain(env, { optedOut: true })
      if (!chain || !(await chain.delete(account))) return { failed: chain?.name ?? from }
    } else {
      // An older copy the keychain may still hold; the key itself is in the file.
      await keychain(env)?.delete(account)
    }
    delete doc.keys[provider]
    await writeKeys(doc, env)
    return { removed: true, from }
  })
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
