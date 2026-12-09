import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  createFx,
  FX_CLI_SHA256,
  FX_CLI_VERSION,
  FX_INSTALL_COMMAND,
  FX_QUIET_ENV,
  FX_RELAY_PORT,
  FX_RELAY_USAGE_FILE,
  FxUsageLedger,
  fxEnv,
  fxProviderOf,
  fxSession,
  fxSettings,
  fxVertexBaseUrl,
  withSandboxEnv,
} from '../src/fx-harness.ts'
import { type FxRelayModelCall, startFxRelay } from '../src/fx-relay.ts'
import { FxStreamTranslator, fxCallsSplit, fxMcpSegment, withUsageSplit } from '../src/fx-stream.ts'
import { VERSION } from '../src/version.ts'

/** Runs the script's sha256 check on a file, with its digest and with another. */
function assertChecksSha256(script: string, file: string) {
  assert.doesNotMatch(script, /sha256sum/)
  const line = script.split('\n').find((l) => l.startsWith('node -e') && l.includes(file))
  assert.ok(line, `no Node check of ${file}`)
  const dir = mkdtempSync(join(tmpdir(), 'sha256-'))
  writeFileSync(join(dir, file), 'archive')
  const check = (sha: string) =>
    spawnSync('bash', ['-c', `sha=${sha}; ${line}`], { cwd: dir, encoding: 'utf8' })
  assert.equal(check(createHash('sha256').update('archive').digest('hex')).status, 0)
  const wrong = check('0'.repeat(64))
  assert.equal(wrong.status, 1)
  assert.match(wrong.stderr, new RegExp(`${file.replaceAll('.', '\\.')} does not match its sha256`))
}

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test("VERSION is package.json's", () => {
  assert.equal(VERSION, pkg.version)
})

test('the install downloads the pinned release and checks its sha256 on both arches', () => {
  assert.ok(FX_INSTALL_COMMAND.includes(`/download/v${FX_CLI_VERSION}/fx-$build.tar.gz`))
  for (const sha of Object.values(FX_CLI_SHA256)) {
    assert.match(sha, /^[0-9a-f]{64}$/)
    assert.ok(FX_INSTALL_COMMAND.includes(`sha=${sha}`))
  }
  assertChecksSha256(FX_INSTALL_COMMAND, 'fx.tar.gz')
})

test('each OS and arch picks its own build and checksum, and any other is refused', () => {
  const picks = FX_INSTALL_COMMAND.slice(
    FX_INSTALL_COMMAND.indexOf('case '),
    FX_INSTALL_COMMAND.indexOf('esac') + 4,
  )
  const pick = (os: string, arch: string) => {
    const bin = mkdtempSync(join(tmpdir(), 'uname-'))
    writeFileSync(join(bin, 'uname'), `#!/bin/sh\n[ "$1" = -s ] && echo ${os} || echo ${arch}\n`)
    chmodSync(join(bin, 'uname'), 0o755)
    return spawnSync('bash', ['-c', `${picks}\necho "$build $sha"`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    })
  }
  const sha = FX_CLI_SHA256
  assert.equal(pick('Linux', 'x86_64').stdout, `linux-x86_64 ${sha.x86_64}\n`)
  assert.equal(pick('Linux', 'aarch64').stdout, `linux-aarch64 ${sha.aarch64}\n`)
  assert.equal(pick('Darwin', 'arm64').stdout, `macos-aarch64 ${sha['darwin-aarch64']}\n`)
  const intel = pick('Darwin', 'x86_64')
  assert.equal(intel.status, 1)
  assert.equal(intel.stderr, 'reeval runs fx on macOS on Apple Silicon only, not x86_64\n')
  const riscv = pick('Linux', 'riscv64')
  assert.equal(riscv.status, 1)
  assert.equal(riscv.stderr, 'fx has no release for Linux riscv64\n')
})

test('a gateway id runs on AI Gateway, a bare id on OpenAI', () => {
  assert.equal(fxProviderOf('anthropic/claude-sonnet-5'), 'gateway')
  assert.equal(fxProviderOf('gpt-4.1-mini'), 'openai')
  assert.deepEqual(fxEnv('gpt-4.1-mini'), {
    ...FX_QUIET_ENV,
    FX_PROVIDER: 'openai',
    FX_MODEL: 'gpt-4.1-mini',
    FX_GATEWAY_BASE_URL: 'http://127.0.0.1:24823',
    FX_GATEWAY_CHAT_URL: 'http://127.0.0.1:24823/v4/ai/language-model',
    FX_RELAY_UPSTREAM: 'https://api.openai.com',
    FX_RELAY_EFFORT: '',
    FX_RELAY_USAGE: FX_RELAY_USAGE_FILE,
    FX_RELAY_SKIP: '',
  })
  assert.equal(fxEnv('openai/gpt-5.6').FX_RELAY_USAGE, FX_RELAY_USAGE_FILE)
  assert.deepEqual(
    Object.keys(fxEnv('openai/gpt-5.6')).sort(),
    Object.keys(fxEnv('gpt-4.1')).sort(),
  )
  assert.deepEqual(fxSettings('openai/gpt-5.6'), [
    { path: '.fx/settings.json', content: '{\n  "session_titles": false\n}\n' },
  ])
  const [file] = fxSettings('gpt-4.1-mini')
  assert.equal(JSON.parse(file?.content ?? '').session_titles, false)
  assert.equal(file?.path, '.fx/settings.json')
  assert.deepEqual(JSON.parse(file?.content ?? '').providers.openai.auth, {
    type: 'bearer',
    env: 'OPENAI_API_KEY',
  })
  assert.equal(
    JSON.parse(file?.content ?? '').providers.openai.base_url,
    'http://127.0.0.1:24823/v1',
  )
})

test('on OpenRouter, an OpenRouter id runs on its Chat Completions API through the relay', () => {
  assert.deepEqual(fxEnv('openai/gpt-5-mini', { provider: 'openrouter' }), {
    ...FX_QUIET_ENV,
    FX_PROVIDER: 'openrouter',
    FX_MODEL: 'openai/gpt-5-mini',
    FX_GATEWAY_BASE_URL: 'http://127.0.0.1:24823',
    FX_GATEWAY_CHAT_URL: 'http://127.0.0.1:24823/v4/ai/language-model',
    FX_RELAY_UPSTREAM: 'https://openrouter.ai',
    FX_RELAY_EFFORT: '',
    FX_RELAY_USAGE: FX_RELAY_USAGE_FILE,
    FX_RELAY_SKIP: '',
  })
  const [file] = fxSettings('openai/gpt-5-mini', { provider: 'openrouter' })
  assert.deepEqual(JSON.parse(file?.content ?? ''), {
    session_titles: false,
    providers: {
      openrouter: {
        protocol: 'openai-chat-completions',
        base_url: 'http://127.0.0.1:24823/api/v1',
        auth: { type: 'bearer', env: 'OPENROUTER_API_KEY' },
      },
    },
  })
  assert.throws(
    () =>
      createFx({
        auth: { AI_GATEWAY_API_KEY: 'k' },
        model: 'openai/gpt-5-mini',
        provider: 'openrouter',
      }),
    /fx auth must be an environment object with OPENROUTER_API_KEY for openai\/gpt-5-mini/,
  )
  assert.equal(
    createFx({
      auth: { OPENROUTER_API_KEY: 'k' },
      model: 'openai/gpt-5-mini',
      provider: 'openrouter',
    }).harnessId,
    'fx',
  )
})

test("on Vertex AI, fx calls the relay's copy of the Chat Completions endpoint with no auth", () => {
  const vertex = { project: 'p-1', location: 'global' }
  const env = fxEnv('google/gemini-3.8-flash', { vertex, effort: 'low' })
  assert.equal(env.FX_PROVIDER, 'vertex')
  assert.equal(env.FX_RELAY_UPSTREAM, 'https://aiplatform.googleapis.com')
  assert.equal(env.FX_RELAY_EFFORT, 'low')
  assert.equal(env.FX_RELAY_USAGE, FX_RELAY_USAGE_FILE)
  assert.equal(
    fxEnv('m', { vertex: { project: 'p', location: 'us-east5' } }).FX_RELAY_UPSTREAM,
    'https://us-east5-aiplatform.googleapis.com',
  )
  assert.deepEqual(Object.keys(env).sort(), Object.keys(fxEnv('gpt-4.1')).sort())
  const [file] = fxSettings('google/gemini-3.8-flash', { vertex })
  assert.deepEqual(JSON.parse(file?.content ?? '').providers, {
    vertex: {
      protocol: 'openai-chat-completions',
      base_url: 'http://127.0.0.1:24823/v1/projects/p-1/locations/global/endpoints/openapi',
      auth: { type: 'none' },
    },
  })
  assert.equal(fxVertexBaseUrl(vertex), JSON.parse(file?.content ?? '').providers.vertex.base_url)
  assert.equal(createFx({ auth: {}, model: 'google/gemini-3.8-flash', vertex }).harnessId, 'fx')
})

/** The relay script the install writes, as it lands in the sandbox. */
const relayScript = () => {
  const start = FX_INSTALL_COMMAND.indexOf("<<'FX_RELAY'\n") + "<<'FX_RELAY'\n".length
  return FX_INSTALL_COMMAND.slice(start, FX_INSTALL_COMMAND.indexOf('FX_RELAY\ncat >', start))
}

const body = async (req: IncomingMessage) => {
  const pieces: Buffer[] = []
  for await (const piece of req) pieces.push(piece)
  return Buffer.concat(pieces).toString('utf8')
}

