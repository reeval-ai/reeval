import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import type { HarnessV1, HarnessV1AuthenticationEnvironment } from '@ai-sdk/harness'
import {
  createCredentialRequestTransformation,
  harnessStateDirectoryPath,
  isHarnessAuthenticationEnvironment,
  resolveSandboxHomeDir,
  shellQuote,
} from '@ai-sdk/harness/utils'
import { createACP } from '@ai-sdk/harness-acp'
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils'
import {
  FX_RELAY_PORT,
  FX_RELAY_SCRIPT,
  FX_RELAY_USAGE_FILE,
  type FxRelayModelCall,
  startFxRelay,
} from './fx-relay.ts'
import { FxStreamTranslator, fxCallsSplit, withUsageSplit } from './fx-stream.ts'
import { FX_BUILTIN_TOOLS, type FxBuiltinTools } from './fx-tools.ts'

export { FX_RELAY_PORT, FX_RELAY_USAGE_FILE }

export const FX_HARNESS_ID = 'fx'
/** The fx release the bootstrap installs, checked against its published sha256s. */
export const FX_CLI_VERSION = '0.0.19'
/** Linux's build for each arch, and macOS's for Apple Silicon (a Tart VM). */
export const FX_CLI_SHA256 = {
  x86_64: 'dd581d9b359150843351428a43fb69bd7837fc94598059c3b4878a638a264cc6',
  aarch64: '0781ca3ff5e343daa8a19d0f4e608dccdb16f34bd107444ecb06ae22284981d7',
  'darwin-aarch64': '851a53a0c1a9028bb63a4ecd15ba96c5e97bda91e239e3a7995a33a7f112fcb0',
} as const

/**
 * Where a model runs: Vercel AI Gateway for a gateway id (`anthropic/claude-sonnet-5`), fx's own
 * provider; OpenAI's Chat Completions API for a bare OpenAI id (`gpt-5.5`); or OpenRouter's, for
 * an OpenRouter id (`openai/gpt-5-mini`) when asked for. The last two are fx configured providers
 * at `path` on the relay. Each takes one key, sent as a bearer token.
 */
export const FX_PROVIDERS = {
  gateway: { credential: 'AI_GATEWAY_API_KEY', url: 'https://ai-gateway.vercel.sh' },
  openai: { credential: 'OPENAI_API_KEY', url: 'https://api.openai.com', path: '/v1' },
  openrouter: { credential: 'OPENROUTER_API_KEY', url: 'https://openrouter.ai', path: '/api/v1' },
} as const
export type FxProvider = keyof typeof FX_PROVIDERS

/** The provider a model id names when none is asked for: a gateway id has a `/`, an OpenAI id doesn't. */
export const fxProviderOf = (model: string): FxProvider =>
  model.includes('/') ? 'gateway' : 'openai'

/** Where harness-placed skills go, under the private home `@ai-sdk/harness-acp` gives fx. */
export const FX_HOME_SKILLS_DIR = '.fx/skills'
/** The repo skill directory fx reads. */
export const FX_WORKSPACE_SKILLS_DIR = '.fx/skills'

/** Headless and pinned: no self-upgrade, no sounds, no color. */
export const FX_QUIET_ENV = {
  FX_AUTO_UPGRADE: '0',
  FX_SOUND: '0',
  NO_COLOR: '1',
} as const

/**
 * `fx-acp`: starts the relay to the model's provider (`FX_RELAY_UPSTREAM`), waits for it, then
 * becomes `fx acp`. With `FX_RELAY_SKIP=1` (e.g. when the relay runs in-process on `host()`),
 * it `exec`s `fx acp` directly without spawning `fx-relay.mjs`.
 */
const FX_LAUNCH = `#!/bin/bash
bin="$(dirname "$0")"
if [ "\${FX_RELAY_SKIP:-}" != "1" ]; then
  ready="$(mktemp -u)"
  node "$bin/fx-relay.mjs" ${FX_RELAY_PORT} "$FX_RELAY_UPSTREAM" "$ready" >/dev/null 2>&1 &
  for _ in $(seq 100); do [ -e "$ready" ] && break; sleep 0.05; done
fi
exec "$bin/fx" acp
`

/**
 * Downloads the pinned release for the sandbox's OS and arch and checks its sha256, and writes
 * the relay.
 */
