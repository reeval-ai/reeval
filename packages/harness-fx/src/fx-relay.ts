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
  const { server, abortAll } = buildRelayServer(
    {
      createServer,
      Readable,
      Transform,
      pipeline,
      StringDecoder,
      appendFileSync,
      fetch: options.fetch ?? globalThis.fetch,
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
    closing ??= new Promise<void>((resolve) => {
      abortAll()
      if (!server.listening) return resolve()
      server.close(() => resolve())
      server.closeAllConnections()
    })
    return closing
  }
  return { server, port, url, usageLog: options.usageLog, close }
}