/** Starts the relay in front of `upstream` with `env`, and stops it after `run`. */
async function withRelay(
  upstream: (req: IncomingMessage, text: string) => string,
  env: Record<string, string>,
  run: (url: string, requests: string[]) => Promise<void>,
) {
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    const text = await body(req)
    requests.push(text)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const out = upstream(req, text)
    // In two writes split inside a chunk, as a stream arrives.
    res.write(out.slice(0, 40))
    res.end(out.slice(40))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const dir = mkdtempSync(join(tmpdir(), 'fx-relay-'))
  writeFileSync(join(dir, 'relay.mjs'), relayScript())
  const ready = join(dir, 'ready')
  const { port: upstreamPort } = server.address() as AddressInfo
  const relay = spawn(
    process.execPath,
    [join(dir, 'relay.mjs'), '0', `http://127.0.0.1:${upstreamPort}`, ready],
    { env: { PATH: process.env.PATH, ...env }, stdio: 'ignore' },
  )
  let exited = false
  relay.on('exit', () => {
    exited = true
  })
  try {
    // Port 0 so nothing else can hold the relay's port; the relay writes the one it bound.
    let port = ''
    while (!port) {
      if (exited) throw new Error('the relay exited before it listened')
      if (existsSync(ready)) port = readFileSync(ready, 'utf8')
      if (!port) await sleep(10)
    }
    await run(`http://127.0.0.1:${port}`, requests)
  } finally {
    relay.kill()
    server.close()
  }
}

const sse = (...chunks: unknown[]) =>
  `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`
const events = (text: string) =>
  text
    .split('\n')
    .filter((l) => l.startsWith('data: {'))
    .map((l) => JSON.parse(l.slice(6)))

test('the relay makes a stream with thought signatures one fx reads, and gives them back', async () => {
  const call = { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }
  const stream = sse(
    {
      model: 'google/gemini-3.8-flash',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ ...call, extra_content: { google: { thought_signature: 'sig-1' } } }],
          },
        },
      ],
    },
    {
      model: 'google/gemini-3.8-flash',
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 150 },
    },
  )
  await withRelay(
    () => stream,
    {},
    async (url, requests) => {
      const post = (messages: unknown[]) =>
        fetch(`${url}/v1/projects/p/locations/global/endpoints/openapi/chat/completions`, {
          method: 'POST',
          body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages }),
        }).then((r) => r.text())
      const other = { ...call, id: 'call_unseen' }
      const before = JSON.stringify({
        model: 'google/gemini-3.8-flash',
        messages: [{ role: 'assistant', tool_calls: [other] }],
      })
      await fetch(`${url}/v1/chat/completions`, { method: 'POST', body: before }).then((r) =>
        r.text(),
      )
      assert.equal(requests.shift(), before, 'no signature seen yet, so none is added')
      const [first, last] = events(await post([{ role: 'user', content: 'hi' }]))
      assert.equal(first.choices[0].delta.tool_calls[0].index, 0)
      assert.equal(last.choices[0].finish_reason, 'tool_calls')
      assert.deepEqual(last.usage, {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
        completion_tokens_details: { reasoning_tokens: 40 },
      })
      await post([{ role: 'assistant', tool_calls: [call, other] }])
      const sent = JSON.parse(requests[1] ?? '')
      assert.deepEqual(
        sent.messages[0].tool_calls.map(
          (c: { extra_content: { google: { thought_signature: string } } }) =>
            c.extra_content.google.thought_signature,
        ),
        ['sig-1', 'skip_thought_signature_validator'],
      )
    },
  )
})

test('without FX_RELAY_EFFORT the relay passes a call and a stream fx reads as they are', async () => {
  const stream = sse(
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'f' } }],
          },
        },
      ],
    },
    {
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    },
  )
  await withRelay(
    () => stream,
    { FX_RELAY_EFFORT: '' },
    async (url, requests) => {
      const sent = JSON.stringify({ model: 'gpt-5.5', messages: [] })
      const text = await fetch(`${url}/v1/chat/completions`, { method: 'POST', body: sent }).then(
        (r) => r.text(),
      )
      assert.equal(text, stream)
      assert.equal(requests[0], sent)
    },
  )
})

test("with FX_RELAY_USAGE the relay logs each call's last usage, and passes the stream as it is", async () => {
  const usage = {
    prompt_tokens: 5935,
    completion_tokens: 111,
    prompt_tokens_details: { cached_tokens: 4736 },
    completion_tokens_details: { reasoning_tokens: 30 },
  }
  const stream = sse(
    { choices: [{ index: 0, delta: { content: 'hi' } }], usage: null },
    { choices: [], usage },
  )
  const log = join(mkdtempSync(join(tmpdir(), 'fx-usage-')), 'usage.ndjson')
  await withRelay(
    () => stream,
    { FX_RELAY_USAGE: log },
    async (url) => {
      const post = () =>
        fetch(`${url}/v1/chat/completions`, { method: 'POST', body: '{}' }).then((r) => r.text())
      assert.equal(await post(), stream)
      // The line is written before the stream's end reaches fx.
      assert.deepEqual(
        readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l)),
        [usage],
      )
      await post()
      assert.equal(readFileSync(log, 'utf8').split('\n').filter(Boolean).length, 2)
      await fetch(`${url}/v1/models`).then((r) => r.text())
      assert.equal(
        readFileSync(log, 'utf8').split('\n').filter(Boolean).length,
        2,
        'only model calls',
      )
    },
  )
})

