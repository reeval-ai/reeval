import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { rootCertificates } from 'node:tls'
import type { Runner } from '@reeval/agents'
import {
  createCertificateAuthority,
  createEgressProxy,
  type EgressCapabilities,
  type EgressEvent,
  type Lookup,
} from '@reeval/sandbox-docker'
import { shellQuote } from '@reeval/sandbox-docker/process'
import { debugLog } from '../debug/trial.ts'
import type { Brokering } from '../harness/agents.ts'
import { callUsage, type ModelCall } from '../model-calls.ts'
import { withoutOtel } from '../otel-env.ts'
import { cacheDir } from '../root.ts'
import { hostListening } from '../trial/serve.ts'
import type {
  Agent,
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

const SYSTEM_CA_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/ssl/cert.pem',
  '/etc/pki/tls/certs/ca-bundle.crt',
]

async function readNonEmptyFile(file: string): Promise<string | undefined> {
  try {
    const content = await readFile(file, 'utf8')
    return content.trim() ? content : undefined
  } catch {
    return undefined
  }
}

async function systemCaBundle(baseEnv: Record<string, string>): Promise<string> {
  const candidates = [
    baseEnv.SSL_CERT_FILE,
    baseEnv.CURL_CA_BUNDLE,
    baseEnv.REQUESTS_CA_BUNDLE,
    baseEnv.GIT_SSL_CAINFO,
    process.env.SSL_CERT_FILE,
    ...SYSTEM_CA_BUNDLES,
  ].filter((file): file is string => Boolean(file))
  for (const file of new Set(candidates)) {
    const content = await readNonEmptyFile(file)
    if (content) return content
  }
  return rootCertificates.join('\n')
}

async function extraCaCerts(baseEnv: Record<string, string>): Promise<string[]> {
  const files = [baseEnv.NODE_EXTRA_CA_CERTS, process.env.NODE_EXTRA_CA_CERTS].filter(
    (file): file is string => Boolean(file),
  )
  const certs: string[] = []
  for (const file of new Set(files)) {
    const content = await readNonEmptyFile(file)
    if (content) certs.push(content.trimEnd())
  }
  return certs
}

type HostTelemetryProxy = {
  env: Record<string, string>
  askedModels: () => string[]
  upstreams: () => Array<{ provider: string; calls: number }>
  reportedCostUsd: () => number | undefined
  close: () => Promise<void>
}

/**
 * Lightweight in-process loopback HTTP/HTTPS proxy for `host()` trials: decrypts only the hosts in
 * `brokering.modelCalls` / `brokering.modelResponses` to capture `model-call` telemetry (timing,
 * status, model, tools, token usage, upstream provider/cost) and tunnels every other host opaque.
 */
