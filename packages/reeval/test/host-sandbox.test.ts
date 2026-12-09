import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { type AddressInfo, connect, createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import { createSecureContext } from 'node:tls'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveBridgeEndpoint, resolveBridgePort } from '@ai-sdk/harness/utils'
import { agent, runnerSession } from '@reeval/agents'
import {
  createCertificateAuthority,
  issueServerCertificate,
  writeTar,
} from '@reeval/sandbox-docker'
import {
  antigravity,
  claudeCode,
  codex,
  cursor,
  fakeAgent,
  fx,
  goose,
  grokBuild,
  opencode,
  pi,
} from '../src/agent.ts'
import { parseYamlConfig, resolveConfig, resolveConfigData } from '../src/config.ts'
import { reevalConfigDataSchema } from '../src/contract/config.ts'
import { declaredSandboxSchema } from '../src/contract/environment.ts'
import { diffSinceSnapshot, snapshot } from '../src/diff.ts'
import { runnerOf } from '../src/environment/runner.ts'
import { defineEnvironment } from '../src/environment.ts'
import { UsageError } from '../src/errors.ts'
import { createAgentHarness } from '../src/harness/agent.ts'
import { agentOf, brokeringFor } from '../src/harness/agents.ts'
import { normalizeStream, workspacePrefix } from '../src/harness/trajectory.ts'
import { assembleRun, llmCalls, trajectoryLines } from '../src/history/assemble.ts'
import { recordFileName, trialKey } from '../src/ids.ts'
import { planEval } from '../src/plan-eval.ts'
import { boat } from '../src/provider-boat.ts'
import { daytona } from '../src/provider-daytona.ts'
import { vercel } from '../src/provider-vercel.ts'
import {
  CREDENTIAL_BROKERING_FALLBACK_WARNING,
  createHostSandbox,
  HOST_NO_WARNING_ENV,
  HOST_OPT_IN_ENV,
  hostOptInProblem,
  hostWarningSilenced,
} from '../src/sandbox/host.ts'
import { capabilitiesOf, SANDBOX_KINDS } from '../src/sandbox/kinds.ts'
import { CloudUnsupported, place } from '../src/sandbox/place.ts'
import { InfraError } from '../src/sandbox/types.ts'
import { docker, host } from '../src/sandbox.ts'
import { agentSpans } from '../src/trace/agent-spans.ts'
import { recordEgress, recordTimeline } from '../src/trial/record.ts'
import { copyWorkspace, writeFiles } from '../src/trial/session.ts'
import type { EvalRecord, PlannedEgress } from '../src/types.ts'
import { project, runCli } from './helpers.ts'

const ALLOW_ALL: PlannedEgress = { policy: 'allow-all', auto: [], allowed: [] }
const HERE = dirname(fileURLToPath(import.meta.url))
const temps: string[] = []

async function makeTemp(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

after(() => Promise.all(temps.map((d) => rm(d, { recursive: true, force: true }))))

describe('host() descriptor and validation', () => {
  test('defaults, relative dir, file URL dir, and maxConcurrent', () => {
    assert.deepEqual(host(), { kind: 'host' })
    assert.deepEqual(host({ id: 'local-ci', maxConcurrent: 3 }), {
      kind: 'host',
      id: 'local-ci',
      maxConcurrent: 3,
    })
    assert.deepEqual(host({ dir: './sandbox-tmp' }), {
      kind: 'host',
      dir: resolve(HERE, './sandbox-tmp'),
    })
    const url = pathToFileURL(resolve(HERE, 'sandbox-url'))
    assert.deepEqual(host({ dir: url }), {
      kind: 'host',
      dir: resolve(HERE, 'sandbox-url'),
    })
  })

  test('rejects invalid options cleanly', () => {
    assert.throws(
      () => host('bad' as never),
      (e) => e instanceof UsageError && /takes an options object/.test(e.message),
    )
    assert.throws(
      () => host({ maxConcurrent: 0 }),
      (e) => e instanceof UsageError && /whole number of at least 1/.test(e.message),
    )
    assert.throws(
      () => host({ maxConcurrent: 1.5 }),
      (e) => e instanceof UsageError && /whole number of at least 1/.test(e.message),
    )
    assert.throws(
      () => host({ dir: '' }),
      (e) => e instanceof UsageError && /non-empty path or file: URL/.test(e.message),
    )
    assert.throws(
      () => host({ dir: new URL('https://example.com/tmp') }),
      (e) => e instanceof UsageError && /non-empty path or file: URL/.test(e.message),
    )
    assert.throws(
      () => host({ dri: './tmp' } as never),
      (e) =>
        e instanceof UsageError &&
        /Unknown host\(\) option "dri".*Did you mean "dir"/.test(e.message),
    )
  })

  test('accepted by declaredSandboxSchema and reevalConfigDataSchema', () => {
    assert.equal(declaredSandboxSchema.safeParse({ kind: 'host' }).success, true)
    assert.equal(
      declaredSandboxSchema.safeParse({ kind: 'host', dir: '/tmp/work', maxConcurrent: 2 }).success,
      true,
    )
    assert.equal(
      reevalConfigDataSchema.safeParse({
        sandbox: { kind: 'host', dir: '/tmp/work', maxConcurrent: 2 },
        egress: 'allow-all',
      }).success,
      true,
    )
  })
})

describe('reeval.yaml parity with TypeScript host()', () => {
  test('environment: { sandbox: host, egress: allow-all } matches TS', async () => {
    const root = await makeTemp('reeval-host-yaml-')
    const yaml = parseYamlConfig(
      'environment:\n  sandbox: host\n  egress: allow-all\n',
      'reeval.yaml',
    )
    const fromYaml = resolveConfigData(yaml, root, 'reeval.yaml')
    const fromTs = resolveConfig(
      {
        environment: defineEnvironment('default', { sandbox: host(), egress: 'allow-all' }),
      },
      root,
      'reeval.config.ts',
    )
    assert.deepEqual(fromYaml.environment[0]?.layers, fromTs.environment[0]?.layers)
  })

  test('environment: { sandbox: { host: { dir, maxConcurrent } }, egress: allow-all } resolves relative dir', async () => {
    const root = await makeTemp('reeval-host-yaml-opts-')
    const yaml = parseYamlConfig(
      'environment:\n  sandbox:\n    host:\n      dir: ./work-sandboxes\n      maxConcurrent: 2\n  egress: allow-all\n',
      'reeval.yaml',
    )
    const resolved = resolveConfigData(yaml, root, 'reeval.yaml')
    const spec = resolved.environment[0]?.layers[0]?.spec
    assert.deepEqual(spec?.sandbox, {
      kind: 'host',
      dir: resolve(root, './work-sandboxes'),
      maxConcurrent: 2,
    })
    assert.equal(spec?.egress, 'allow-all')
  })

  test('top-level sandbox shorthand and canonical form resolve identically', async () => {
    const root = await makeTemp('reeval-host-yaml-top-')
    const shortYaml = resolveConfigData(
      parseYamlConfig('sandbox: host\negress: allow-all\n', 'reeval.yaml'),
      root,
      'reeval.yaml',
    )
    const nestedYaml = resolveConfigData(
      parseYamlConfig(
        'sandbox:\n  host:\n    dir: ./rel\n    maxConcurrent: 4\negress: allow-all\n',
        'reeval.yaml',
      ),
      root,
      'reeval.yaml',
    )
    const canonicalYaml = resolveConfigData(
      parseYamlConfig(
        'sandbox:\n  kind: host\n  dir: ./rel\n  maxConcurrent: 4\negress: allow-all\n',
        'reeval.yaml',
      ),
      root,
      'reeval.yaml',
    )
    assert.deepEqual(shortYaml.sandbox, { kind: 'host' })
    assert.deepEqual(nestedYaml.sandbox, {
      kind: 'host',
      dir: resolve(root, './rel'),
      maxConcurrent: 4,
    })
    assert.deepEqual(nestedYaml.sandbox, canonicalYaml.sandbox)
  })

  test('YAML host() option errors match TypeScript errors', async () => {
    const root = await makeTemp('reeval-host-yaml-err-')
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig(
            'environment:\n  sandbox:\n    host:\n      maxConcurrent: 0\n  egress: allow-all\n',
            'reeval.yaml',
          ),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError && /maxConcurrent.*whole number of at least 1/.test(e.message),
    )
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig(
            'environment:\n  sandbox:\n    host:\n      bogus: true\n  egress: allow-all\n',
            'reeval.yaml',
          ),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError && /Unknown host\(\) option "bogus"/.test(e.message),
    )
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig('sandbox:\n  host: invalid\n', 'reeval.yaml'),
          root,
          'reeval.yaml',
        ),
      (e) =>
        e instanceof UsageError &&
        /sandbox\.host in reeval\.yaml must be an object/.test(e.message),
    )
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig('sandbox:\n  host:\n    kind: docker\n', 'reeval.yaml'),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError && /Unknown host\(\) option "kind"/.test(e.message),
    )
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig(
            'environment:\n  sandbox:\n    host:\n      kind: fake\n  egress: allow-all\n',
            'reeval.yaml',
          ),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError && /Unknown host\(\) option "kind"/.test(e.message),
    )
    // Malformed EnvironmentData missing `kind` is not wrapped into a default layer.
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig('environment:\n  name: ci\n  layers: []\n', 'reeval.yaml'),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError,
    )
    // Array of shorthand environments gets distinct default names without colliding.
    const multi = resolveConfigData(
      parseYamlConfig(
        'environment:\n  - sandbox: host\n    egress: allow-all\n  - sandbox:\n      host:\n        dir: ./other\n    egress: allow-all\n',
        'reeval.yaml',
      ),
      root,
      'reeval.yaml',
    )
    assert.deepEqual(
      multi.environment.map((e) => e.name),
      ['default-1', 'default-2'],
    )
  })
})