test('the relay logs the usage fx reads, with thinking tokens only total_tokens counted', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'fx-usage-')), 'usage.ndjson')
  await withRelay(
    // No [DONE]: the stream's end logs it.
    () =>
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 150 } })}\n\n`,
    { FX_RELAY_USAGE: log },
    async (url) => {
      await fetch(`${url}/v1/projects/p/locations/global/endpoints/openapi/chat/completions`, {
        method: 'POST',
        body: '{}',
      }).then((r) => r.text())
      assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
        completion_tokens_details: { reasoning_tokens: 40 },
      })
    },
  )
})

test('the relay keeps a character its request splits across chunks whole, and adds the effort', async () => {
  await withRelay(
    () => sse({ choices: [] }),
    { FX_RELAY_EFFORT: 'low' },
    async (url, requests) => {
      const content = 'héllo — 日本語 🎉'
      const sent = Buffer.from(
        JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] }),
      )
      const cut = sent.indexOf(Buffer.from('日')) + 1
      const halves = [sent.subarray(0, cut), sent.subarray(cut)]
      await fetch(`${url}/v1/projects/p/locations/global/endpoints/openapi/chat/completions`, {
        method: 'POST',
        body: new ReadableStream({
          async pull(controller) {
            const half = halves.shift()
            if (!half) return controller.close()
            controller.enqueue(half)
            await sleep(20)
          },
        }),
        duplex: 'half',
      } as RequestInit).then((r) => r.text())
      assert.equal(JSON.parse(requests[0] ?? '').messages[0].content, content)
      assert.equal(JSON.parse(requests[0] ?? '').reasoning_effort, 'low')
    },
  )
})

test("auth is an environment with the model's provider's key, or it throws", () => {
  assert.throws(
    () => createFx({ auth: { OPENAI_API_KEY: 'k' }, model: 'openai/gpt-5.6' }),
    /fx auth must be an environment object with AI_GATEWAY_API_KEY for openai\/gpt-5.6/,
  )
  assert.equal(createFx({ auth: { OPENAI_API_KEY: 'k' }, model: 'gpt-4.1' }).harnessId, 'fx')
})

test("with requireCredentialBrokering, a sandbox that can't broker never gets the key", async () => {
  const harness = createFx({
    auth: { AI_GATEWAY_API_KEY: 'k' },
    model: 'openai/gpt-5.6',
    requireCredentialBrokering: true,
  })
  await assert.rejects(
    harness.doStart({ sandboxSession: { run: async () => ({}) } } as never),
    /The sandbox can't broker AI_GATEWAY_API_KEY .* so the key stays out of it/,
  )
})

test("a stdio MCP server's env lists the sandbox's variables under its own, and an HTTP one is as it was", () => {
  const sandbox = {
    PATH: '/usr/bin',
    HOME: '/home/reeval',
    USER: 'reeval',
    PWD: '/workspace',
    SHLVL: '1',
    _: '/usr/bin/node',
    REEVAL_EXEC_ID: 'abc-1',
    HTTPS_PROXY: 'http://127.0.0.1:41000',
    https_proxy: 'http://127.0.0.1:41000',
    NODE_EXTRA_CA_CERTS: '/reeval/ca.pem',
    NODE_USE_ENV_PROXY: '1',
    SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
    PROBE_WORD: 'eval-value',
    API_TOKEN: 'reeval-placeholder-1',
  }
  const http = { type: 'http', url: 'https://mcp.example/', headers: [] }
  const servers = withSandboxEnv(
    {
      probe: {
        command: '/usr/bin/env',
        args: ['node', 'probe.mjs'],
        env: [{ name: 'PROBE_WORD', value: 'own-value' }],
      },
      bare: { command: '/usr/bin/node', args: [] },
      http,
    },
    sandbox,
  )
  const inherited = [
    { name: 'HTTPS_PROXY', value: 'http://127.0.0.1:41000' },
    { name: 'https_proxy', value: 'http://127.0.0.1:41000' },
    { name: 'NODE_EXTRA_CA_CERTS', value: '/reeval/ca.pem' },
    { name: 'NODE_USE_ENV_PROXY', value: '1' },
    { name: 'SSL_CERT_FILE', value: '/etc/ssl/certs/ca-certificates.crt' },
  ]
  assert.deepEqual(servers.probe, {
    command: '/usr/bin/env',
    args: ['node', 'probe.mjs'],
    env: [
      ...inherited,
      { name: 'API_TOKEN', value: 'reeval-placeholder-1' },
      { name: 'PROBE_WORD', value: 'own-value' },
    ],
  })
  assert.deepEqual(servers.bare, {
    command: '/usr/bin/node',
    args: [],
    env: [
      ...inherited,
      { name: 'PROBE_WORD', value: 'eval-value' },
      { name: 'API_TOKEN', value: 'reeval-placeholder-1' },
    ],
  })
  assert.equal(servers.http, http)
})

test("doStart reads the sandbox's environment for a stdio MCP server, and only then", async () => {
  const commands: string[] = []
  const sandbox = {
    run: async ({ command }: { command: string }) => {
      commands.push(command)
      return { exitCode: 1, stdout: '', stderr: 'no node' }
    },
  }
  const start = (mcpServers: Record<string, Record<string, unknown>>) =>
    createFx({ auth: { OPENAI_API_KEY: 'k' }, model: 'gpt-4.1', mcpServers }).doStart({
      sandboxSession: sandbox,
    } as never)
  await assert.rejects(
    start({ probe: { command: '/usr/bin/node', args: [], env: [] } }),
    /Couldn't read the sandbox's environment for fx's stdio MCP servers \(exit 1\): no node/,
  )
  assert.deepEqual(commands, [`node -e 'process.stdout.write(JSON.stringify(process.env))'`])
  commands.length = 0
  await start({ http: { type: 'http', url: 'https://mcp.example/', headers: [] } }).catch(() => {})
  assert.ok(!commands.some((c) => c.includes('process.env')), JSON.stringify(commands))
})

test("MCP calls are renamed from fx's mcp_<server>_<tool>, longest server first", () => {
  assert.equal(fxMcpSegment('my.server'), 'my_server')
  const t = new FxStreamTranslator({ mcpServers: ['a', 'a_b'] })
  assert.deepEqual(t.push({ type: 'tool-call', toolName: 'mcp_a_b_stamp' }), {
    type: 'tool-call',
    toolName: 'mcp__a_b__stamp',
  })
  assert.deepEqual(t.push({ type: 'tool-result', toolName: 'mcp_a_x' }), {
    type: 'tool-result',
    toolName: 'mcp__a__x',
  })
  assert.deepEqual(t.push({ type: 'tool-call', toolName: 'bash' }), {
    type: 'tool-call',
    toolName: 'bash',
  })
})

test("the turn's finish usage counts fx's reasoningTokens, which ACP calls thoughtTokens", () => {
  const finish = {
    type: 'finish',
    totalUsage: {
      inputTokens: { total: 26447 },
      outputTokens: { total: 551, text: undefined, reasoning: undefined },
    },
  }
  assert.deepEqual(new FxStreamTranslator().push(finish), finish, 'nothing to add')
  const t = new FxStreamTranslator()
  const usage = { inputTokens: 26447, outputTokens: 551, reasoningTokens: 391 }
  t.push({ type: 'raw', rawValue: { stopReason: 'end_turn', usage } })
  assert.deepEqual(t.push(finish), {
    type: 'finish',
    totalUsage: {
      inputTokens: { total: 26447 },
      outputTokens: { total: 551, text: undefined, reasoning: 391 },
    },
  })
})

test("the turn's finish usage counts fx's cacheReadTokens and cacheWriteTokens, which ACP names cachedReadTokens and cachedWriteTokens", () => {
  const t = new FxStreamTranslator()
  const usage = { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 700, cacheWriteTokens: 100 }
  t.push({ type: 'raw', rawValue: { stopReason: 'end_turn', usage } })
  assert.deepEqual(
    t.push({
      type: 'finish',
      totalUsage: { inputTokens: { total: 1000 }, outputTokens: { total: 50 } },
    }),
    {
      type: 'finish',
      totalUsage: {
        inputTokens: { total: 1000, noCache: 200, cacheRead: 700, cacheWrite: 100 },
        outputTokens: { total: 50 },
      },
    },
  )
})

const call = (prompt: number, completion: number, cached?: number, reasoning?: number) =>
  JSON.stringify({
    prompt_tokens: prompt,
    completion_tokens: completion,
    ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
    ...(reasoning === undefined
      ? {}
      : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  })

test("a turn's split is its calls' cached and reasoning tokens, when they sum to fx's totals", () => {
  const calls = [call(100, 10, 60, 4), call(200, 20, 150, 0)]
  assert.deepEqual(fxCallsSplit(calls, 300, 30), {
    cacheRead: 210,
    cacheWrite: undefined,
    reasoning: 4,
  })
  assert.deepEqual(
    fxCallsSplit([call(1, 1), ...calls, 'not json'], 300, 30),
    {
      cacheRead: 210,
      cacheWrite: undefined,
      reasoning: 4,
    },
    'a leftover call before the turn is skipped',
  )
  assert.deepEqual(
    fxCallsSplit([call(5, 5)], 5, 5),
    {
      cacheRead: undefined,
      cacheWrite: undefined,
      reasoning: undefined,
    },
    'a provider that counts neither',
  )
  assert.equal(fxCallsSplit(calls, 301, 30), undefined)
  assert.equal(fxCallsSplit(calls.slice(1), 300, 30), undefined)
  assert.equal(fxCallsSplit([], 0, 0), undefined)
})

test("the ledger splits each turn from the calls logged since the last, and holds the turn's finish", async () => {
  let log = [call(7, 7)]
  const sandbox = { readTextFile: async () => log.join('\n') }
  const ledger = await FxUsageLedger.open(sandbox)
  assert.ok(ledger)
  const finish = (input: number, output: number) => ({
    type: 'finish',
    totalUsage: { inputTokens: { total: input }, outputTokens: { total: output } },
  })
  log = [...log, call(100, 10, 60, 4)]
  assert.deepEqual(await ledger.settle(finish(100, 10)), {
    type: 'finish',
    totalUsage: {
      inputTokens: { total: 100, noCache: 40, cacheRead: 60, cacheWrite: undefined },
      outputTokens: { total: 10, reasoning: 4 },
    },
  })
  log = [...log, call(50, 5, 0, 0)]
  assert.deepEqual((await ledger.settle(finish(50, 5))).totalUsage, {
    inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: undefined },
    outputTokens: { total: 5, reasoning: 0 },
  })
  assert.deepEqual(await ledger.settle(finish(9, 9)), finish(9, 9), 'nothing logged')
  assert.equal(await FxUsageLedger.open({}), undefined)
  const failing = await FxUsageLedger.open({
    readTextFile: () => Promise.reject(new Error('gone')),
  })
  assert.deepEqual(await failing?.settle(finish(1, 1)), finish(1, 1))
  assert.deepEqual(withUsageSplit(finish(1, 1), {}, true), finish(1, 1))
})

test("on a Chat Completions provider, a turn's finish goes out once the ledger has split it, before the turn is done", async () => {
  const log = [call(100, 10, 60, 4)]
  const emitted: Array<{ type: string; totalUsage?: unknown }> = []
  let end = () => {}
  // As harness-acp's turn: it returns the turn's control at once, and `done` settles at its end.
  const session = {
    doPromptTurn: async ({ emit }: { emit: (part: unknown) => void }) => {
      const done = new Promise<void>((resolve) => {
        end = () => {
          emit({ type: 'text-delta', delta: 'hi' })
          emit({
            type: 'finish',
            totalUsage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } },
          })
          resolve()
        }
      })
      return {
        done,
        submit: function (this: unknown) {
          return this
        },
      }
    },
  }
  let reads = 0
  const ledger = await FxUsageLedger.open({
    readTextFile: async ({ path }) => {
      assert.equal(path, FX_RELAY_USAGE_FILE)
      return reads++ === 0 ? null : log.join('\n')
    },
  })
  const started = fxSession(session as never, [], ledger) as unknown as {
    doPromptTurn: (o: unknown) => Promise<{ done: Promise<void>; submit: () => unknown }>
  }
  const control = await started.doPromptTurn({ emit: (p: never) => emitted.push(p) })
  assert.deepEqual(emitted, [], 'the turn is still running')
  assert.ok(control.submit(), "the control's methods still work")
  end()
  await control.done
  assert.deepEqual(
    emitted.map((p) => p.type),
    ['text-delta', 'finish'],
  )
  assert.deepEqual(emitted[1]?.totalUsage, {
    inputTokens: { total: 100, noCache: 40, cacheRead: 60, cacheWrite: undefined },
    outputTokens: { total: 10, reasoning: 4 },
  })
})

test("a command's result is its streamed output and exit code, not fx's clipped summary", () => {
  const t = new FxStreamTranslator()
  const update = (extra: Record<string, unknown>, id = 'c1') =>
    t.push({
      type: 'raw',
      rawValue: { sessionUpdate: 'tool_call_update', toolCallId: id, ...extra },
    })
  const text = (value: string) => [{ type: 'content', content: { type: 'text', text: value } }]
  // fx <= 0.0.18: streamed chunks carry status: 'in_progress'.
  update({ status: 'in_progress', content: text('contract-') })
  update({ status: 'in_progress', content: text('42\n') })
  update({
    status: 'completed',
    content: text('{"session_id":null,"st'),
    command_result: { exit_code: 0 },
  })
  assert.deepEqual(
    t.push({ type: 'tool-result', toolCallId: 'c1', toolName: 'bash', result: text('{"s') }),
    {
      type: 'tool-result',
      toolCallId: 'c1',
      toolName: 'bash',
      result: { output: 'contract-42\n', exitCode: 0 },
    },
  )
  // fx >= 0.0.19: streamed chunks omit status (content-only updates).
  update({ status: 'in_progress' }, 'c3')
  update({ title: 'Running' }, 'c3')
  update({ content: text('contract-') }, 'c3')
  update({ content: text('42\n') }, 'c3')
  update(
    { status: 'completed', content: text('contract-42\n'), command_result: { exit_code: 0 } },
    'c3',
  )
  assert.deepEqual(
    t.push({
      type: 'tool-result',
      toolCallId: 'c3',
      toolName: 'bash',
      result: text('contract-42\n'),
    }),
    {
      type: 'tool-result',
      toolCallId: 'c3',
      toolName: 'bash',
      result: { output: 'contract-42\n', exitCode: 0 },
    },
  )
  // Failed command with statusless output chunks preserves output and non-zero exit code.
  update({ status: 'in_progress' }, 'c4')
  update({ content: text('curl: (56) failed\n') }, 'c4')
  update(
    { status: 'failed', content: text('curl: (56) failed\n'), command_result: { exit_code: 56 } },
    'c4',
  )
  assert.deepEqual(
    t.push({
      type: 'tool-result',
      toolCallId: 'c4',
      toolName: 'bash',
      isError: true,
      result: text('curl: (56) failed\n'),
    }),
    {
      type: 'tool-result',
      toolCallId: 'c4',
      toolName: 'bash',
      isError: true,
      result: { output: 'curl: (56) failed\n', exitCode: 56 },
    },
  )
  const other = { type: 'tool-result', toolCallId: 'c2', toolName: 'bash', result: 'x' }
  assert.deepEqual(t.push(other), other)
})

test("a skill call's input gains the skill's name from its location", () => {
  const t = new FxStreamTranslator()
  const location = 'skill:61ce5ec8bc2106bf:0/contract-probe'
  assert.deepEqual(t.push({ type: 'tool-call', toolName: 'skill', input: { location } }), {
    type: 'tool-call',
    toolName: 'skill',
    input: { location, name: 'contract-probe' },
  })
  assert.deepEqual(
    t.push({ type: 'tool-call', toolName: 'skill', input: JSON.stringify({ location }) }),
    {
      type: 'tool-call',
      toolName: 'skill',
      input: JSON.stringify({ location, name: 'contract-probe' }),
    },
  )
  const unnamed = { type: 'tool-call', toolName: 'skill', input: { resource: '' } }
  assert.deepEqual(t.push(unnamed), unnamed)
})

test('a toolbox call that opens a skill becomes a named skill call, while other toolbox calls stay toolbox', () => {
  const t = new FxStreamTranslator()
  const text = (value: string) => [{ type: 'content', content: { type: 'text', text: value } }]

  // Explicit kind: 'skill' with bare name.
  assert.deepEqual(
    t.push({
      type: 'tool-call',
      toolCallId: 'c1',
      toolName: 'toolbox',
      input: { open: 'contract-probe', kind: 'skill' },
    }),
    {
      type: 'tool-call',
      toolCallId: 'c1',
      toolName: 'skill',
      input: { open: 'contract-probe', kind: 'skill', name: 'contract-probe' },
    },
  )
  assert.deepEqual(
    t.push({ type: 'tool-result', toolCallId: 'c1', toolName: 'toolbox', result: 'ok' }),
    { type: 'tool-result', toolCallId: 'c1', toolName: 'skill', result: 'ok' },
  )

  // Path target (disambiguating an installed skill) with stringified input.
  assert.deepEqual(
    t.push({
      type: 'tool-call',
      toolCallId: 'c2',
      toolName: 'toolbox',
      input: JSON.stringify({
        open: '/reeval/workspace/.fx/skills/contract-installed/SKILL.md',
        kind: 'skill',
      }),
    }),
    {
      type: 'tool-call',
      toolCallId: 'c2',
      toolName: 'skill',
      input: JSON.stringify({
        open: '/reeval/workspace/.fx/skills/contract-installed/SKILL.md',
        kind: 'skill',
        name: 'contract-installed',
      }),
    },
  )

  // Omitted kind with bare open, detected from the observed <skill_content name="..."> update.
  t.push({
    type: 'raw',
    rawValue: {
      sessionUpdate: 'tool_call',
      toolCallId: 'c3',
      name: 'toolbox',
      rawInput: { open: 'contract-probe' },
    },
  })
  t.push({
    type: 'raw',
    rawValue: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c3',
      status: 'completed',
      content: text(
        '<skill_content name="contract-probe" location="/w/.fx/skills/contract-probe">body</skill_content>',
      ),
    },
  })
  assert.deepEqual(
    t.push({
      type: 'tool-call',
      toolCallId: 'c3',
      toolName: 'toolbox',
      input: { open: 'contract-probe' },
    }),
    {
      type: 'tool-call',
      toolCallId: 'c3',
      toolName: 'skill',
      input: { open: 'contract-probe', name: 'contract-probe' },
    },
  )
  assert.deepEqual(
    t.push({ type: 'tool-result', toolCallId: 'c3', toolName: 'toolbox', result: 'ok' }),
    { type: 'tool-result', toolCallId: 'c3', toolName: 'skill', result: 'ok' },
  )

  // Omitted kind with non-empty resource or an unambiguous skill path becomes skill.
  assert.deepEqual(
    t.push({
      type: 'tool-call',
      toolCallId: 'c3b',
      toolName: 'toolbox',
      input: { open: 'contract-probe', resource: 'references/guide.md' },
    }),
    {
      type: 'tool-call',
      toolCallId: 'c3b',
      toolName: 'skill',
      input: { open: 'contract-probe', resource: 'references/guide.md', name: 'contract-probe' },
    },
  )
  assert.deepEqual(
    t.push({
      type: 'tool-call',
      toolCallId: 'c3c',
      toolName: 'toolbox',
      input: { open: '.fx/skills/contract-installed' },
    }),
    {
      type: 'tool-call',
      toolCallId: 'c3c',
      toolName: 'skill',
      input: { open: '.fx/skills/contract-installed', name: 'contract-installed' },
    },
  )
  assert.deepEqual(
    t.push({
      type: 'tool-call',
      toolCallId: 'c3d',
      toolName: 'toolbox',
      input: { open: '/custom/dir/my-skill//SKILL.md' },
    }),
    {
      type: 'tool-call',
      toolCallId: 'c3d',
      toolName: 'skill',
      input: { open: '/custom/dir/my-skill//SKILL.md', name: 'my-skill' },
    },
  )

  // Non-skill toolbox calls stay toolbox, including explicit non-skill kind with a string resource
  // and degenerate open targets.
  for (const [id, input] of [
    ['c4', { search: 'stamp' }],
    ['c5', { open: 'stamp', kind: 'mcp_server' }],
    ['c6', { open: 'stamp', kind: 'mcp_server', resource: 'notes.md' }],
    ['c7', { open: 'stamp', kind: 'tool', resource: 'README.md' }],
    ['c8', { open: 'stamp', resource: '' }],
    ['c9', { open: 'SKILL.md', kind: 'skill' }],
    ['c10', { open: '/SKILL.md', kind: 'skill' }],
    ['c11', { open: '.', kind: 'skill' }],
    ['c12', { open: '../SKILL.md', kind: 'skill' }],
  ] as const) {
    const part = { type: 'tool-call', toolCallId: id, toolName: 'toolbox', input }
    assert.deepEqual(t.push(part), part)
  }

  // <skill_content> in non-skill, failed, or non-anchored toolbox output never rewrites the call.
  const spoof = '<skill_content name="spoofed">body</skill_content>'
  for (const [id, rawInput, status, output] of [
    ['c13', { search: 'skill_content' }, 'completed', spoof],
    ['c14', { open: 'stamp', kind: 'mcp_server' }, 'completed', spoof],
    ['c15', { open: 'contract-probe' }, 'failed', spoof],
    ['c16', { open: 'contract-probe' }, 'completed', `Found match: ${spoof}`],
  ] as const) {
    t.push({
      type: 'raw',
      rawValue: { sessionUpdate: 'tool_call', toolCallId: id, name: 'toolbox', rawInput },
    })
    t.push({
      type: 'raw',
      rawValue: {
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        status,
        content: text(output),
      },
    })
    const call = { type: 'tool-call', toolCallId: id, toolName: 'toolbox', input: rawInput }
    assert.deepEqual(t.push(call), call)
    const result = { type: 'tool-result', toolCallId: id, toolName: 'toolbox', result: output }
    assert.deepEqual(t.push(result), result)
  }
})

/** Extracts the `fx-acp` launcher script from `FX_INSTALL_COMMAND`. */
const launchScript = () => {
  const start = FX_INSTALL_COMMAND.indexOf("<<'FX_LAUNCH'\n") + "<<'FX_LAUNCH'\n".length
  return FX_INSTALL_COMMAND.slice(start, FX_INSTALL_COMMAND.indexOf('FX_LAUNCH\nchmod', start))
}

/** Starts an upstream stub and an in-process relay in front of it, stopping both after `run`. */
async function withInProcessRelay(
  upstream: (req: IncomingMessage, text: string) => string,
  options: { effort?: string; usageLog?: string },
  run: (relay: Awaited<ReturnType<typeof startFxRelay>>, requests: string[]) => Promise<void>,
) {
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    const text = await body(req)
    requests.push(text)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const out = upstream(req, text)
    res.write(out.slice(0, 40))
    res.end(out.slice(40))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port: upstreamPort } = server.address() as AddressInfo
  const relay = await startFxRelay({
    upstream: `http://127.0.0.1:${upstreamPort}`,
    ...options,
  })
  try {
    await run(relay, requests)
  } finally {
    await relay.close()
    await new Promise<void>((done) => server.close(() => done()))
  }
}

