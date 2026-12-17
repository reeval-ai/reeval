// The OS keychain `reeval login` keeps its token in, and `reeval auth login` its API keys: the
// macOS keychain through `security`, or the Secret Service through `secret-tool` on Linux. The
// secret goes to either on stdin, never on a command line another user's `ps` could read. With
// neither, it goes in the credentials file instead.
import { spawn, spawnSync } from 'node:child_process'

/**
 * The keychain item's service; its account is the platform's origin (`platformKey`), or a
 * provider's `keyAccount`.
 */
const SERVICE = 'reeval'
const TIMEOUT_MS = 10_000
/**
 * How long a command waits for a saved key as it starts: a keychain that asks for a password, or
 * can't, must not hold the command.
 */
const READ_TIMEOUT_MS = 5_000

export type Keychain = {
  /** How `reeval login` names it: `the macOS keychain`. */
  name: string
  /** Stores `token` for `account`; false when the keychain didn't take it. */
  set(account: string, token: string): Promise<boolean>
  get(account: string): Promise<string | null>
  /**
   * `get` without yielding, for a command that reads a saved key before anything else runs.
   * Undefined when the keychain didn't answer (its tool isn't there, or it took too long), so
   * the caller asks it nothing more.
   */
  read(account: string): string | null | undefined
  delete(account: string): Promise<void>
}

type Ran = { code: number | null; stdout: string }

function exec(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input = '',
): Promise<Ran | null> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: TIMEOUT_MS,
      windowsHide: true,
    })
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d
    })
    child.on('error', () => resolve(null))
    child.on('close', (code) => resolve({ code, stdout }))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

function execSync(cmd: string, args: string[], env: NodeJS.ProcessEnv): string | null | undefined {
  const ran = spawnSync(cmd, args, {
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: READ_TIMEOUT_MS,
    windowsHide: true,
  })
  if (ran.error || ran.signal) return undefined
  return ran.status === 0 ? ran.stdout.trim() || null : null
}

/** What `security -i` takes as one quoted word: printable ASCII without a quote or backslash. */
const quotable = (s: string) => /^[\x20-\x7e]+$/.test(s) && !/["\\]/.test(s)

const macosFind = (account: string) => ['find-generic-password', '-s', SERVICE, '-a', account, '-w']

const macos = (env: NodeJS.ProcessEnv): Keychain => ({
  name: 'the macOS keychain',
  async set(account, token) {
    if (!quotable(account) || !quotable(token)) return false
    const line = `add-generic-password -U -s ${SERVICE} -l "reeval login" -a "${account}" -w "${token}"\n`
    const ran = await exec('security', ['-i'], env, line)
    return ran?.code === 0
  },
  async get(account) {
    const ran = await exec('security', macosFind(account), env)
    return ran?.code === 0 ? ran.stdout.trim() || null : null
  },
  read: (account) => execSync('security', macosFind(account), env),
  async delete(account) {
    await exec('security', ['delete-generic-password', '-s', SERVICE, '-a', account], env)
  },
})

const secretServiceFind = (account: string) => ['lookup', 'service', SERVICE, 'account', account]

const secretService = (env: NodeJS.ProcessEnv): Keychain => ({
  name: 'the Secret Service keyring',
  async set(account, token) {
    const ran = await exec(
      'secret-tool',
      ['store', `--label=reeval login (${account})`, 'service', SERVICE, 'account', account],
      env,
      token,
    )
    return ran?.code === 0
  },
  async get(account) {
    const ran = await exec('secret-tool', secretServiceFind(account), env)
    return ran?.code === 0 ? ran.stdout.trim() || null : null
  },
  read: (account) => execSync('secret-tool', secretServiceFind(account), env),
  async delete(account) {
    await exec('secret-tool', ['clear', 'service', SERVICE, 'account', account], env)
  },
})

/**
 * This machine's keychain, or null when it has none reeval uses: `REEVAL_NO_KEYCHAIN` is set,
 * it's Windows, or Linux without a D-Bus session (the Secret Service needs one).
 */
export function keychain(env: NodeJS.ProcessEnv = process.env): Keychain | null {
  if (env.REEVAL_NO_KEYCHAIN) return null
  if (process.platform === 'darwin') return macos(env)
  if (process.platform === 'linux' && env.DBUS_SESSION_BUS_ADDRESS) return secretService(env)
  return null
}