export const FX_INSTALL_COMMAND = `case "$(uname -s) $(uname -m)" in
  "Linux x86_64"|"Linux amd64") build=linux-x86_64 sha=${FX_CLI_SHA256.x86_64} ;;
  "Linux aarch64"|"Linux arm64") build=linux-aarch64 sha=${FX_CLI_SHA256.aarch64} ;;
  "Darwin arm64") build=macos-aarch64 sha=${FX_CLI_SHA256['darwin-aarch64']} ;;
  "Darwin "*) echo "reeval runs fx on macOS on Apple Silicon only, not $(uname -m)" >&2; exit 1 ;;
  *) echo "fx has no release for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
curl -fsSL --retry 3 -o fx.tar.gz "https://github.com/vercel-labs/fx/releases/download/v${FX_CLI_VERSION}/fx-$build.tar.gz"
node -e 'const h = require("crypto").createHash("sha256").update(require("fs").readFileSync("fx.tar.gz")).digest("hex"); if (h !== process.argv[1]) { console.error("fx.tar.gz does not match its sha256"); process.exit(1) }' "$sha"
mkdir -p "$HOME/.local/bin"
tar -xzf fx.tar.gz -C "$HOME/.local/bin" fx
rm fx.tar.gz
cat > "$HOME/.local/bin/fx-relay.mjs" <<'FX_RELAY'
${FX_RELAY_SCRIPT}FX_RELAY
cat > "$HOME/.local/bin/fx-acp" <<'FX_LAUNCH'
${FX_LAUNCH}FX_LAUNCH
chmod +x "$HOME/.local/bin/fx-acp"`

const relayUrl = `http://127.0.0.1:${FX_RELAY_PORT}`
/** AI Gateway's language-model path, where fx sends each model call. */
export const FX_GATEWAY_CHAT_PATH = '/v4/ai/language-model'

export type FxHarnessSettings = {
  /**
   * The model's provider's key only (see {@link FX_PROVIDERS}); empty on Vertex AI. The host
   * environment is never read.
   */
  readonly auth: HarnessV1AuthenticationEnvironment
  /**
   * A gateway id (`anthropic/claude-sonnet-5`) or a bare OpenAI id (`gpt-5.5`); on OpenRouter, an
   * OpenRouter id; on Vertex AI, the Chat Completions endpoint's id (`google/gemini-3.8-flash`).
   */
  readonly model: string
  /** Where the model runs, off Vertex AI; by default the one {@link fxProviderOf} names. */
  readonly provider?: FxProvider
  /**
   * Another gateway with AI Gateway's API, such as a proxy in front of it, for the `gateway`
   * provider: its origin, with any path its API is under. Default AI Gateway's own.
   */
  readonly gatewayUrl?: string
  /**
   * Vertex AI's OpenAI-compatible Chat Completions endpoint in this project and region instead,
   * as the configured provider `vertex`, with no credential: whoever runs the sandbox adds the
   * token to its calls.
   */
  readonly vertex?: FxVertex
  /** Sent as `reasoning_effort` on each Chat Completions call (Vertex AI's or OpenAI's). */
  readonly effort?: string
  /** MCP servers in ACP's `McpServer` shape, keyed by name, passed on `session/new`. */
  readonly mcpServers?: Record<string, Record<string, unknown>>
  /** Refuse a sandbox that can't broker the key, rather than forwarding the real one. */
  readonly requireCredentialBrokering?: boolean
  /**
   * Run the HTTP relay in-process on an ephemeral `127.0.0.1` port with a per-trial usage log
   * instead of spawning `fx-relay.mjs` inside `fx-acp`. Defaults to `true` on `host()` sandboxes
   * and `false` on isolated sandboxes (containers/VMs).
   */
  readonly inProcessRelay?: boolean
  /**
   * Receives each model call forwarded by the in-process relay on unbrokered sandboxes (such as
   * `host()`). Ignored when the sandbox brokers requests via an egress gateway so calls are never
   * double-counted.
   */
  readonly onModelCall?: (call: FxRelayModelCall) => void
}

export type FxVertex = { readonly project: string; readonly location: string }

/** fx's configured provider for Vertex AI. */
export const FX_VERTEX_PROVIDER = 'vertex'