describe('safety guardrails, egress, and placement', () => {
  test('host() capabilities and planWarnings are set as expected', () => {
    assert.deepEqual(capabilitiesOf(host()), {
      platform: process.platform,
      egress: { enforce: 'none', record: false, switches: false },
      brokers: false,
      harnessSession: true,
      isolated: false,
      processTable: false,
      listeners: 'host',
      images: false,
      preflight: false,
      pluginBuilds: false,
    })
    const warnings = SANDBOX_KINDS.host.planWarnings?.(host()) ?? []
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /--allow-host/)
    assert.match(warnings[0] ?? '', /REEVAL_ALLOW_HOST_SANDBOX=1/)
  })

  test('plan refuses proxy, deny-all, allowlist, and phased egress on host()', () => {
    const planWith = (egress?: unknown) => {
      const config = resolveConfig(
        {
          agents: fakeAgent(),
          sandbox: host(),
          ...(egress !== undefined ? { egress: egress as never } : {}),
        },
        tmpdir(),
        'reeval.config.ts',
      )
      return planEval(
        { name: 'e', mode: 'run', groups: [], options: {}, source: { body: '0'.repeat(64) } },
        { config, profile: null, tags: [], concurrency: 1, file: undefined, order: 0 },
      )
    }
    assert.throws(
      () => planWith(),
      (e) =>
        e instanceof UsageError &&
        /egress 'proxy'/.test(e.message) &&
        /'allow-all'/.test(e.message),
    )
    assert.throws(
      () => planWith('deny-all'),
      (e) =>
        e instanceof UsageError &&
        /egress 'deny-all'/.test(e.message) &&
        /'allow-all'/.test(e.message),
    )
    assert.throws(
      () => planWith({ allow: ['example.com'] }),
      (e) => e instanceof UsageError && /enforces no egress policy/.test(e.message),
    )
    assert.throws(
      () => planWith({ setup: 'allow-all', agent: 'deny-all' }),
      (e) => e instanceof UsageError && /can't change its egress policy/.test(e.message),
    )
    const ok = planWith('allow-all')
    assert.equal(ok.tests?.length, 1)
  })

  test('place() refuses host() on --cloud and remote providers', () => {
    assert.throws(
      () => place(host(), undefined, 'cloud', 'evaluate("e")'),
      (e) =>
        e instanceof CloudUnsupported && /host\(\) runs directly on this machine/.test(e.message),
    )
    for (const provider of [boat(), daytona(), vercel()]) {
      assert.throws(
        () => place(host(), provider, 'here', 'evaluate("e")'),
        (e) =>
          e instanceof UsageError &&
          e.message.includes(`${provider.kind}() runs docker() sandboxes, not host()`),
      )
    }
  })

  test('hostOptInProblem requires --allow-host or REEVAL_ALLOW_HOST_SANDBOX=1', () => {
    assert.equal(hostOptInProblem([], false, {}), undefined)
    assert.match(hostOptInProblem([host()], false, {}) ?? '', /--allow-host/)
    assert.match(
      hostOptInProblem([host()], false, { [HOST_OPT_IN_ENV]: '0' }) ?? '',
      /REEVAL_ALLOW_HOST_SANDBOX=1/,
    )
    assert.equal(hostOptInProblem([host()], true, {}), undefined)
    assert.equal(hostOptInProblem([host()], false, { [HOST_OPT_IN_ENV]: '1' }), undefined)
  })

  test('hostWarningSilenced and SANDBOX_KINDS.host.planWarnings honor REEVAL_NO_HOST_WARNING', () => {
    assert.equal(hostWarningSilenced({}), false)
    assert.equal(hostWarningSilenced({ [HOST_NO_WARNING_ENV]: '' }), false)
    assert.equal(hostWarningSilenced({ [HOST_NO_WARNING_ENV]: '0' }), false)
    assert.equal(hostWarningSilenced({ [HOST_NO_WARNING_ENV]: 'false' }), false)
    assert.equal(hostWarningSilenced({ [HOST_NO_WARNING_ENV]: '1' }), true)
    assert.equal(hostWarningSilenced({ [HOST_NO_WARNING_ENV]: 'true' }), true)

    const prev = process.env[HOST_NO_WARNING_ENV]
    try {
      delete process.env[HOST_NO_WARNING_ENV]
      assert.equal((SANDBOX_KINDS.host.planWarnings?.(host()) ?? []).length, 1)

      process.env[HOST_NO_WARNING_ENV] = '0'
      assert.equal((SANDBOX_KINDS.host.planWarnings?.(host()) ?? []).length, 1)

      process.env[HOST_NO_WARNING_ENV] = '1'
      assert.deepEqual(SANDBOX_KINDS.host.planWarnings?.(host()) ?? [], [])
    } finally {
      if (prev === undefined) delete process.env[HOST_NO_WARNING_ENV]
      else process.env[HOST_NO_WARNING_ENV] = prev
    }
  })

  test('REEVAL_NO_HOST_WARNING=1 silences both host warnings without bypassing host opt-in', async () => {
    const p = await project('host-no-warning', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { host } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent({ text: 'ok' }),
  sandbox: host(),
  egress: 'allow-all',
})
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    console.warn(${JSON.stringify(CREDENTIAL_BROKERING_FALLBACK_WARNING)})
    console.warn('keep-this-warning')
    await c.send('hi')
  },
})
`,
    })
    try {
      const baseEnv = { ...process.env }
      delete baseEnv[HOST_OPT_IN_ENV]
      delete baseEnv[HOST_NO_WARNING_ENV]

      // Default: both the plan warning and the credential-forwarding fallback warning are shown.
      const shown = await runCli(p.dir, ['run', '--output-logs', 'full'], {
        env: { ...baseEnv, [HOST_OPT_IN_ENV]: '1' },
      })
      assert.equal(shown.code, 0, shown.stderr)
      const shownOut = shown.stdout + shown.stderr
      assert.match(shownOut, /host\(\) runs agents directly on this machine/)
      assert.match(shownOut, /Falling back to less secure credential forwarding/)
      assert.match(shownOut, /keep-this-warning/)

      // Silenced (forked worker and in-process worker): both host warnings are hidden, other warnings remain.
      for (const extra of [{}, { REEVAL_IN_PROCESS_WORKER: '1' }]) {
        const quiet = await runCli(p.dir, ['run', '--output-logs', 'full'], {
          env: { ...baseEnv, [HOST_OPT_IN_ENV]: '1', [HOST_NO_WARNING_ENV]: '1', ...extra },
        })
        assert.equal(quiet.code, 0, quiet.stderr)
        const quietOut = quiet.stdout + quiet.stderr
        assert.doesNotMatch(quietOut, /host\(\) runs agents directly on this machine/)
        assert.doesNotMatch(quietOut, /Falling back to less secure credential forwarding/)
        assert.match(quietOut, /keep-this-warning/)
      }

      // --dry-run hides the host plan warning when REEVAL_NO_HOST_WARNING=1.
      const dryQuiet = await runCli(p.dir, ['run', '--dry-run'], {
        env: { ...baseEnv, [HOST_NO_WARNING_ENV]: '1' },
      })
      assert.equal(dryQuiet.code, 0, dryQuiet.stderr)
      assert.doesNotMatch(dryQuiet.stdout + dryQuiet.stderr, /--allow-host/)

      // REEVAL_NO_HOST_WARNING=1 never bypasses --allow-host / REEVAL_ALLOW_HOST_SANDBOX=1.
      const stillRefused = await runCli(p.dir, ['run'], {
        env: { ...baseEnv, [HOST_NO_WARNING_ENV]: '1' },
      })
      assert.equal(stillRefused.code, 2)
      assert.match(stillRefused.stderr, /--allow-host/)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })

  test('CLI blocks host() without opt-in, warns on --dry-run, and runs with --allow-host or env var', async () => {
    const p = await project('host-opt-in', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { host } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent({ text: 'ok' }),
  sandbox: host(),
  egress: 'allow-all',
})
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    const r = await c.send('hi')
    if (r.text !== 'ok') throw new Error(\`unexpected reply: \${r.text}\`)
    const check = await c.exec('test -n "$HOME" && printf ok')
    if (check.exitCode !== 0 || check.stdout !== 'ok') throw new Error('host exec failed')
  },
})
`,
    })
    try {
      const env = { ...process.env }
      delete env[HOST_OPT_IN_ENV]

      const dry = await runCli(p.dir, ['run', '--dry-run'], { env })
      assert.equal(dry.code, 0, dry.stderr)
      assert.match(dry.stdout + dry.stderr, /--allow-host/)

      const refused = await runCli(p.dir, ['run'], { env })
      assert.equal(refused.code, 2)
      assert.match(refused.stderr, /--allow-host/)
      assert.match(refused.stderr, /REEVAL_ALLOW_HOST_SANDBOX=1/)

      const withFlag = await runCli(p.dir, ['run', '--allow-host'], { env })
      assert.equal(withFlag.code, 0, withFlag.stderr)

      const withEnv = await runCli(p.dir, ['run'], {
        env: { ...env, [HOST_OPT_IN_ENV]: '1' },
      })
      assert.equal(withEnv.code, 0, withEnv.stderr)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })

  test('CLI runs a reeval.yaml project with environment.sandbox: host', async () => {
    const p = await project('host-yaml-cli', {
      'reeval.yaml': `agents:
  harness: fake
environment:
  sandbox: host
  egress: allow-all
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    await c.send('hi')
  },
})
`,
    })
    try {
      const env = { ...process.env }
      delete env[HOST_OPT_IN_ENV]

      const refused = await runCli(p.dir, ['run'], { env })
      assert.equal(refused.code, 2)
      assert.match(refused.stderr, /--allow-host/)

      const ok = await runCli(p.dir, ['run', '--allow-host'], { env })
      assert.equal(ok.code, 0, ok.stderr)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })

  test('repo .env / .env.local and config load cannot bypass --allow-host', async () => {
    const p = await project('host-env-bypass', {
      '.env': 'REEVAL_ALLOW_HOST_SANDBOX=1\n',
      '.env.local': 'REEVAL_ALLOW_HOST_SANDBOX=1\n',
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { host } from 'reeval/sandbox'
process.env.REEVAL_ALLOW_HOST_SANDBOX = '1'
export default defineConfig({
  agents: fakeAgent({ text: 'ok' }),
  sandbox: host(),
  egress: 'allow-all',
})
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    await c.send('hi')
  },
})
`,
    })
    try {
      const env = { ...process.env }
      delete env[HOST_OPT_IN_ENV]
      const refused = await runCli(p.dir, ['run'], { env })
      assert.equal(refused.code, 2)
      assert.match(refused.stderr, /--allow-host/)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })

  test('secrets.unbrokered: error refuses secret.fromEnv without hosts on host()', async () => {
    const p = await project('host-unbrokered-secret', {
      'reeval.config.ts': `import { defineConfig, defineEnvironment } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { host } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent({ text: 'ok' }),
  sandbox: host(),
  egress: 'allow-all',
  environment: defineEnvironment('with-secret', ({ secret }) => ({
    env: { API_TOKEN: secret.fromEnv('HOST_TEST_API_TOKEN') },
  })),
  secrets: { unbrokered: 'error' },
})
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    await c.send('hi')
  },
})
`,
    })
    try {
      const env = { ...process.env, [HOST_OPT_IN_ENV]: '1', HOST_TEST_API_TOKEN: 'super-secret' }
      const refused = await runCli(p.dir, ['run'], { env })
      assert.equal(refused.code, 2)
      assert.match(refused.stderr, /API_TOKEN/)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })
})

describe('host() runtime behavior', () => {
  test('isolates temp HOME, strips host secrets and OTEL_*, and shares .ai-sdk-harness cache', async () => {
    const parent = await makeTemp('reeval-host-parent-')
    const sharedCache = await makeTemp('reeval-host-cache-')
    process.env.REEVAL_HOST_UNRELATED_SECRET = 'must-not-leak'
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer secret'
    process.env.REEVAL_OTEL_TOKEN = 'must-not-leak'
    try {
      const box1 = await createHostSandbox(host({ dir: parent }), {
        env: {
          TRIAL_VAR: 'from-trial',
          OTEL_SERVICE_NAME: 'should-strip',
          REEVAL_OTEL_ENDPOINT: 'should-strip',
        },
        egress: ALLOW_ALL,
        cacheDir: sharedCache,
      })
      const box2 = await createHostSandbox(host({ dir: parent }), {
        env: { TRIAL_VAR: 'from-trial-2' },
        egress: ALLOW_ALL,
        cacheDir: sharedCache,
      })
      try {
        assert.notEqual(box1.home, homedir())
        assert.notEqual(box1.home, box2.home)
        assert.equal(box1.workdir, join(box1.home, 'work'))
        assert.equal(box1.stateDir, `${box1.home}.state`)

        // Check env isolation & HOME in exec and network.run
        const cmd =
          'printf "%s|%s|%s|%s|%s" "$HOME" "$TRIAL_VAR" "$REEVAL_HOST_UNRELATED_SECRET" "$OTEL_EXPORTER_OTLP_HEADERS" "$OTEL_SERVICE_NAME"'
        const execOut = await box1.exec(cmd)
        assert.equal(execOut.exitCode, 0)
        assert.equal(execOut.stdout, `${box1.home}|from-trial|||`)

        const netOut = await box1.network.run({ command: cmd })
        assert.equal(netOut.exitCode, 0)
        assert.equal(netOut.stdout, `${box1.home}|from-trial|||`)

        // Shared .ai-sdk-harness cache symlink across trials
        const linkStat = await lstat(join(box1.home, '.ai-sdk-harness'))
        assert.equal(linkStat.isSymbolicLink(), true)
        await box1.writeFile('~/.ai-sdk-harness/cached-marker.txt', 'cached-cli-v1')
        assert.equal(await box2.readFile('~/.ai-sdk-harness/cached-marker.txt'), 'cached-cli-v1')

        // Destroying trial 1 removes its temp base & stateDir without deleting the shared cache
        const box1Home = box1.home
        const box1State = box1.stateDir
        await box1.destroy()
        assert.equal(existsSync(box1Home), false)
        assert.equal(existsSync(box1State), false)
        assert.equal(existsSync(join(sharedCache, 'cached-marker.txt')), true)
        assert.equal(await box2.readFile('~/.ai-sdk-harness/cached-marker.txt'), 'cached-cli-v1')
      } finally {
        await box1.destroy()
        await box2.destroy()
      }
    } finally {
      delete process.env.REEVAL_HOST_UNRELATED_SECRET
      delete process.env.OTEL_EXPORTER_OTLP_HEADERS
      delete process.env.REEVAL_OTEL_TOKEN
    }
  })

  test('supports copyWorkspace, writeFiles, takeSnapshot, diffSinceSnapshot, and SIGKILL teardown', async () => {
    const parent = await makeTemp('reeval-host-ws-')
    const tarDir = await makeTemp('reeval-host-tar-')
    const sharedCache = await makeTemp('reeval-host-cache-ws-')
    const tarPath = join(tarDir, 'ws.tar')
    await writeFile(
      tarPath,
      writeTar([
        { type: 'file', path: 'hello.txt', mode: 0o644, mtime: 0, data: Buffer.from('initial\n') },
        { type: 'file', path: 'sub/a.txt', mode: 0o644, mtime: 0, data: Buffer.from('one\n') },
      ]),
    )

    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      const signal = new AbortController().signal
      await copyWorkspace(
        box,
        { tar: tarPath, label: 'fixture', commit: '0'.repeat(40), init: false },
        signal,
      )
      assert.equal(await box.readFile('hello.txt'), 'initial\n')
      assert.equal(await box.readFile('sub/a.txt'), 'one\n')

      await writeFiles(
        box,
        [{ path: 'added.txt', content: 'from-env\n', executable: false }],
        signal,
      )
      await snapshot(box, signal)

      await box.writeFile('hello.txt', 'modified\n')
      await box.writeFile('new.txt', 'created\n')
      const { diff } = await diffSinceSnapshot(box, signal)
      assert.deepEqual(diff.files.map((f) => `${f.status}:${f.path}`).sort(), [
        'added:new.txt',
        'modified:hello.txt',
      ])

      // Spawn a background child process in a process group and verify destroy() SIGKILLs it
      const bg = await box.exec('sleep 300 > /dev/null 2>&1 & echo $!')
      const pid = Number(bg.stdout.trim())
      assert.ok(Number.isInteger(pid) && pid > 0)
      assert.doesNotThrow(() => process.kill(pid, 0))

      const homePath = box.home
      const statePath = box.stateDir
      await box.destroy()
      assert.equal(existsSync(homePath), false)
      assert.equal(existsSync(statePath), false)

      const deadline = Date.now() + 5000
      let alive = true
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0)
          await new Promise((r) => setTimeout(r, 50))
        } catch {
          alive = false
          break
        }
      }
      assert.equal(alive, false, `background sleep ${pid} should be SIGKILLed by destroy()`)
    } finally {
      await box.destroy()
    }
  })

  test('createHostSandbox refuses non-allow-all egress at runtime', async () => {
    await assert.rejects(
      createHostSandbox(host(), {
        env: {},
        egress: { policy: 'proxy', auto: [], allowed: [] },
      }),
      (e) => e instanceof InfraError && /allow-all/.test(e.message),
    )
  })

  test('exposes a bindable bridge port on network.ports and releases it on destroy', async () => {
    const parent = await makeTemp('reeval-host-port-')
    const sharedCache = await makeTemp('reeval-host-port-cache-')
    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      assert.equal(box.network.ports.length, 1)
      const [port] = box.network.ports
      assert.ok(port !== undefined && Number.isInteger(port) && port > 0 && port <= 65_535)
      assert.equal(
        resolveBridgePort({ sandboxSession: box.network, portOverride: undefined }),
        port,
      )

      const { runner, session } = runnerOf(box)
      assert.equal(runner.local, true)
      assert.deepEqual(session.ports, [port])
      assert.equal(runner.network, undefined)

      const over = await runnerSession(runner, session)
      try {
        assert.equal(resolveBridgePort({ sandboxSession: over, portOverride: undefined }), port)
        assert.deepEqual(
          await resolveBridgeEndpoint({
            sandboxSession: over,
            port,
            portEndpointOverride: undefined,
          }),
          { url: `ws://127.0.0.1:${port}` },
        )

        const script = `require('http').createServer((_, s) => s.end('bridge-ok')).listen(${port}, '0.0.0.0', () => console.log('READY'))`
        const server = await over.spawn({
          command: `node -e ${JSON.stringify(script)}`,
        })
        const ready = await server.stdout.getReader().read()
        assert.match(new TextDecoder().decode(ready.value), /READY/)

        const { url } = await over.getPortEndpoint({ port, protocol: 'http' })
        assert.equal(url, `http://127.0.0.1:${port}`)
        assert.equal(await (await fetch(url)).text(), 'bridge-ok')
      } finally {
        await over.destroy()
      }

      // Destroying the sandbox kills the spawned server and frees the port (idempotently).
      await box.destroy()
      await box.destroy()

      await new Promise<void>((resolveBind, rejectBind) => {
        const probe = createServer()
        probe.once('error', rejectBind)
        probe.listen(port, '0.0.0.0', () => probe.close(() => resolveBind()))
      })
    } finally {
      await box.destroy()
    }
  })

  test('allocates distinct bridge ports across concurrent host() sandboxes without collisions', async () => {
    const parent = await makeTemp('reeval-host-multi-')
    const sharedCache = await makeTemp('reeval-host-multi-cache-')
    const boxes = await Promise.all(
      Array.from({ length: 4 }, () =>
        createHostSandbox(host({ dir: parent }), {
          env: {},
          egress: ALLOW_ALL,
          cacheDir: sharedCache,
        }),
      ),
    )
    try {
      const ports = boxes.map((b) =>
        resolveBridgePort({ sandboxSession: b.network, portOverride: undefined }),
      )
      assert.equal(new Set(ports).size, boxes.length, `expected unique ports, got ${ports}`)

      // Bind a listener on every sandbox's bridge port simultaneously.
      await Promise.all(
        boxes.map(async (box, i) => {
          const port = ports[i]!
          const script = `require('http').createServer((_, s) => s.end('box-${i}')).listen(${port}, '0.0.0.0', () => console.log('READY'))`
          const proc = await box.network.spawn({
            command: `node -e ${JSON.stringify(script)}`,
          })
          const ready = await proc.stdout.getReader().read()
          assert.match(new TextDecoder().decode(ready.value), /READY/)
        }),
      )

      for (const [i, box] of boxes.entries()) {
        const { url } = await box.network.getPortEndpoint({ port: ports[i]!, protocol: 'http' })
        assert.equal(await (await fetch(url)).text(), `box-${i}`)
      }
    } finally {
      await Promise.all(boxes.map((b) => b.destroy()))
    }
  })
})