test('in-process relay normalizes Gemini streams, injects effort across split UTF-8, and records usage', async () => {
  const toolCall = {
    id: 'call_inproc_1',
    type: 'function',
    function: { name: 'read_file', arguments: '{}' },
  }
  const stream = sse(
    {
      model: 'google/gemini-3.8-flash',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              { ...toolCall, extra_content: { google: { thought_signature: 'sig-a' } } },
            ],
          },
        },
      ],
    },
    {
      model: 'google/gemini-3.8-flash',
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 200,
        completion_tokens: 15,
        total_tokens: 265,
        prompt_tokens_details: { cached_tokens: 120 },
      },
    },
  )
  const log = join(mkdtempSync(join(tmpdir(), 'fx-inproc-usage-')), 'usage.ndjson')
  await withInProcessRelay(
    () => stream,
    { effort: 'medium', usageLog: log },
    async (relay, requests) => {
      assert.ok(relay.port > 0 && relay.port !== FX_RELAY_PORT)
      assert.equal(relay.url, `http://127.0.0.1:${relay.port}`)

      const content = 'héllo — 日本語 🎉'
      const sent = Buffer.from(
        JSON.stringify({ model: 'google/gemini-3.8-flash', messages: [{ role: 'user', content }] }),
      )
      const cut = sent.indexOf(Buffer.from('日')) + 1
      const halves = [sent.subarray(0, cut), sent.subarray(cut)]
      const text = await fetch(
        `${relay.url}/v1/projects/p/locations/global/endpoints/openapi/chat/completions`,
        {
          method: 'POST',
          body: new ReadableStream({
            async pull(controller) {
              const half = halves.shift()
              if (!half) return controller.close()
              controller.enqueue(half)
              await sleep(10)
            },
          }),
          duplex: 'half',
        } as RequestInit,
      ).then((r) => r.text())

      const firstReq = JSON.parse(requests[0] ?? '')
      assert.equal(firstReq.messages[0].content, content)
      assert.equal(firstReq.reasoning_effort, 'medium')

      const [first, last] = events(text)
      assert.equal(first.choices[0].delta.tool_calls[0].index, 0)
      assert.equal(last.choices[0].finish_reason, 'tool_calls')
      assert.deepEqual(last.usage, {
        prompt_tokens: 200,
        completion_tokens: 65,
        total_tokens: 265,
        prompt_tokens_details: { cached_tokens: 120 },
        completion_tokens_details: { reasoning_tokens: 50 },
      })

      // Usage ledger reads the per-trial file and splits cached + reasoning tokens.
      const ledger = await FxUsageLedger.open(
        { readTextFile: async ({ path }) => readFileSync(path, 'utf8') },
        log,
      )
      assert.ok(ledger)
      // Trigger a second call so the ledger sees a new turn's usage line.
      const unseen = { ...toolCall, id: 'call_unseen' }
      await fetch(`${relay.url}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({
          model: 'google/gemini-3.8-flash',
          messages: [{ role: 'assistant', tool_calls: [toolCall, unseen] }],
        }),
      }).then((r) => r.text())

      const secondReq = JSON.parse(requests[1] ?? '')
      assert.deepEqual(
        secondReq.messages[0].tool_calls.map(
          (c: { extra_content: { google: { thought_signature: string } } }) =>
            c.extra_content.google.thought_signature,
        ),
        ['sig-a', 'skip_thought_signature_validator'],
      )
      const settled = await ledger.settle({
        type: 'finish',
        totalUsage: { inputTokens: { total: 200 }, outputTokens: { total: 65 } },
      })
      assert.deepEqual(settled.totalUsage, {
        inputTokens: { total: 200, noCache: 80, cacheRead: 120, cacheWrite: undefined },
        outputTokens: { total: 65, reasoning: 50 },
      })
    },
  )
})

test('concurrent in-process relays bind distinct ephemeral ports with isolated effort, signatures, and usage logs', async () => {
  const mkUpstream = (tag: string, usage: { prompt_tokens: number; completion_tokens: number }) => {
    const requests: string[] = []
    const server = createServer(async (req, res) => {
      requests.push(await body(req))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        sse(
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      id: 'shared_id',
                      type: 'function',
                      function: { name: 'f', arguments: '{}' },
                      extra_content: { google: { thought_signature: `sig-${tag}` } },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
        ),
      )
    })
    return { server, requests }
  }
  const u1 = mkUpstream('one', { prompt_tokens: 11, completion_tokens: 2 })
  const u2 = mkUpstream('two', { prompt_tokens: 22, completion_tokens: 4 })
  await Promise.all([
    new Promise<void>((done) => u1.server.listen(0, '127.0.0.1', done)),
    new Promise<void>((done) => u2.server.listen(0, '127.0.0.1', done)),
  ])
  const dir = mkdtempSync(join(tmpdir(), 'fx-inproc-concurrent-'))
  const log1 = join(dir, 'trial-1.ndjson')
  const log2 = join(dir, 'trial-2.ndjson')
  const [r1, r2] = await Promise.all([
    startFxRelay({
      upstream: `http://127.0.0.1:${(u1.server.address() as AddressInfo).port}`,
      effort: 'low',
      usageLog: log1,
    }),
    startFxRelay({
      upstream: `http://127.0.0.1:${(u2.server.address() as AddressInfo).port}`,
      effort: 'high',
      usageLog: log2,
    }),
  ])
  try {
    assert.notEqual(r1.port, r2.port)
    assert.notEqual(r1.port, FX_RELAY_PORT)
    assert.notEqual(r2.port, FX_RELAY_PORT)

    const post = (url: string, messages: unknown[]) =>
      fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: 'm', messages }),
      }).then((r) => r.text())

    await Promise.all([post(r1.url, []), post(r2.url, [])])
    await Promise.all([
      post(r1.url, [{ role: 'assistant', tool_calls: [{ id: 'shared_id' }] }]),
      post(r2.url, [{ role: 'assistant', tool_calls: [{ id: 'shared_id' }] }]),
    ])

    assert.equal(JSON.parse(u1.requests[0] ?? '').reasoning_effort, 'low')
    assert.equal(JSON.parse(u2.requests[0] ?? '').reasoning_effort, 'high')
    assert.equal(
      JSON.parse(u1.requests[1] ?? '').messages[0].tool_calls[0].extra_content.google
        .thought_signature,
      'sig-one',
    )
    assert.equal(
      JSON.parse(u2.requests[1] ?? '').messages[0].tool_calls[0].extra_content.google
        .thought_signature,
      'sig-two',
    )
    assert.deepEqual(
      readFileSync(log1, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
      [
        { prompt_tokens: 11, completion_tokens: 2 },
        { prompt_tokens: 11, completion_tokens: 2 },
      ],
    )
    assert.deepEqual(
      readFileSync(log2, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
      [
        { prompt_tokens: 22, completion_tokens: 4 },
        { prompt_tokens: 22, completion_tokens: 4 },
      ],
    )
  } finally {
    await Promise.all([r1.close(), r2.close()])
    await Promise.all([
      new Promise<void>((done) => u1.server.close(() => done())),
      new Promise<void>((done) => u2.server.close(() => done())),
    ])
  }
})