/** Vertex AI's API host for a region: `global` has no prefix. */
const vertexHost = (location: string) =>
  location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`

/** Where fx sends Vertex AI's calls: the relay's copy of `…/endpoints/openapi`, which fx appends `/chat/completions` to. */
export const fxVertexBaseUrl = ({ project, location }: FxVertex, base = relayUrl) =>
  `${base}/v1/projects/${project}/locations/${location}/endpoints/openapi`

type FxRoute = Pick<FxHarnessSettings, 'provider' | 'vertex' | 'effort' | 'gatewayUrl'> & {
  /** Override the relay's base URL (e.g. an in-process ephemeral `http://127.0.0.1:<port>`). */
  readonly relayUrl?: string
  /** Override the usage log path; defaults to {@link FX_RELAY_USAGE_FILE}. */
  readonly usageFile?: string
  /** Tell `fx-acp` not to spawn `fx-relay.mjs` because the relay is already running in-process. */
  readonly skipRelay?: boolean
}

/** Where `provider`'s calls go: `gatewayUrl` stands in for AI Gateway's own. */
const providerUrl = (provider: FxProvider, gatewayUrl: string | undefined) =>
  provider === 'gateway' && gatewayUrl ? gatewayUrl.replace(/\/+$/, '') : FX_PROVIDERS[provider].url

/**
 * fx's process env: quiet flags, the provider, the model and the relay. The same keys for every
 * model, so the bootstrap an image bakes for one provider serves the others.
 */
export function fxEnv(
  model: string,
  {
    provider: asked,
    vertex,
    effort,
    gatewayUrl,
    relayUrl: base = relayUrl,
    usageFile = FX_RELAY_USAGE_FILE,
    skipRelay,
  }: FxRoute = {},
) {
  const configured = asked ?? fxProviderOf(model)
  const provider = vertex ? FX_VERTEX_PROVIDER : configured
  return {
    ...FX_QUIET_ENV,
    FX_PROVIDER: provider,
    FX_MODEL: model,
    FX_GATEWAY_BASE_URL: base,
    // The model calls' own URL: unset, fx sends them to AI Gateway directly, past the relay.
    FX_GATEWAY_CHAT_URL: `${base}${FX_GATEWAY_CHAT_PATH}`,
    FX_RELAY_UPSTREAM: vertex
      ? `https://${vertexHost(vertex.location)}`
      : providerUrl(configured, gatewayUrl),
    FX_RELAY_EFFORT: effort ?? '',
    FX_RELAY_USAGE: usageFile,
    FX_RELAY_SKIP: skipRelay ? '1' : '',
  }
}

/**
 * fx's `settings.json`: no session titles, which fx otherwise generates on its own model
 * (`openai/gpt-5.6-luna`) with each first prompt, so the run's model is the only one called; and
 * off AI Gateway, the provider's Chat Completions API as the configured provider of its name, or
 * on Vertex AI its Chat Completions endpoint as `vertex`, with no auth of fx's own.
 */
export function fxSettings(
  model: string,
  { provider = fxProviderOf(model), vertex, relayUrl: base = relayUrl }: FxRoute = {},
) {
  const providers = vertex
    ? {
        [FX_VERTEX_PROVIDER]: {
          protocol: 'openai-chat-completions',
          base_url: fxVertexBaseUrl(vertex, base),
          auth: { type: 'none' },
        },
      }
    : provider !== 'gateway'
      ? {
          [provider]: {
            protocol: 'openai-chat-completions',
            base_url: `${base}${FX_PROVIDERS[provider].path}`,
            auth: { type: 'bearer', env: FX_PROVIDERS[provider].credential },
          },
        }
      : undefined
  const settings = { session_titles: false, ...(providers && { providers }) }
  return [{ path: '.fx/settings.json', content: `${JSON.stringify(settings, null, 2)}\n` }]
}

/**
 * True when `sandbox` is an unbrokered host-native sandbox session sharing this process's loopback
 * network. Brokered sandboxes (those exposing `addRequestTransformations`) never auto-enable the
 * in-process relay, since their model traffic must stay inside the sandbox's egress gateway.
 */
const isHostSandboxSession = (sandbox: unknown): boolean => {
  const s = sandbox as { id?: unknown; addRequestTransformations?: unknown } | undefined
  if (typeof s?.addRequestTransformations === 'function') return false
  return typeof s?.id === 'string' && s.id.startsWith('host-')
}

