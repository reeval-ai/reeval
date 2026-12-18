// Tests for `reeval sessions` insights: scrubbed error signatures, per-turn capture, command
// fingerprints, friction, thrash, long turns and token usage.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { isFailed } from '../src/sessions/calls.ts'
import { storeCursorUsage } from '../src/sessions/cursor-usage.ts'
import {
  deleteSessions,
  getSession,
  listRepoRoots,
  listSessionEvents,
  listTurnsForSessions,
  openSessionsDb,
  SESSION_TIME_RULES,
  upsertSessionWithEvents,
} from '../src/sessions/db.ts'
import {
  computeSessionsInsights,
  FALLBACK_LONG_TURN_MS,
  findSessionThrash,
  fingerprintCommand,
  MIN_LONG_TURN_MS,
} from '../src/sessions/insights.ts'
import { scrubErrorSignature } from '../src/sessions/paths.ts'
import {
  buildSessionsReport,
  formatSessionsMarkdown,
  formatSessionsReport,
} from '../src/sessions/report.ts'
import { foldSubagentTokensIntoTurns } from '../src/sessions/subagents.ts'
import { parseTranscriptJsonl } from '../src/sessions/transcript.ts'
import type { NormalizedEvent, SessionRecord, SessionTurnRecord } from '../src/sessions/types.ts'
import {
  type SessionsHome,
  scan,
  sessionsHome,
  writeClaudeSession,
  writeCursorStore,
} from './support/sessions.ts'

const dirs: string[] = []
// Sessions price from the bundled table only: no fetch, and no models.dev copy from this machine.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
let savedDbEnv: string | undefined
let h: SessionsHome

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-insights-db-'))
  dirs.push(dbDir)
  process.env.REEVAL_SESSIONS_DB = join(dbDir, 'sessions.db')
  h = sessionsHome()
  dirs.push(h.home)
  h.env.REEVAL_SESSIONS_DB = process.env.REEVAL_SESSIONS_DB
})