test('in-process relay closes cleanly on close() even after keep-alive traffic and is idempotent', async () => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const relay = await startFxRelay({
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
  })
  try {
    assert.equal(await fetch(`${relay.url}/v1/models`).then((r) => r.text()), 'ok')
    assert.equal(relay.server.listening, true)
    await relay.close()
    assert.equal(relay.server.listening, false)
    await relay.close()
    await assert.rejects(fetch(`${relay.url}/v1/models`))
  } finally {
    await relay.close()
    await new Promise<void>((done) => upstream.close(() => done()))
  }
})

test('fx-acp skips spawning fx-relay.mjs when FX_RELAY_SKIP=1 and spawns it otherwise', () => {
  const bin = mkdtempSync(join(tmpdir(), 'fx-acp-test-'))
  const marker = join(bin, 'relay-spawned')
  writeFileSync(join(bin, 'fx-acp'), launchScript())
  chmodSync(join(bin, 'fx-acp'), 0o755)
  writeFileSync(
    join(bin, 'fx'),
    `#!/bin/bash\nprintf 'args=%s base=%s chat=%s skip=%s\\n' "$*" "$FX_GATEWAY_BASE_URL" "$FX_GATEWAY_CHAT_URL" "$FX_RELAY_SKIP"\n`,
  )
  chmodSync(join(bin, 'fx'), 0o755)
  writeFileSync(
    join(bin, 'fx-relay.mjs'),
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '))\nwriteFileSync(process.argv[4], '1')\n`,
  )

  // With FX_RELAY_SKIP=1: execs fx acp directly, never spawns fx-relay.mjs.
  const skipped = spawnSync(join(bin, 'fx-acp'), [], {
    env: {
      PATH: process.env.PATH,
      FX_RELAY_SKIP: '1',
      FX_GATEWAY_BASE_URL: 'http://127.0.0.1:43210',
      FX_GATEWAY_CHAT_URL: 'http://127.0.0.1:43210/v4/ai/language-model',
      FX_RELAY_UPSTREAM: 'https://api.openai.com',
    },
    encoding: 'utf8',
  })
  assert.equal(skipped.status, 0, skipped.stderr)
  assert.equal(
    skipped.stdout,
    'args=acp base=http://127.0.0.1:43210 chat=http://127.0.0.1:43210/v4/ai/language-model skip=1\n',
  )
  assert.equal(existsSync(marker), false, 'fx-relay.mjs must not be spawned when FX_RELAY_SKIP=1')

  // With FX_RELAY_SKIP='' (explicitly cleared): spawns fx-relay.mjs, waits for ready, then execs fx acp.
  const spawned = spawnSync(join(bin, 'fx-acp'), [], {
    env: {
      PATH: process.env.PATH,
      FX_RELAY_SKIP: '',
      FX_GATEWAY_BASE_URL: `http://127.0.0.1:${FX_RELAY_PORT}`,
      FX_GATEWAY_CHAT_URL: `http://127.0.0.1:${FX_RELAY_PORT}/v4/ai/language-model`,
      FX_RELAY_UPSTREAM: 'https://api.openai.com',
    },
    encoding: 'utf8',
  })
  assert.equal(spawned.status, 0, spawned.stderr)
  assert.equal(
    spawned.stdout,
    `args=acp base=http://127.0.0.1:${FX_RELAY_PORT} chat=http://127.0.0.1:${FX_RELAY_PORT}/v4/ai/language-model skip=\n`,
  )
  assert.equal(existsSync(marker), true, 'fx-relay.mjs must be spawned when FX_RELAY_SKIP is empty')
  assert.match(
    readFileSync(marker, 'utf8'),
    new RegExp(`^${FX_RELAY_PORT} https://api\\.openai\\.com `),
  )
})