async function startHostTelemetryProxy(options: {
  stateDir: string
  brokering: Brokering
  baseEnv: Record<string, string>
  onCall: (call: ModelCall) => void
  upstreamCA?: string
  lookup?: Lookup
}): Promise<HostTelemetryProxy> {
  const { stateDir, brokering, baseEnv, onCall } = options
  const ca = createCertificateAuthority()
  const caPath = join(stateDir, 'ca.pem')
  const caBundlePath = join(stateDir, 'ca-bundle.pem')
  const [baseBundle, extraCerts] = await Promise.all([
    systemCaBundle(baseEnv),
    extraCaCerts(baseEnv),
  ])
  const proxyCa = ca.cert.trimEnd()
  await writeFile(caPath, `${[...extraCerts, proxyCa].join('\n')}\n`, { mode: 0o644 })
  await writeFile(caBundlePath, `${[baseBundle.trimEnd(), ...extraCerts, proxyCa].join('\n')}\n`, {
    mode: 0o644,
  })
  const upstreamCerts = [
    ...extraCerts,
    ...(options.upstreamCA ? [options.upstreamCA.trimEnd()] : []),
  ]
  const upstreamCA = upstreamCerts.length ? `${upstreamCerts.join('\n')}\n` : undefined

  const asked: string[] = []
  const upstreams = new Map<string, number>()
  let cost: number | undefined

  const onEvent = (event: EgressEvent) => {
    if (event.type === 'dns' || !event.modelCall) return
    const ok = event.status !== undefined && event.status >= 200 && event.status <= 299
    const request = {
      method: event.method,
      host: event.host,
      path: URL.canParse(event.url) ? new URL(event.url).pathname : event.url,
      ...(event.status !== undefined ? { status: event.status } : {}),
      ...(event.responseModel ? { responseModel: event.responseModel } : {}),
      ...(event.responseEffort ? { responseEffort: event.responseEffort } : {}),
      ...(event.responseProvider ? { responseProvider: event.responseProvider } : {}),
      ...(event.responseCost !== undefined ? { responseCost: event.responseCost } : {}),
      ...(event.requestHeaders ? { headers: event.requestHeaders } : {}),
    }
    const model = ok ? brokering.servedModel?.(request) : undefined
    onCall({
      startedAt: Date.now() - event.ms,
      ms: event.ms,
      firstByteMs: event.firstByteMs ?? null,
      request: `${request.method} ${request.host}${request.path}`,
      status: event.status ?? null,
      usage: callUsage(event.responseUsage),
      model: model ?? (ok ? event.usageModel : undefined) ?? null,
      tools: event.requestTools ?? null,
      ...(brokering.modelStream ? { stream: true as const } : {}),
    })
    if (!ok) return
    const wanted = brokering.askedModel?.(request)
    if (wanted) asked.push(wanted)
    const by = brokering.upstream?.(request)
    if (by) {
      upstreams.set(by.provider, (upstreams.get(by.provider) ?? 0) + 1)
      if (by.costUsd !== undefined) cost = (cost ?? 0) + by.costUsd
    }
  }

  const proxy = createEgressProxy({
    ca,
    policy: { mode: 'allow-all' },
    allowPrivate: true,
    decryptModelHosts: true,
    ...(brokering.modelResponses ? { modelResponses: brokering.modelResponses } : {}),
    ...(brokering.modelCalls ? { modelCalls: brokering.modelCalls } : {}),
    ...(upstreamCA ? { upstreamCA } : {}),
    ...(options.lookup ? { lookup: options.lookup } : {}),
    log: process.env.REEVAL_DEBUG ? (line) => console.error(line) : undefined,
    onEvent,
  })

  const server = createServer({ allowHalfOpen: true }, (socket) => proxy.handle(socket))
  server.unref()
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    proxy.close()
    await new Promise<void>((resolve) => {
      if (!server.listening) return resolve()
      server.close(() => resolve())
    })
  }
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', (error) => {
      void close().finally(() => reject(error))
    })
    server.listen(0, '127.0.0.1', () => {
      server.removeAllListeners('error')
      server.on('error', () => {})
      const address = server.address()
      if (typeof address === 'object' && address && address.port > 0) resolve(address.port)
      else void close().finally(() => reject(new Error('host telemetry proxy got no TCP port')))
    })
  })

  const proxyUrl = `http://127.0.0.1:${port}`
  const baseNoProxy = 'localhost,127.0.0.1,::1,[::1]'
  const extraNoProxy = baseEnv.NO_PROXY ?? baseEnv.no_proxy
  const noProxy = extraNoProxy ? `${baseNoProxy},${extraNoProxy}` : baseNoProxy

  return {
    env: {
      HTTPS_PROXY: proxyUrl,
      HTTP_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      http_proxy: proxyUrl,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: caPath,
      SSL_CERT_FILE: caBundlePath,
      REQUESTS_CA_BUNDLE: caBundlePath,
      CURL_CA_BUNDLE: caBundlePath,
      GIT_SSL_CAINFO: caBundlePath,
    },
    askedModels: () => [...new Set(asked)],
    upstreams: () =>
      [...upstreams]
        .map(([provider, count]) => ({ provider, calls: count }))
        .sort((a, b) => b.calls - a.calls || a.provider.localeCompare(b.provider)),
    reportedCostUsd: () => cost,
    close,
  }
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
    harness?: Agent
    brokering?: Brokering
    keychainTrust?: boolean
    /** Overrides the shared `.ai-sdk-harness` cache directory (primarily for tests). */
    cacheDir?: string
    /** Overrides `process.platform` for macOS `keychainTrust` gating (primarily for tests). */
    platform?: NodeJS.Platform
    /** Extra upstream CA trusted by the in-process telemetry proxy (primarily for tests). */
    upstreamCA?: string
    /** Custom DNS lookup for the in-process telemetry proxy (primarily for tests). */
    lookup?: Lookup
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
  let telemetryProxy: HostTelemetryProxy | undefined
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
    const baseEnv = withoutOtel(options.env ?? {})
    const calls: ModelCall[] = []
    const platform = options.platform ?? process.platform
    const brokering = options.brokering
    const hasModelCalls = Boolean(brokering?.modelCalls?.length)
    // fx ignores HTTPS_PROXY and records calls via its in-process fx-relay; macOS keychainTrust
    // CLIs ignore SSL_CERT_FILE and reject ephemeral CAs outside the System Keychain.
    if (hasModelCalls && brokering && options.harness?.harness !== 'fx') {
      if (options.keychainTrust && platform === 'darwin') {
        debugLog(
          'gateway',
          `host() skipping model-call telemetry proxy on macOS for ${options.harness?.harness ?? 'harness'} (CLI trusts System Keychain only)`,
        )
      } else {
        telemetryProxy = await startHostTelemetryProxy({
          stateDir,
          brokering,
          baseEnv,
          onCall: (call) => calls.push(call),
          ...(options.upstreamCA ? { upstreamCA: options.upstreamCA } : {}),
          ...(options.lookup ? { lookup: options.lookup } : {}),
        })
      }
    }
    const sharedCache = options.cacheDir ?? hostHarnessCacheDir()
    await mkdir(sharedCache, { recursive: true })
    await symlink(sharedCache, join(base, '.ai-sdk-harness'), 'dir')
    const { local, runnerSession } = await import('@reeval/agents')
    runner = local({
      cwd: base,
      home: base,
      env: telemetryProxy ? { ...baseEnv, ...telemetryProxy.env } : baseEnv,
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
    const activeProxy = telemetryProxy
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
      ...(activeProxy && {
        ...(brokering?.askedModel && { askedModels: activeProxy.askedModels }),
        ...(brokering?.upstream && {
          upstreams: activeProxy.upstreams,
          reportedCostUsd: activeProxy.reportedCostUsd,
        }),
      }),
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
          await activeProxy?.close().catch(() => {})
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
    await telemetryProxy?.close().catch(() => {})
    releasePort()
    await rm(stateDir, { recursive: true, force: true }).catch(() => {})
    await rm(base, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
