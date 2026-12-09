// `reeval try <id|url>`: pulls a shared playground eval and companion files locally without
// executing downloaded code. Covers target parsing, env override, existing TS/YAML projects vs
// fresh scaffolding, --dir/--config, pre-flight collision & symlink checks + --force, path
// traversal & case-insensitive/sensitive-file rejection, HTTP/redirect/size/network/malformed
// errors, and the printed `reeval run` command.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { CommandError } from '../src/commands.ts'
import { UsageError } from '../src/errors.ts'
import {
  DEFAULT_PLAYGROUND_URL,
  isSafeCompanionRelPath,
  isSafeEvalFilename,
  MAX_SNAPSHOT_COMPANION_FILES,
  MAX_SNAPSHOT_RESPONSE_BYTES,
  minimalTryConfigSource,
  PLAYGROUND_URL_ENV,
  PlaygroundError,
  parseSnapshotPayload,
  parseTryTarget,
  resolvePlaygroundBaseUrl,
  tryCommand,
} from '../src/try.ts'
import { pkgRoot, runCli, tempDir } from './helpers.ts'

const { name: pkg } = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))

const SAMPLE_EVAL_CODE = `import { allPass, defineEval } from '${pkg}'
import { fx } from '${pkg}/agent'
import { hasFile } from '${pkg}/graders'

export default defineEval({
  agents: [fx({ model: 'anthropic/claude-haiku-5.5' })],
  trials: 1,
  gate: allPass(),
  graders: [hasFile('hello.js', { required: true })],
  async task(c) {
    await c.send('Create hello.js.')
  },
})
`

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  const project = {
    evalFilename: 'hello-world.eval.ts',
    evalCode: SAMPLE_EVAL_CODE,
    ...((overrides.project as Record<string, unknown> | undefined) ?? {}),
  }
  return {
    schemaVersion: 1,
    kind: 'share',
    createdAt: '2026-12-08T12:00:00.000Z',
    meta: {
      exampleId: 'hello-world',
      reevalVersion: '0.34.0',
      model: 'anthropic/claude-haiku-5.5',
      runId: null,
      sourceHash: null,
    },
    artifacts: null,
    ...overrides,
    project,
  }
}

