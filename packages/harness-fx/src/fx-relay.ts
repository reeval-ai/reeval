import { appendFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'

/** Default localhost port the container relay binds (`fx-relay.mjs`). */
export const FX_RELAY_PORT = 24823

/** Default path where the container relay logs each Chat Completions call's usage. */
export const FX_RELAY_USAGE_FILE = '/tmp/reeval-fx-usage.ndjson'

/**
 * Shared relay HTTP server source text, executed both in-process (on host sandboxes) and embedded
 * verbatim in `fx-relay.mjs` (inside container sandboxes). Source text rather than `.toString()`
 * keeps the bootstrap recipe identical across tsc, tsdown, and strip-types builds.
 *
 * fx's HTTP client ignores `HTTPS_PROXY`, so it talks plain HTTP to this relay on localhost, which
 * forwards each request with Node's `fetch` (honoring `NODE_USE_ENV_PROXY` / `HTTPS_PROXY` and the
 * gateway's CA). On a Chat Completions call it also injects `effort` as `reasoning_effort`,
 * preserves Gemini `thought_signature`s across turns, normalizes tool call `index`, `finish_reason`
 * and thinking-token counts into `reasoning_tokens`, and appends each call's last `usage` object
 * as one JSON line to `usageLog` before fx sees the stream end.
 */
const FX_RELAY_CORE = `function createFxRelayServer({ createServer, Readable, Transform, pipeline, StringDecoder, appendFileSync, fetch }, { upstream, effort, usageLog }) {
  const signatures = new Map()
  const active = new Set()
  const drop = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive'])
  const chat = (req) => req.method === 'POST' && /\\/chat\\/completions(\\?|$)/.test(req.url)
  const abortAll = () => {
    for (const controller of active) controller.abort()
    active.clear()
  }
  async function request(req) {
    let text = ''
    req.setEncoding('utf8')
    for await (const piece of req) text += piece
    const body = JSON.parse(text)
    if (effort) body.reasoning_effort = effort
    if (signatures.size) {
      for (const message of body.messages ?? []) {
        for (const call of message.tool_calls ?? []) {
          call.extra_content ??= { google: { thought_signature: signatures.get(call.id) ?? 'skip_thought_signature_validator' } }
        }
      }
    }
    return JSON.stringify(body)
  }
  function chunk(data, state) {
    const json = JSON.parse(data)
    let changed = false
    for (const choice of json.choices ?? []) {
      for (const call of choice.delta?.tool_calls ?? []) {
        const signature = call.extra_content?.google?.thought_signature
        if (signature && call.id) signatures.set(call.id, signature)
        const id = call.id ?? state.last
        if (!state.calls.has(id)) state.calls.set(id, state.calls.size)
        state.last = id
        if (call.index === undefined) {
          call.index = state.calls.get(id)
          changed = true
        }
      }
      if (choice.finish_reason === 'stop' && state.calls.size) {
        choice.finish_reason = 'tool_calls'
        changed = true
      }
    }
    const usage = json.usage
    const thoughts = usage ? usage.total_tokens - usage.prompt_tokens - usage.completion_tokens : 0
    if (thoughts > 0) {
      usage.completion_tokens += thoughts
      usage.completion_tokens_details = { ...usage.completion_tokens_details, reasoning_tokens: thoughts }
      changed = true
    }
    if (usage) state.usage = usage
    return changed ? JSON.stringify(json) : data
  }
  function logUsage(state) {
    if (!usageLog || !state.usage || state.logged) return
    state.logged = true
    try { appendFileSync(usageLog, JSON.stringify(state.usage) + '\\n') } catch {}
  }
  function stream() {
    const state = { calls: new Map(), last: undefined, usage: undefined, logged: false }
    const decoder = new StringDecoder('utf8')
    let rest = ''
    const line = (text) => {
      if (text.startsWith('data: [DONE]')) logUsage(state)
      if (!text.startsWith('data: {')) return text
      try { return 'data: ' + chunk(text.slice(6), state) } catch { return text }
    }
    return new Transform({
      transform(data, _, done) {
        const lines = (rest + decoder.write(data)).split('\\n')
        rest = lines.pop()
        done(null, lines.map((each) => line(each) + '\\n').join(''))
      },
      flush(done) {
        rest += decoder.end()
        const last = rest ? line(rest) : ''
        logUsage(state)
        done(null, last)
      },
    })
  }
  const server = createServer(async (req, res) => {
    const controller = new AbortController()
    active.add(controller)
    const onClose = () => {
      if (!res.writableFinished) controller.abort()
    }
    res.on('close', onClose)
    try {
      const headers = Object.entries(req.headers).filter(([k]) => !drop.has(k))
      const rewrite = chat(req) && (effort || signatures.size)
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : rewrite ? await request(req) : Readable.toWeb(req)
      const r = await fetch(upstream + req.url, {
        method: req.method,
        headers,
        body,
        duplex: 'half',
        signal: controller.signal,
      })
      if (res.destroyed || controller.signal.aborted) {
        await r.body?.cancel().catch(() => {})
        return
      }
      const out = {}
      r.headers.forEach((v, k) => { if (k !== 'content-encoding' && k !== 'content-length') out[k] = v })
      res.writeHead(r.status, out)
      const events = chat(req) && /event-stream/.test(r.headers.get('content-type') ?? '')
      if (r.body) {
        const source = Readable.fromWeb(r.body)
        if (events) await pipeline(source, stream(), res)
        else await pipeline(source, res)
      } else {
        res.end()
      }
    } catch (error) {
      if (!res.headersSent) {
        if (!res.destroyed && !controller.signal.aborted) {
          res.writeHead(502, { 'content-type': 'text/plain' })
          res.end(String(error))
        } else if (!res.destroyed) {
          res.destroy()
        }
      } else if (!res.destroyed) {
        res.destroy()
      }
    } finally {
      res.off('close', onClose)
      active.delete(controller)
    }
  })
  server.on('close', abortAll)
  return { server, abortAll }
}`

/** Standalone ESM script installed as `$HOME/.local/bin/fx-relay.mjs` for container sandboxes. */
export const FX_RELAY_SCRIPT = `import { createServer } from 'node:http'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import { appendFileSync, writeFileSync } from 'node:fs'
${FX_RELAY_CORE}
const [port, upstream, ready] = process.argv.slice(2)
const { server } = createFxRelayServer(
  { createServer, Readable, Transform, pipeline, StringDecoder, appendFileSync, fetch },
  { upstream, effort: process.env.FX_RELAY_EFFORT, usageLog: process.env.FX_RELAY_USAGE },
)
server.on('error', (error) => {
  if (error.code !== 'EADDRINUSE') throw error
  writeFileSync(ready, '')
  process.exit(0)
})
server.listen(Number(port), '127.0.0.1', () => writeFileSync(ready, String(server.address().port)))
`

type RelayDeps = {
  readonly createServer: typeof createServer
  readonly Readable: typeof Readable
  readonly Transform: typeof Transform
  readonly pipeline: typeof pipeline
  readonly StringDecoder: typeof StringDecoder
  readonly appendFileSync: typeof appendFileSync
  readonly fetch: typeof globalThis.fetch
}

type RelayConfig = {
  readonly upstream: string
  readonly effort?: string | undefined
  readonly usageLog?: string | undefined
}

const buildRelayServer = new Function(`${FX_RELAY_CORE}\nreturn createFxRelayServer`)() as (
  deps: RelayDeps,
  config: RelayConfig,
) => { server: Server; abortAll: () => void }

export type FxRelayTokenUsage = {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly reasoning: number | null
}

export type FxRelayModelCall = {
  /** Epoch ms when the relay forwarded the request upstream. */
  readonly startedAt: number
  /** Total duration in ms until the upstream response ended or failed. */
  readonly durationMs: number
  /** Milliseconds from `startedAt` to the response body's first byte; null when none arrived. */
  readonly firstByteMs: number | null
  /** `<METHOD> <host><path>`, e.g. `POST api.openai.com/v1/chat/completions`. */
  readonly request: string
  /** Upstream HTTP status code; null when no response arrived. */
  readonly status: number | null
  /** Normalized token usage from a 2xx response body; null when absent or failed. */
  readonly usage: FxRelayTokenUsage | null
  /** Served model name from a 2xx response body; null when absent or failed. */
  readonly model: string | null
  /** Number of tools declared in the JSON request body; null when unreadable. */
  readonly tools: number | null
}

const REQUEST_INSPECT_LIMIT = 16 * 1024 * 1024
const RESPONSE_JSON_LIMIT = 4 * 1024 * 1024
const SSE_LINE_LIMIT = 4 * 1024 * 1024

const USAGE_FIELDS = new Set([
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'prompt_tokens',
  'completion_tokens',
  'cached_tokens',
  'cache_write_tokens',
  'reasoning_tokens',
  'thinking_tokens',
  'promptTokenCount',
  'candidatesTokenCount',
  'cachedContentTokenCount',
  'thoughtsTokenCount',
  'total_input_tokens',
  'total_output_tokens',
  'total_cached_tokens',
  'total_thought_tokens',
])

const SKIP_USAGE_KEYS = new Set(['context_details'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const finiteNum = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const isModelCallPath = (method: string, pathname: string): boolean =>
  method === 'POST' &&
  (/\/chat\/completions$/.test(pathname) || /\/v\d+\/ai\/language-model$/.test(pathname))

function extractRequestTools(text: string): number | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const { tools } = parsed
  const declared = (entry: unknown): number => {
    if (!isRecord(entry)) return 1
    const fns = entry.functionDeclarations ?? entry.function_declarations
    return Array.isArray(fns) ? fns.length : 1
  }
  if (Array.isArray(tools)) return tools.reduce((n: number, t) => n + declared(t), 0)
  return isRecord(tools) ? declared(tools) : 0
}

function extractModelFromObject(obj: Record<string, unknown>): string | null {
  const direct =
    nonEmptyString(obj.model) ?? nonEmptyString(obj.modelId) ?? nonEmptyString(obj.modelVersion)
  if (direct) return direct
  const nested = isRecord(obj.message)
    ? obj.message
    : isRecord(obj.response)
      ? obj.response
      : undefined
  if (!nested) return null
  return (
    nonEmptyString(nested.model) ??
    nonEmptyString(nested.modelId) ??
    nonEmptyString(nested.modelVersion)
  )
}

function findUsageObject(obj: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(obj.usage)) return obj.usage
  if (isRecord(obj.usageMetadata)) return obj.usageMetadata
  if (isRecord(obj.message) && isRecord(obj.message.usage)) return obj.message.usage
  if (isRecord(obj.response)) {
    if (isRecord(obj.response.usage)) return obj.response.usage
    if (isRecord(obj.response.usageMetadata)) return obj.response.usageMetadata
  }
  return null
}

function flattenUsageFields(value: unknown, out: Record<string, number>): void {
  if (!isRecord(value)) return
  for (const [key, v] of Object.entries(value)) {
    if (SKIP_USAGE_KEYS.has(key)) continue
    const n = finiteNum(v)
    if (n !== undefined && USAGE_FIELDS.has(key)) out[key] = n
    else flattenUsageFields(v, out)
  }
}

function normalizeUsageFields(fields: Record<string, number>): FxRelayTokenUsage | null {
  if (Object.keys(fields).length === 0) return null
  const n = (key: string) => fields[key] ?? 0
  if ('promptTokenCount' in fields || 'candidatesTokenCount' in fields) {
    const cached = n('cachedContentTokenCount')
    const thoughts = fields.thoughtsTokenCount
    return {
      input: Math.max(0, n('promptTokenCount') - cached),
      output: n('candidatesTokenCount') + (thoughts ?? 0),
      cacheRead: cached,
      cacheWrite: 0,
      reasoning: thoughts ?? null,
    }
  }
  if ('total_input_tokens' in fields || 'total_output_tokens' in fields) {
    const cached = n('total_cached_tokens')
    const thoughts = fields.total_thought_tokens
    return {
      input: Math.max(0, n('total_input_tokens') - cached),
      output: n('total_output_tokens') + (thoughts ?? 0),
      cacheRead: cached,
      cacheWrite: 0,
      reasoning: thoughts ?? null,
    }
  }
  if ('cache_read_input_tokens' in fields || 'cache_creation_input_tokens' in fields) {
    return {
      input: n('input_tokens'),
      output: n('output_tokens'),
      cacheRead: n('cache_read_input_tokens'),
      cacheWrite: n('cache_creation_input_tokens'),
      reasoning: fields.thinking_tokens ?? null,
    }
  }
  const cached = n('cached_tokens')
  const written = n('cache_write_tokens')
  const prompt = 'prompt_tokens' in fields ? 'prompt_tokens' : 'input_tokens'
  const output = 'completion_tokens' in fields ? 'completion_tokens' : 'output_tokens'
  return {
    input: Math.max(0, n(prompt) - cached - written),
    output: n(output),
    cacheRead: cached,
    cacheWrite: written,
    reasoning: fields.reasoning_tokens ?? null,
  }
}

function createResponseObserver(isSse: boolean, ok: boolean) {
  let seenModel: string | null = null
  let sdkUsage: FxRelayTokenUsage | null = null
  const rawFields: Record<string, number> = {}
  const decoder = isSse && ok ? new StringDecoder('utf8') : null
  let pending = ''
  let pendingOverflow = false
  const jsonChunks: Uint8Array[] = []
  let jsonBytes = 0
  let jsonTooBig = false

  const inspectObject = (obj: Record<string, unknown>) => {
    if (!seenModel) seenModel = extractModelFromObject(obj)
    const u = findUsageObject(obj)
    if (!u) return
    if (isRecord(u.inputTokens) || isRecord(u.outputTokens)) {
      const inp = isRecord(u.inputTokens) ? u.inputTokens : {}
      const out = isRecord(u.outputTokens) ? u.outputTokens : {}
      const inTotal = finiteNum(inp.total)
      const inNoCache = finiteNum(inp.noCache)
      const outTotal = finiteNum(out.total)
      if (inTotal !== undefined || inNoCache !== undefined || outTotal !== undefined) {
        const cacheRead = finiteNum(inp.cacheRead) ?? 0
        const cacheWrite = finiteNum(inp.cacheWrite) ?? 0
        const reasoning = finiteNum(out.reasoning) ?? null
        sdkUsage = {
          input: inNoCache ?? Math.max((inTotal ?? 0) - cacheRead - cacheWrite, 0),
          output: outTotal ?? (finiteNum(out.text) ?? 0) + (reasoning ?? 0),
          cacheRead,
          cacheWrite,
          reasoning,
        }
        return
      }
    }
    const flatIn = finiteNum(u.inputTokens)
    const flatOut = finiteNum(u.outputTokens)
    if (flatIn !== undefined || flatOut !== undefined) {
      const cacheRead = finiteNum(u.cachedInputTokens) ?? finiteNum(u.cacheReadInputTokens) ?? 0
      const cacheWrite = finiteNum(u.cacheCreationInputTokens) ?? 0
      sdkUsage = {
        input: Math.max(0, (flatIn ?? 0) - cacheRead - cacheWrite),
        output: flatOut ?? 0,
        cacheRead,
        cacheWrite,
        reasoning: finiteNum(u.reasoningTokens) ?? null,
      }
      return
    }
    const got: Record<string, number> = {}
    flattenUsageFields(u, got)
    // Gemini over Chat Completions reports thinking tokens only in total_tokens - prompt - completion.
    const total = finiteNum(u.total_tokens)
    const prompt = finiteNum(u.prompt_tokens)
    const completion = finiteNum(u.completion_tokens)
    if (
      total !== undefined &&
      prompt !== undefined &&
      completion !== undefined &&
      got.reasoning_tokens === undefined
    ) {
      const thoughts = total - prompt - completion
      if (thoughts > 0) {
        got.completion_tokens = completion + thoughts
        got.reasoning_tokens = thoughts
      }
    }
    if (Object.keys(got).length > 0) Object.assign(rawFields, got)
  }

  const inspectSseLine = (line: string) => {
    if (!line.startsWith('data:')) return
    const payload = line.slice(5).trim()
    if (!payload.startsWith('{')) return
    if (
      seenModel !== null &&
      !payload.includes('"usage"') &&
      !payload.includes('"usageMetadata"')
    ) {
      return
    }
    try {
      const parsed: unknown = JSON.parse(payload)
      if (isRecord(parsed)) inspectObject(parsed)
    } catch {}
  }

  return {
    push(chunk: Uint8Array) {
      if (!ok) return
      if (decoder) {
        const text = decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
        const lines = text.split('\n')
        if (lines.length === 1) {
          if (!pendingOverflow) {
            if (pending.length + text.length <= SSE_LINE_LIMIT) {
              pending += text
            } else {
              pending = ''
              pendingOverflow = true
            }
          }
          return
        }
        const first = lines[0] ?? ''
        if (!pendingOverflow) {
          if (pending.length + first.length <= SSE_LINE_LIMIT) {
            inspectSseLine(pending + first)
          }
        }
        pending = ''
        pendingOverflow = false
        for (let i = 1; i < lines.length - 1; i++) {
          const line = lines[i] ?? ''
          if (line.length <= SSE_LINE_LIMIT) inspectSseLine(line)
        }
        const tail = lines[lines.length - 1] ?? ''
        if (tail.length <= SSE_LINE_LIMIT) {
          pending = tail
        } else {
          pendingOverflow = true
        }
        return
      }
      if (jsonTooBig) return
      jsonBytes += chunk.byteLength
      if (jsonBytes <= RESPONSE_JSON_LIMIT) {
        jsonChunks.push(chunk)
      } else {
        jsonTooBig = true
        jsonChunks.length = 0
      }
    },
    flush() {
      if (!ok) return
      if (decoder) {
        const tail = decoder.end()
        if (!pendingOverflow) {
          const full = pending + tail
          if (full && full.length <= SSE_LINE_LIMIT) inspectSseLine(full)
        }
        pending = ''
        pendingOverflow = false
        return
      }
      if (jsonTooBig || jsonChunks.length === 0) return
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(jsonChunks).toString('utf8'))
        if (isRecord(parsed)) inspectObject(parsed)
      } catch {}
      jsonChunks.length = 0
    },
    model: () => seenModel,
    usage: () => sdkUsage ?? normalizeUsageFields(rawFields),
  }
}