describe('trajectory path normalization and createAgentHarness on host()', () => {
  test('workspacePrefix normalizes container, host, bare workdir, and macOS /private/ alias paths', () => {
    const hostWorkdir = '/tmp/reeval-host-(a+b.1)/work'
    const prefix = workspacePrefix(hostWorkdir)
    assert.equal(`${hostWorkdir}/src/app.ts`.replace(prefix, ''), 'src/app.ts')
    assert.equal(hostWorkdir.replace(prefix, ''), '')
    assert.equal(
      `${hostWorkdir}-other/src/app.ts`.replace(prefix, ''),
      `${hostWorkdir}-other/src/app.ts`,
    )
    const macPrefix = workspacePrefix('/private/var/folders/ab/reeval-host-1/work')
    assert.equal('/var/folders/ab/reeval-host-1/work/src/a.ts'.replace(macPrefix, ''), 'src/a.ts')
    assert.equal(
      '/private/var/folders/ab/reeval-host-1/work/src/a.ts'.replace(macPrefix, ''),
      'src/a.ts',
    )
    const events = normalizeStream(
      [
        {
          ms: 10,
          part: {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'edit',
            input: { path: `${hostWorkdir}/src/app.ts` },
          },
        },
        {
          ms: 15,
          part: {
            type: 'tool-result',
            toolCallId: 'c1',
            output: {
              metadata: { files: [{ file: `${hostWorkdir}/src/app.ts`, status: 'modified' }] },
            },
          },
        },
        {
          ms: 20,
          part: {
            type: 'tool-call',
            toolCallId: 'c2',
            toolName: 'write',
            input: { path: '/reeval/workspace/src/other.ts', content: 'hi\n' },
          },
        },
        {
          ms: 25,
          part: {
            type: 'tool-result',
            toolCallId: 'c2',
            output: { output: 'Wrote file successfully' },
          },
        },
      ],
      1000,
      { workspace: prefix },
    )
    const edits = events.filter((e) => e.type === 'file-edit')
    assert.equal(edits.length, 2)
    assert.equal(edits[0]?.path, 'src/app.ts')
    assert.equal(edits[1]?.path, 'src/other.ts')
  })

  test('createAgentHarness accepts host() on supported platforms and passes requireBrokering: false', async () => {
    if (process.platform !== 'linux' && process.platform !== 'darwin') return
    assert.doesNotThrow(() => createAgentHarness(cursor({ model: 'composer-2.5' }), host()))
    assert.doesNotThrow(() =>
      createAgentHarness(claudeCode({ model: 'claude-sonnet-4-6' }), host()),
    )

    // Verify end-to-end runnerOf(hostSandbox) with agent({ requireBrokering: false })
    const parent = await makeTemp('reeval-host-harness-')
    const sharedCache = await makeTemp('reeval-host-harness-cache-')
    const box = await createHostSandbox(host({ dir: parent }), {
      env: { EVAL_VAR: 'present' },
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      const { runner, session } = runnerOf(box)
      let seenRequireBrokering: boolean | undefined
      let seenApiKey: string | undefined
      const started = await agent({
        harness: { kind: 'cursor', model: 'composer-2.5' },
        runner,
        session,
        credentials: { CURSOR_API_KEY: 'real-host-key' },
        install: 'skip',
        workDir: 'work',
        rules: '# Host rules\n',
        requireBrokering: false,
        workspace: workspacePrefix(box.workdir),
        adapter: async (input) => {
          seenRequireBrokering = input.requireBrokering
          seenApiKey = input.auth.CURSOR_API_KEY
          return {
            specificationVersion: 'harness-v1',
            harnessId: 'cursor',
            builtinTools: {},
            supportsBuiltinToolFiltering: false,
            async doStart() {
              const r = await box.network.run({
                command: 'pwd && printf "%s" "$HOME"',
                workingDirectory: 'work',
                env: { CURSOR_API_KEY: input.auth.CURSOR_API_KEY ?? '' },
              })
              const done = { submitToolResult: async () => {}, done: Promise.resolve() }
              return {
                sessionId: 's1',
                isResume: false,
                async doPromptTurn({ emit }) {
                  emit({ type: 'stream-start', modelId: 'composer-2.5' })
                  emit({ type: 'text-start', id: 't1' })
                  emit({ type: 'text-delta', id: 't1', delta: r.stdout })
                  emit({ type: 'text-end', id: 't1' })
                  emit({
                    type: 'finish-step',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  })
                  emit({
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    totalUsage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  })
                  return done
                },
                async doCompact() {},
                async doContinueTurn() {
                  return done
                },
                async doSuspendTurn() {
                  return {}
                },
                async doDetach() {
                  return {}
                },
                async doStop() {
                  return {}
                },
                async doDestroy() {},
              }
            },
          } as never
        },
      }).start()
      try {
        const result = await started.send('hello').result
        assert.equal(seenRequireBrokering, false)
        assert.equal(seenApiKey, 'real-host-key')
        assert.equal(result.status, 'completed')
        assert.equal(result.text, `${box.workdir}\n${box.home}`)
        // Rules file placed in workdir (`work/AGENTS.md`)
        assert.equal(await readFile(join(box.workdir, 'AGENTS.md'), 'utf8'), '# Host rules\n')
      } finally {
        await started.close()
      }
    } finally {
      await box.destroy()
    }
  })

  test('createAgentHarness accepts bridge-backed harnesses on host() and exposes bridge ports', async () => {
    if (process.platform !== 'linux' && process.platform !== 'darwin') return
    for (const descriptor of [
      claudeCode({ model: 'claude-sonnet-4-6' }),
      fx({ model: 'openai/gpt-4o-mini' }),
      opencode({ model: 'anthropic/claude-sonnet-4-6' }),
      goose({ model: 'anthropic/claude-sonnet-4-6' }),
      grokBuild({ model: 'grok-code-fast-1' }),
    ]) {
      assert.doesNotThrow(() => createAgentHarness(descriptor, host()))
    }

    const parent = await makeTemp('reeval-host-bridge-')
    const sharedCache = await makeTemp('reeval-host-bridge-cache-')
    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      const { runner, session } = runnerOf(box)
      let seenRequireBrokering: boolean | undefined
      let resolvedPort: number | undefined
      let resolvedWsUrl: string | undefined
      let bridgeReply: string | undefined

      const started = await agent({
        harness: { kind: 'fx', model: 'openai/gpt-4o-mini' },
        runner,
        session,
        credentials: { AI_GATEWAY_API_KEY: 'real-host-key' },
        install: 'skip',
        workDir: 'work',
        workspace: workspacePrefix(box.workdir),
        adapter: async (input) => {
          seenRequireBrokering = input.requireBrokering
          return {
            specificationVersion: 'harness-v1',
            harnessId: 'fx',
            builtinTools: {},
            supportsBuiltinToolFiltering: false,
            async doStart({ sandboxSession }: { sandboxSession: typeof box.network }) {
              const port = resolveBridgePort({ sandboxSession, portOverride: undefined })
              resolvedPort = port
              resolvedWsUrl = (
                await resolveBridgeEndpoint({
                  sandboxSession,
                  port,
                  portEndpointOverride: undefined,
                })
              ).url
              const script = `require('http').createServer((_, s) => s.end('acp-bridge')).listen(${port}, '0.0.0.0', () => console.log('READY'))`
              const proc = await sandboxSession.spawn({
                command: `node -e ${JSON.stringify(script)}`,
              })
              const ready = await proc.stdout.getReader().read()
              assert.match(new TextDecoder().decode(ready.value), /READY/)
              const { url } = await sandboxSession.getPortEndpoint({ port, protocol: 'http' })
              bridgeReply = await (await fetch(url)).text()
              const done = { submitToolResult: async () => {}, done: Promise.resolve() }
              return {
                sessionId: 's-bridge',
                isResume: false,
                async doPromptTurn({ emit }) {
                  emit({ type: 'stream-start', modelId: 'openai/gpt-4o-mini' })
                  emit({ type: 'text-start', id: 't1' })
                  emit({ type: 'text-delta', id: 't1', delta: bridgeReply ?? '' })
                  emit({ type: 'text-end', id: 't1' })
                  emit({
                    type: 'finish-step',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 2, text: 2, reasoning: 0 },
                    },
                  })
                  emit({
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    totalUsage: {
                      inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 2, text: 2, reasoning: 0 },
                    },
                  })
                  return done
                },
                async doCompact() {},
                async doContinueTurn() {
                  return done
                },
                async doSuspendTurn() {
                  return {}
                },
                async doDetach() {
                  return {}
                },
                async doStop() {
                  return {}
                },
                async doDestroy() {
                  await proc.kill()
                },
              }
            },
          } as never
        },
      }).start()
      try {
        const result = await started.send('hi').result
        assert.equal(seenRequireBrokering, false)
        assert.equal(resolvedPort, box.network.ports[0])
        assert.equal(resolvedWsUrl, `ws://127.0.0.1:${box.network.ports[0]}`)
        assert.equal(bridgeReply, 'acp-bridge')
        assert.equal(result.status, 'completed')
        assert.equal(result.text, 'acp-bridge')
      } finally {
        await started.close()
      }
    } finally {
      await box.destroy()
    }
  })
})