afterEach(() => {
  if (savedDbEnv === undefined) delete process.env.REEVAL_SESSIONS_DB
  else process.env.REEVAL_SESSIONS_DB = savedDbEnv
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-insights-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
}

function writeJsonl(path: string, rows: readonly unknown[]): string {
  writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
  return path
}

function session(overrides: Partial<SessionRecord> & { sessionId: string }): SessionRecord {
  return {
    repoRoot: '/repo',
    worktreePath: null,
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    title: null,
    startedAt: '2026-12-01T10:00:00Z',
    endedAt: null,
    durationMs: null,
    gitSha: null,
    gitBranch: null,
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: null,
    bundleHashStart: null,
    bundleHashEnd: null,
    bundleModified: false,
    eagerTokens: 0,
    lazyTokensAvailable: 0,
    lazyTokensRead: 0,
    toolCalls: 0,
    toolErrors: 0,
    preCompacts: 0,
    updatedAt: '2026-12-01T10:00:00Z',
    ...overrides,
  }
}

function turnRow(turn: number, activeMs: number | null, tokens = 0): SessionTurnRecord {
  return {
    turn,
    startedAt: null,
    activeMs,
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }
}

const shell = (
  command: string,
  opts: { turn?: number; ok?: boolean; errorSig?: string; ts?: string; durationMs?: number } = {},
): NormalizedEvent => ({
  type: 'shell_exec',
  tool: 'Bash',
  ts: opts.ts ?? '2026-12-01T10:00:00Z',
  turn: opts.turn ?? 1,
  command,
  program: command.split(' ')[0] as string,
  ok: opts.ok ?? true,
  ...(opts.ok === false ? { exitCode: 1 } : {}),
  ...(opts.errorSig ? { errorSig: opts.errorSig } : {}),
  ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
})

const edit = (path: string, turn = 1): NormalizedEvent => ({
  type: 'file_edit',
  tool: 'Edit',
  ts: '2026-12-01T10:00:00Z',
  turn,
  path,
  ok: true,
})

const read = (path: string, turn = 1): NormalizedEvent => ({
  type: 'file_read',
  tool: 'Read',
  ts: '2026-12-01T10:00:00Z',
  turn,
  path,
  loadReason: 'tool_read',
  ok: true,
})

describe('scrubErrorSignature', () => {
  test('keeps the error shape and replaces every literal value with a placeholder', () => {
    assert.equal(
      scrubErrorSignature(
        'cat: /Users/alice/work/secret-proj/src/db.ts: No such file or directory',
      ),
      'cat: <path>: No such file or directory',
    )
    assert.equal(
      scrubErrorSignature("error: unknown option '--frozen'"),
      'error: unknown option <str>',
    )
    assert.equal(
      scrubErrorSignature('Exit code 1\nfatal: ambiguous argument abc1234def99: unknown revision'),
      'fatal: ambiguous argument <value>: unknown revision',
    )
    assert.equal(
      scrubErrorSignature('src/foo.ts(12,3): error TS2345: Argument of type "x" is wrong'),
      '<path>(<n>): error TS2345: Argument of type <str> is wrong',
    )
    assert.equal(
      scrubErrorSignature("TypeError: Cannot read properties of undefined (reading 'foo')"),
      'TypeError: Cannot read properties of undefined (reading <str>)',
    )
    assert.equal(
      scrubErrorSignature('npm ERR! code E404 for bob@example.com'),
      'npm ERR! code E404 for <email>',
    )
  })

  test('keeps only known error words, so names, hosts and secrets never survive', () => {
    const cases: Array<[string, string | null, string[]]> = [
      [
        'Error: getaddrinfo ENOTFOUND internal-api.corp.acme.io',
        'Error: <value> ENOTFOUND <value>',
        ['acme', 'corp', 'internal-api'],
      ],
      [
        'authentication failed for user acme_admin',
        'authentication failed for user <value>',
        ['acme_admin'],
      ],
      [
        'AssertionError: expected Jane Doe to equal John Roe',
        'AssertionError: expected <value> to equal <value>',
        ['Jane', 'Roe'],
      ],
      ['Error: cannot open C:\\Users\\russell\\a.txt', 'Error: cannot open <path>', ['russell']],
      [
        'error: aws_secret_access_key = AKIAabcdefgh1234 invalid',
        'error: <value> invalid',
        ['AKIA', 'aws_secret'],
      ],
      ['client_secret=s3cr3tvalue rejected: invalid', '<value>: invalid', ['s3cr3t']],
      ['mysql -pS3cret: access denied', '<value> -<value>: access denied', ['S3cret']],
      ['Authorization: Basic dXNlcjpwYXNzd29yZA== failed', null, []],
      ['connect failed postgres://u:pw@db.internal:5432/app', 'connect failed <url>', ['pw@']],
      [
        'cat: /Users/alice/My Projects/Merger Plan/a.ts: No such file or directory',
        'cat: <path>: No such file or directory',
        ['Merger', 'Projects'],
      ],
      [
        'Error: POST https://api.example.com/v1/x?key=abc failed token=ghp_abcdefghijklmnop0123',
        'Error: <value> <url> failed token=<value>',
        ['api.example', 'ghp_'],
      ],
    ]
    for (const [input, expected, leaks] of cases) {
      const sig = scrubErrorSignature(input)
      if (expected !== null) assert.equal(sig, expected, input)
      for (const leak of leaks) assert.equal(sig?.includes(leak) ?? false, false, `${leak} leaked`)
    }
  })

  test('returns null rather than keeping a line that is not an error', () => {
    assert.equal(
      scrubErrorSignature('Compiling 12 modules\nwarming cache\nError: Cannot find module foo'),
      'Error: Cannot find module <value>',
    )
    assert.equal(scrubErrorSignature('exit code 1\n\nsecret-value-1234'), null)
    assert.equal(scrubErrorSignature('Exit code 1'), null)
    assert.equal(scrubErrorSignature('   \n\n'), null)
    assert.equal(scrubErrorSignature('/a/b/c 42'), null)
  })

  test('clips long lines', () => {
    const sig = scrubErrorSignature(`error: ${'file missing '.repeat(40)}`) ?? ''
    assert.ok(sig.length <= 160)
    assert.ok(sig.endsWith('…'))
  })
})

describe('fingerprintCommand', () => {
  test('groups the same command with different arguments', () => {
    const a = fingerprintCommand('gh issue view 9537 --repo invertase/react-native-firebase')
    const b = fingerprintCommand('gh issue view 12 --repo reeval-ai/reeval')
    assert.equal(a, 'gh issue view <arg> --repo <arg>')
    assert.equal(a, b)
    assert.equal(fingerprintCommand('tail -50 a.log'), fingerprintCommand('tail -100 b.log'))
  })

  test('drops cd segments and env assignments, keeps each segment of a pipeline', () => {
    assert.equal(
      fingerprintCommand('cd /tmp/x && FOO=1 git log --oneline -n 400 | grep -iE "94"'),
      'git log --oneline -n <arg> ; grep -iE <arg>',
    )
  })

  test('treats programs without subcommands as taking only arguments', () => {
    assert.equal(fingerprintCommand('sed -n 280,430p packages/app/x.ts'), 'sed -n <arg>')
    assert.equal(fingerprintCommand('grep foo src/a.ts'), 'grep <arg>')
    assert.equal(fingerprintCommand('npx frog list --cwd "$X"'), 'frog list --cwd <arg>')
  })

  test('keeps subcommands after flags with values, and an interpreter’s script', () => {
    assert.equal(fingerprintCommand('pnpm test foo'), 'pnpm test <arg>')
    assert.equal(fingerprintCommand('pnpm run lint fix'), 'pnpm run lint <arg>')
    assert.equal(fingerprintCommand('git checkout main'), 'git checkout <arg>')
    assert.equal(fingerprintCommand('pnpm --filter reeval build'), 'pnpm --filter <arg> build')
    assert.notEqual(
      fingerprintCommand('pnpm --filter reeval build'),
      fingerprintCommand('pnpm --filter reeval test'),
    )
    assert.equal(fingerprintCommand('git -C /tmp/x status'), 'git -C <arg> status')
    assert.equal(fingerprintCommand('python3 scripts/a.py --x 1'), 'python3 a.py --x <arg>')
    assert.notEqual(fingerprintCommand('python a.py'), fingerprintCommand('python b.py'))
  })
})

describe('isFailed', () => {
  test('a search that finds nothing or a diff that differs is not a failure', () => {
    assert.equal(isFailed(shell('grep -r foo src', { ok: false })), false)
    assert.equal(isFailed(shell('git log | grep foo', { ok: false })), false)
    assert.equal(isFailed(shell('diff a b', { ok: false })), false)
    assert.equal(isFailed({ ...shell('grep foo', { ok: false }), exitCode: 2 }), true)
    assert.equal(isFailed(shell('grep foo | wc -l', { ok: false })), true)
    assert.equal(isFailed(shell('pnpm test', { ok: false })), true)
  })
})

describe('transcript per-turn capture and error signatures', () => {
  test('records each turn’s start, active time and tokens', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-insights-t-'))
    dirs.push(dir)
    const path = writeJsonl(join(dir, 't.jsonl'), [
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:00Z',
        message: { role: 'user', content: 'one' },
      },
      {
        type: 'assistant',
        requestId: 'r1',
        timestamp: '2026-12-01T10:00:30Z',
        message: {
          role: 'assistant',
          usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1000 },
          content: [],
        },
      },
      // Streamed duplicate of r1 must not double count.
      {
        type: 'assistant',
        requestId: 'r1',
        timestamp: '2026-12-01T10:00:31Z',
        message: {
          role: 'assistant',
          usage: { input_tokens: 100, output_tokens: 12 },
          content: [],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T11:00:00Z',
        message: { role: 'user', content: 'two' },
      },
      {
        type: 'assistant',
        requestId: 'r2',
        timestamp: '2026-12-01T11:02:00Z',
        message: {
          role: 'assistant',
          usage: { input_tokens: 5, output_tokens: 500, cache_creation_input_tokens: 50 },
          content: [],
        },
      },
    ])
    const parsed = parseTranscriptJsonl(path, dir)
    assert.deepEqual(parsed.turnStats, [
      {
        turn: 1,
        startedAt: '2026-12-01T10:00:00Z',
        activeMs: 31_000,
        inputTokens: 100,
        outputTokens: 12,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
        interrupted: false,
        rejectedCalls: 0,
        promptLength: 'xs',
        promptNamesPath: false,
        promptLinksIssue: false,
        corrected: false,
        entryRef: 'line:1',
      },
      {
        turn: 2,
        startedAt: '2026-12-01T11:00:00Z',
        activeMs: 120_000,
        inputTokens: 5,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 50,
        interrupted: false,
        rejectedCalls: 0,
        promptLength: 'xs',
        promptNamesPath: false,
        promptLinksIssue: false,
        entryRef: 'line:4',
      },
    ])
    // Per-turn totals match the session totals.
    assert.equal(
      parsed.turnStats.reduce((a, t) => a + t.outputTokens, 0),
      parsed.outputTokens,
    )
  })

  test('stores a scrubbed error signature on failed calls only, never the raw output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-insights-t-'))
    dirs.push(dir)
    const path = writeJsonl(join(dir, 't.jsonl'), [
      { type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'go' } },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:00:01Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'cat /secret/x.ts' } },
            { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls' } },
            { type: 'tool_use', id: 'c', name: 'Read', input: { file_path: join(dir, 'gone.md') } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:02Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'a',
              is_error: true,
              content: 'Exit code 1\ncat: /secret/x.ts: No such file or directory',
            },
            { type: 'tool_result', tool_use_id: 'b', content: 'README.md\nsecret-file.txt' },
            {
              type: 'tool_result',
              tool_use_id: 'c',
              is_error: true,
              content: [{ type: 'text', text: 'File does not exist: /home/me/gone.md' }],
            },
          ],
        },
      },
    ])
    const parsed = parseTranscriptJsonl(path, dir)
    const [a, b, c] = parsed.events.filter((e) => e.type !== 'turn_start')
    assert.equal(a?.errorSig, 'cat: <path>: No such file or directory')
    assert.equal(a?.exitCode, 1)
    assert.equal(b?.errorSig, undefined)
    assert.equal(c?.errorSig, 'File does not exist: <path>')
    const serialized = JSON.stringify(parsed.events)
    assert.equal(serialized.includes('secret-file.txt'), false)
    assert.equal(serialized.includes('/home/me'), false)
  })

  test('leaves idle gaps inside a turn out of its active time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-insights-t-'))
    dirs.push(dir)
    const toolUse = (timestamp: string, id: string, name: string, input: unknown) => ({
      type: 'assistant',
      timestamp,
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    })
    const toolResult = (timestamp: string, id: string) => ({
      type: 'user',
      timestamp,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    })
    const text = (timestamp: string) => ({
      type: 'assistant',
      timestamp,
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    })
    const path = writeJsonl(join(dir, 't.jsonl'), [
      {
        type: 'user',
        timestamp: '2026-12-07T16:00:00Z',
        message: { role: 'user', content: 'fix it' },
      },
      toolUse('2026-12-07T16:00:05Z', 'b1', 'Bash', { command: 'pnpm test' }),
      toolResult('2026-12-07T16:00:35Z', 'b1'),
      // 90 minutes waiting on the user's answer.
      toolUse('2026-12-07T16:00:40Z', 'q1', 'AskUserQuestion', { questions: [] }),
      toolResult('2026-12-07T17:30:00Z', 'q1'),
      text('2026-12-07T17:30:10Z'),
      // Overnight with no row: a permission prompt nobody answered until morning.
      toolUse('2026-12-07T17:30:20Z', 'b2', 'Bash', { command: 'git push' }),
      toolResult('2026-12-08T09:00:00Z', 'b2'),
      text('2026-12-08T09:00:20Z'),
      {
        type: 'user',
        timestamp: '2026-12-08T09:00:21Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }],
        },
      },
      // Compaction replays the conversation under the first prompt's older timestamp.
      {
        type: 'user',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        timestamp: '2026-12-07T15:00:00Z',
        message: { role: 'user', content: 'This session is being continued from a previous one' },
      },
      text('2026-12-08T09:00:30Z'),
      // A foreground subagent works for 20 minutes with no row in this transcript.
      {
        type: 'user',
        timestamp: '2026-12-08T10:00:00Z',
        message: { role: 'user', content: 'review it' },
      },
      toolUse('2026-12-08T10:00:05Z', 'a1', 'Agent', { prompt: 'review' }),
      toolResult('2026-12-08T10:20:05Z', 'a1'),
    ])
    const parsed = parseTranscriptJsonl(path, dir)
    assert.equal(parsed.turns, 2, 'neither the interrupt marker nor the summary starts a turn')
    assert.deepEqual(
      parsed.turnStats.map((t) => [t.turn, t.startedAt, t.activeMs]),
      [
        [1, '2026-12-07T16:00:00Z', 90_000],
        [2, '2026-12-08T10:00:00Z', 1_205_000],
      ],
    )
    assert.equal(parsed.activeDurationMs, 1_295_000)
    const durations = Object.fromEntries(
      parsed.events
        .filter((e) => e.tool)
        .map((e) => [e.type === 'shell_exec' ? e.command : e.tool, e.durationMs]),
    )
    assert.equal(durations['pnpm test'], 30_000)
    assert.equal(durations['git push'], 0, 'the overnight prompt is not tool time')
    assert.equal(durations.AskUserQuestion, undefined, 'the user’s wait is not a tool duration')
    assert.equal(durations.Agent, 1_200_000)
  })

  test('leaves a call’s idle wait out of a long turn’s tool time and slowest call', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-insights-t-'))
    dirs.push(dir)
    const bash = (timestamp: string, id: string, command: string) => ({
      type: 'assistant',
      timestamp,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
      },
    })
    const result = (timestamp: string, id: string) => ({
      type: 'user',
      timestamp,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id }] },
    })
    const path = writeJsonl(join(dir, 't.jsonl'), [
      { type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'go' } },
      bash('2026-12-01T10:03:00Z', 'b1', 'pnpm test'),
      result('2026-12-01T10:04:00Z', 'b1'),
      // Two hours on a permission prompt before the push ran.
      bash('2026-12-01T10:04:10Z', 'b2', 'git push'),
      result('2026-12-01T12:04:10Z', 'b2'),
      {
        type: 'assistant',
        timestamp: '2026-12-01T12:04:20Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      },
    ])
    const parsed = parseTranscriptJsonl(path, dir)
    const { longTurns } = computeSessionsInsights({
      sessions: [session({ sessionId: 's1' })],
      eventsBySession: new Map([['s1', parsed.events]]),
      turnsBySession: new Map([['s1', parsed.turnStats]]),
    })
    const [turn] = longTurns
    assert.equal(turn?.activeMs, 260_000)
    assert.deepEqual(turn?.slowest, { label: 'pnpm test', durationMs: 60_000 })
    assert.equal(turn?.toolMs, 60_000)
    assert.equal(turn?.modelMs, 200_000)
  })

  test('counts what a call shows it ran, and none of a wait it shows it had', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-insights-t-'))
    dirs.push(dir)
    const call = (timestamp: string, id: string, name: string, input: unknown) => ({
      type: 'assistant',
      timestamp,
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    })
    const result = (timestamp: string, id: string, content: string, isError = false) => ({
      type: 'user',
      timestamp,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }],
      },
    })
    const path = writeJsonl(join(dir, 't.jsonl'), [
      { type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'go' } },
      // Runs into its 10-minute timeout: the full 10 minutes count, past the idle cutoff.
      call('2026-12-01T10:00:00Z', 'b1', 'Bash', { command: 'pnpm e2e', timeout: 600_000 }),
      result('2026-12-01T10:10:02Z', 'b1', 'Exit code 143\nCommand timed out after 10m 0s', true),
      // 13 minutes on a permission prompt, then 120s running before Claude Code backgrounded it.
      call('2026-12-01T10:10:02Z', 'b2', 'Bash', { command: 'gh pr checks --watch' }),
      result(
        '2026-12-01T10:25:02Z',
        'b2',
        'Command did not complete within its 120s timeout and was moved to the background (ID: b1)',
      ),
      // Rejected after four minutes on its prompt: it never ran.
      call('2026-12-01T10:25:02Z', 'b3', 'Bash', { command: 'rm -rf build' }),
      result(
        '2026-12-01T10:29:02Z',
        'b3',
        "The user doesn't want to proceed with this tool use. The tool use was rejected.",
        true,
      ),
      // Five minutes for a call that can run for two: it waited, for an unknown part of it.
      call('2026-12-01T10:29:02Z', 'b4', 'Bash', { command: 'git push' }),
      result('2026-12-01T10:34:02Z', 'b4', 'ok'),
      // Nine minutes inside a nine-and-a-half-minute timeout: it could have run all of it.
      call('2026-12-01T10:34:02Z', 'b5', 'Bash', { command: 'pnpm build', timeout: 570_000 }),
      result('2026-12-01T10:43:02Z', 'b5', 'ok'),
      // A subagent that worked 20 of the 2 hours its call was open.
      call('2026-12-01T10:43:02Z', 'a1', 'Agent', { prompt: 'review' }),
      result('2026-12-01T12:43:02Z', 'a1', 'done'),
    ])
    const parsed = parseTranscriptJsonl(path, dir, {
      subagentActiveMs: new Map([['a1', 1_200_000]]),
    })
    const durations = Object.fromEntries(
      parsed.events
        .filter((e) => e.tool)
        .map((e) => [e.type === 'shell_exec' ? e.command : e.tool, e.durationMs]),
    )
    assert.deepEqual(durations, {
      'pnpm e2e': 600_000,
      'gh pr checks --watch': 120_000,
      'rm -rf build': 0,
      'git push': 0,
      'pnpm build': 540_000,
      Agent: 1_200_000,
    })
    assert.equal(parsed.activeDurationMs, 600_000 + 120_000 + 540_000 + 1_200_000)
  })

  test('times each tool call, so a long turn has a slowest call and a model share', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-insights-t-'))
    dirs.push(dir)
    const path = writeJsonl(join(dir, 't.jsonl'), [
      { type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'go' } },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:00:10Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'Bash',
              input: { command: 'pnpm test', timeout: 300_000 },
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:02:40Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1' }] },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:02:50Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: join(dir, 'a.ts') } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:02:51Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2' }] },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:03:20Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      },
    ])
    const parsed = parseTranscriptJsonl(path, dir)
    const { longTurns } = computeSessionsInsights({
      sessions: [session({ sessionId: 's1' })],
      eventsBySession: new Map([['s1', parsed.events]]),
      turnsBySession: new Map([['s1', parsed.turnStats]]),
    })
    assert.equal(longTurns.length, 1)
    const [turn] = longTurns
    assert.equal(turn?.activeMs, 200_000)
    assert.deepEqual(turn?.slowest, { label: 'pnpm test', durationMs: 150_000 })
    assert.equal(turn?.toolMs, 151_000)
    assert.equal(turn?.modelMs, 49_000)
  })

  test('folds subagent tokens into the turn that spawned them', () => {
    const agent = {
      agentId: 'x',
      parentAgentId: null,
      spawnToolUseId: 't1',
      agentType: null,
      description: null,
      model: null,
      depth: 1,
      background: false,
      finished: true,
      startedAt: null,
      endedAt: null,
      durationMs: null,
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 100,
      cacheWriteTokens: 1,
      toolCalls: 0,
      toolErrors: 0,
    }
    const turns = [turnRow(1, 1000, 10), turnRow(2, 1000, 20)]
    const folded = foldSubagentTokensIntoTurns(turns, [
      { agent, events: [], turn: 2 },
      { agent: { ...agent, agentId: 'y', inputTokens: null }, events: [], turn: 1 },
      { agent: { ...agent, agentId: 'z' }, events: [] },
    ])
    assert.equal(folded[0]?.inputTokens, 10)
    assert.equal(folded[0]?.cacheReadTokens, 100)
    assert.equal(folded[1]?.inputTokens, 27)
    assert.equal(folded[1]?.outputTokens, 3)
    // Input rows are not mutated.
    assert.equal(turns[1]?.inputTokens, 20)
  })
})