function observeRelayFetch(
  baseFetch: typeof globalThis.fetch,
  onModelCall: (call: FxRelayModelCall) => void,
  inFlight: Set<Promise<void>>,
  activeCancels: Set<() => void>,
): typeof globalThis.fetch {
  return async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let target: URL
    try {
      target = new URL(rawUrl)
    } catch {
      return baseFetch(input, init)
    }
    if (!isModelCallPath(method, target.pathname)) {
      return baseFetch(input, init)
    }

    const startedAt = Date.now()
    const startHr = performance.now()
    let firstByteMs: number | null = null
    let status: number | null = null
    let tools: number | null = null
    let observer: ReturnType<typeof createResponseObserver> | undefined

    let nextInit = init
    const body = init?.body
    if (typeof body === 'string') {
      if (body.length <= REQUEST_INSPECT_LIMIT) tools = extractRequestTools(body)
    } else if (body instanceof Uint8Array) {
      if (body.byteLength <= REQUEST_INSPECT_LIMIT) {
        tools = extractRequestTools(
          Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8'),
        )
      }
    } else if (body instanceof ReadableStream) {
      const requestChunks: Uint8Array[] = []
      let requestBytes = 0
      let requestTooBig = false
      const inspected = body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            if (!requestTooBig) {
              requestBytes += chunk.byteLength
              if (requestBytes <= REQUEST_INSPECT_LIMIT) {
                requestChunks.push(chunk)
              } else {
                requestTooBig = true
                requestChunks.length = 0
              }
            }
            controller.enqueue(chunk)
          },
          flush() {
            if (!requestTooBig && requestChunks.length > 0) {
              tools = extractRequestTools(Buffer.concat(requestChunks).toString('utf8'))
            }
            requestChunks.length = 0
          },
        }),
      )
      nextInit = { ...init, body: inspected }
    }

    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    inFlight.add(done)
    let cleanup: (() => void) | undefined
    let emitted = false
    const emit = () => {
      if (emitted) return
      emitted = true
      cleanup?.()
      inFlight.delete(done)
      const ok = status !== null && status >= 200 && status <= 299
      try {
        onModelCall({
          startedAt,
          durationMs: Math.round(performance.now() - startHr),
          firstByteMs,
          request: `${method} ${target.hostname}${target.pathname}`,
          status,
          usage: ok ? (observer?.usage() ?? null) : null,
          model: ok ? (observer?.model() ?? null) : null,
          tools,
        })
      } catch {
      } finally {
        resolveDone()
      }
    }

    let r: Response
    try {
      r = await baseFetch(input, nextInit)
    } catch (error) {
      emit()
      throw error
    }

    status = r.status
    if (!r.body || r.status < 200 || r.status === 204 || r.status === 205 || r.status === 304) {
      emit()
      return r
    }

    const reader = r.body.getReader()
    const isSse = /event-stream/i.test(r.headers.get('content-type') ?? '')
    observer = createResponseObserver(isSse, status >= 200 && status <= 299)
    const obs = observer
    const abortBody = () => {
      obs.flush()
      emit()
      void reader.cancel().catch(() => {})
    }
    const signal = init?.signal
    activeCancels.add(abortBody)
    signal?.addEventListener('abort', abortBody, { once: true })
    cleanup = () => {
      activeCancels.delete(abortBody)
      signal?.removeEventListener('abort', abortBody)
    }
    if (signal?.aborted) {
      abortBody()
    }
    const wrappedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done: eof, value } = await reader.read()
          if (eof) {
            obs.flush()
            emit()
            controller.close()
            return
          }
          if (value.byteLength > 0) {
            if (firstByteMs === null) {
              firstByteMs = Math.round(performance.now() - startHr)
            }
            obs.push(value)
          }
          controller.enqueue(value)
        } catch (error) {
          obs.flush()
          emit()
          controller.error(error)
        }
      },
      async cancel(reason) {
        obs.flush()
        emit()
        await reader.cancel(reason).catch(() => {})
      },
    })
    try {
      return new Response(wrappedBody, {
        status: r.status,
        statusText: r.statusText,
        headers: r.headers,
      })
    } catch (error) {
      abortBody()
      throw error
    }
  }
}