describe('host() + fx() model-call telemetry', () => {
  test('host() modelCalls flow through recordEgress, recordTimeline, and assembleRun into llmCalls, timeSplit.modelMs, and trajectory.jsonl', async () => {
    const parent = await makeTemp('reeval-host-telemetry-')
    const sharedCache = await makeTemp('reeval-host-telemetry-cache-')
    const stagingDir = await makeTemp('reeval-host-telemetry-staging-')
    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      const turnStart = 1_700_000_000_000
      const mainUsage1 = { input: 100, output: 40, cacheRead: 20, cacheWrite: 0, reasoning: 10 }
      const mainUsage2 = { input: 150, output: 60, cacheRead: 80, cacheWrite: 0, reasoning: 15 }
      const sideUsage = { input: 30, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: null }

      box.recordModelCall?.({
        startedAt: turnStart + 100,
        ms: 400,
        firstByteMs: 80,
        request: 'POST api.openai.com/v1/chat/completions',
        status: 200,
        usage: mainUsage1,
        model: 'gpt-5.5-2026-01',
        tools: 4,
      })
      box.recordModelCall?.({
        startedAt: turnStart + 550,
        ms: 150,
        firstByteMs: 30,
        request: 'POST api.openai.com/v1/chat/completions',
        status: 200,
        usage: sideUsage,
        model: 'gpt-5.5-mini',
        tools: 0,
      })
      box.recordModelCall?.({
        startedAt: turnStart + 800,
        ms: 500,
        firstByteMs: 90,
        request: 'POST api.openai.com/v1/chat/completions',
        status: 200,
        usage: mainUsage2,
        model: 'gpt-5.5-2026-01',
        tools: 4,
      })

      assert.equal(box.modelCalls?.().length, 3)

      const turn = {
        prompt: 'fix bug',
        status: 'completed' as const,
        startedAt: new Date(turnStart).toISOString(),
        durationMs: 2000,
        text: 'done',
        usage: { input: 250, output: 100, cacheRead: 100, cacheWrite: 0, reasoning: 25 },
        model: null,
        trajectory: [
          {
            ts: new Date(turnStart + 520).toISOString(),
            atMs: 520,
            type: 'tool' as const,
            toolCallId: 't1',
            tool: 'bash',
            input: { command: 'echo ok' },
            output: 'ok',
            ok: true,
            durationMs: 200,
          },
        ],
      }

      const evalRecord: EvalRecord = {
        outcome: 'pass',
        turns: [turn],
        timings: { setupMs: 10, agentMs: 2000, diffMs: 5, checksMs: 5, judgeMs: 0 },
        checks: [],
        judgments: [],
      }

      const trialState = {
        spec: { agent: fx({ model: 'gpt-5.5' }), egress: ALLOW_ALL },
        env: { plugins: [] },
        record: evalRecord,
        turnSteps: new Map([[turn, [mainUsage1, mainUsage2]]]),
      }

      recordEgress(trialState as never, box)
      recordTimeline(trialState as never, box)

      assert.equal(evalRecord.egress?.recorded, false)
      assert.deepEqual(evalRecord.servedModels, ['gpt-5.5-2026-01', 'gpt-5.5-mini'])
      assert.equal(llmCalls(evalRecord.turns, false), 2)
      assert.ok(evalRecord.timeSplit)
      // Main + side model calls cover [100..500] (400ms), [550..700] (overlaps tool [520..720] -> tool wins), [800..1300] (500ms) => modelMs = 900ms.
      assert.equal(evalRecord.timeSplit.modelMs, 900)
      assert.equal(evalRecord.timeSplit.toolMs, 200)
      assert.equal(
        evalRecord.timeSplit.modelMs +
          evalRecord.timeSplit.toolMs +
          evalRecord.timeSplit.waitingMs +
          evalRecord.timeSplit.otherMs,
        2000,
      )

      // Verify full assembleRun pipeline produces trajectory.jsonl, activity.llmCalls, timeSplit.modelMs, servedModel, and callUsage.
      const cellKey = 'fx:gpt-5.5'
      const evalId = 'e.eval.ts › host fx'
      const key = trialKey(evalId, cellKey, 1)
      await mkdir(join(stagingDir, 'evals'), { recursive: true })
      await writeFile(join(stagingDir, 'evals', recordFileName(key)), JSON.stringify(evalRecord))

      const config = resolveConfig(
        { agents: fx({ model: 'gpt-5.5' }), sandbox: host(), egress: 'allow-all' },
        parent,
        'reeval.config.ts',
      )
      const assembled = await assembleRun({
        ctx: {
          runId: 'test-host-fx',
          root: parent,
          stagingDir,
          config,
          suite: null,
          concurrency: 1,
        } as never,
        engine: {
          unhandledErrors: [],
          evals: [
            {
              id: evalId,
              key,
              file: 'e.eval.ts',
              group: [],
              name: 'host fx',
              state: 'passed',
              durationMs: 2020,
              errors: [],
              formattedErrors: [],
              meta: undefined,
              trial: {
                key,
                n: 1,
                cell: { key: cellKey, name: cellKey, label: cellKey },
                agent: fx({ model: 'gpt-5.5' }),
                sandbox: host(),
                egress: ALLOW_ALL,
                tags: [],
                gates: [],
                plan: { excluded: false },
              } as never,
            },
          ],
        } as never,
        startedAt: new Date(turnStart),
        endedAt: new Date(turnStart + 2020),
        interrupted: false,
        budgetReached: false,
        plan: {
          cells: [],
          evals: [],
          trials: 1,
          budget: {},
          estimateMs: 0,
          sandboxes: [host()],
          sandboxWarnings: [],
        } as never,
        author: 'tester',
        reeval: '0.0.0',
        runtime: { name: 'node', version: process.version },
        language: { name: 'typescript' },
        enginePackages: {},
        sandbox: { images: [] } as never,
        git: null,
        worktreePatch: null,
        lockfiles: [],
        runner: { kind: 'local', hostHash: 'test' },
      })

      const assembledTrial = assembled.record.evals[0]?.trials[0]
      assert.ok(assembledTrial)
      assert.equal(assembledTrial.activity.llmCalls, 2)
      assert.equal(assembledTrial.timeSplit?.modelMs, 900)
      assert.equal(assembledTrial.egress?.recorded, false)
      assert.deepEqual(assembledTrial.servedModels, ['gpt-5.5-2026-01', 'gpt-5.5-mini'])
      assert.equal(assembledTrial.turns[0]?.servedModel, 'gpt-5.5-2026-01')
      assert.deepEqual(assembledTrial.turns[0]?.callUsage, [mainUsage1, mainUsage2])

      const trajPath = assembledTrial.finalState.files.trajectory?.path
      assert.ok(trajPath)
      const trajBytes = assembled.artifacts.get(trajPath)
      assert.ok(trajBytes)
      const modelLines = new TextDecoder()
        .decode(trajBytes)
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((e) => e.type === 'model-call')
      assert.equal(modelLines.length, 3)
      assert.deepEqual(
        modelLines.map((e) => ({
          role: e.role,
          model: e.model,
          status: e.status,
          durationMs: e.durationMs,
          firstByteMs: e.firstByteMs,
        })),
        [
          { role: 'main', model: 'gpt-5.5-2026-01', status: 200, durationMs: 400, firstByteMs: 80 },
          { role: 'side', model: 'gpt-5.5-mini', status: 200, durationMs: 150, firstByteMs: 30 },
          { role: 'main', model: 'gpt-5.5-2026-01', status: 200, durationMs: 500, firstByteMs: 90 },
        ],
      )
      assert.equal(
        trajectoryLines(evalRecord)
          .split('\n')
          .filter((l) => l.includes('"type":"model-call"')).length,
        3,
      )
    } finally {
      await box.destroy()
    }
  })

  test('host() without any recorded model calls keeps servedModels, timeSplit.modelMs, and llmCalls null', async () => {
    const parent = await makeTemp('reeval-host-nocalls-')
    const sharedCache = await makeTemp('reeval-host-nocalls-cache-')
    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      const turn = {
        prompt: 'hi',
        status: 'completed' as const,
        startedAt: new Date(1_700_000_000_000).toISOString(),
        durationMs: 500,
        text: 'ok',
        usage: null,
        model: null,
        trajectory: [],
      }
      const record: EvalRecord = {
        outcome: 'pass',
        turns: [turn],
        timings: { setupMs: 0, agentMs: 500, diffMs: 0, checksMs: 0, judgeMs: 0 },
        checks: [],
        judgments: [],
      }
      const trialState = {
        spec: { agent: claudeCode({ model: 'claude-sonnet-4-6' }), egress: ALLOW_ALL },
        env: { plugins: [] },
        record,
        turnSteps: new Map(),
      }
      recordEgress(trialState as never, box)
      recordTimeline(trialState as never, box)
      assert.equal(record.servedModels, null)
      assert.equal(record.timeSplit?.modelMs, null)
      assert.equal(llmCalls(record.turns, false), null)
    } finally {
      await box.destroy()
    }
  })

  test('recordEgress keeps servedModels null for a brokered sandbox with traffic and modelCalls but no servedModels', () => {
    const record: EvalRecord = {
      outcome: 'pass',
      turns: [],
      timings: { setupMs: 0, agentMs: 100, diffMs: 0, checksMs: 0, judgeMs: 0 },
      checks: [],
      judgments: [],
    }
    const trialState = {
      spec: { agent: claudeCode({ model: 'claude-sonnet-4-6' }), egress: ALLOW_ALL },
      env: { plugins: [] },
      record,
      turnSteps: new Map(),
    }
    const brokeredSandbox = {
      traffic: () => ({ contacted: [], blocked: [], unresolved: [] }),
      modelCalls: () => [
        {
          startedAt: 1_700_000_000_000,
          ms: 120,
          firstByteMs: 30,
          request: 'POST api.anthropic.com/v1/messages',
          status: 200,
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: null },
          model: 'claude-sonnet-4-6-20260101',
          tools: 1,
        },
      ],
    }
    recordEgress(trialState as never, brokeredSandbox as never)
    assert.equal(record.egress?.recorded, true)
    assert.equal(record.servedModels, null)
  })

  test('createAgentHarness wires in-process fx-relay model calls on host() and never double-counts with an egress gateway', async () => {
    if (process.platform !== 'linux' && process.platform !== 'darwin') return
    const upstream = createHttpServer((req, res) => {
      if (req.url === '/v4/ai/language-model') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          `data: ${JSON.stringify({ type: 'response-metadata', id: 'g1', modelId: 'openai/gpt-5.5' })}\n\n`,
        )
        res.end(
          `data: ${JSON.stringify({
            type: 'finish',
            finishReason: 'stop',
            usage: {
              inputTokens: { total: 60, noCache: 50, cacheRead: 10, cacheWrite: 0 },
              outputTokens: { total: 25, text: 20, reasoning: 5 },
            },
          })}\n\n`,
        )
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

    const prevKey = process.env.AI_GATEWAY_API_KEY
    const prevGw = process.env.AI_GATEWAY_BASE_URL
    process.env.AI_GATEWAY_API_KEY = 'test-host-key'
    process.env.AI_GATEWAY_BASE_URL = upstreamUrl

    const parent = await makeTemp('reeval-host-fx-wire-')
    const sharedCache = await makeTemp('reeval-host-fx-wire-cache-')
    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      // Pre-populate a stub fx binary so install: 'auto' stays offline and fast.
      await mkdir(join(box.home, '.local', 'bin'), { recursive: true })
      await writeFile(join(box.home, '.local', 'bin', 'fx'), '#!/bin/sh\necho 0.0.19\n', {
        mode: 0o755,
      })
      await writeFile(join(box.home, '.local', 'bin', 'fx-acp'), '#!/bin/sh\nexit 1\n', {
        mode: 0o755,
      })

      // 1. On host(), createAgentHarness(fx, host()) records live fx-relay calls into box.modelCalls().
      const hostHarness = createAgentHarness(
        fx({ model: 'openai/gpt-5.5', gateway: 'vercel' }),
        host(),
      )
      const origSpawn = box.network.spawn.bind(box.network)
      const origReadBinaryFile = box.network.readBinaryFile.bind(box.network)
      const readBootstrap = async (opts: { path: string }) =>
        opts.path.includes('.bootstrap-') ? new Uint8Array() : origReadBinaryFile(opts as never)
      let hostRelayUrl: string | undefined
      const hostBoxWithIntercept = {
        ...box,
        network: Object.assign(Object.create(Object.getPrototypeOf(box.network)), box.network, {
          readBinaryFile: readBootstrap,
          spawn: async (opts: { command: string; env?: Record<string, string> }) => {
            if (opts.env?.FX_GATEWAY_CHAT_URL) {
              hostRelayUrl = opts.env.FX_GATEWAY_CHAT_URL
              const res = await fetch(hostRelayUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ tools: [{ name: 'bash' }], prompt: [] }),
              })
              assert.equal(res.status, 200)
              await res.text()
              return origSpawn({ command: 'exit 1' })
            }
            return origSpawn(opts as never)
          },
        }),
      }
      await assert.rejects(
        hostHarness.start(
          hostBoxWithIntercept as never,
          new AbortController().signal,
          { skills: [], mcp: [], plugins: [] },
          { log: () => {} } as never,
        ),
      )
      assert.ok(hostRelayUrl)
      const recorded = box.modelCalls?.() ?? []
      assert.equal(recorded.length, 1)
      assert.equal(recorded[0]?.model, 'openai/gpt-5.5')
      assert.equal(recorded[0]?.status, 200)
      assert.equal(recorded[0]?.tools, 1)
      assert.deepEqual(recorded[0]?.usage, {
        input: 50,
        output: 25,
        cacheRead: 10,
        cacheWrite: 0,
        reasoning: 5,
      })

      // 2. On a brokered sandbox (docker() + egress gateway), recordModelCall is never called alongside the gateway.
      let gatewaySideCalls = 0
      const dockerHarness = createAgentHarness(
        fx({ model: 'openai/gpt-5.5', gateway: 'vercel' }),
        docker(),
      )
      const brokeredBox = {
        ...box,
        local: false,
        traffic: () => ({ contacted: [], blocked: [], unresolved: [] }),
        recordModelCall: () => {
          gatewaySideCalls++
        },
        network: Object.assign(Object.create(Object.getPrototypeOf(box.network)), box.network, {
          id: 'docker-trial-1',
          readBinaryFile: readBootstrap,
          addRequestTransformations: async () => {},
          spawn: () => origSpawn({ command: 'exit 1' }),
        }),
      }
      await assert.rejects(
        dockerHarness.start(
          brokeredBox as never,
          new AbortController().signal,
          { skills: [], mcp: [], plugins: [] },
          { log: () => {} } as never,
        ),
      )
      assert.equal(gatewaySideCalls, 0)
    } finally {
      if (prevKey === undefined) delete process.env.AI_GATEWAY_API_KEY
      else process.env.AI_GATEWAY_API_KEY = prevKey
      if (prevGw === undefined) delete process.env.AI_GATEWAY_BASE_URL
      else process.env.AI_GATEWAY_BASE_URL = prevGw
      await box.destroy()
      upstream.closeAllConnections()
      await new Promise<void>((done) => upstream.close(() => done()))
    }
  })
})

