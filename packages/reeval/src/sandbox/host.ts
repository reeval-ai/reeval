import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Runner } from '@reeval/agents'
import type { EgressCapabilities } from '@reeval/sandbox-docker'
import { shellQuote } from '@reeval/sandbox-docker/process'
import type { ModelCall } from '../model-calls.ts'
import { withoutOtel } from '../otel-env.ts'
import { cacheDir } from '../root.ts'
import { hostListening } from '../trial/serve.ts'
import type {
  ExecResult,
  HostSandboxDescriptor,
  PlannedEgress,
  SandboxDescriptor,
} from '../types.ts'
import { InfraError, type NetworkSandbox } from './types.ts'

/**
 * Commands run on the host's own network with no container or egress gateway, so `host()` cannot
 * restrict, record, or switch egress policies and requires `egress: 'allow-all'`.
 */
export const HOST_EGRESS: EgressCapabilities = { enforce: 'none', record: false, switches: false }

/** Environment variable that opts a run into unisolated `host()` sandboxes. */
export const HOST_OPT_IN_ENV = 'REEVAL_ALLOW_HOST_SANDBOX'

/** Environment variable that silences `host()` plan and credential-forwarding warnings. */
export const HOST_NO_WARNING_ENV = 'REEVAL_NO_HOST_WARNING'

/**
 * Warning `@ai-sdk/harness`'s `warnCredentialBrokeringUnavailable` emits via `console.warn`
 * when a harness starts in a sandbox without request transformations (such as `host()`).
 */
export const CREDENTIAL_BROKERING_FALLBACK_WARNING =
  'The sandbox implementation does not support configuring request transformations, so credential brokering does not work. Falling back to less secure credential forwarding.'

/**
 * Whether `host()` warnings are silenced: `REEVAL_NO_HOST_WARNING` set to a non-empty value
 * other than `0` or `false`.
 */
export function hostWarningSilenced(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[HOST_NO_WARNING_ENV]
  return Boolean(value) && value !== '0' && value !== 'false'
}

/**
 * Shared host cache directory for `.ai-sdk-harness` CLI bootstraps so `install: 'auto'` does not
 * re-download or re-install agent CLIs on every `host()` trial.
 */
export const hostHarnessCacheDir = (): string => join(cacheDir(), 'host-harness-cache')

/**
 * Why a run that includes `host()` sandboxes cannot start without explicit opt-in, or undefined.
 */
export function hostOptInProblem(
  sandboxes: readonly SandboxDescriptor[],
  allowHost: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!sandboxes.some((s) => s.kind === 'host')) return undefined
  if (allowHost || env[HOST_OPT_IN_ENV] === '1') return undefined
  return `host() runs agents directly on this machine with your user's permissions and no isolation. Pass --allow-host or set ${HOST_OPT_IN_ENV}=1 to run.`
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function execVia(
  runner: Runner,
  command: string,
  opts: { cwd: string; env?: Record<string, string>; signal?: AbortSignal },
): Promise<ExecResult> {
  if (opts.signal?.aborted) throw opts.signal.reason
  const proc = runner.spawn(command, {
    cwd: opts.cwd,
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  const [stdout, stderr, exit] = await Promise.all([
    readStream(proc.stdout),
    readStream(proc.stderr),
    proc.exited,
  ])
  if (opts.signal?.aborted) throw opts.signal.reason
  return { exitCode: exit.code ?? 1, stdout, stderr }
}

const HOST_BRIDGE_PORT_RANGE = { min: 20_000, max: 32_767 } as const
const PORT_PICK_TRIES = 64

/** Bridge ports reserved by live `host()` sandboxes in this process. */
const activeBridgePorts = new Set<number>()

function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.unref()
    server.once('error', () => resolve(false))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })
}

/**
 * `@ai-sdk/harness` bridges bind `0.0.0.0` while `local().forwardPort()` connects via `127.0.0.1`;
 * checking both avoids ports already held on only one address (notably on macOS).
 */
async function portAvailable(port: number): Promise<boolean> {
  return (await canListen(port, '0.0.0.0')) && (await canListen(port, '127.0.0.1'))
}

function ephemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '0.0.0.0', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => {
        if (error) reject(error)
        else if (port > 0) resolve(port)
        else reject(new Error('OS assigned no TCP port'))
      })
    })
  })
}

/**
 * Reserves a free host TCP port for a `host()` sandbox's harness bridge. Picks below the OS
 * ephemeral range (32768+ on Linux, 49152+ on macOS) so outbound connections during a cold
 * harness install do not claim it before the bridge binds, falling back to an OS-assigned port
 * if random probes are all busy.
 */