test('fxEnv and fxSettings apply custom relayUrl, usageFile, and skipRelay overrides', () => {
  const env = fxEnv('gpt-4.1-mini', {
    relayUrl: 'http://127.0.0.1:51234',
    usageFile: '/tmp/custom-usage.ndjson',
    skipRelay: true,
  })
  assert.equal(env.FX_GATEWAY_BASE_URL, 'http://127.0.0.1:51234')
  assert.equal(env.FX_GATEWAY_CHAT_URL, 'http://127.0.0.1:51234/v4/ai/language-model')
  assert.equal(env.FX_RELAY_USAGE, '/tmp/custom-usage.ndjson')
  assert.equal(env.FX_RELAY_SKIP, '1')

  const [openaiFile] = fxSettings('gpt-4.1-mini', { relayUrl: 'http://127.0.0.1:51234' })
  assert.equal(
    JSON.parse(openaiFile?.content ?? '').providers.openai.base_url,
    'http://127.0.0.1:51234/v1',
  )
  const [openrouterFile] = fxSettings('openai/gpt-5-mini', {
    provider: 'openrouter',
    relayUrl: 'http://127.0.0.1:51234',
  })
  assert.equal(
    JSON.parse(openrouterFile?.content ?? '').providers.openrouter.base_url,
    'http://127.0.0.1:51234/api/v1',
  )
  const [vertexFile] = fxSettings('google/gemini-3.8-flash', {
    vertex: { project: 'p', location: 'global' },
    relayUrl: 'http://127.0.0.1:51234',
  })
  assert.equal(
    JSON.parse(vertexFile?.content ?? '').providers.vertex.base_url,
    'http://127.0.0.1:51234/v1/projects/p/locations/global/endpoints/openapi',
  )
})

test('fxSession invokes onClose after doDestroy and doStop even when the session rejects', async () => {
  let closed = 0
  const onClose = async () => {
    closed++
  }
  const ok = fxSession(
    {
      doStop: async () => ({ type: 'resume-session' }),
      doDestroy: async () => {},
    } as never,
    [],
    undefined,
    onClose,
  )
  await ok.doStop()
  assert.equal(closed, 1)
  await ok.doDestroy()
  assert.equal(closed, 2)

  const failing = fxSession(
    {
      doStop: async () => {
        throw new Error('stop failed')
      },
      doDestroy: async () => {
        throw new Error('destroy failed')
      },
    } as never,
    [],
    undefined,
    onClose,
  )
  await assert.rejects(failing.doStop(), /stop failed/)
  assert.equal(closed, 3)
  await assert.rejects(failing.doDestroy(), /destroy failed/)
  assert.equal(closed, 4)
})