/**
 * fx (`fx acp`) as an AI SDK harness, on Vercel AI Gateway or OpenAI's API by the model id, or on
 * OpenRouter or Vertex AI. Thin config over `@ai-sdk/harness-acp`: fx names its tool calls, and its ACP
 * `PromptResponse.usage` is the turn's summed tokens, so {@link FxStreamTranslator} only renames
 * MCP calls, rebuilds command output and keeps the reasoning tokens.
 */
export function createFx(settings: FxHarnessSettings): HarnessV1<FxBuiltinTools> {
  const { vertex } = settings
  const providerName = settings.provider ?? fxProviderOf(settings.model)
  const provider = vertex ? undefined : FX_PROVIDERS[providerName]
  if (
    !isHarnessAuthenticationEnvironment(settings.auth) ||
    (provider && !settings.auth[provider.credential])
  ) {
    throw new Error(
      `fx auth must be an environment object with ${provider?.credential ?? 'no key'} for ${settings.model}`,
    )
  }
  const route: FxRoute = {
    ...(vertex ? { vertex } : { provider: providerName }),
    ...(settings.gatewayUrl ? { gatewayUrl: settings.gatewayUrl } : {}),
    ...(settings.effort ? { effort: settings.effort } : {}),
  }
  const mcpServers = Object.keys(settings.mcpServers ?? {})
  const acpWith = (servers: FxHarnessSettings['mcpServers'], activeRoute: FxRoute = route) =>
    createACP({
      version: 'v1',
      harnessId: FX_HARNESS_ID,
      builtinTools: FX_BUILTIN_TOOLS,
      // reeval gives the agent no host tools, and the stream translator names its MCP calls.
      resolveHostToolCall: () => undefined,
      isMcpToolCall: () => false,
      source: { type: 'install-command', command: FX_INSTALL_COMMAND },
      executable: 'fx-acp',
      args: [],
      auth: settings.auth,
      env: fxEnv(settings.model, activeRoute),
      credentialEnv: Object.values(FX_PROVIDERS).map((each) => each.credential),
      credentialBrokering: ({ env, sandboxEnv, headers }) => {
        if (!provider) return []
        const key = env[provider.credential]
        const placeholder = sandboxEnv?.[provider.credential]
        if (!key || !placeholder) return []
        return [
          createCredentialRequestTransformation({
            matchUrl: providerUrl(providerName, settings.gatewayUrl),
            matchHeaders: { Authorization: `Bearer ${placeholder}` },
            transformHeaders: { ...headers, Authorization: `Bearer ${key}` },
          }),
        ]
      },
      ...(servers ? { mcpServers: servers } : {}),
      modelMapping: { type: 'session-config-option', path: 'model' },
      // fx's `auto` mode runs a reviewer model on each action; `full-access` runs none.
      permissionModeMapping: {
        'allow-reads': { type: 'session-mode', modeId: 'ask' },
        'allow-edits': { type: 'session-mode', modeId: 'ask' },
        'allow-all': { type: 'session-mode', modeId: 'full-access' },
      },
      skillsDirectory: FX_HOME_SKILLS_DIR,
      // Write into fx's private home in `prepareSandbox` instead of `authenticationFiles`:
      // `@ai-sdk/harness-acp` runs `chmod 600 -- <path>` for `authenticationFiles`, which BSD
      // chmod on macOS rejects by treating `--` after the mode as a filename.
      prepareSandbox: async ({ sandbox, abortSignal }) =>
        writeFxSettings(sandbox, fxSettings(settings.model, activeRoute), abortSignal),
    })
  const acp = acpWith(settings.mcpServers)
  return {
    ...acp,
    doStart: async (options) => {
      const sandbox = options.sandboxSession as { addRequestTransformations?: unknown }
      if (
        provider &&
        settings.requireCredentialBrokering &&
        typeof sandbox.addRequestTransformations !== 'function'
      ) {
        throw new Error(
          `The sandbox can't broker ${provider.credential} (it has no request transformations), and requireCredentialBrokering is set, so the key stays out of it.`,
        )
      }
      const servers = settings.mcpServers
      const stdio = servers && Object.values(servers).some((s) => typeof s.command === 'string')
      const resolvedServers = stdio
        ? withSandboxEnv(
            servers,
            await sandboxEnv(options.sandboxSession as unknown as EnvSandbox, options.abortSignal),
          )
        : servers
      const useInProcessRelay =
        settings.inProcessRelay ?? isHostSandboxSession(options.sandboxSession)
      if (!useInProcessRelay) {
        const started = stdio ? acpWith(resolvedServers) : acp
        const ledger = await FxUsageLedger.open(options.sandboxSession as unknown as LedgerSandbox)
        return fxSession(await started.doStart(options), mcpServers, ledger)
      }
      const usageFile = join(tmpdir(), `reeval-fx-usage-${randomUUID()}.ndjson`)
      const upstream = vertex
        ? `https://${vertexHost(vertex.location)}`
        : providerUrl(providerName, settings.gatewayUrl)
      const relay = await startFxRelay({
        upstream,
        ...(settings.effort ? { effort: settings.effort } : {}),
        usageLog: usageFile,
        ...(settings.onModelCall && typeof sandbox.addRequestTransformations !== 'function'
          ? { onModelCall: settings.onModelCall }
          : {}),
      })
      const cleanup = async () => {
        await relay.close()
        await rm(usageFile, { force: true }).catch(() => {})
      }
      try {
        const activeRoute: FxRoute = {
          ...route,
          relayUrl: relay.url,
          usageFile,
          skipRelay: true,
        }
        const started = acpWith(resolvedServers, activeRoute)
        const ledger = await FxUsageLedger.open(
          { readTextFile: ({ path }) => readFile(path, 'utf8').catch(() => null) },
          usageFile,
        )
        return fxSession(await started.doStart(options), mcpServers, ledger, cleanup)
      } catch (error) {
        await cleanup()
        throw error
      }
    },
  }
}