async function allocateBridgePort(): Promise<number> {
  const span = HOST_BRIDGE_PORT_RANGE.max - HOST_BRIDGE_PORT_RANGE.min + 1
  for (let i = 0; i < PORT_PICK_TRIES; i++) {
    const port = HOST_BRIDGE_PORT_RANGE.min + Math.floor(Math.random() * span)
    if (activeBridgePorts.has(port)) continue
    // Reserve before awaiting so concurrent createHostSandbox() calls never pick the same port.
    activeBridgePorts.add(port)
    if (await portAvailable(port)) return port
    activeBridgePorts.delete(port)
  }
  for (let i = 0; i < 8; i++) {
    const port = await ephemeralPort()
    if (activeBridgePorts.has(port)) continue
    activeBridgePorts.add(port)
    if (await canListen(port, '127.0.0.1')) return port
    activeBridgePorts.delete(port)
  }
  throw new InfraError('host() could not allocate a free TCP port for the harness bridge')
}

/**
 * Runs a trial directly on the current machine with an isolated temporary `HOME` and workspace
 * (`work/`), sharing `<cacheDir>/host-harness-cache` via `<home>/.ai-sdk-harness`.
 */
export async function createHostSandbox(
  descriptor: HostSandboxDescriptor,
  options: {
    env?: Record<string, string>
    egress: PlannedEgress
    /** Overrides the shared `.ai-sdk-harness` cache directory (primarily for tests). */
    cacheDir?: string
  },
): Promise<NetworkSandbox> {
  if (
    options.egress.policy !== 'allow-all' ||
    (options.egress.setup && options.egress.setup.policy !== 'allow-all')
  ) {
    throw new InfraError("host() runs under egress: 'allow-all' only")
  }
  const parent = descriptor.dir ?? tmpdir()
  await mkdir(parent, { recursive: true })
  const base = await realpath(await mkdtemp(join(parent, 'reeval-host-')))
  const workdir = join(base, 'work')
  const stateDir = `${base}.state`
  let runner: Runner | undefined
  let bridgePort: number | undefined
  let portReleased = false
  const releasePort = () => {
    if (portReleased || bridgePort === undefined) return
    portReleased = true
    activeBridgePorts.delete(bridgePort)
  }
  try {
    await mkdir(workdir)
    await mkdir(stateDir)
    const sharedCache = options.cacheDir ?? hostHarnessCacheDir()
    await mkdir(sharedCache, { recursive: true })
    await symlink(sharedCache, join(base, '.ai-sdk-harness'), 'dir')
    const { local, runnerSession } = await import('@reeval/agents')
    runner = local({
      cwd: base,
      home: base,
      env: withoutOtel(options.env ?? {}),
      inherit: false,
    })
    const runnerInfo = await runner.info()
    bridgePort = await allocateBridgePort()
    const network = await runnerSession(runner, {
      id: `host-${randomUUID()}`,
      description: `Commands start in ${base}.`,
      ports: [bridgePort],
    })
    const activeRunner = runner
    const calls: ModelCall[] = []
    let destroyed: Promise<void> | undefined
    const resolvePath = (path: string) =>
      path.startsWith('~/') ? join(base, path.slice(2)) : join(workdir, path)

    return {
      workdir,
      stateDir,
      home: base,
      network,
      local: true,
      runnerInfo,
      modelCalls: () => [...calls],
      recordModelCall: (call) => {
        calls.push(call)
      },
      execOwn: (command, { signal } = {}) =>
        execVia(activeRunner, command, { cwd: workdir, ...(signal ? { signal } : {}) }),
      exec: (command, { cwd, env: extra, signal } = {}) =>
        execVia(activeRunner, cwd ? `cd ${shellQuote(cwd)} && ${command}` : command, {
          cwd: workdir,
          ...(extra ? { env: withoutOtel(extra) } : {}),
          ...(signal ? { signal } : {}),
        }),
      setEgress: async () => {},
      readFile: (path) => readFile(resolvePath(path), 'utf8').catch(() => null),
      getPortEndpoint: async ({ port, protocol = 'http' }) => ({
        url: `${protocol === 'ws' ? 'ws' : 'http'}://${(await hostListening(port)) === '::1' ? '[::1]' : '127.0.0.1'}:${port}`,
      }),
      async writeFile(path, content) {
        const target = resolvePath(path)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, content)
      },
      destroy: () => {
        destroyed ??= (async () => {
          await Promise.resolve(network.destroy()).catch(() => {})
          await activeRunner.close().catch(() => {})
          releasePort()
          await rm(stateDir, { recursive: true, force: true }).catch(() => {})
          await rm(base, { recursive: true, force: true }).catch(() => {})
        })().finally(() => {
          destroyed = undefined
        })
        return destroyed
      },
    }
  } catch (error) {
    await runner?.close().catch(() => {})
    releasePort()
    await rm(stateDir, { recursive: true, force: true }).catch(() => {})
    await rm(base, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