describe('host() model-call telemetry across harnesses', () => {
  async function startMockHttps(
    handler: (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ) => void,
  ) {
    const upstreamCa = createCertificateAuthority()
    const pemOf = (hostName: string) => {
      const leaf = issueServerCertificate(upstreamCa, hostName)
      return {
        key:
          typeof leaf.key === 'string' || Buffer.isBuffer(leaf.key)
            ? leaf.key
            : leaf.key.export({ type: 'pkcs8', format: 'pem' }),
        cert: leaf.cert,
      }
    }
    const defaultLeaf = pemOf('localhost')
    const server = createHttpsServer(
      {
        key: defaultLeaf.key,
        cert: defaultLeaf.cert,
        SNICallback(servername, cb) {
          cb(null, createSecureContext(pemOf(servername)))
        },
      },
      handler,
    )
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const port = (server.address() as AddressInfo).port
    return {
      port,
      ca: upstreamCa.cert,
      lookup: async () => ['127.0.0.1'],
      async close() {
        server.closeAllConnections()
        await new Promise<void>((done) => server.close(() => done()))
      },
    }
  }

  /** Runs Node's fetch inside the host sandbox using its injected HTTPS_PROXY + CA env. */
  async function fetchInSandbox(
    box: Awaited<ReturnType<typeof createHostSandbox>>,
    url: string,
    body: object = {},
    extraEnv?: Record<string, string>,
  ) {
    const script = `const r = await fetch(${JSON.stringify(url)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }); process.stdout.write(String(r.status) + '\\n' + await r.text());`
    const result = await box.exec(`node -e ${JSON.stringify(script)}`, {
      ...(extraEnv ? { env: extraEnv } : {}),
    })
    assert.equal(result.exitCode, 0, `sandbox fetch failed: ${result.stderr}`)
    const [statusLine, ...rest] = result.stdout.split('\n')
    return { status: Number(statusLine), body: rest.join('\n') }
  }

  test('captures claude-code model-call telemetry over HTTPS and flows into trajectory, llmCalls, timeSplit.modelMs, and LLM agentSpans', async () => {
    const upstream = await startMockHttps((req, res) => {
      if (req.url === '/v1/messages') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            id: 'msg_1',
            model: 'claude-sonnet-5-5-20260101',
            usage: {
              input_tokens: 120,
              cache_read_input_tokens: 300,
              cache_creation_input_tokens: 20,
              output_tokens: 45,
            },
          }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end('opaque-ok')
    })

    const parent = await makeTemp('reeval-host-claude-proxy-')
    const sharedCache = await makeTemp('reeval-host-claude-cache-')
    const descriptor = claudeCode({ model: 'claude-sonnet-5-5' })
    const box = await createHostSandbox(host({ dir: parent }), {
      env: { NO_PROXY: 'internal.corp' },
      egress: ALLOW_ALL,
      harness: descriptor,
      brokering: brokeringFor(descriptor),
      keychainTrust: agentOf(descriptor)?.keychainTrust,
      cacheDir: sharedCache,
      upstreamCA: upstream.ca,
      lookup: upstream.lookup,
    })
    try {
      // Proxy env is injected, NO_PROXY preserves loopback and merges user entries, and CA bundle exists.
      const envCheck = await box.exec(
        'printf "%s|%s|%s|%s" "$HTTPS_PROXY" "$NODE_USE_ENV_PROXY" "$NO_PROXY" "$SSL_CERT_FILE"',
      )
      const [proxyUrl, useEnvProxy, noProxy, sslCertFile] = envCheck.stdout.split('|')
      assert.match(proxyUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.equal(useEnvProxy, '1')
      assert.equal(noProxy, 'localhost,127.0.0.1,::1,[::1],internal.corp')
      assert.ok(sslCertFile && existsSync(sslCertFile))
      assert.equal(box.traffic, undefined, 'host() keeps egress.recorded false')

      const turnStart = Date.now() - 50
      const res = await fetchInSandbox(
        box,
        `https://api.anthropic.com:${upstream.port}/v1/messages`,
        {
          model: 'claude-sonnet-5-5',
          tools: [{ name: 'bash' }, { name: 'edit' }],
        },
      )
      assert.equal(res.status, 200)

      // A non-model host is tunneled opaque (verified with upstream CA only, NOT proxy CA).
      const upstreamCaFile = join(parent, 'upstream-only-ca.pem')
      await writeFile(upstreamCaFile, upstream.ca)
      const opaque = await fetchInSandbox(
        box,
        `https://opaque.example.test:${upstream.port}/ping`,
        {},
        { NODE_EXTRA_CA_CERTS: upstreamCaFile },
      )
      assert.equal(opaque.status, 200)
      assert.equal(opaque.body, 'opaque-ok')

      const calls = box.modelCalls?.() ?? []
      assert.equal(calls.length, 1)
      assert.equal(calls[0]?.request, 'POST api.anthropic.com/v1/messages')
      assert.equal(calls[0]?.status, 200)
      assert.equal(calls[0]?.model, 'claude-sonnet-5-5-20260101')
      assert.equal(calls[0]?.tools, 2)
      assert.deepEqual(calls[0]?.usage, {
        input: 120,
        output: 45,
        cacheRead: 300,
        cacheWrite: 20,
        reasoning: null,
      })

      const turnEnd = Date.now() + 50
      const evalRecord: EvalRecord = {
        outcome: 'pass',
        startedAt: new Date(turnStart).toISOString(),
        turns: [
          {
            prompt: 'Fix the bug',
            status: 'completed',
            durationMs: turnEnd - turnStart,
            startedAt: new Date(turnStart).toISOString(),
            text: 'Fixed.',
            model: 'claude-sonnet-5-5',
            usage: { input: 120, output: 45, cacheRead: 300, cacheWrite: 20, reasoning: null },
            trajectory: [
              {
                ts: new Date(turnStart + 5).toISOString(),
                type: 'tool',
                atMs: 5,
                tool: 'bash',
                toolCallId: 'tc_1',
                input: { command: 'ls' },
                output: 'ok',
                ok: true,
                durationMs: 10,
              },
            ],
          },
        ],
        timings: { setupMs: 10, agentMs: turnEnd - turnStart, diffMs: 5, checksMs: 5, judgeMs: 0 },
        checks: [],
        judgements: [],
      }
      const trial = {
        record: evalRecord,
        spec: {
          agent: descriptor,
          egress: ALLOW_ALL,
          environment: { name: 'default' },
        },
        env: { plugins: [] },
        turnSteps: new Map(),
      }

      recordEgress(trial as never, box)
      assert.equal(evalRecord.egress?.recorded, false)
      assert.deepEqual(evalRecord.servedModels, ['claude-sonnet-5-5-20260101'])

      await box.destroy()
      recordTimeline(trial as never, box)

      const modelCallEvents = evalRecord.turns[0]?.trajectory.filter((e) => e.type === 'model-call')
      assert.equal(modelCallEvents?.length, 1)
      assert.equal(modelCallEvents?.[0]?.model, 'claude-sonnet-5-5-20260101')
      assert.equal(modelCallEvents?.[0]?.role, 'main')
      assert.equal(llmCalls(evalRecord.turns), 1)
      assert.ok((evalRecord.timeSplit?.modelMs ?? 0) >= 0)

      // Agent spans (spans.jsonl / OTel LLM spans) emit a `chat <model>` LLM span for the model call.
      const spans = agentSpans({
        runId: 'run-host-claude',
        evalId: 'e1',
        key: 'claude-code-host/e1/host#1',
        cell: 'claude-code-host',
        n: 1,
        harness: descriptor,
        record: evalRecord,
      })
      const llmSpan = spans.find((s) => s.attributes?.['openinference.span.kind'] === 'LLM')
      assert.ok(llmSpan, 'expected an LLM chat span in agentSpans')
      assert.equal(llmSpan.name, 'chat claude-sonnet-5-5-20260101')
      assert.equal(llmSpan.attributes?.['gen_ai.operation.name'], 'chat')
      assert.equal(llmSpan.attributes?.['gen_ai.response.model'], 'claude-sonnet-5-5-20260101')
      assert.equal(llmSpan.attributes?.['gen_ai.usage.input_tokens'], 440)
      assert.equal(llmSpan.attributes?.['gen_ai.usage.output_tokens'], 45)
      assert.equal(llmSpan.attributes?.['http.response.status_code'], 200)
      assert.equal(llmSpan.attributes?.['reeval.model_call.role'], 'main')

      // Full run assembly preserves llmCalls, servedModels, and trajectory.jsonl model-call entries.
      const stagingDir = await makeTemp('reeval-host-claude-stage-')
      const evalId = 'e1'
      const cellKey = 'claude-code-host'
      const key = trialKey(evalId, cellKey, 1)
      await mkdir(join(stagingDir, 'evals'), { recursive: true })
      await writeFile(join(stagingDir, 'evals', recordFileName(key)), JSON.stringify(evalRecord))
      const config = await resolveConfig(
        { agents: descriptor, sandbox: host(), egress: 'allow-all' },
        parent,
        'reeval.config.ts',
      )
      const assembled = await assembleRun({
        ctx: {
          runId: 'run-host-claude',
          root: parent,
          stagingDir,
          config,
          suite: null,
          concurrency: 1,
        } as never,
        engine: {
          unhandledErrors: [],
          evals: [
            {
              id: evalId,
              key,
              file: 'e.eval.ts',
              group: [],
              name: 'host claude-code',
              state: 'passed',
              durationMs: turnEnd - turnStart,
              errors: [],
              formattedErrors: [],
              meta: undefined,
              trial: {
                key,
                n: 1,
                cell: { key: cellKey, name: cellKey, label: cellKey },
                agent: descriptor,
                sandbox: host(),
                egress: ALLOW_ALL,
                tags: [],
                gates: [],
                plan: { excluded: false },
              } as never,
            },
          ],
        } as never,
        startedAt: new Date(turnStart),
        endedAt: new Date(turnEnd),
        interrupted: false,
        budgetReached: false,
        plan: {
          cells: [],
          evals: [],
          trials: 1,
          budget: {},
          estimateMs: 0,
          sandboxes: [host()],
          sandboxWarnings: [],
        } as never,
        author: 'tester',
        reeval: '0.0.0',
        runtime: { name: 'node', version: process.version },
        language: { name: 'typescript' },
        enginePackages: {},
        sandbox: { images: [] } as never,
        git: null,
        worktreePatch: null,
        lockfiles: [],
        runner: { kind: 'local', hostHash: 'test' },
      })
      const assembledTrial = assembled.record.evals[0]?.trials[0]
      assert.ok(assembledTrial)
      assert.equal(assembledTrial.activity.llmCalls, 1)
      assert.deepEqual(assembledTrial.servedModels, ['claude-sonnet-5-5-20260101'])
      const trajPath = assembledTrial.finalState.files.trajectory?.path
      assert.ok(trajPath)
      const trajBytes = assembled.artifacts.get(trajPath)
      assert.ok(trajBytes)
      const modelLines = new TextDecoder()
        .decode(trajBytes)
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((e) => e.type === 'model-call')
      assert.equal(modelLines.length, 1)
      assert.equal(modelLines[0]?.model, 'claude-sonnet-5-5-20260101')
    } finally {
      await box.destroy()
      await upstream.close()
    }
  })

  test('captures model-call telemetry for claude-code (vercel), codex, cursor, opencode (openrouter), pi, antigravity, goose, and grok-build on linux', async () => {
    let cursorStreamRes: import('node:http').ServerResponse | undefined
    const upstream = await startMockHttps((req, res) => {
      if (req.url === '/v1/messages') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            model: 'claude-haiku-5-5-20260101',
            usage: { input_tokens: 15, output_tokens: 8 },
          }),
        )
        return
      }
      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            model: 'gpt-5.6-luna',
            reasoning: { effort: 'medium' },
            usage: { input_tokens: 30, output_tokens: 12 },
          }),
        )
        return
      }
      if (req.url === '/agent.v1.AgentService/RunSSE') {
        cursorStreamRes = res
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"ok":true}\n\n')
        res.end()
        return
      }
      if (req.url === '/api/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            model: 'anthropic/claude-haiku-4.5',
            provider: 'Anthropic',
            usage: { prompt_tokens: 40, completion_tokens: 16, cost: 0.0042 },
          }),
        )
        return
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            model: 'grok-4.6',
            usage: { prompt_tokens: 25, completion_tokens: 10 },
          }),
        )
        return
      }
      if (req.url?.startsWith('/v1beta/models/gemini-3.8-flash:streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            modelVersion: 'gemini-3.8-flash',
            usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 22 },
          }),
        )
        return
      }
      res.writeHead(404).end()
    })

    try {
      const cases = [
        {
          name: 'claude-code (vercel)',
          descriptor: claudeCode({ model: 'claude-haiku-5-5', gateway: 'vercel' }),
          host: 'ai-gateway.vercel.sh',
          path: '/v1/messages',
          expectedModel: 'claude-haiku-5-5-20260101',
          expectedInput: 15,
          expectedOutput: 8,
        },
        {
          name: 'codex',
          descriptor: codex({ model: 'gpt-5.6-luna' }),
          host: 'api.openai.com',
          path: '/v1/responses',
          expectedModel: 'gpt-5.6-luna[effort=medium]',
          expectedInput: 30,
          expectedOutput: 12,
        },
        {
          name: 'cursor',
          descriptor: cursor({ model: 'composer-2.5' }),
          host: 'api2.cursor.sh',
          path: '/agent.v1.AgentService/RunSSE',
          expectedModel: null,
          expectedStream: true,
        },
        {
          name: 'opencode (openrouter)',
          descriptor: opencode({ model: 'anthropic/claude-haiku-4.5', gateway: 'openrouter' }),
          host: 'openrouter.ai',
          path: '/api/v1/chat/completions',
          expectedModel: 'anthropic/claude-haiku-4.5',
          expectedInput: 40,
          expectedOutput: 16,
          expectedUpstream: 'Anthropic',
          expectedCost: 0.0042,
        },
        {
          name: 'pi',
          descriptor: pi({ model: 'xai/grok-4.6' }),
          host: 'api.x.ai',
          path: '/v1/responses',
          expectedModel: 'gpt-5.6-luna',
          expectedInput: 30,
          expectedOutput: 12,
        },
        {
          name: 'antigravity',
          descriptor: antigravity({ model: 'gemini-3.8-flash' }),
          host: 'generativelanguage.googleapis.com',
          path: '/v1beta/models/gemini-3.8-flash:streamGenerateContent',
          expectedModel: 'gemini-3.8-flash',
          expectedInput: 55,
          expectedOutput: 22,
        },
        {
          name: 'goose',
          descriptor: goose({ model: 'openai/gpt-5.4-mini' }),
          host: 'api.openai.com',
          path: '/v1/chat/completions',
          expectedModel: 'grok-4.6',
          expectedInput: 25,
          expectedOutput: 10,
        },
        {
          name: 'grok-build',
          descriptor: grokBuild({ model: 'grok-4.6' }),
          host: 'api.x.ai',
          path: '/v1/chat/completions',
          expectedModel: 'grok-4.6',
          expectedInput: 25,
          expectedOutput: 10,
        },
      ] as const

      for (const c of cases) {
        const parent = await makeTemp('reeval-host-matrix-')
        const sharedCache = await makeTemp('reeval-host-matrix-cache-')
        const box = await createHostSandbox(host({ dir: parent }), {
          env: {},
          egress: ALLOW_ALL,
          harness: c.descriptor,
          brokering: brokeringFor(c.descriptor),
          keychainTrust: agentOf(c.descriptor)?.keychainTrust,
          platform: 'linux',
          cacheDir: sharedCache,
          upstreamCA: upstream.ca,
          lookup: upstream.lookup,
        })
        try {
          const res = await fetchInSandbox(box, `https://${c.host}:${upstream.port}${c.path}`, {
            tools: [{ name: 'bash' }],
          })
          assert.equal(res.status, 200, c.name)
          const calls = box.modelCalls?.() ?? []
          assert.equal(calls.length, 1, `${c.name}: expected 1 model call`)
          assert.equal(calls[0]?.model, c.expectedModel, `${c.name}: model`)
          assert.equal(calls[0]?.status, 200, `${c.name}: status`)
          if ('expectedStream' in c && c.expectedStream) {
            assert.equal(calls[0]?.stream, true, `${c.name}: stream`)
          } else {
            assert.equal(calls[0]?.usage?.input, c.expectedInput, `${c.name}: input tokens`)
            assert.equal(calls[0]?.usage?.output, c.expectedOutput, `${c.name}: output tokens`)
          }
          if ('expectedUpstream' in c) {
            assert.deepEqual(box.upstreams?.(), [{ provider: c.expectedUpstream, calls: 1 }])
            assert.equal(box.reportedCostUsd?.(), c.expectedCost)
          }
        } finally {
          await box.destroy()
        }
      }
      assert.ok(cursorStreamRes)
    } finally {
      await upstream.close()
    }
  })

  test('skips TLS MITM proxy for fx (uses fx-relay) and for macOS keychainTrust harnesses, while keeping it active for non-keychainTrust harnesses on darwin', async () => {
    const parent = await makeTemp('reeval-host-gating-')
    const sharedCache = await makeTemp('reeval-host-gating-cache-')

    const proxyFor = async (
      descriptor: Parameters<typeof brokeringFor>[0],
      platform: NodeJS.Platform,
    ) => {
      const box = await createHostSandbox(host({ dir: parent }), {
        env: {},
        egress: ALLOW_ALL,
        harness: descriptor,
        brokering: brokeringFor(descriptor),
        keychainTrust: agentOf(descriptor)?.keychainTrust,
        platform,
        cacheDir: sharedCache,
      })
      try {
        const r = await box.exec('printf "%s" "$HTTPS_PROXY"')
        return r.stdout
      } finally {
        await box.destroy()
      }
    }

    // fx uses in-process fx-relay on both platforms and must not start a competing egress proxy.
    assert.equal(await proxyFor(fx({ model: 'openai/gpt-5.5', gateway: 'vercel' }), 'linux'), '')
    assert.equal(await proxyFor(fx({ model: 'openai/gpt-5.5', gateway: 'vercel' }), 'darwin'), '')

    // keychainTrust harnesses skip MITM proxy on macOS (Security.framework ignores SSL_CERT_FILE),
    // but enable it on Linux where SSL_CERT_FILE is honored.
    for (const d of [
      codex({ model: 'gpt-5.6-luna' }),
      antigravity({ model: 'gemini-3.8-flash' }),
      goose({ model: 'openai/gpt-5.4-mini' }),
      grokBuild({ model: 'grok-4.6' }),
    ]) {
      assert.equal(await proxyFor(d, 'darwin'), '', `${d.harness} skips MITM on darwin`)
      assert.match(
        await proxyFor(d, 'linux'),
        /^http:\/\/127\.0\.0\.1:\d+$/,
        `${d.harness} runs proxy on linux`,
      )
    }

    // Non-keychainTrust harnesses run the telemetry proxy on both darwin and linux.
    for (const d of [
      claudeCode({ model: 'claude-sonnet-5-5' }),
      cursor({ model: 'composer-2.5' }),
      opencode({ model: 'anthropic/claude-haiku-4-5' }),
      pi({ model: 'xai/grok-4.6' }),
    ]) {
      assert.match(
        await proxyFor(d, 'darwin'),
        /^http:\/\/127\.0\.0\.1:\d+$/,
        `${d.harness} runs proxy on darwin`,
      )
    }
  })

  test('preserves corporate/custom CAs from baseEnv and process.env NODE_EXTRA_CA_CERTS and SSL_CERT_FILE for tunneled HTTPS calls', async () => {
    const upstream = await startMockHttps((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('corp-ca-ok')
    })
    const parent = await makeTemp('reeval-host-custom-ca-')
    const sharedCache = await makeTemp('reeval-host-custom-ca-cache-')
    const extraCa = createCertificateAuthority()
    const baseBundleFile = join(parent, 'corp-bundle.pem')
    const baseExtraCaFile = join(parent, 'base-extra-ca.pem')
    const procExtraCaFile = join(parent, 'proc-extra-ca.pem')
    await writeFile(baseBundleFile, upstream.ca)
    await writeFile(baseExtraCaFile, upstream.ca)
    await writeFile(procExtraCaFile, extraCa.cert)

    const prevProcExtraCa = process.env.NODE_EXTRA_CA_CERTS
    process.env.NODE_EXTRA_CA_CERTS = procExtraCaFile
    const descriptor = claudeCode({ model: 'claude-sonnet-5-5' })
    const box = await createHostSandbox(host({ dir: parent }), {
      env: {
        SSL_CERT_FILE: baseBundleFile,
        NODE_EXTRA_CA_CERTS: baseExtraCaFile,
      },
      egress: ALLOW_ALL,
      harness: descriptor,
      brokering: brokeringFor(descriptor),
      keychainTrust: agentOf(descriptor)?.keychainTrust,
      cacheDir: sharedCache,
      lookup: upstream.lookup,
    })
    try {
      const caPem = await readFile(join(box.stateDir, 'ca.pem'), 'utf8')
      const caBundlePem = await readFile(join(box.stateDir, 'ca-bundle.pem'), 'utf8')
      assert.ok(caPem.includes(upstream.ca.trim()), 'ca.pem preserves baseEnv.NODE_EXTRA_CA_CERTS')
      assert.ok(
        caPem.includes(extraCa.cert.trim()),
        'ca.pem preserves process.env.NODE_EXTRA_CA_CERTS',
      )
      assert.ok(
        caBundlePem.includes(upstream.ca.trim()),
        'ca-bundle.pem preserves baseEnv.SSL_CERT_FILE',
      )
      assert.ok(
        caBundlePem.includes(extraCa.cert.trim()),
        'ca-bundle.pem preserves process.env.NODE_EXTRA_CA_CERTS',
      )

      // Tunneled HTTPS request to a non-model host signed only by upstream.ca succeeds with NO env override.
      const res = await fetchInSandbox(box, `https://corp.internal.test:${upstream.port}/check`)
      assert.equal(res.status, 200)
      assert.equal(res.body, 'corp-ca-ok')
    } finally {
      if (prevProcExtraCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS
      else process.env.NODE_EXTRA_CA_CERTS = prevProcExtraCa
      await box.destroy()
      await upstream.close()
    }
  })

  test('removes CA files and shuts down proxy port on destroy() and cleans up on startup failure', async () => {
    const parent = await makeTemp('reeval-host-teardown-')
    const sharedCache = await makeTemp('reeval-host-teardown-cache-')
    const descriptor = claudeCode({ model: 'claude-sonnet-5-5' })
    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      harness: descriptor,
      brokering: brokeringFor(descriptor),
      cacheDir: sharedCache,
    })

    const envRes = await box.exec('printf "%s" "$HTTPS_PROXY"')
    const proxyPort = Number(new URL(envRes.stdout).port)
    assert.ok(proxyPort > 0)
    const caPath = join(box.stateDir, 'ca.pem')
    const caBundlePath = join(box.stateDir, 'ca-bundle.pem')
    assert.equal(existsSync(caPath), true)
    assert.equal(existsSync(caBundlePath), true)

    await box.destroy()
    // Idempotent second destroy does not throw.
    await box.destroy()

    assert.equal(existsSync(caPath), false)
    assert.equal(existsSync(caBundlePath), false)
    assert.equal(existsSync(box.stateDir), false)

    // The proxy port refuses new TCP connections once destroyed.
    await assert.rejects(
      new Promise<void>((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port: proxyPort })
        socket.once('connect', () => {
          socket.destroy()
          resolve()
        })
        socket.once('error', reject)
      }),
      (e: NodeJS.ErrnoException) => e.code === 'ECONNREFUSED',
    )

    // Startup failure after startHostTelemetryProxy succeeds cleans up base, stateDir, and CA files.
    const failParent = await makeTemp('reeval-host-startup-fail-')
    const badCacheFile = join(parent, 'not-a-directory')
    await writeFile(badCacheFile, 'file')
    await assert.rejects(
      createHostSandbox(host({ dir: failParent }), {
        env: {},
        egress: ALLOW_ALL,
        harness: descriptor,
        brokering: brokeringFor(descriptor),
        cacheDir: badCacheFile,
      }),
    )
    assert.deepEqual(await readdir(failParent), [])
  })

  test('loopback requests bypass the telemetry proxy via NO_PROXY', async () => {
    let seenUrl: string | undefined
    let seenProxyHeader: string | string[] | undefined
    const localServer = createHttpServer((req, res) => {
      seenUrl = req.url
      seenProxyHeader = req.headers['proxy-connection']
      res.writeHead(200, { 'content-type': 'text/plain' }).end('direct-loopback')
    })
    await new Promise<void>((done) => localServer.listen(0, '127.0.0.1', done))
    const localPort = (localServer.address() as AddressInfo).port

    const parent = await makeTemp('reeval-host-noproxy-')
    const sharedCache = await makeTemp('reeval-host-noproxy-cache-')
    const descriptor = claudeCode({ model: 'claude-sonnet-5-5' })
    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      harness: descriptor,
      brokering: brokeringFor(descriptor),
      cacheDir: sharedCache,
    })
    try {
      const envRes = await box.exec('printf "%s" "$HTTP_PROXY"')
      assert.match(envRes.stdout, /^http:\/\/127\.0\.0\.1:\d+$/)

      const res = await fetchInSandbox(box, `http://127.0.0.1:${localPort}/ping`)
      assert.equal(res.status, 200)
      assert.equal(res.body, 'direct-loopback')
      assert.equal(seenUrl, '/ping', 'request went directly with relative path, not proxied')
      assert.equal(seenProxyHeader, undefined)
      assert.deepEqual(box.modelCalls?.(), [])
    } finally {
      await box.destroy()
      localServer.closeAllConnections()
      await new Promise<void>((done) => localServer.close(() => done()))
    }
  })
})