describe('findSessionThrash', () => {
  test('flags a retry loop only for the exact same command, failing at least once', () => {
    const hits = findSessionThrash([
      shell('pnpm test a.ts', { ok: false }),
      shell('pnpm test a.ts', { ok: false }),
      shell('pnpm test a.ts'),
      shell('git status'),
      shell('git status'),
      shell('git status'),
    ])
    assert.deepEqual(
      hits.filter((h) => h.kind === 'retry_loop'),
      [
        {
          kind: 'retry_loop',
          target: 'pnpm test <arg>',
          repeats: 3,
          turn: 1,
          command: 'pnpm test a.ts',
        },
      ],
    )
  })

  test('different arguments, or searches that found nothing, are not a retry loop', () => {
    const hits = findSessionThrash([
      shell('pnpm test a.ts', { ok: false }),
      shell('pnpm test b.ts', { ok: false }),
      shell('pnpm test c.ts', { ok: false }),
      shell('grep -r foo src', { ok: false }),
      shell('grep -r foo src', { ok: false }),
      shell('grep -r foo src', { ok: false }),
    ])
    assert.deepEqual(hits, [])
  })

  test('does not join runs across turns', () => {
    const hits = findSessionThrash([
      shell('pnpm lint', { ok: false, turn: 1 }),
      shell('pnpm lint', { ok: false, turn: 2 }),
      shell('pnpm lint', { ok: false, turn: 3 }),
    ])
    assert.equal(hits.length, 0)
  })

  test('flags edit/fail cycles on one file, including repeated failed edits', () => {
    const hits = findSessionThrash([
      edit('src/a.ts'),
      shell('pnpm typecheck', { ok: false }),
      edit('src/a.ts'),
      shell('pnpm typecheck', { ok: false }),
      edit('src/a.ts'),
      edit('src/b.ts'),
      edit('src/b.ts'),
      edit('src/b.ts'),
      ...Array.from({ length: 4 }, () => ({ ...edit('src/c.ts'), ok: false })),
    ])
    assert.ok(hits.some((h) => h.kind === 'edit_fail_cycle' && h.target === 'src/a.ts'))
    assert.ok(hits.some((h) => h.kind === 'edit_fail_cycle' && h.target === 'src/c.ts'))
    assert.equal(
      hits.some((h) => h.target === 'src/b.ts'),
      false,
      'edits with no failures between them are not a cycle',
    )
  })

  test('counts unchanged re-reads of the same part of a file, reset by any edit', () => {
    const page = (offset: number): NormalizedEvent => ({
      ...read('docs/long.md'),
      lineOffset: offset,
      lineLimit: 200,
    })
    const hits = findSessionThrash([
      read('docs/big.md'),
      read('docs/big.md', 2),
      read('docs/big.md', 3),
      page(1),
      page(201),
      page(401),
      read('src/a.ts'),
      read('src/a.ts'),
      { ...edit('src/a.ts'), tool: 'afterFileEdit' },
      read('src/a.ts'),
    ])
    assert.deepEqual(hits, [{ kind: 'reread', target: 'docs/big.md', repeats: 3, turn: null }])
  })

  test('finds loops inside a subagent too', () => {
    const sub = (e: NormalizedEvent): NormalizedEvent => ({ ...e, agentId: 'sub-1' })
    const hits = findSessionThrash([
      sub(shell('pnpm lint', { ok: false })),
      sub(shell('pnpm lint', { ok: false })),
      shell('pnpm lint', { ok: false }),
      sub(shell('pnpm lint', { ok: false })),
    ])
    assert.deepEqual(hits, [
      {
        kind: 'retry_loop',
        target: 'pnpm lint',
        repeats: 3,
        turn: 1,
        agentId: 'sub-1',
        command: 'pnpm lint',
      },
    ])
  })
})