export type FxRelayOptions = {
  /** Upstream origin (and optional base path) forwarded to via Node's `fetch`. */
  readonly upstream: string
  /** Sent as `reasoning_effort` on Chat Completions calls when non-empty. */
  readonly effort?: string
  /** File path where each Chat Completions call's last `usage` object is appended as one JSON line. */
  readonly usageLog?: string
  /** Local TCP port to bind; defaults to `0` (ephemeral OS-assigned port). */
  readonly port?: number
  /** Local address to bind; defaults to `'127.0.0.1'`. */
  readonly host?: string
  /** Custom `fetch` implementation; defaults to `globalThis.fetch`. */
  readonly fetch?: typeof globalThis.fetch
  /** Invoked once per completed or failed model-call request forwarded through the relay. */
  readonly onModelCall?: (call: FxRelayModelCall) => void
}

export type FxRelay = {
  readonly server: Server
  readonly port: number
  readonly url: string
  readonly usageLog: string | undefined
  /** Stops the relay server and closes any keep-alive connections. Idempotent. */
  readonly close: () => Promise<void>
}

/** Starts an in-process fx HTTP relay listening on `127.0.0.1` (ephemeral port by default). */
export async function startFxRelay(options: FxRelayOptions): Promise<FxRelay> {
  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 0
  const inFlight = new Set<Promise<void>>()
  const activeCancels = new Set<() => void>()
  const baseFetch = options.fetch ?? globalThis.fetch
  const relayFetch = options.onModelCall
    ? observeRelayFetch(baseFetch, options.onModelCall, inFlight, activeCancels)
    : baseFetch
  const { server, abortAll } = buildRelayServer(
    {
      createServer,
      Readable,
      Transform,
      pipeline,
      StringDecoder,
      appendFileSync,
      fetch: relayFetch,
    },
    {
      upstream: options.upstream,
      effort: options.effort,
      usageLog: options.usageLog,
    },
  )
  server.unref()
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(requestedPort, host)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('fx relay failed to bind a TCP port')
  }
  const port = address.port
  const url = `http://${host}:${port}`
  let closing: Promise<void> | undefined
  const close = () => {
    closing ??= (async () => {
      abortAll()
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
      }
      for (const cancel of [...activeCancels]) cancel()
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight])
      }
    })()
    return closing
  }
  return { server, port, url, usageLog: options.usageLog, close }
}