test('createFx starts an in-process relay on host() sandboxes, passes FX_RELAY_SKIP=1, and cleans up on start failure', async () => {
  let writtenSettings: string | undefined
  let spawnedEnv: Record<string, string> | undefined
  let relayReachableDuringStart = false

  const home = mkdtempSync(join(tmpdir(), 'fx-host-start-'))
  const workDir = join(home, 'work')
  const makeSandbox = (id: string) => ({
    id,
    defaultWorkingDirectory: home,
    ports: [31999],
    run: async ({ command }: { command: string }) => {
      if (command.includes('printf') && command.includes('$HOME')) {
        return { exitCode: 0, stdout: home, stderr: '' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
    readTextFile: async () => null,
    writeTextFile: async ({ path, content }: { path: string; content: string }) => {
      if (path.endsWith('.fx/settings.json')) writtenSettings = content
    },
    spawn: async ({ env }: { command: string; env?: Record<string, string> }) => {
      spawnedEnv = env
      if (env?.FX_GATEWAY_BASE_URL) {
        // Probe the in-process relay while doStart is active; upstream may fail with 502, proving the relay is listening.
        const r = await fetch(`${env.FX_GATEWAY_BASE_URL}/v1/models`).catch(() => undefined)
        relayReachableDuringStart = r !== undefined
      }
      throw new Error('stop-after-inspect')
    },
    getPortEndpoint: async ({ port }: { port: number }) => ({ url: `http://127.0.0.1:${port}` }),
    restricted() {
      return this
    },
  })

  // Auto-detected via host- sandbox id.
  const hostHarness = createFx({ auth: { OPENAI_API_KEY: 'k' }, model: 'gpt-4.1-mini' })
  await assert.rejects(
    hostHarness.doStart({
      sessionId: 's-host',
      sandboxSession: makeSandbox('host-trial-1'),
      sessionWorkDir: workDir,
      permissionMode: 'allow-all',
    } as never),
    /stop-after-inspect/,
  )
  assert.equal(relayReachableDuringStart, true, 'in-process relay must listen during doStart')
  assert.equal(spawnedEnv?.FX_RELAY_SKIP, '1')
  const ephemeralBase = spawnedEnv?.FX_GATEWAY_BASE_URL ?? ''
  assert.match(ephemeralBase, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.notEqual(ephemeralBase, `http://127.0.0.1:${FX_RELAY_PORT}`)
  assert.equal(spawnedEnv?.FX_GATEWAY_CHAT_URL, `${ephemeralBase}/v4/ai/language-model`)
  assert.notEqual(spawnedEnv?.FX_RELAY_USAGE, FX_RELAY_USAGE_FILE)
  assert.ok(spawnedEnv?.FX_RELAY_USAGE?.includes('reeval-fx-usage-'))
  assert.equal(JSON.parse(writtenSettings ?? '{}').providers.openai.base_url, `${ephemeralBase}/v1`)
  // Cleanup ran on doStart failure: the relay closed and the temp usage file is absent.
  await assert.rejects(fetch(`${ephemeralBase}/v1/models`))
  assert.equal(existsSync(spawnedEnv?.FX_RELAY_USAGE ?? ''), false)

  // Non-host sandbox keeps the container relay path on port 24823 with FX_RELAY_SKIP cleared.
  writtenSettings = undefined
  spawnedEnv = undefined
  const containerHarness = createFx({ auth: { OPENAI_API_KEY: 'k' }, model: 'gpt-4.1-mini' })
  await assert.rejects(
    containerHarness.doStart({
      sessionId: 's-container',
      sandboxSession: makeSandbox('container-abc'),
      sessionWorkDir: workDir,
      permissionMode: 'allow-all',
    } as never),
    /stop-after-inspect/,
  )
  assert.equal(spawnedEnv?.FX_RELAY_SKIP, '')
  assert.equal(spawnedEnv?.FX_GATEWAY_BASE_URL, `http://127.0.0.1:${FX_RELAY_PORT}`)
  assert.equal(spawnedEnv?.FX_RELAY_USAGE, FX_RELAY_USAGE_FILE)
  assert.equal(
    JSON.parse(writtenSettings ?? '{}').providers.openai.base_url,
    `http://127.0.0.1:${FX_RELAY_PORT}/v1`,
  )

  // Brokered sandbox (addRequestTransformations) never auto-enables in-process relay even if id starts with host-.
  writtenSettings = undefined
  spawnedEnv = undefined
  const brokeredHarness = createFx({ auth: { OPENAI_API_KEY: 'k' }, model: 'gpt-4.1-mini' })
  await assert.rejects(
    brokeredHarness.doStart({
      sessionId: 's-brokered-host-id',
      sandboxSession: {
        ...makeSandbox('host-brokered-1'),
        addRequestTransformations: async () => {},
      },
      sessionWorkDir: workDir,
      permissionMode: 'allow-all',
    } as never),
    /stop-after-inspect/,
  )
  assert.equal(spawnedEnv?.FX_RELAY_SKIP, '')
  assert.equal(spawnedEnv?.FX_GATEWAY_BASE_URL, `http://127.0.0.1:${FX_RELAY_PORT}`)

  // Explicit inProcessRelay: true overrides non-host sandbox id (e.g. local() runner).
  writtenSettings = undefined
  spawnedEnv = undefined
  const explicitInProcess = createFx({
    auth: { OPENAI_API_KEY: 'k' },
    model: 'gpt-4.1-mini',
    inProcessRelay: true,
  })
  await assert.rejects(
    explicitInProcess.doStart({
      sessionId: 's-local',
      sandboxSession: makeSandbox('custom-local-id'),
      sessionWorkDir: workDir,
      permissionMode: 'allow-all',
    } as never),
    /stop-after-inspect/,
  )
  assert.equal(spawnedEnv?.FX_RELAY_SKIP, '1')
  assert.notEqual(spawnedEnv?.FX_GATEWAY_BASE_URL, `http://127.0.0.1:${FX_RELAY_PORT}`)

  // Explicit inProcessRelay: false keeps container relay and explicitly clears FX_RELAY_SKIP even on host- id.
  writtenSettings = undefined
  spawnedEnv = undefined
  const explicitSandbox = createFx({
    auth: { OPENAI_API_KEY: 'k' },
    model: 'gpt-4.1-mini',
    inProcessRelay: false,
  })
  await assert.rejects(
    explicitSandbox.doStart({
      sessionId: 's-host-off',
      sandboxSession: makeSandbox('host-trial-2'),
      sessionWorkDir: workDir,
      permissionMode: 'allow-all',
    } as never),
    /stop-after-inspect/,
  )
  assert.equal(spawnedEnv?.FX_RELAY_SKIP, '')
  assert.equal(spawnedEnv?.FX_GATEWAY_BASE_URL, `http://127.0.0.1:${FX_RELAY_PORT}`)
})

test('in-process relay survives mid-stream upstream TCP resets on SSE and non-SSE responses without crashing the host', async () => {
  const uncaught: unknown[] = []
  const onUncaught = (error: unknown) => uncaught.push(error)
  const onRejection = (error: unknown) => uncaught.push(error)
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onRejection)

  const upstream = createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
      setTimeout(() => res.socket?.destroy(), 20)
      return
    }
    if (req.url === '/v1/reset-json') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' })
      res.write('{"partial":')
      setTimeout(() => res.socket?.destroy(), 20)
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('still-alive')
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const relay = await startFxRelay({
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    effort: 'low',
  })
  try {
    await assert.rejects(
      fetch(`${relay.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [] }),
      }).then((r) => r.text()),
    )
    await assert.rejects(fetch(`${relay.url}/v1/reset-json`).then((r) => r.text()))
    assert.equal(await fetch(`${relay.url}/v1/health`).then((r) => r.text()), 'still-alive')
    await new Promise((done) => setTimeout(done, 50))
    assert.deepEqual(uncaught, [], 'mid-stream upstream resets must not leak uncaught errors')
  } finally {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onRejection)
    await relay.close()
    upstream.closeAllConnections()
    await new Promise<void>((done) => upstream.close(() => done()))
  }
})

test('in-process relay aborts upstream fetches promptly on client abort and on relay.close()', async () => {
  const uncaught: unknown[] = []
  const onUncaught = (error: unknown) => uncaught.push(error)
  const onRejection = (error: unknown) => uncaught.push(error)
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onRejection)

  const makeSlot = () => {
    let markStarted: (() => void) | undefined
    let markClosed: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve
    })
    return {
      started,
      closed,
      markStarted: () => markStarted?.(),
      markClosed: () => markClosed?.(),
    }
  }
  const hangHeaders = makeSlot()
  const hangStream = makeSlot()
  const hangClose = makeSlot()

  const upstream = createServer((req, res) => {
    if (req.url === '/hang-headers') {
      hangHeaders.markStarted()
      res.on('close', () => hangHeaders.markClosed())
      return
    }
    if (req.url === '/v1/chat/completions?case=client-abort') {
      hangStream.markStarted()
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
      res.on('close', () => hangStream.markClosed())
      return
    }
    if (req.url === '/v1/chat/completions?case=relay-close') {
      hangClose.markStarted()
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"wait"}}]}\n\n')
      res.on('close', () => hangClose.markClosed())
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const relay = await startFxRelay({
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
  })
  const within = (promise: Promise<void>, label: string, ms = 2000) =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms),
      ),
    ])

  try {
    // 1. Client aborts while upstream has not sent headers yet.
    const ac1 = new AbortController()
    const p1 = fetch(`${relay.url}/hang-headers`, { signal: ac1.signal }).catch(() => {})
    await within(hangHeaders.started, 'hang-headers start')
    ac1.abort()
    await Promise.all([p1, within(hangHeaders.closed, 'hang-headers upstream close')])

    // 2. Client aborts mid-SSE stream.
    const ac2 = new AbortController()
    const r2 = await fetch(`${relay.url}/v1/chat/completions?case=client-abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
      signal: ac2.signal,
    })
    await within(hangStream.started, 'client-abort start')
    assert.ok(r2.body)
    const reader2 = r2.body.getReader()
    await reader2.read()
    ac2.abort()
    await reader2.cancel().catch(() => {})
    await within(hangStream.closed, 'client-abort upstream close')

    // 3. relay.close() aborts active in-flight upstream stream immediately.
    const r3 = await fetch(`${relay.url}/v1/chat/completions?case=relay-close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    await within(hangClose.started, 'relay-close start')
    assert.ok(r3.body)
    const reader3 = r3.body.getReader()
    await reader3.read()
    await within(relay.close(), 'relay.close()')
    await within(hangClose.closed, 'relay-close upstream close')
    await reader3.cancel().catch(() => {})
    await new Promise((done) => setTimeout(done, 50))
    assert.deepEqual(uncaught, [], 'aborts and close() must not leak uncaught errors')
  } finally {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onRejection)
    await relay.close()
    upstream.closeAllConnections()
    await new Promise<void>((done) => upstream.close(() => done()))
  }
})

test('in-process relay records Chat Completions SSE model calls with TTFB, usage, model, and tools', async () => {
  const calls: FxRelayModelCall[] = []
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {
      // Drain request body.
    }
    if (req.url === '/v1/models' || req.url === '/coding-agent/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'gpt-5.5' }] }))
      return
    }
    if (req.url === '/v1/chat/completions?case=openai') {
      await sleep(30)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          model: 'gpt-5.5-2026-01',
          choices: [{ delta: { content: 'hi' } }],
        })}\n\n`,
      )
      await sleep(25)
      res.write(
        `data: ${JSON.stringify({
          model: 'gpt-5.5-2026-01',
          choices: [],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 45,
            prompt_tokens_details: { cached_tokens: 20 },
            completion_tokens_details: { reasoning_tokens: 10 },
          },
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
      return
    }
    if (req.url === '/v1/chat/completions?case=gemini') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          model: 'google/gemini-3.8-flash',
          choices: [],
          usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 200 },
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const relay = await startFxRelay({
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    onModelCall: (call) => calls.push(call),
  })
  try {
    assert.equal((await fetch(`${relay.url}/v1/models`)).status, 200)
    assert.equal((await fetch(`${relay.url}/coding-agent/v1/models`)).status, 200)
    assert.equal(calls.length, 0)

    const r1 = await fetch(`${relay.url}/v1/chat/completions?case=openai`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5.5',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          { type: 'function', function: { name: 'read_file' } },
          { type: 'function', function: { name: 'write_file' } },
        ],
      }),
    })
    assert.equal(r1.status, 200)
    await r1.text()

    const r2 = await fetch(`${relay.url}/v1/chat/completions?case=gemini`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'google/gemini-3.8-flash',
        messages: [{ role: 'user', content: 'think' }],
      }),
    })
    assert.equal(r2.status, 200)
    await r2.text()

    assert.equal(calls.length, 2)
    const [c1, c2] = calls as [FxRelayModelCall, FxRelayModelCall]
    assert.equal(c1.request, 'POST 127.0.0.1/v1/chat/completions')
    assert.equal(c1.status, 200)
    assert.equal(c1.model, 'gpt-5.5-2026-01')
    assert.equal(c1.tools, 2)
    assert.ok(c1.firstByteMs !== null && c1.firstByteMs >= 20, `firstByteMs=${c1.firstByteMs}`)
    assert.ok(
      c1.durationMs >= (c1.firstByteMs ?? 0) && c1.durationMs >= 45,
      `durationMs=${c1.durationMs}`,
    )
    assert.deepEqual(c1.usage, {
      input: 100,
      output: 45,
      cacheRead: 20,
      cacheWrite: 0,
      reasoning: 10,
    })

    assert.equal(c2.model, 'google/gemini-3.8-flash')
    assert.equal(c2.tools, 0)
    assert.deepEqual(c2.usage, {
      input: 100,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 70,
    })
  } finally {
    await relay.close()
    upstream.closeAllConnections()
    await new Promise<void>((done) => upstream.close(() => done()))
  }
})

test('in-process relay records Vercel AI Gateway language-model SSE calls with modelId and AI SDK usage', async () => {
  const calls: FxRelayModelCall[] = []
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {
      // Drain request body.
    }
    if (req.url === '/v4/ai/language-model') {
      await sleep(20)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const parts = [
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'gen_1', modelId: 'anthropic/claude-sonnet-5' },
        { type: 'text-delta', id: '0', delta: 'hello' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: {
            inputTokens: { total: 500, noCache: 100, cacheRead: 350, cacheWrite: 50 },
            outputTokens: { total: 80, text: 60, reasoning: 20 },
          },
        },
      ]
      for (const p of parts) res.write(`data: ${JSON.stringify(p)}\n\n`)
      res.end()
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const relay = await startFxRelay({
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    effort: 'medium',
    onModelCall: (call) => calls.push(call),
  })
  try {
    const res = await fetch(`${relay.url}/v4/ai/language-model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tools: [{ name: 'bash' }, { name: 'read' }, { name: 'edit' }],
        prompt: [],
      }),
    })
    assert.equal(res.status, 200)
    await res.text()

    assert.equal(calls.length, 1)
    const [call] = calls as [FxRelayModelCall]
    assert.equal(call.request, 'POST 127.0.0.1/v4/ai/language-model')
    assert.equal(call.status, 200)
    assert.equal(call.model, 'anthropic/claude-sonnet-5')
    assert.equal(call.tools, 3)
    assert.ok(call.firstByteMs !== null && call.firstByteMs >= 15)
    assert.ok(call.durationMs >= call.firstByteMs)
    assert.deepEqual(call.usage, {
      input: 100,
      output: 80,
      cacheRead: 350,
      cacheWrite: 50,
      reasoning: 20,
    })
  } finally {
    await relay.close()
    upstream.closeAllConnections()
    await new Promise<void>((done) => upstream.close(() => done()))
  }
})