describe('computeSessionsInsights', () => {
  test('groups friction by command fingerprint and error signature across sessions', () => {
    const sig = 'GraphQL: Could not resolve to an issue'
    const s1 = session({ sessionId: 's1', startedAt: '2026-12-01T10:00:00Z' })
    const s2 = session({ sessionId: 's2', startedAt: '2026-12-02T10:00:00Z' })
    const insights = computeSessionsInsights({
      sessions: [s1, s2],
      eventsBySession: new Map([
        [
          's1',
          [
            shell('gh issue view 1 --repo a/b', {
              ok: false,
              errorSig: sig,
              ts: '2026-12-01T10:00:00Z',
            }),
            shell('pnpm build', { ok: false, errorSig: 'other' }),
          ],
        ],
        [
          's2',
          [
            shell('gh issue view 2 --repo c/d', {
              ok: false,
              errorSig: sig,
              ts: '2026-12-02T10:00:00Z',
            }),
          ],
        ],
      ]),
      turnsBySession: new Map(),
    })
    assert.equal(insights.friction.length, 1, 'a one-off failure in one session is not friction')
    const f = insights.friction[0]
    assert.equal(f?.fingerprint, 'gh issue view <arg> --repo <arg>')
    assert.equal(f?.errorSig, sig)
    assert.equal(f?.failures, 2)
    assert.equal(f?.sessions, 2)
    assert.equal(f?.days, 2)
    assert.deepEqual(f?.sessionIds, ['s2', 's1'])
    assert.equal(f?.sampleCommand, 'gh issue view 2 --repo c/d')
    assert.ok(f?.hint)
  })

  test('aggregates thrash across sessions', () => {
    const loop = [
      shell('pnpm test x', { ok: false }),
      shell('pnpm test x', { ok: false }),
      shell('pnpm test x'),
    ]
    const insights = computeSessionsInsights({
      sessions: [session({ sessionId: 'a' }), session({ sessionId: 'b' })],
      eventsBySession: new Map([
        ['a', loop],
        ['b', [...loop, shell('pnpm test x', { ok: false })]],
      ]),
      turnsBySession: new Map(),
    })
    assert.equal(insights.thrash.length, 1)
    assert.equal(insights.thrash[0]?.sessions, 2)
    assert.equal(insights.thrash[0]?.maxRepeats, 4)
  })

  test('uses a fixed long-turn threshold until enough turns are recorded', () => {
    const insights = computeSessionsInsights({
      sessions: [session({ sessionId: 'a' })],
      eventsBySession: new Map([
        [
          'a',
          [
            shell('xcodebuild build', { turn: 2, durationMs: 90_000 }),
            shell('ls', { turn: 2, durationMs: 1_000, ok: false, ts: '2026-12-01T10:02:00Z' }),
            {
              ...shell('pnpm test', { turn: 2, durationMs: 50_000, ok: false }),
              agentId: 'sub',
            },
          ],
        ],
      ]),
      turnsBySession: new Map([['a', [turnRow(1, 10_000), turnRow(2, 150_000, 42)]]]),
    })
    assert.equal(insights.thresholds.longTurnBasis, 'fixed')
    assert.equal(insights.thresholds.longTurnMs, FALLBACK_LONG_TURN_MS)
    assert.equal(insights.longTurns.length, 1)
    const t = insights.longTurns[0]
    assert.equal(t?.turn, 2)
    assert.equal(t?.toolMs, 91_000, 'subagent calls are not added to main-agent tool time')
    assert.equal(t?.modelMs, 59_000)
    assert.equal(t?.toolCalls, 2)
    assert.equal(t?.toolErrors, 1, 'errors count the same calls as toolCalls')
    assert.deepEqual(t?.slowest, { label: 'xcodebuild', durationMs: 90_000 })
    assert.equal(t?.tokens, 42)
  })

  test('counts parallel calls once in tool time', () => {
    const insights = computeSessionsInsights({
      sessions: [session({ sessionId: 'a' })],
      eventsBySession: new Map([
        [
          'a',
          [
            shell('pnpm build', { durationMs: 100_000, ts: '2026-12-01T10:00:00Z' }),
            shell('pnpm lint', { durationMs: 60_000, ts: '2026-12-01T10:00:10Z' }),
            shell('pnpm test', { durationMs: 20_000, ts: '2026-12-01T10:03:00Z' }),
          ],
        ],
      ]),
      turnsBySession: new Map([['a', [turnRow(1, 300_000)]]]),
    })
    assert.equal(insights.longTurns[0]?.toolMs, 120_000)
    assert.equal(insights.longTurns[0]?.modelMs, 180_000)
  })

  test('switches to the repo’s own p90 once enough turns are recorded', () => {
    const turns = Array.from({ length: 20 }, (_, i) => turnRow(i + 1, (i + 1) * 10_000))
    const insights = computeSessionsInsights({
      sessions: [session({ sessionId: 'a' })],
      eventsBySession: new Map(),
      turnsBySession: new Map([['a', turns]]),
    })
    assert.equal(insights.thresholds.longTurnBasis, 'relative')
    assert.equal(insights.thresholds.turnsSampled, 20)
    assert.equal(insights.thresholds.longTurnMs, 180_000)
    assert.deepEqual(
      insights.longTurns.map((t) => t.turn),
      [20, 19, 18],
    )

    const quick = computeSessionsInsights({
      sessions: [session({ sessionId: 'a' })],
      eventsBySession: new Map(),
      turnsBySession: new Map([['a', Array.from({ length: 30 }, (_, i) => turnRow(i + 1, 1_000))]]),
    })
    assert.equal(quick.thresholds.longTurnMs, MIN_LONG_TURN_MS, 'never flags trivially short turns')
    assert.equal(quick.longTurns.length, 0)
  })

  test('summarizes token usage, cache hits, models and the heaviest turns', () => {
    const insights = computeSessionsInsights({
      sessions: [
        session({
          sessionId: 'a',
          model: 'opus',
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 800,
          cacheWriteTokens: 100,
          costUsd: 1.5,
          turn1InputTokens: 900,
          preCompacts: 1,
        }),
        session({
          sessionId: 'b',
          model: 'sonnet',
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.25,
          turn1InputTokens: 100,
        }),
      ],
      eventsBySession: new Map(),
      turnsBySession: new Map([['a', [turnRow(1, 1000, 30), turnRow(2, 1000, 900)]]]),
    })
    const t = insights.tokens
    assert.equal(t.totalTokens, 1065)
    assert.equal(t.costUsd, 1.75)
    assert.equal(t.cacheHitPct, 79.2)
    assert.equal(t.medianTurn1InputTokens, 500)
    assert.equal(t.sessionsWithCompaction, 1)
    assert.deepEqual(
      t.byModel.map((m) => m.model),
      ['opus', 'sonnet'],
    )
    assert.deepEqual(
      t.topSessions.map((s) => s.sessionId),
      ['a', 'b'],
    )
    assert.deepEqual(
      t.topTurns.map((x) => [x.sessionId, x.turn, x.tokens]),
      [
        ['a', 2, 900],
        ['a', 1, 30],
      ],
    )
  })

  test('is empty for no sessions', () => {
    const insights = computeSessionsInsights({
      sessions: [],
      eventsBySession: new Map(),
      turnsBySession: new Map(),
    })
    assert.deepEqual(insights.friction, [])
    assert.deepEqual(insights.thrash, [])
    assert.deepEqual(insights.longTurns, [])
    assert.equal(insights.tokens.totalTokens, 0)
    assert.equal(insights.tokens.costUsd, null)
  })
})