async function withMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
) {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/** An empty directory where `import '<pkg>'` resolves to this package, for dry-run verification. */
async function emptyWithPkg(name: string) {
  const dir = tempDir(name)
  await mkdir(join(dir, 'node_modules', ...pkg.split('/').slice(0, -1)), { recursive: true })
  await symlink(pkgRoot, join(dir, 'node_modules', pkg), 'dir')
  return dir
}

describe('try target parsing', () => {
  test('parses bare snapshot ids against default hosted playground URL', () => {
    const parsed = parseTryTarget('abcDEF123456', {})
    assert.deepEqual(parsed, {
      id: 'abcDEF123456',
      apiUrl: `${DEFAULT_PLAYGROUND_URL}/api/shares/abcDEF123456`,
      origin: DEFAULT_PLAYGROUND_URL,
    })
  })

  test('respects REEVAL_PLAYGROUND_URL override for bare ids and strips trailing slashes', () => {
    const parsed = parseTryTarget('share_id-0123', {
      [PLAYGROUND_URL_ENV]: 'http://127.0.0.1:8787///',
    })
    assert.deepEqual(parsed, {
      id: 'share_id-0123',
      apiUrl: 'http://127.0.0.1:8787/api/shares/share_id-0123',
      origin: 'http://127.0.0.1:8787',
    })

    const withPrefix = parseTryTarget('share_id-0123', {
      [PLAYGROUND_URL_ENV]: 'https://staging.example.com/playground/',
    })
    assert.equal(
      withPrefix.apiUrl,
      'https://staging.example.com/playground/api/shares/share_id-0123',
    )
  })

  test('parses full /s/<id> and /api/shares/<id> URLs using their own origin', () => {
    assert.deepEqual(parseTryTarget('https://try.reeval.ai/s/abcDEF123456', {}), {
      id: 'abcDEF123456',
      apiUrl: 'https://try.reeval.ai/api/shares/abcDEF123456',
      origin: 'https://try.reeval.ai',
    })
    assert.deepEqual(parseTryTarget('https://staging.reeval.ai/s/abcDEF123456/', {}), {
      id: 'abcDEF123456',
      apiUrl: 'https://staging.reeval.ai/api/shares/abcDEF123456',
      origin: 'https://staging.reeval.ai',
    })
    assert.deepEqual(parseTryTarget('http://127.0.0.1:8787/api/shares/abcDEF123456', {}), {
      id: 'abcDEF123456',
      apiUrl: 'http://127.0.0.1:8787/api/shares/abcDEF123456',
      origin: 'http://127.0.0.1:8787',
    })
  })

  test('rejects invalid ids, invalid URLs, path traversal slugs, control chars, and bad env overrides', () => {
    for (const bad of [
      '',
      '   ',
      'short',
      'a'.repeat(25),
      '../etc/passwd',
      'abc..12345',
      'abc/def12345',
      'abc\\def12345',
      'abcDEF12\u00003456',
      'abcDEF12\r\n3456',
      'abcDEF12\u001b3456',
      'abcDEF12\u007f3456',
      'file:///s/abcDEF123456',
      'javascript:alert(1)',
      'https://try.reeval.ai/',
      'https://try.reeval.ai/hello-world',
      'https://try.reeval.ai/s/bad',
      'https://try.reeval.ai/s/abcDEF123456/extra',
      'https://try.reeval.ai/s/%2e%2e%2fetcpasswd',
      'https://try.reeval.ai/s/abc%2fdef12345',
      'https://try.reeval.ai/s/abc%00def12345',
      'https://try.reeval.ai/foo/s/abcDEF123456',
    ]) {
      assert.throws(
        () => parseTryTarget(bad, {}),
        UsageError,
        `should reject ${JSON.stringify(bad)}`,
      )
    }

    for (const badEnv of [
      'not-a-url',
      'ftp://example.com',
      'https://try.reeval.ai/?q=1',
      'https://try.reeval.ai/#frag',
      'https://try.reeval.ai/\u0000',
      'https://try.reeval.ai/\n',
      'https://try.reeval.ai/\u001b',
    ]) {
      assert.throws(
        () => resolvePlaygroundBaseUrl({ [PLAYGROUND_URL_ENV]: badEnv }),
        UsageError,
        `should reject env ${JSON.stringify(badEnv)}`,
      )
    }
  })

  test('rejects URLs with credentials without echoing secrets in error messages', () => {
    assert.throws(
      () => parseTryTarget('https://alice:supersecret99@try.reeval.ai/s/abcDEF123456', {}),
      (err: unknown) =>
        err instanceof UsageError &&
        /must not include credentials/.test(err.message) &&
        !err.message.includes('supersecret99') &&
        !err.message.includes('alice'),
    )
    assert.throws(
      () => parseTryTarget('https://alice:badpass88@try.reeval.ai/not-a-share', {}),
      (err: unknown) =>
        err instanceof UsageError &&
        !err.message.includes('badpass88') &&
        !err.message.includes('alice'),
    )
    assert.throws(
      () =>
        resolvePlaygroundBaseUrl({
          [PLAYGROUND_URL_ENV]: 'https://bob:topsecret77@try.reeval.ai',
        }),
      (err: unknown) =>
        err instanceof UsageError &&
        /must not include credentials/.test(err.message) &&
        !err.message.includes('topsecret77') &&
        !err.message.includes('bob'),
    )
    assert.throws(
      () =>
        resolvePlaygroundBaseUrl({
          [PLAYGROUND_URL_ENV]: 'ftp://bob:ftppass66@try.reeval.ai',
        }),
      (err: unknown) =>
        err instanceof UsageError &&
        !err.message.includes('ftppass66') &&
        !err.message.includes('bob'),
    )
  })
})

describe('try snapshot validation and path safety', () => {
  test('accepts valid v1 snapshot with companion files and defaults missing evalFilename', () => {
    for (const validName of [
      'hello.eval.ts',
      'hello.eval.mts',
      'hello.eval.cts',
      'hello.eval.js',
      'hello.eval.mjs',
      'hello.eval.cjs',
    ]) {
      assert.equal(isSafeEvalFilename(validName), true, validName)
    }

    const parsed = parseSnapshotPayload(
      makeSnapshot({
        project: {
          evalFilename: 'skill-comparison.eval.ts',
          evalCode: SAMPLE_EVAL_CODE,
          files: {
            'project/math.mjs': 'export const add = (a, b) => a + b\n',
            'skills/changelog/SKILL.md': '# Changelog\n',
          },
        },
      }),
    )
    assert.equal(parsed.evalFilename, 'skill-comparison.eval.ts')
    assert.equal(parsed.evalCode, SAMPLE_EVAL_CODE)
    assert.deepEqual(parsed.files, {
      'project/math.mjs': 'export const add = (a, b) => a + b\n',
      'skills/changelog/SKILL.md': '# Changelog\n',
    })

    const legacy = parseSnapshotPayload({
      schemaVersion: 1,
      kind: 'share',
      createdAt: '2026-12-08T12:00:00.000Z',
      project: { evalCode: SAMPLE_EVAL_CODE },
    })
    assert.equal(legacy.evalFilename, 'hello-world.eval.ts')
    assert.deepEqual(legacy.files, {})
  })

  test('rejects malformed snapshot payloads and oversized companion file counts', () => {
    for (const bad of [
      null,
      'string',
      [],
      { schemaVersion: 2, kind: 'share', project: { evalCode: 'x' } },
      { schemaVersion: 1, kind: 'other', project: { evalCode: 'x' } },
      { schemaVersion: 1, kind: 'share', project: null },
      { schemaVersion: 1, kind: 'share', project: { evalCode: 42 } },
      { schemaVersion: 1, kind: 'share', project: { evalCode: 'x', evalFilename: 123 } },
      { schemaVersion: 1, kind: 'share', project: { evalCode: 'x', files: ['not-object'] } },
      {
        schemaVersion: 1,
        kind: 'share',
        project: { evalCode: 'x', files: { 'project/a.txt': 99 } },
      },
    ]) {
      assert.throws(() => parseSnapshotPayload(bad), CommandError)
    }

    const tooManyFiles: Record<string, string> = {}
    for (let i = 0; i <= MAX_SNAPSHOT_COMPANION_FILES; i++) {
      tooManyFiles[`project/file-${i}.txt`] = 'x'
    }
    assert.throws(
      () =>
        parseSnapshotPayload(
          makeSnapshot({
            project: {
              evalFilename: 'ok.eval.ts',
              evalCode: SAMPLE_EVAL_CODE,
              files: tooManyFiles,
            },
          }),
        ),
      (err: unknown) => err instanceof CommandError && /exceeds maximum/.test(err.message),
    )
  })

  test('rejects path traversal, non-eval filenames, case-insensitive reserved/colliding paths, and sensitive repo files', () => {
    for (const badEvalName of [
      '',
      '.',
      '..',
      '.hidden.eval.ts',
      'evil.sh',
      'index.ts',
      'notes.txt',
      '../escape.eval.ts',
      'sub/file.eval.ts',
      'sub\\file.eval.ts',
      '/abs.eval.ts',
      'C:file.eval.ts',
      'bad\u0000name.eval.ts',
      'bad\nname.eval.ts',
      'bad name.eval.ts',
    ]) {
      assert.equal(isSafeEvalFilename(badEvalName), false, badEvalName)
      assert.throws(
        () =>
          parseSnapshotPayload(
            makeSnapshot({ project: { evalFilename: badEvalName, evalCode: SAMPLE_EVAL_CODE } }),
          ),
        CommandError,
        `should reject evalFilename ${JSON.stringify(badEvalName)}`,
      )
    }

    for (const badPath of [
      '',
      '.',
      '..',
      '../escape.txt',
      'project/../../escape.txt',
      '/etc/passwd',
      '\\windows\\system32',
      'project\\math.mjs',
      'C:/evil.txt',
      'C:evil.txt',
      'project/file\u0000.txt',
      'project/file\n.txt',
      'project/',
      'project//math.mjs',
      'project/./math.mjs',
      // Reserved config/project files (exact and case-insensitive variants)
      'reeval.config.ts',
      'Reeval.config.ts',
      'REEVAL.CONFIG.TS',
      'reeval.yaml',
      'REEVAL.YAML',
      'Reeval.Yml',
      'package.json',
      'Package.json',
      'evals/sneaky.eval.ts',
      'EVALS/sneaky.eval.ts',
      '.reeval/runs/x.json',
      '.REEVAL/runs/x.json',
      'node_modules/pkg/index.js',
      'Node_Modules/pkg/index.js',
      '.playground-active-eval',
      // Sensitive repository / credential files
      '.git/hooks/pre-commit',
      '.GIT/config',
      'sub/.git/hooks/post-checkout',
      '.env',
      '.ENV',
      '.env.local',
      '.Env.Production',
      'project/.env',
      'project/.env.local',
      '.npmrc',
      '.NPMRC',
      'project/.npmrc',
    ]) {
      assert.equal(isSafeCompanionRelPath(badPath), false, badPath)
      assert.throws(
        () =>
          parseSnapshotPayload(
            makeSnapshot({
              project: {
                evalFilename: 'ok.eval.ts',
                evalCode: SAMPLE_EVAL_CODE,
                files: { [badPath]: 'evil' },
              },
            }),
          ),
        CommandError,
        `should reject companion path ${JSON.stringify(badPath)}`,
      )
    }

    // File vs directory prefix collisions (exact and case-insensitive)
    for (const colliding of [
      { a: 'file', 'a/b': 'nested' },
      { a: 'file', 'A/b': 'nested' },
      { 'project/Foo.ts': '1', 'project/foo.ts': '2' },
    ]) {
      assert.throws(
        () =>
          parseSnapshotPayload(
            makeSnapshot({
              project: {
                evalFilename: 'ok.eval.ts',
                evalCode: SAMPLE_EVAL_CODE,
                files: colliding,
              },
            }),
          ),
        CommandError,
      )
    }
  })
})

describe('reeval try command', () => {
  test('outside a project: scaffolds minimal reeval.config.ts, evals/, companion files, and plans with dry-run', async () => {
    const dir = await emptyWithPkg('try-fresh')
    const snapshot = makeSnapshot({
      project: {
        evalFilename: 'skill-comparison.eval.ts',
        evalCode: SAMPLE_EVAL_CODE,
        files: {
          'project/math.mjs': 'export const add = (a, b) => a + b\n',
          'skills/changelog/SKILL.md': '# Changelog\n',
        },
      },
    })

    await withMockServer(
      (req, res) => {
        if (req.url === '/api/shares/abcDEF123456') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(snapshot))
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'share_not_found' }))
      },
      async (baseUrl) => {
        const r = await runCli(dir, ['try', 'abcDEF123456'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(r.code, 0, r.stderr)
        assert.match(r.stdout, /Pulled snapshot abcDEF123456 into \./)
        assert.match(r.stdout, /reeval\.config\.ts/)
        assert.match(r.stdout, /evals\/skill-comparison\.eval\.ts/)
        assert.match(r.stdout, /project\/math\.mjs/)
        assert.match(r.stdout, /skills\/changelog\/SKILL\.md/)
        assert.match(r.stdout, /Run it with: reeval run evals\/skill-comparison\.eval\.ts/)

        assert.equal(
          readFileSync(join(dir, 'reeval.config.ts'), 'utf8'),
          minimalTryConfigSource(pkg),
        )
        assert.equal(
          readFileSync(join(dir, 'evals/skill-comparison.eval.ts'), 'utf8'),
          SAMPLE_EVAL_CODE,
        )
        assert.equal(
          readFileSync(join(dir, 'project/math.mjs'), 'utf8'),
          'export const add = (a, b) => a + b\n',
        )
        assert.equal(readFileSync(join(dir, 'skills/changelog/SKILL.md'), 'utf8'), '# Changelog\n')

        // The scaffolded project loads cleanly with `reeval run --dry-run`.
        const dry = await runCli(dir, [
          'run',
          '--dry-run',
          '--json',
          'evals/skill-comparison.eval.ts',
        ])
        assert.equal(dry.code, 0, dry.stderr)
        const plan = JSON.parse(dry.stdout) as { evals: Array<{ file: string }> }
        assert.equal(plan.evals.length, 1)
        assert.equal(plan.evals[0]?.file, 'evals/skill-comparison.eval.ts')
      },
    )
  })

  test('existing TS and YAML projects: leaves existing config untouched and writes eval + companions', async () => {
    const snapshot = makeSnapshot({
      project: {
        evalFilename: 'oracle.eval.ts',
        evalCode: SAMPLE_EVAL_CODE,
        files: { 'oracle/reference/clamp.mjs': 'export const clamp = (v) => v\n' },
      },
    })

    await withMockServer(
      (req, res) => {
        if (req.url === '/api/shares/tsYamlShare123') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(snapshot))
          return
        }
        res.writeHead(404)
        res.end()
      },
      async (baseUrl) => {
        for (const [configFile, content] of [
          ['reeval.config.ts', '// custom ts config\nexport default {}\n'],
          ['reeval.yaml', '# custom yaml config\ntimeout: 5m\n'],
          ['reeval.yml', '# custom yml config\ntimeout: 5m\n'],
        ] as const) {
          const dir = tempDir(`try-existing-${configFile.replaceAll('.', '-')}`)
          await writeFile(join(dir, configFile), content)

          // Pass full /s/<id> URL to verify full URL parsing end-to-end as well.
          const r = await runCli(dir, ['try', `${baseUrl}/s/tsYamlShare123`])
          assert.equal(r.code, 0, `${configFile}: ${r.stderr}`)
          assert.match(r.stdout, new RegExp(`kept existing ${configFile.replaceAll('.', '\\.')}`))
          assert.match(r.stdout, /Run it with: reeval run evals\/oracle\.eval\.ts/)
          assert.equal(readFileSync(join(dir, configFile), 'utf8'), content)
          if (configFile !== 'reeval.config.ts') {
            assert.equal(existsSync(join(dir, 'reeval.config.ts')), false)
          }
          assert.equal(readFileSync(join(dir, 'evals/oracle.eval.ts'), 'utf8'), SAMPLE_EVAL_CODE)
          assert.equal(
            readFileSync(join(dir, 'oracle/reference/clamp.mjs'), 'utf8'),
            'export const clamp = (v) => v\n',
          )
        }
      },
    )
  })

  test('supports --dir (including spaces and existing configs) and handles ENOTDIR cleanly', async () => {
    const parent = tempDir('try-dir-parent')
    await writeFile(join(parent, 'reeval.config.ts'), '// parent config\n')
    await writeFile(join(parent, 'not-a-dir.txt'), 'plain file\n')
    const snapshot = makeSnapshot()

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(snapshot))
      },
      async (baseUrl) => {
        const r = await runCli(parent, [
          'try',
          `${baseUrl}/s/dirTarget1234`,
          '--dir',
          'pulled-demo',
        ])
        assert.equal(r.code, 0, r.stderr)
        assert.match(r.stdout, /Pulled snapshot dirTarget1234 into pulled-demo/)
        assert.match(
          r.stdout,
          /Run it with: cd pulled-demo && reeval run evals\/hello-world\.eval\.ts/,
        )
        assert.equal(existsSync(join(parent, 'pulled-demo/reeval.config.ts')), true)
        assert.equal(existsSync(join(parent, 'pulled-demo/evals/hello-world.eval.ts')), true)
        assert.equal(existsSync(join(parent, 'evals/hello-world.eval.ts')), false)

        // --dir with spaces is shell-quoted in the printed hint.
        const spaced = await runCli(parent, [
          'try',
          `${baseUrl}/s/dirTarget1234`,
          '--dir',
          'my demo dir',
        ])
        assert.equal(spaced.code, 0, spaced.stderr)
        assert.match(
          spaced.stdout,
          /Run it with: cd 'my demo dir' && reeval run evals\/hello-world\.eval\.ts/,
        )

        // When --dir points to a directory that already has a YAML config, leave it untouched.
        const yamlSub = join(parent, 'yaml-sub')
        await mkdir(yamlSub, { recursive: true })
        await writeFile(join(yamlSub, 'reeval.yaml'), 'timeout: 2m\n')
        const r2 = await runCli(parent, ['try', `${baseUrl}/s/dirTarget1234`, '--dir', 'yaml-sub'])
        assert.equal(r2.code, 0, r2.stderr)
        assert.match(r2.stdout, /kept existing reeval\.yaml/)
        assert.equal(readFileSync(join(yamlSub, 'reeval.yaml'), 'utf8'), 'timeout: 2m\n')
        assert.equal(existsSync(join(yamlSub, 'reeval.config.ts')), false)
        assert.equal(existsSync(join(yamlSub, 'evals/hello-world.eval.ts')), true)

        // --dir under an existing file (ENOTDIR) exits 2 cleanly instead of crashing.
        const enotdir = await runCli(parent, [
          'try',
          `${baseUrl}/s/dirTarget1234`,
          '--dir',
          'not-a-dir.txt/sub',
        ])
        assert.equal(enotdir.code, 2)
        assert.match(enotdir.stderr, /not a directory/)
      },
    )
  })

  test('handles --config pointing to a directory or custom config filename', async () => {
    const parent = tempDir('try-config-flag')
    const sub = join(parent, 'nested')
    await mkdir(sub, { recursive: true })
    await writeFile(join(parent, 'custom.config.ts'), 'export default {}\n')
    await writeFile(join(sub, 'my custom.yaml'), 'timeout: 5m\n')
    const snapshot = makeSnapshot()

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(snapshot))
      },
      async (baseUrl) => {
        // --config pointing to a directory must fail cleanly (exit 2) and never write into parent dir.
        const dirConfig = await runCli(sub, ['try', `${baseUrl}/s/cfgFlag123456`, '--config', '.'])
        assert.equal(dirConfig.code, 2)
        assert.match(dirConfig.stderr, /not a file/)
        assert.equal(existsSync(join(parent, 'evals/hello-world.eval.ts')), false)

        // --config pointing to a custom config filename in cwd includes --config in the run hint.
        const customLocal = await runCli(parent, [
          'try',
          `${baseUrl}/s/cfgFlag123456`,
          '--config',
          'custom.config.ts',
        ])
        assert.equal(customLocal.code, 0, customLocal.stderr)
        assert.match(customLocal.stdout, /kept existing custom\.config\.ts/)
        assert.match(
          customLocal.stdout,
          /Run it with: reeval run --config custom\.config\.ts evals\/hello-world\.eval\.ts/,
        )
        assert.equal(existsSync(join(parent, 'reeval.config.ts')), false)

        // --config pointing to a custom config filename in a subdirectory includes cd + --config.
        const customSub = await runCli(parent, [
          'try',
          `${baseUrl}/s/cfgFlag123456`,
          '--config',
          'nested/my custom.yaml',
        ])
        assert.equal(customSub.code, 0, customSub.stderr)
        assert.match(
          customSub.stdout,
          /Run it with: cd nested && reeval run --config 'my custom\.yaml' evals\/hello-world\.eval\.ts/,
        )
      },
    )
  })

  test('from a subdirectory of an existing project: writes into ancestor project root', async () => {
    const root = tempDir('try-subdir-root')
    const sub = join(root, 'packages', 'app')
    await mkdir(sub, { recursive: true })
    await writeFile(join(root, 'reeval.yaml'), 'timeout: 5m\n')
    const snapshot = makeSnapshot()

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(snapshot))
      },
      async (baseUrl) => {
        const r = await runCli(sub, ['try', 'subdirId12345'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(r.code, 0, r.stderr)
        assert.match(r.stdout, /kept existing reeval\.yaml/)
        assert.match(r.stdout, /Run it with: reeval run evals\/hello-world\.eval\.ts/)
        assert.equal(existsSync(join(root, 'evals/hello-world.eval.ts')), true)
        assert.equal(existsSync(join(sub, 'evals/hello-world.eval.ts')), false)
      },
    )
  })

  test('refuses symlinks at target paths or ancestor dirs even with --force', async () => {
    const outside = tempDir('try-symlink-outside')
    const victimFile = join(outside, 'victim.txt')
    await writeFile(victimFile, 'untouched\n')
    const outsideDir = join(outside, 'dir')
    await mkdir(outsideDir, { recursive: true })

    const snapshot = makeSnapshot({
      project: {
        evalFilename: 'hello-world.eval.ts',
        evalCode: '// overwritten?\n',
        files: { 'project/target.txt': 'evil\n' },
      },
    })

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(snapshot))
      },
      async (baseUrl) => {
        // 1. Live symlink at target file path -> refused with and without --force
        const dirLive = tempDir('try-symlink-live')
        await writeFile(join(dirLive, 'reeval.yaml'), 'timeout: 5m\n')
        await mkdir(join(dirLive, 'project'), { recursive: true })
        await symlink(victimFile, join(dirLive, 'project/target.txt'))

        for (const extra of [[], ['--force']]) {
          const r = await runCli(dirLive, ['try', `${baseUrl}/s/symTest123456`, ...extra])
          assert.equal(r.code, 2, `live symlink ${extra.join(' ')}`)
          assert.match(r.stderr, /symbolic link/)
          assert.equal(readFileSync(victimFile, 'utf8'), 'untouched\n')
          assert.equal(existsSync(join(dirLive, 'evals/hello-world.eval.ts')), false)
        }

        // 2. Dangling symlink at target file path -> refused with --force
        const dirDangling = tempDir('try-symlink-dangling')
        await writeFile(join(dirDangling, 'reeval.yaml'), 'timeout: 5m\n')
        await mkdir(join(dirDangling, 'evals'), { recursive: true })
        const danglingTarget = join(outside, 'created-via-dangling.ts')
        await symlink(danglingTarget, join(dirDangling, 'evals/hello-world.eval.ts'))

        const rDangling = await runCli(dirDangling, [
          'try',
          `${baseUrl}/s/symTest123456`,
          '--force',
        ])
        assert.equal(rDangling.code, 2)
        assert.match(rDangling.stderr, /symbolic link/)
        assert.equal(existsSync(danglingTarget), false)

        // 3. Symlinked ancestor directory (`evals` -> outsideDir) -> refused with --force
        const dirAncestor = tempDir('try-symlink-ancestor')
        await writeFile(join(dirAncestor, 'reeval.yaml'), 'timeout: 5m\n')
        await symlink(outsideDir, join(dirAncestor, 'evals'), 'dir')

        const rAncestor = await runCli(dirAncestor, [
          'try',
          `${baseUrl}/s/symTest123456`,
          '--force',
        ])
        assert.equal(rAncestor.code, 2)
        assert.match(rAncestor.stderr, /symbolic link/)
        assert.equal(existsSync(join(outsideDir, 'hello-world.eval.ts')), false)
      },
    )
  })

  test('refuses conflicting --dir + --config and directory/non-directory path clashes', async () => {
    const dir = tempDir('try-dir-clash')
    await mkdir(join(dir, 'evals', 'hello-world.eval.ts'), { recursive: true })
    const snapshot = makeSnapshot()

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(snapshot))
      },
      async (baseUrl) => {
        const both = await runCli(dir, [
          'try',
          'clashId123456',
          '--dir',
          'out',
          '--config',
          'reeval.config.ts',
        ])
        assert.equal(both.code, 2)
        assert.match(both.stderr, /either --dir or --config/)

        // Existing directory at eval target path fails even with --force and writes nothing.
        const dirClash = await runCli(dir, ['try', 'clashId123456', '--force'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(dirClash.code, 2)
        assert.match(dirClash.stderr, /directory already exists/)
        assert.equal(existsSync(join(dir, 'reeval.config.ts')), false)
      },
    )
  })

  test('pre-flight collision check writes nothing without --force, lists all conflicts, and --force overwrites', async () => {
    const dir = tempDir('try-collision')
    await writeFile(join(dir, 'reeval.yaml'), 'timeout: 10m\n')
    await mkdir(join(dir, 'evals'), { recursive: true })
    await writeFile(join(dir, 'evals/hello-world.eval.ts'), '// original eval\n')
    await mkdir(join(dir, 'project'), { recursive: true })
    await writeFile(join(dir, 'project/existing.txt'), 'original companion\n')

    const snapshot = makeSnapshot({
      project: {
        evalFilename: 'hello-world.eval.ts',
        evalCode: '// new eval\n',
        files: {
          'project/existing.txt': 'new companion\n',
          'project/brand-new.txt': 'should not be written on conflict\n',
        },
      },
    })

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(snapshot))
      },
      async (baseUrl) => {
        const fail = await runCli(dir, ['try', 'collide12345'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(fail.code, 2)
        assert.match(fail.stderr, /evals\/hello-world\.eval\.ts/)
        assert.match(fail.stderr, /project\/existing\.txt/)
        assert.match(fail.stderr, /--force/)
        assert.match(fail.stderr, /Nothing was written/)
        // Pre-flight check must leave EVERY file untouched, including non-colliding files.
        assert.equal(
          readFileSync(join(dir, 'evals/hello-world.eval.ts'), 'utf8'),
          '// original eval\n',
        )
        assert.equal(
          readFileSync(join(dir, 'project/existing.txt'), 'utf8'),
          'original companion\n',
        )
        assert.equal(existsSync(join(dir, 'project/brand-new.txt')), false)

        // With --force, colliding eval + companions overwrite while existing reeval.yaml stays untouched.
        const forced = await runCli(dir, ['try', 'collide12345', '--force'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(forced.code, 0, forced.stderr)
        assert.match(forced.stdout, /evals\/hello-world\.eval\.ts \(overwritten\)/)
        assert.match(forced.stdout, /project\/existing\.txt \(overwritten\)/)
        assert.equal(readFileSync(join(dir, 'reeval.yaml'), 'utf8'), 'timeout: 10m\n')
        assert.equal(existsSync(join(dir, 'reeval.config.ts')), false)
        assert.equal(readFileSync(join(dir, 'evals/hello-world.eval.ts'), 'utf8'), '// new eval\n')
        assert.equal(readFileSync(join(dir, 'project/existing.txt'), 'utf8'), 'new companion\n')
        assert.equal(
          readFileSync(join(dir, 'project/brand-new.txt'), 'utf8'),
          'should not be written on conflict\n',
        )
      },
    )
  })

  test('never executes downloaded TypeScript (pull-only guarantee)', async () => {
    const dir = tempDir('try-pull-only')
    const marker = join(dir, 'executed.txt')
    const sideEffectCode = `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'ran')\nthrow new Error('should never execute')\n`

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(
            makeSnapshot({ project: { evalFilename: 'danger.eval.ts', evalCode: sideEffectCode } }),
          ),
        )
      },
      async (baseUrl) => {
        const r = await runCli(dir, ['try', 'pullOnly1234'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(r.code, 0, r.stderr)
        assert.equal(existsSync(marker), false)
        assert.equal(readFileSync(join(dir, 'evals/danger.eval.ts'), 'utf8'), sideEffectCode)
      },
    )
  })

  test('returns clear errors for 404, non-404 4xx, 5xx, oversized responses, redirects, network errors, and malformed JSON', async () => {
    const dir = tempDir('try-errors')

    // Missing arg -> exit 2
    const missing = await runCli(dir, ['try'])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /requires a snapshot id or URL/)

    // Invalid ID -> exit 2
    const invalid = await runCli(dir, ['try', '../bad'])
    assert.equal(invalid.code, 2)
    assert.match(invalid.stderr, /Invalid playground snapshot id/)

    await withMockServer(
      (req, res) => {
        if (req.url === '/api/shares/missing12345') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'share_not_found' }))
          return
        }
        if (req.url === '/api/shares/rateLim12345') {
          res.writeHead(429, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'rate_limited' }))
          return
        }
        if (req.url === '/api/shares/serverErr123') {
          res.writeHead(502, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'snapshot_corrupt' }))
          return
        }
        if (req.url === '/api/shares/crossRedir12') {
          res.writeHead(302, { location: 'https://evil.example/api/shares/crossRedir12' })
          res.end()
          return
        }
        if (req.url === '/api/shares/loopRedir123') {
          res.writeHead(302, { location: 'http://127.0.0.1:1/secret' })
          res.end()
          return
        }
        if (req.url === '/api/shares/tooBigHdr123') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': String(MAX_SNAPSHOT_RESPONSE_BYTES + 1024),
          })
          res.end('{}')
          return
        }
        if (req.url === '/api/shares/tooBigStream') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('x'.repeat(MAX_SNAPSHOT_RESPONSE_BYTES + 1024))
          return
        }
        if (req.url === '/api/shares/badJson12345') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{not-json')
          return
        }
        if (req.url === '/api/shares/traversal123') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify(
              makeSnapshot({
                project: {
                  evalFilename: 'ok.eval.ts',
                  evalCode: SAMPLE_EVAL_CODE,
                  files: { '../escape.txt': 'nope' },
                },
              }),
            ),
          )
          return
        }
        res.writeHead(404)
        res.end()
      },
      async (baseUrl) => {
        const notFound = await runCli(dir, ['try', 'missing12345'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(notFound.code, 2)
        assert.match(notFound.stderr, /not found or has expired/)

        const rateLimited = await runCli(dir, ['try', 'rateLim12345'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(rateLimited.code, 2)
        assert.match(rateLimited.stderr, /HTTP 429/)

        const serverErr = await runCli(dir, ['try', 'serverErr123'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(serverErr.code, 3)
        assert.match(serverErr.stderr, /HTTP 502/)

        const crossRedir = await runCli(dir, ['try', 'crossRedir12'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(crossRedir.code, 2)
        assert.match(crossRedir.stderr, /cross-origin redirect/)

        const loopRedir = await runCli(dir, ['try', 'loopRedir123'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(loopRedir.code, 2)
        assert.match(loopRedir.stderr, /cross-origin redirect/)

        const tooBigHdr = await runCli(dir, ['try', 'tooBigHdr123'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(tooBigHdr.code, 2)
        assert.match(tooBigHdr.stderr, /exceeds maximum allowed size/)

        const tooBigStream = await runCli(dir, ['try', 'tooBigStream'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(tooBigStream.code, 2)
        assert.match(tooBigStream.stderr, /exceeds maximum allowed size/)

        const badJson = await runCli(dir, ['try', 'badJson12345'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(badJson.code, 2)
        assert.match(badJson.stderr, /not valid JSON/)

        const traversal = await runCli(dir, ['try', 'traversal123'], {
          env: { [PLAYGROUND_URL_ENV]: baseUrl },
        })
        assert.equal(traversal.code, 2)
        assert.match(traversal.stderr, /Unsafe companion file path/)
        assert.equal(existsSync(join(dir, 'evals/ok.eval.ts')), false)
      },
    )

    // Network failure (unit-level with rejecting fetch) -> PlaygroundError (exit 3 via CLI)
    await assert.rejects(
      () =>
        tryCommand({}, ['netFail12345'], {
          cwd: dir,
          out: () => {},
          env: { [PLAYGROUND_URL_ENV]: 'http://127.0.0.1:1' },
          fetch: async () => {
            throw new TypeError('fetch failed: ECONNREFUSED')
          },
        }),
      (err: unknown) =>
        err instanceof PlaygroundError && /Could not reach playground/.test(err.message),
    )

    // Network failure via CLI subprocess against an unreachable loopback port -> exit 3
    const unreachable = await runCli(dir, ['try', 'netFail12345'], {
      env: { [PLAYGROUND_URL_ENV]: 'http://127.0.0.1:1' },
    })
    assert.equal(unreachable.code, 3)
    assert.match(unreachable.stderr, /Could not reach playground/)
  })
})