/** Writes fx's settings into its private home with POSIX/BSD-portable `chmod 600`. */
async function writeFxSettings(
  sandbox: Experimental_SandboxSession,
  files: ReadonlyArray<{ path: string; content: string }>,
  abortSignal?: AbortSignal,
) {
  if (files.length === 0) return
  const sandboxHomeDir = await resolveSandboxHomeDir({
    sandbox,
    ...(abortSignal ? { abortSignal } : {}),
  })
  const homePath = posix.join(
    harnessStateDirectoryPath({ sandboxHomeDir }),
    '.harness-bootstrap',
    FX_HARNESS_ID,
    'home',
  )
  const paths: string[] = []
  for (const file of files) {
    const path = posix.join(homePath, file.path)
    await sandbox.writeTextFile({
      path,
      content: file.content,
      ...(abortSignal ? { abortSignal } : {}),
    })
    paths.push(path)
  }
  const quoted = paths.map((p) => shellQuote(p.startsWith('-') ? `./${p}` : p)).join(' ')
  const chmod = await sandbox.run({
    command: `chmod 600 ${quoted}`,
    ...(abortSignal ? { abortSignal } : {}),
  })
  if (chmod.exitCode !== 0) {
    throw new Error(
      `Failed to secure fx settings files (exit ${chmod.exitCode})${chmod.stderr ? `: ${chmod.stderr}` : ''}`,
    )
  }
}

/**
 * fx starts a stdio MCP server with only `PATH`, `HOME`, `USER` and the server's own `env`, so
 * without these it has no egress gateway (the proxy and CA variables) and none of the
 * environment's variables or secret placeholders. Of the sandbox's variables, these are fx's own
 * or the reading shell's, or name the exec that read them.
 */
const FX_MCP_ENV_SKIPPED = new Set([
  'PATH',
  'HOME',
  'USER',
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'REEVAL_EXEC_ID',
])

type EnvSandbox = {
  run: (options: {
    command: string
    abortSignal?: AbortSignal
  }) => PromiseLike<{ exitCode: number; stdout: string; stderr?: unknown }>
}

/**
 * The variables a command in the sandbox sees: its egress gateway's and the environment's, with
 * a secret's placeholder, never its value. The agent's own (its key) are added only to fx's
 * process, so they aren't here.
 */
async function sandboxEnv(
  sandbox: EnvSandbox,
  abortSignal?: AbortSignal,
): Promise<Record<string, string>> {
  const read = await sandbox.run({
    command: `node -e 'process.stdout.write(JSON.stringify(process.env))'`,
    ...(abortSignal ? { abortSignal } : {}),
  })
  if (read.exitCode !== 0) {
    throw new Error(
      `Couldn't read the sandbox's environment for fx's stdio MCP servers (exit ${read.exitCode}): ${String(read.stderr ?? '').trim()}`,
    )
  }
  try {
    return JSON.parse(read.stdout) as Record<string, string>
  } catch {
    throw new Error(
      `Couldn't read the sandbox's environment for fx's stdio MCP servers: its output isn't JSON, so something else in the sandbox writes to stdout`,
    )
  }
}