test('in-process relay records non-SSE JSON, non-2xx errors, fetch errors, and drains in-flight calls on close()', async () => {
  const calls: FxRelayModelCall[] = []
  let markHung: (() => void) | undefined
  const hung = new Promise<void>((resolve) => {
    markHung = resolve
  })
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {
      // Drain request body.
    }
    if (req.url === '/v1/chat/completions?case=json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model: 'gpt-5.5',
          usage: { prompt_tokens: 40, completion_tokens: 12 },
        }),
      )
      return
    }
    if (req.url === '/v1/chat/completions?case=429') {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model: 'must-not-record-on-error',
          usage: { prompt_tokens: 99, completion_tokens: 1 },
          error: { message: 'rate limited' },
        }),
      )
      return
    }
    if (req.url === '/v1/chat/completions?case=hang') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"model":"gpt-5.5","choices":[{"delta":{"content":"partial"}}]}\n\n')
      markHung?.()
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  const relay = await startFxRelay({
    upstream: base,
    effort: 'high',
    fetch: (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('case=neterr')) {
        return Promise.reject(new TypeError('connection refused'))
      }
      return globalThis.fetch(input, init)
    },
    onModelCall: (call) => calls.push(call),
  })
  try {
    const rJson = await fetch(`${relay.url}/v1/chat/completions?case=json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [], tools: [{ type: 'function' }] }),
    })
    assert.equal(rJson.status, 200)
    await rJson.text()

    const r429 = await fetch(`${relay.url}/v1/chat/completions?case=429`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(r429.status, 429)
    await r429.text()

    const rErr = await fetch(`${relay.url}/v1/chat/completions?case=neterr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(rErr.status, 502)
    await rErr.text()

    const rHang = await fetch(`${relay.url}/v1/chat/completions?case=hang`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(rHang.status, 200)
    await hung
    const reader = rHang.body?.getReader()
    await reader?.read()
    await relay.close()
    await reader?.cancel().catch(() => {})

    assert.equal(calls.length, 4)
    const [cJson, c429, cErr, cHang] = calls as [
      FxRelayModelCall,
      FxRelayModelCall,
      FxRelayModelCall,
      FxRelayModelCall,
    ]
    assert.equal(cJson.status, 200)
    assert.equal(cJson.model, 'gpt-5.5')
    assert.equal(cJson.tools, 1)
    assert.deepEqual(cJson.usage, {
      input: 40,
      output: 12,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: null,
    })
    assert.equal(c429.status, 429)
    assert.equal(c429.model, null)
    assert.equal(c429.usage, null)
    assert.equal(cErr.status, null)
    assert.equal(cErr.firstByteMs, null)
    assert.equal(cErr.model, null)
    assert.equal(cErr.usage, null)
    assert.equal(cHang.status, 200)
    assert.equal(cHang.model, 'gpt-5.5')
    assert.ok(cHang.firstByteMs !== null)
  } finally {
    await relay.close()
    upstream.closeAllConnections()
    await new Promise<void>((done) => upstream.close(() => done()))
  }
})

test('createFx only forwards onModelCall when the sandbox does not broker requests (no double-counting)', async () => {
  const upstream = createServer((req, res) => {
    if (req.url === '/v4/ai/language-model') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        `data: ${JSON.stringify({ type: 'response-metadata', modelId: 'openai/gpt-5.5' })}\n\n`,
      )
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const gatewayUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

  const runWith = async (withBrokering: boolean) => {
    const observed: FxRelayModelCall[] = []
    let statusDuringSpawn = 0
    const home = mkdtempSync(join(tmpdir(), 'fx-nodouble-'))
    const harness = createFx({
      auth: { AI_GATEWAY_API_KEY: 'test-key' },
      model: 'openai/gpt-5.5',
      gatewayUrl,
      requireCredentialBrokering: false,
      inProcessRelay: true,
      onModelCall: (call) => observed.push(call),
    })
    const sandboxSession: Record<string, unknown> = {
      id: withBrokering ? 'docker-trial-1' : 'host-trial-1',
      defaultWorkingDirectory: home,
      ports: [41234],
      writeTextFile: async () => {},
      readTextFile: async () => null,
      run: async ({ command }: { command: string }) => {
        if (command.includes('printf') && command.includes('$HOME')) {
          return { exitCode: 0, stdout: home, stderr: '' }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      spawn: async (opts: { env?: Record<string, string> }) => {
        const chatUrl = opts.env?.FX_GATEWAY_CHAT_URL
        assert.ok(chatUrl, 'expected FX_GATEWAY_CHAT_URL')
        const res = await fetch(chatUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: [] }),
        })
        statusDuringSpawn = res.status
        await res.text()
        throw new Error('stop-after-spawn')
      },
      getPortEndpoint: async ({ port }: { port: number }) => ({ url: `http://127.0.0.1:${port}` }),
      restricted() {
        return this
      },
      ...(withBrokering ? { addRequestTransformations: async () => {} } : {}),
    }
    await assert.rejects(
      harness.doStart({
        sessionId: 's-nodouble',
        sandboxSession: sandboxSession as never,
        sessionWorkDir: join(home, 'work'),
        permissionMode: 'allow-all',
      } as never),
      /stop-after-spawn/,
    )
    assert.equal(statusDuringSpawn, 200)
    return observed
  }

  try {
    const brokeredCalls = await runWith(true)
    assert.equal(
      brokeredCalls.length,
      0,
      'brokered sandbox must not fire onModelCall alongside its egress gateway',
    )

    const hostCalls = await runWith(false)
    assert.equal(hostCalls.length, 1)
    assert.equal(hostCalls[0]?.model, 'openai/gpt-5.5')
    assert.equal(hostCalls[0]?.status, 200)
  } finally {
    upstream.closeAllConnections()
    await new Promise<void>((done) => upstream.close(() => done()))
  }
})

test('in-process relay discards oversized SSE lines and still parses subsequent events cleanly', async () => {
  const calls: FxRelayModelCall[] = []
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {
      // Drain request body.
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Emit a >4 MiB line without a newline, then terminate it and emit a valid usage/model line.
      const pad = 'x'.repeat(1024 * 1024)
      res.write('data: {"pad":"')
      for (let i = 0; i < 5; i++) res.write(pad)
      res.write('"}\n')
      res.write(
        `data: ${JSON.stringify({
          model: 'gpt-5.5',
          choices: [],
          usage: { prompt_tokens: 15, completion_tokens: 5 },
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const relay = await startFxRelay({
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    onModelCall: (call) => calls.push(call),
  })
  try {
    const res = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(res.status, 200)
    await res.text()
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.model, 'gpt-5.5')
    assert.deepEqual(calls[0]?.usage, {
      input: 15,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: null,
    })
  } finally {
    await relay.close()
    upstream.closeAllConnections()
    await new Promise<void>((done) => upstream.close(() => done()))
  }
})

test('in-process relay close() does not hang if response body is never consumed and awaits onModelCall', async () => {
  const events: string[] = []
  const relay = await startFxRelay({
    upstream: 'http://127.0.0.1:1',
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start() {
            // Intentionally stays open unless canceled.
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    onModelCall: () => {
      events.push('onModelCall')
    },
  })
  // Simulate res.writeHead throwing on the 200 response before r.body is ever read or canceled.
  relay.server.prependListener('request', (_req, res) => {
    const orig = res.writeHead.bind(res)
    res.writeHead = ((statusCode: number, ...args: unknown[]) => {
      if (statusCode === 200) throw new Error('simulated writeHead failure')
      return (orig as (...a: unknown[]) => typeof res)(statusCode, ...args)
    }) as typeof res.writeHead
  })
  try {
    const res = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(res.status, 502)
    await res.text()
    // r.body was never consumed, so onModelCall has not fired yet until relay.close() cancels it.
    assert.deepEqual(events, [])
    await Promise.race([
      relay.close().then(() => events.push('closed')),
      sleep(1000).then(() => {
        throw new Error('relay.close() hung on unconsumed response body')
      }),
    ])
    assert.deepEqual(events, ['onModelCall', 'closed'])
  } finally {
    await relay.close()
  }
})

test('doStart writes .fx/settings.json using BSD-portable chmod without -- after the mode', async () => {
  const writes: string[] = []
  const commands: string[] = []
  const stop = new Error('stop-after-prepare')
  const sandboxSession = {
    id: 'container-1',
    defaultWorkingDirectory: '/home/u',
    ports: [31999],
    run: async ({ command }: { command: string }) => {
      commands.push(command)
      if (command.includes('printf') && command.includes('$HOME')) {
        return { exitCode: 0, stdout: '/home/u', stderr: '' }
      }
      if (/chmod\s+\S+\s+--\s/.test(command)) {
        return { exitCode: 1, stdout: '', stderr: 'chmod: --: No such file or directory' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
    readTextFile: async () => null,
    writeTextFile: async ({ path }: { path: string }) => {
      writes.push(path)
    },
    addRequestTransformations: async () => {},
    spawn: async () => {
      throw stop
    },
    getPortEndpoint: async ({ port }: { port: number }) => ({ url: `http://127.0.0.1:${port}` }),
    restricted() {
      return this
    },
  }
  const harness = createFx({ auth: { AI_GATEWAY_API_KEY: 'k' }, model: 'openai/gpt-5.5' })
  await assert.rejects(
    harness.doStart({
      sessionId: 's',
      sandboxSession,
      sessionWorkDir: '/home/u/work',
      permissionMode: 'allow-all',
    } as never),
    (e) => e === stop,
  )
  const expected = '/home/u/.ai-sdk-harness/.harness-bootstrap/fx/home/.fx/settings.json'
  assert.ok(writes.includes(expected), `expected ${expected} in ${writes.join(', ')}`)
  assert.ok(
    commands.some((c) => c === `chmod 600 '${expected}'`),
    `expected portable chmod 600 in ${commands.join('; ')}`,
  )
})