describe('sessions db: turns and error signatures', () => {
  test('round-trips per-turn rows and error signatures, and deletes them with the session', () => {
    const db = openSessionsDb()
    try {
      upsertSessionWithEvents(
        db,
        session({ sessionId: 's1', repoRoot: '/r1' }),
        [shell('pnpm lint', { ok: false, errorSig: 'error: <n> problems' })],
        undefined,
        undefined,
        [turnRow(1, 5000, 10), turnRow(2, null, 20)],
      )
      upsertSessionWithEvents(
        db,
        session({ sessionId: 's2', repoRoot: '/r2', startedAt: '2026-12-05T00:00:00Z' }),
        [],
      )
      assert.equal(listSessionEvents(db, 's1')[0]?.errorSig, 'error: <n> problems')
      assert.deepEqual(
        listTurnsForSessions(db, ['s1', 's2'])
          .get('s1')
          ?.map((t) => [t.turn, t.activeMs]),
        [
          [1, 5000],
          [2, null],
        ],
      )
      assert.deepEqual(listTurnsForSessions(db, ['s2']).get('s2'), [])

      // A re-ingest without turns keeps the stored ones; one with turns replaces them.
      upsertSessionWithEvents(db, session({ sessionId: 's1', repoRoot: '/r1' }), [])
      assert.equal(listTurnsForSessions(db, ['s1']).get('s1')?.length, 2)
      upsertSessionWithEvents(
        db,
        session({ sessionId: 's1', repoRoot: '/r1' }),
        [],
        undefined,
        undefined,
        [turnRow(1, 1, 1)],
      )
      assert.equal(listTurnsForSessions(db, ['s1']).get('s1')?.length, 1)

      assert.deepEqual(
        listRepoRoots(db).map((r) => [r.repoRoot, r.sessions]),
        [
          ['/r2', 1],
          ['/r1', 1],
        ],
      )

      deleteSessions(db, ['s1'])
      assert.deepEqual(listTurnsForSessions(db, ['s1']).get('s1'), [])
    } finally {
      db.close()
    }
  })

  test('migrates a database recorded before turns and error signatures existed', () => {
    const path = process.env.REEVAL_SESSIONS_DB as string
    const old = new DatabaseSync(path)
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '1');
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, repo_root TEXT NOT NULL,
        seq INTEGER NOT NULL, type TEXT NOT NULL, ts TEXT NOT NULL, turn INTEGER, path TEXT,
        tool TEXT, command TEXT, program TEXT, detail TEXT, exit_code INTEGER, ok INTEGER,
        skill_name TEXT, load_reason TEXT, line_offset INTEGER, line_limit INTEGER,
        est_tokens INTEGER, is_lazy_doc INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER,
        agent_id TEXT
      );
      INSERT INTO events (session_id, repo_root, seq, type, ts) VALUES ('old', '/r', 0, 'session_start', 'x');
    `)
    old.close()
    const db = openSessionsDb(path)
    try {
      const cols = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      )
      assert.ok(cols.includes('error_sig'))
      assert.deepEqual(listTurnsForSessions(db, ['old']).get('old'), [])
      assert.equal(listSessionEvents(db, 'old').length, 1)
    } finally {
      db.close()
    }
  })
})

describe('Cursor per-turn stats', () => {
  const at = (time: string) => `2026-12-01T${time}.000Z`
  const ms = (time: string) => Date.parse(at(time))
  const usageRow = (time: string, inputTokens: number, outputTokens: number) => ({
    ts: at(time),
    kind: 'Included',
    model: 'composer-2',
    maxMode: 'No',
    inputTokens,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    outputTokens,
    costUsd: null,
    costLabel: 'Included',
  })

  test('come from user messages and the usage export, subagent requests folded in', () => {
    const repo = makeRepo()
    const id = 'cursor-turns'
    writeCursorStore(h, [
      {
        id,
        folder: repo,
        createdAt: ms('10:00:00'),
        lastUpdatedAt: ms('10:10:30'),
        subagentIds: ['task-1'],
        bubbles: [
          { id: 'b1', type: 1, createdAt: at('10:00:00') },
          {
            id: 'b2',
            type: 2,
            createdAt: at('10:00:10'),
            tool: { name: 'run_terminal_command_v2', params: { command: 'pnpm lint' } },
          },
          {
            id: 'b3',
            type: 2,
            createdAt: at('10:00:20'),
            tool: {
              name: 'task_v2',
              params: { description: 'Explore', subagentType: 'explore' },
              additionalData: { subagentComposerId: 'task-1' },
            },
          },
          { id: 'b4', type: 2, createdAt: at('10:01:30') },
          { id: 'b5', type: 1, createdAt: at('10:10:00') },
          { id: 'b6', type: 2, createdAt: at('10:10:30') },
        ],
      },
      {
        id: 'task-1',
        folder: repo,
        createdAt: ms('10:00:20'),
        lastUpdatedAt: ms('10:00:40'),
        isSubagent: true,
        subagentType: 'explore',
        parentId: id,
        bubbles: [
          { id: 's1', type: 1, createdAt: at('10:00:20') },
          { id: 's2', type: 2, createdAt: at('10:00:40') },
        ],
      },
    ])
    const db = openSessionsDb()
    try {
      // The subagent's request is matched to its own response, and counted on its parent's turn.
      storeCursorUsage(
        db,
        [usageRow('10:00:10', 100, 20), usageRow('10:00:40', 7, 3), usageRow('10:10:30', 5, 50)],
        { start: ms('10:00:00'), end: ms('10:11:00') },
      )
    } finally {
      db.close()
    }
    scan(repo, h)

    const db2 = openSessionsDb()
    try {
      const turns = listTurnsForSessions(db2, [id]).get(id) ?? []
      assert.deepEqual(
        turns.map((t) => [t.turn, t.startedAt, t.activeMs, t.inputTokens, t.outputTokens]),
        [
          [1, at('10:00:00'), 90_000, 107, 23],
          [2, at('10:10:00'), 30_000, 5, 50],
        ],
      )
    } finally {
      db2.close()
    }
  })

  test('leave out question waits and long gaps between messages', () => {
    const repo = makeRepo()
    const id = 'cursor-waits'
    writeCursorStore(h, [
      {
        id,
        folder: repo,
        createdAt: ms('10:00:00'),
        lastUpdatedAt: ms('10:40:10'),
        bubbles: [
          { id: 'b1', type: 1, createdAt: at('10:00:00') },
          // 10s of thinking, then 19m 50s waiting on the answer.
          { id: 'b2', type: 2, createdAt: at('10:00:10'), tool: { name: 'ask_question' } },
          {
            id: 'b3',
            type: 2,
            createdAt: at('10:20:00'),
            tool: { name: 'run_terminal_command_v2', params: { command: 'pnpm test' } },
          },
          // 20 minutes with nothing running.
          {
            id: 'b4',
            type: 2,
            createdAt: at('10:40:00'),
            tool: { name: 'read_file_v2', params: { targetFile: 'a.ts' } },
          },
          { id: 'b5', type: 2, createdAt: at('10:40:10') },
        ],
      },
    ])
    scan(repo, h)

    const db = openSessionsDb()
    try {
      const turns = listTurnsForSessions(db, [id]).get(id) ?? []
      assert.deepEqual(
        turns.map((t) => [t.turn, t.activeMs]),
        [[1, 20_000]],
      )
      assert.equal(getSession(db, id)?.durationMs, 20_000)
      assert.ok(
        listSessionEvents(db, id).every((e) => e.durationMs === undefined),
        'the question’s wait is not a call’s duration',
      )
    } finally {
      db.close()
    }
  })

  test('a call Cursor timed counts toward its turn, and is the long turn’s slowest', () => {
    const repo = makeRepo()
    const id = 'cursor-timed'
    writeCursorStore(h, [
      {
        id,
        folder: repo,
        createdAt: ms('10:00:00'),
        lastUpdatedAt: ms('10:15:20'),
        bubbles: [
          { id: 'b1', type: 1, createdAt: at('10:00:00') },
          // A 15-minute run Cursor timed.
          {
            id: 'b2',
            type: 2,
            createdAt: at('10:00:10'),
            completedAtMs: ms('10:15:10'),
            tool: {
              name: 'run_terminal_command_v2',
              params: { command: 'pnpm e2e' },
              additionalData: { startedAtMs: ms('10:00:10') },
            },
          },
          { id: 'b3', type: 2, createdAt: at('10:15:20') },
        ],
      },
    ])
    scan(repo, h)

    const db = openSessionsDb()
    try {
      assert.deepEqual(
        listSessionEvents(db, id)
          .filter((e) => e.durationMs !== undefined)
          .map((e) => [e.tool, e.durationMs]),
        [['Shell', 900_000]],
      )
      assert.equal(getSession(db, id)?.durationMs, 920_000)
    } finally {
      db.close()
    }
    const longTurn = buildSessionsReport({ cwd: repo, env: h.env }).insights.longTurns[0]
    assert.equal(longTurn?.toolMs, 900_000)
    assert.equal(longTurn?.slowest?.durationMs, 900_000)
  })

  test('a long turn’s slowest call is capped at the turn’s active time, like its tool time', () => {
    const repo = makeRepo()
    const id = 'cursor-overlong'
    writeCursorStore(h, [
      {
        id,
        folder: repo,
        createdAt: ms('10:00:00'),
        lastUpdatedAt: ms('10:05:20'),
        bubbles: [
          { id: 'b1', type: 1, createdAt: at('10:00:00') },
          // Cursor timed the call past the turn's last bubble.
          {
            id: 'b2',
            type: 2,
            createdAt: at('10:00:10'),
            completedAtMs: ms('10:15:10'),
            tool: {
              name: 'run_terminal_command_v2',
              params: { command: 'gh run watch' },
              additionalData: { startedAtMs: ms('10:00:10') },
            },
          },
          // Cursor's own turn time, shorter than the call it timed.
          { id: 'b3', type: 2, createdAt: at('10:05:20'), turnDurationMs: 320_000 },
        ],
      },
    ])
    scan(repo, h)
    const turns = buildSessionsReport({ cwd: repo, env: h.env, verbose: true }).insights.longTurns
    const turn = turns.find((t) => t.sessionId === id)
    assert.ok(turn, JSON.stringify(turns))
    assert.ok(turn.slowest, JSON.stringify(turn))
    assert.ok(turn.slowest.durationMs <= turn.activeMs, JSON.stringify(turn))
    assert.equal(turn.activeMs, 320_000)
    assert.equal(turn.slowest.durationMs, turn.toolMs)
  })
})

describe('active time read from a Claude Code transcript', () => {
  test('leaves out the wait on a question, and a session with no time is unknown', () => {
    const repo = makeRepo()
    writeClaudeSession(h, repo, 'kept', [
      { type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'go' } },
      {
        type: 'assistant',
        requestId: 'r1',
        timestamp: '2026-12-01T10:00:05Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: {} }],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:30:00Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'q', content: 'a' }],
        },
      },
      {
        type: 'assistant',
        requestId: 'r2',
        timestamp: '2026-12-01T10:30:10Z',
        message: { role: 'assistant', content: [] },
      },
    ])
    // A session hooks recorded, with no active time and no transcript to measure it from.
    const db0 = openSessionsDb()
    try {
      upsertSessionWithEvents(
        db0,
        session({
          sessionId: 'gone',
          repoRoot: repo,
          worktreePath: repo,
          startedAt: '2026-12-01T09:00:00Z',
          endedAt: '2026-12-01T09:31:00Z',
          turns: 4,
        }),
        [],
      )
    } finally {
      db0.close()
    }

    const report = buildSessionsReport({ cwd: repo, verbose: true, env: h.env })
    for (const text of [
      formatSessionsReport(report, { verbose: true }),
      formatSessionsMarkdown(report, { verbose: true }),
    ]) {
      assert.match(text, /15s active/)
      assert.match(text, /active time unknown/)
    }
    const db = openSessionsDb()
    try {
      const kept = getSession(db, 'kept')
      assert.equal(kept?.durationMs, 15_000, 'the 30-minute answer wait is left out')
      assert.equal(kept?.turns, 1)
      assert.deepEqual(
        listTurnsForSessions(db, ['kept'])
          .get('kept')
          ?.map((t) => t.activeMs),
        [15_000],
      )
      const rules = db
        .prepare("SELECT time_rules AS v FROM sessions WHERE session_id = 'kept'")
        .get() as { v: number }
      assert.equal(rules.v, SESSION_TIME_RULES)
      assert.equal(getSession(db, 'gone')?.durationMs, null)
    } finally {
      db.close()
    }
  })
})

describe('reeval sessions report insights', () => {
  test('a recorded Claude Code session surfaces friction, long turns and tokens in every format', () => {
    const repo = makeRepo()
    mkdirSync(join(repo, 'src'), { recursive: true })
    const transcript = (id: string, day: string) => [
      {
        type: 'user',
        timestamp: `${day}T10:00:00Z`,
        message: { role: 'user', content: 'fix it' },
      },
      {
        type: 'assistant',
        requestId: `${id}-r1`,
        timestamp: `${day}T10:00:05Z`,
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000 },
          content: [
            {
              type: 'tool_use',
              id: `${id}-a`,
              name: 'Bash',
              input: {
                command: `gh pr view ${id.length} --repo acme/private-thing`,
                timeout: 300_000,
              },
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: `${day}T10:03:00Z`,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: `${id}-a`,
              is_error: true,
              content:
                'Exit code 1\nGraphQL: Could not resolve to a PullRequest with the number of 7.',
            },
          ],
        },
      },
      {
        type: 'assistant',
        requestId: `${id}-r2`,
        timestamp: `${day}T10:03:10Z`,
        message: {
          role: 'assistant',
          usage: { input_tokens: 10, output_tokens: 20 },
          content: [],
        },
      },
    ]
    for (const [id, day] of [
      ['sess-one', '2026-12-01'],
      ['sess-two', '2026-12-02'],
    ] as const) {
      writeClaudeSession(h, repo, id, transcript(id, day))
    }

    const report = buildSessionsReport({ cwd: repo, env: h.env })
    const { friction, longTurns, tokens } = report.insights
    assert.equal(friction.length, 1)
    assert.equal(friction[0]?.fingerprint, 'gh pr view <arg> --repo <arg>')
    assert.equal(
      friction[0]?.errorSig,
      'GraphQL: Could not resolve to a <value> with the number of <n>',
    )
    assert.equal(friction[0]?.sessions, 2)
    assert.equal(longTurns.length, 2, 'both 190s turns pass the fixed 120s threshold')
    assert.equal(longTurns[0]?.activeMs, 190_000)
    assert.equal(tokens.topTurns[0]?.tokens, 5230)

    const plain = formatSessionsReport(report)
    for (const heading of [
      'Friction (the same failure recurring)',
      'Long turns (>= ',
      'Token usage',
    ]) {
      assert.ok(plain.includes(heading), `plain report missing ${heading}`)
    }
    const md = formatSessionsMarkdown(report)
    assert.ok(md.includes('## Friction (the same failure recurring)'))
    assert.ok(md.includes(friction[0]?.hint as string))
    assert.equal(JSON.stringify(report.insights).includes('number of 7'), false)
  })
})