/**
 * Each stdio server (ACP's `McpServer` with a `command`) with `env`, its list of name-value
 * pairs, after the sandbox's variables; a name the server sets keeps its own value.
 */
export function withSandboxEnv(
  servers: Record<string, Record<string, unknown>>,
  env: Record<string, string>,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if (typeof server.command !== 'string') return [name, server]
      const own = (server.env ?? []) as { name: string; value: string }[]
      const set = new Set(own.map((each) => each.name))
      const inherited = Object.entries(env)
        .filter(([key]) => !FX_MCP_ENV_SKIPPED.has(key) && !set.has(key))
        .map(([key, value]) => ({ name: key, value }))
      return [name, { ...server, env: [...inherited, ...own] }]
    }),
  )
}

type Session = Awaited<ReturnType<HarnessV1['doStart']>>
type Part = { type: string; [key: string]: unknown }
type Emit = (part: Part) => void
type LedgerSandbox = {
  readTextFile?: (options: { path: string }) => PromiseLike<string | null>
}

/**
 * The relay's usage log ({@link FX_RELAY_USAGE_FILE}), read after each turn: the calls logged
 * since the last read give the turn's cache reads and reasoning tokens, which fx's prompt
 * response leaves out on a Chat Completions provider.
 */
export class FxUsageLedger {
  private readonly read: NonNullable<LedgerSandbox['readTextFile']>
  private readonly file: string
  private seen = 0

  private constructor(read: NonNullable<LedgerSandbox['readTextFile']>, file: string) {
    this.read = read
    this.file = file
  }

  /** Starts after whatever an earlier session in the sandbox logged; none without a file reader. */
  static async open(
    sandbox: LedgerSandbox,
    file = FX_RELAY_USAGE_FILE,
  ): Promise<FxUsageLedger | undefined> {
    const { readTextFile } = sandbox
    if (typeof readTextFile !== 'function') return undefined
    const ledger = new FxUsageLedger(readTextFile.bind(sandbox), file)
    ledger.seen = (await ledger.lines()).length
    return ledger
  }

  private async lines() {
    try {
      const text = await this.read({ path: this.file })
      return (text ?? '').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  /** The turn's `finish` part with the split from the calls logged since the last one. */
  async settle(finish: Part): Promise<Part> {
    const lines = await this.lines()
    const turn = lines.slice(this.seen)
    this.seen = lines.length
    const usage = finish.totalUsage as
      | { inputTokens?: { total?: unknown }; outputTokens?: { total?: unknown } }
      | undefined
    const input = usage?.inputTokens?.total
    const output = usage?.outputTokens?.total
    if (typeof input !== 'number' || typeof output !== 'number') return finish
    const split = fxCallsSplit(turn, input, output)
    return split ? withUsageSplit(finish, split, true) : finish
  }
}

/**
 * The session, with each turn's parts through a fresh {@link FxStreamTranslator}, with a ledger
 * holding its `finish` part until it has split its usage, and with `onClose` running after
 * `doStop` / `doDestroy`.
 */
export function fxSession(
  session: Session,
  mcpServers: readonly string[],
  ledger?: FxUsageLedger,
  onClose?: () => Promise<void>,
): Session {
  const turn = (run: (options: never) => unknown) => async (options: { emit: Emit }) => {
    const translator = new FxStreamTranslator({ mcpServers })
    let finish: Part | undefined
    const control = await run({
      ...options,
      emit: (part: Part) => {
        const out = translator.push(part)
        if (ledger && out.type === 'finish') finish = out
        else options.emit(out)
      },
    } as never)
    const done = (control as { done?: unknown } | undefined)?.done
    if (!ledger || !done) return control
    // The turn's stream closes when `done` settles, so the held part goes out just before.
    const settled = Promise.resolve(done).finally(async () => {
      if (finish) options.emit(await ledger.settle(finish))
    })
    return new Proxy(control as object, {
      get(target, key) {
        if (key === 'done') return settled
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  return new Proxy(session, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (key === 'doPromptTurn' || key === 'doContinueTurn') return turn(value.bind(target))
      if (onClose && (key === 'doDestroy' || key === 'doStop')) {
        return async (...args: unknown[]) => {
          try {
            return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
          } finally {
            await onClose()
          }
        }
      }
      return value
    },
  })
}
