// Tests for the signals `reeval sessions` derives at scan time: each failed call's kind, a shell
// call's directory, each turn's reactions (interrupted, rejected calls, corrected) and its
// prompt's shape, and how friction, thrash, optimize and the one-shot rate use them.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { classifyFailure, correctionRule, promptShape, relativeCwd } from '../src/sessions/calls.ts'
import {
  listSessionEvents,
  listTurnsForSessions,
  openSessionsDb,
  upsertSessionWithEvents,
} from '../src/sessions/db.ts'
import { computeSessionsInsights, findSessionThrash } from '../src/sessions/insights.ts'
import { computeOneShot } from '../src/sessions/one-shot.ts'
import { computeOptimize, emptyOptimizeEnvironment } from '../src/sessions/optimize.ts'
import { BUNDLED_PRICES } from '../src/sessions/pricing.ts'
import { failureKindsLine } from '../src/sessions/report.ts'
import { parseTranscriptJsonl } from '../src/sessions/transcript.ts'
import type {
  FailureKind,
  NormalizedEvent,
  SessionRecord,
  SessionTurnRecord,
} from '../src/sessions/types.ts'
import { type SessionsHome, scan, sessionsHome, writeCursorStore } from './support/sessions.ts'

const dirs: string[] = []
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
let savedDbEnv: string | undefined
let h: SessionsHome

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-signals-db-'))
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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-signals-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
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

const shell = (
  command: string,
  opts: { turn?: number; ok?: boolean; failureKind?: FailureKind; cwd?: string } = {},
): NormalizedEvent => ({
  type: 'shell_exec',
  tool: 'Bash',
  ts: '2026-12-01T10:00:00Z',
  turn: opts.turn ?? 1,
  command,
  program: command.split(' ').slice(0, 2).join(' '),
  ok: opts.ok ?? true,
  ...(opts.ok === false ? { exitCode: 1 } : {}),
  ...(opts.failureKind ? { failureKind: opts.failureKind } : {}),
  ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
})

const edit = (path: string, turn = 1): NormalizedEvent => ({
  type: 'file_edit',
  tool: 'Edit',
  ts: '2026-12-01T10:00:00Z',
  turn,
  path,
  ok: true,
})

const turnRecord = (turn: number, extra: Partial<SessionTurnRecord> = {}): SessionTurnRecord => ({
  turn,
  startedAt: null,
  activeMs: null,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...extra,
})

describe('classifyFailure', () => {
  const claude = (text: string, extra: { program?: string; shell?: boolean } = {}) =>
    classifyFailure({ harness: 'claude-code', text, ...extra })
  const cursor = (
    text: string | null,
    extra: { program?: string; shell?: boolean; output?: string } = {},
  ) => classifyFailure({ harness: 'cursor', text, ...extra })

  test('reads Claude Code’s denials, rejections and sandbox refusals as denied', () => {
    for (const text of [
      "The user doesn't want to proceed with this tool use. The tool use was rejected",
      'Permission for this command was denied by a built-in Claude Code safety check',
      'Permission to use Bash has been denied.',
    ]) {
      assert.equal(claude(text, { shell: true }), 'denied', text)
    }
    assert.equal(claude('touch: /etc/x: Operation not permitted', { shell: true }), 'denied')
    assert.equal(classifyFailure({ harness: 'claude-code', text: '', rejected: true }), 'denied')
  })

  test('reads hooks, the auto mode classifier and blocked patterns as harness policy', () => {
    for (const text of [
      'Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Destructive or Unwanted Actions].',
      "The server-side auto mode classifier gave no verdict for mcp__x__archive: a hook changed this call's input",
      'PreToolUse:Bash hook error: [npx block-no-verify@1.1.2]: BLOCKED: --no-verify',
      'PreToolUse:mcp__ccd_turn__update_plan hook error: Not shown: you are a subagent. Do not call update_plan again',
      '<tool_use_error>Blocked: sleep 60 followed by: cat out.txt. To wait for a condition, use Monitor',
    ]) {
      assert.equal(claude(text, { shell: true }), 'policy', text)
    }
  })

  test('only the start of the error is the harness’s; what a command printed is not', () => {
    // A command whose output mentions blocking or approval is not a denial.
    assert.equal(
      claude('Exit code 1\nPOST /api: 405 Method Not Allowed, request was blocked by WAF', {
        program: 'curl',
        shell: true,
      }),
      'other',
    )
    assert.equal(
      cursor(null, {
        output: 'sandbox: build requires approval; not allowed',
        program: 'node',
        shell: true,
      }),
      'other',
    )
    assert.equal(
      classifyFailure({ harness: 'cursor', text: null, output: 'ok', rejected: true }),
      'denied',
    )
  })

  test('a call the user stopped is neither denied nor failed on its own', () => {
    assert.equal(
      classifyFailure({
        harness: 'claude-code',
        text: "The user doesn't want to proceed with this tool use.",
        interrupted: true,
        program: 'pnpm test',
        shell: true,
      }),
      'other',
    )
  })

  test('reads Cursor’s wordings with its own table', () => {
    assert.equal(
      cursor('{"clientVisibleErrorMessage":"This MCP server requires authentication"}'),
      'tool_error',
    )
    assert.equal(classifyFailure({ harness: 'cursor', text: null, rejected: true }), 'denied')
    assert.equal(
      cursor('zsh: command not found: foo', { program: 'foo', shell: true }),
      'not_found',
    )
  })

  test('a check is a test runner, linter or build, not the `test` builtin or a lookup', () => {
    assert.equal(claude('Exit code 1', { program: 'test', shell: true }), 'other')
    assert.equal(claude('Exit code 1', { program: 'git check-ignore', shell: true }), 'other')
    assert.equal(claude('Exit code 1', { program: 'gh pr checks', shell: true }), 'other')
    assert.equal(claude('Exit code 1', { program: 'cargo test', shell: true }), 'check_failed')
    assert.equal(claude('Exit code 2', { program: 'pnpm lint', shell: true }), 'check_failed')
  })

  test('a `cd` that fails before a check is the directory, not the check', () => {
    for (const text of [
      'Exit code 1\n(eval):cd:1: no such file or directory: packages/nope',
      'Exit code 1\ncd: no such file or directory: packages/nope',
      'Exit code 1\nbash: line 1: cd: packages/nope: No such file or directory',
    ]) {
      assert.equal(claude(text, { program: 'pnpm test', shell: true }), 'not_found', text)
    }
  })

  test('tells a check that ran and failed from a shell that could not run it', () => {
    assert.equal(
      claude('Exit code 1\nFAIL src/a.test.ts\nCannot find module ./b', {
        program: 'pnpm test',
        shell: true,
      }),
      'check_failed',
    )
    assert.equal(
      claude('Exit code 1\n src/a.ts(3,1): error TS2304', {
        program: 'pnpm typecheck',
        shell: true,
      }),
      'check_failed',
    )
    assert.equal(
      claude('ERR_PNPM_NO_SCRIPT  Missing script: tset', { program: 'pnpm tset', shell: true }),
      'not_found',
    )
    assert.equal(
      claude('Exit code 127\nzsh: command not found: vitest', { program: 'vitest', shell: true }),
      'not_found',
    )
  })

  test('sorts shell syntax, missing files, timeouts and the rest', () => {
    assert.equal(claude('zsh: no matches found: src/*.tsx', { shell: true }), 'shell_syntax')
    assert.equal(
      claude("bash: syntax error near unexpected token `)'", { shell: true }),
      'shell_syntax',
    )
    assert.equal(claude('cat: x.txt: No such file or directory', { shell: true }), 'not_found')
    assert.equal(claude('File does not exist.'), 'not_found')
    assert.equal(claude('Command timed out after 2m 0s', { shell: true }), 'timeout')
    assert.equal(claude('<tool_use_error>String to replace not found in file.'), 'tool_error')
    assert.equal(
      claude('Exit code 1\nsomething broke', { program: 'gh pr view', shell: true }),
      'other',
    )
    assert.equal(claude('something broke'), 'tool_error')
  })
})

describe('prompt signals', () => {
  test('buckets a prompt’s length and spots paths and issue links, keeping no text', () => {
    assert.deepEqual(promptShape('fix it'), {
      promptLength: 'xs',
      promptNamesPath: false,
      promptLinksIssue: false,
    })
    const shape = promptShape(
      'Look at packages/reeval/src/sessions/calls.ts and fix PER-39, see https://github.com/o/r/pull/12',
    )
    assert.equal(shape.promptLength, 's')
    assert.equal(shape.promptNamesPath, true)
    assert.equal(shape.promptLinksIssue, true)
    assert.equal(promptShape('update calls.ts please').promptNamesPath, true)
    assert.equal(promptShape('see #123').promptLinksIssue, true)
    assert.equal(promptShape('x'.repeat(5_000)).promptLength, 'xl')
  })

  test('reads a correction by the rule that fired', () => {
    assert.equal(correctionRule('add a flag', "no, that's the wrong file"), 'negation')
    assert.equal(correctionRule('add a flag', "don't touch the tests"), 'negation')
    assert.equal(correctionRule('add a flag', 'revert that change'), 'revert')
    assert.equal(correctionRule('add a flag', 'undo it'), 'revert')
    assert.equal(
      correctionRule(
        'rename the helper to parseThing everywhere',
        'rename the helper to parseThing everywhere!',
      ),
      'repeat',
    )
    assert.equal(correctionRule('add a flag', 'now add tests for it'), null)
    for (const next of [
      'No worries, now add tests',
      "Don't forget to update the docs",
      'Stop the dev server and run the build',
      'Nothing else',
    ]) {
      assert.equal(correctionRule('add a flag', next), null, next)
    }
    assert.equal(correctionRule('add a flag', 'Stop.'), 'negation')
    assert.equal(correctionRule('add a flag', "That's not right"), 'negation')
    // Injected reminders are not the user's words, so two prompts sharing one aren't a repeat.
    const reminder =
      '<system-reminder>\nLinked sessions now: top = local_1 (idle).\n</system-reminder>\n'
    assert.equal(correctionRule(`${reminder}add a flag`, `${reminder}now add tests`), null)
    assert.equal(correctionRule(`${reminder}add a flag`, `${reminder}no, not that`), 'negation')
    assert.equal(promptShape(`${reminder}ok`).promptLength, 'xs')
    assert.equal(correctionRule('add a flag', 'nothing else, thanks'), null)
  })

  test('keeps a shell call’s directory relative to the checkout, never absolute', () => {
    assert.equal(relativeCwd('/r', '/r'), '.')
    assert.equal(relativeCwd('/r/', '/r/packages/a'), 'packages/a')
    assert.equal(relativeCwd('/r', '/tmp'), undefined)
    assert.equal(relativeCwd('/r', '/rx'), undefined)
    assert.equal(relativeCwd('/r', null), undefined)
  })
})

describe('signals read from a Claude Code transcript', () => {
  test('marks failure kinds, cwd, rejections, interrupts, corrections and prompt shape', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-signals-t-')))
    dirs.push(dir)
    const at = (s: string) => `2026-12-01T10:${s}Z`
    const rows = [
      {
        type: 'user',
        timestamp: at('00:00'),
        cwd: dir,
        message: { role: 'user', content: 'run the tests in packages/a' },
      },
      {
        type: 'assistant',
        timestamp: at('00:05'),
        cwd: join(dir, 'packages/a'),
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } },
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'rm -rf dist' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: at('00:10'),
        cwd: dir,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              is_error: true,
              content: 'Exit code 1\nFAIL secret-token-xyz',
            },
            {
              type: 'tool_result',
              tool_use_id: 't2',
              is_error: true,
              content:
                "The user doesn't want to proceed with this tool use. The tool use was rejected",
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: at('00:11'),
        cwd: dir,
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user]' }],
        },
      },
      {
        type: 'user',
        timestamp: at('01:00'),
        cwd: dir,
        message: { role: 'user', content: "no, don't delete dist" },
      },
      {
        type: 'assistant',
        timestamp: at('01:05'),
        cwd: dir,
        message: { role: 'assistant', content: [] },
      },
    ]
    const path = join(dir, 't.jsonl')
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
    const parsed = parseTranscriptJsonl(path, dir)

    const shells = parsed.events.filter((e) => e.type === 'shell_exec')
    assert.deepEqual(
      shells.map((e) => [e.command, e.failureKind, e.cwd]),
      [
        ['pnpm test', 'check_failed', 'packages/a'],
        ['rm -rf dist', 'denied', 'packages/a'],
      ],
    )
    assert.equal(parsed.turns, 2)
    const [t1, t2] = parsed.turnStats
    assert.equal(t1?.interrupted, true)
    assert.equal(t1?.rejectedCalls, 1)
    assert.equal(t1?.corrected, true)
    assert.equal(t1?.correctedRule, 'negation')
    assert.equal(t1?.promptNamesPath, true)
    assert.equal(t2?.interrupted, false)
    assert.equal(t2?.corrected, undefined)
    // Only buckets are kept: no prompt or raw error text in what the parser returns.
    const out = JSON.stringify({ events: parsed.events, turns: parsed.turnStats })
    assert.ok(!out.includes('secret-token-xyz'))
    assert.ok(!out.includes('run the tests'))
    assert.ok(!out.includes(dir))
  })
})

describe('a call the user stopped in a Claude Code transcript', () => {
  test('marks the turn interrupted and counts no rejection or denial', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-signals-t-')))
    dirs.push(dir)
    const rows = [
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:00Z',
        cwd: dir,
        message: { role: 'user', content: 'run the tests' },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:00:05Z',
        cwd: dir,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:10Z',
        cwd: dir,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              is_error: true,
              content:
                "The user doesn't want to proceed with this tool use. The tool use was rejected",
            },
            { type: 'text', text: '[Request interrupted by user for tool use]' },
          ],
        },
      },
    ]
    const path = join(dir, 't.jsonl')
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
    const parsed = parseTranscriptJsonl(path, dir)
    const [call] = parsed.events.filter((e) => e.type === 'shell_exec')
    assert.equal(call?.failureKind, 'other')
    assert.equal(parsed.turnStats[0]?.interrupted, true)
    assert.equal(parsed.turnStats[0]?.rejectedCalls, 0)
  })
})

describe('signals read from Cursor’s store', () => {
  test('reads cwd, rejections, stopped calls and prompts, and stores them', () => {
    const repo = makeRepo()
    const id = 'c-signals'
    const ms = (t: string) => Date.parse(`2026-12-01T${t}Z`)
    const at = (t: string) => new Date(ms(t)).toISOString()
    writeCursorStore(h, [
      {
        id,
        folder: repo,
        createdAt: ms('10:00:00'),
        lastUpdatedAt: ms('10:10:30'),
        bubbles: [
          { id: 'b1', type: 1, createdAt: at('10:00:00'), text: 'fix the build in packages/b' },
          {
            id: 'b2',
            type: 2,
            createdAt: at('10:00:10'),
            tool: {
              name: 'run_terminal_command_v2',
              params: { command: 'pnpm build', cwd: join(repo, 'packages/b') },
              result: {
                output: 'error TS2304',
                exitCode: 1,
                rejected: false,
                notInterrupted: true,
              },
            },
          },
          {
            id: 'b3',
            type: 2,
            createdAt: at('10:00:20'),
            tool: {
              name: 'run_terminal_command_v2',
              params: { command: 'git push', cwd: repo },
              result: { rejected: true },
            },
          },
          {
            id: 'b4',
            type: 2,
            createdAt: at('10:00:30'),
            tool: {
              name: 'run_terminal_command_v2',
              params: { command: 'pnpm dev', cwd: '/elsewhere' },
              status: 'cancelled',
            },
          },
          { id: 'b5', type: 1, createdAt: at('10:10:00'), text: 'revert that' },
          { id: 'b6', type: 2, createdAt: at('10:10:30') },
        ],
      },
    ])
    scan(repo, h)
    const db = openSessionsDb()
    try {
      const shells = listSessionEvents(db, id).filter((e) => e.type === 'shell_exec')
      assert.deepEqual(
        shells.map((e) => [e.command, e.failureKind, e.cwd]),
        [
          ['pnpm build', 'check_failed', 'packages/b'],
          ['git push', 'denied', '.'],
          ['pnpm dev', undefined, undefined],
        ],
      )
      const [t1, t2] = listTurnsForSessions(db, [id]).get(id) ?? []
      assert.equal(t1?.rejectedCalls, 1)
      assert.equal(t1?.interrupted, true)
      assert.equal(t1?.corrected, true)
      assert.equal(t1?.correctedRule, 'revert')
      assert.equal(t1?.promptLength, 'xs')
      assert.equal(t2?.interrupted, false)
    } finally {
      db.close()
    }
  })

  test('adds the signal columns to a database recorded before them', () => {
    const path = process.env.REEVAL_SESSIONS_DB as string
    const before = openSessionsDb(path)
    before.exec(`
      ALTER TABLE events DROP COLUMN failure_kind;
      ALTER TABLE events DROP COLUMN cwd;
      ALTER TABLE session_turns DROP COLUMN interrupted;
      ALTER TABLE session_turns DROP COLUMN prompt_length;
      INSERT INTO session_turns (session_id, repo_root, turn) VALUES ('old', '/r', 1);
    `)
    before.close()
    const db = openSessionsDb(path)
    try {
      const cols = (table: string) =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        )
      assert.ok(cols('events').includes('failure_kind'))
      assert.ok(cols('events').includes('cwd'))
      assert.ok(cols('session_turns').includes('interrupted'))
      assert.ok(cols('session_turns').includes('prompt_length'))
      // An older row has none of the signals rather than false ones.
      assert.deepEqual(listTurnsForSessions(db, ['old']).get('old'), [turnRecord(1)])
    } finally {
      db.close()
    }
  })

  test('round-trips every turn signal through the database', () => {
    const db = openSessionsDb()
    try {
      const s = session({ sessionId: 'rt' })
      const turns = [
        turnRecord(1, {
          interrupted: true,
          rejectedCalls: 2,
          corrected: true,
          correctedRule: 'repeat',
          promptLength: 'm',
          promptNamesPath: true,
          promptLinksIssue: false,
        }),
        turnRecord(2),
      ]
      upsertSessionWithEvents(
        db,
        s,
        [shell('pnpm lint', { ok: false, failureKind: 'check_failed', cwd: '.' })],
        [],
        [],
        turns,
      )
      assert.deepEqual(listTurnsForSessions(db, ['rt']).get('rt'), turns)
      const [e] = listSessionEvents(db, 'rt')
      assert.equal(e?.failureKind, 'check_failed')
      assert.equal(e?.cwd, '.')
    } finally {
      db.close()
    }
  })
})

describe('insights use the signals', () => {
  test('an edit/fail cycle counts failed checks, never denials or missing files', () => {
    const noisy = [
      edit('src/a.ts'),
      shell('rm x', { ok: false, failureKind: 'denied' }),
      edit('src/a.ts'),
      shell('cat y', { ok: false, failureKind: 'not_found' }),
      edit('src/a.ts'),
    ]
    assert.deepEqual(findSessionThrash(noisy), [])
    const real = [
      edit('src/a.ts'),
      shell('pnpm test', { ok: false, failureKind: 'check_failed' }),
      edit('src/a.ts'),
      shell('pnpm test', { ok: false, failureKind: 'check_failed' }),
      edit('src/a.ts'),
    ]
    assert.deepEqual(
      findSessionThrash(real).map((t) => [t.kind, t.target]),
      [['edit_fail_cycle', 'src/a.ts']],
    )
  })

  test('friction groups failures by kind and says how many of each there were', () => {
    const sessions = [session({ sessionId: 'a' }), session({ sessionId: 'b' })]
    const denied = () => shell('git push', { ok: false, failureKind: 'denied' })
    const events = new Map<string, NormalizedEvent[]>([
      ['a', [denied(), denied(), shell('pnpm test', { ok: false, failureKind: 'check_failed' })]],
      ['b', [denied()]],
    ])
    const insights = computeSessionsInsights({
      sessions,
      eventsBySession: events,
      turnsBySession: new Map(),
    })
    assert.deepEqual(
      insights.failureKinds.map((k) => [k.kind, k.failures, k.sessions]),
      [
        ['denied', 3, 2],
        ['check_failed', 1, 1],
      ],
    )
    const [f] = insights.friction
    assert.equal(f?.failureKind, 'denied')
    assert.match(f?.hint ?? '', /Allowlist/)
    assert.equal(
      failureKindsLine(insights),
      'Of 4 failed calls: 3 permission denials, 1 failed checks (tests, types, lint, build).',
    )
  })
})

describe('friction across sessions recorded before and after kinds', () => {
  test('keeps one group, with the kind the classified failures had', () => {
    const sessions = [session({ sessionId: 'old' }), session({ sessionId: 'new' })]
    const events = new Map<string, NormalizedEvent[]>([
      ['old', [shell('pnpm deploy', { ok: false })]],
      ['new', [shell('pnpm deploy', { ok: false, failureKind: 'check_failed' })]],
    ])
    const insights = computeSessionsInsights({
      sessions,
      eventsBySession: events,
      turnsBySession: new Map(),
    })
    assert.deepEqual(
      insights.friction.map((f) => [f.fingerprint, f.failures, f.sessions, f.failureKind]),
      [['pnpm deploy', 2, 2, 'check_failed']],
    )
    assert.equal(
      failureKindsLine(insights),
      'Of 2 failed calls: 1 failed checks (tests, types, lint, build), 1 not classified (recorded before kinds were).',
    )
  })
})

describe('optimize uses the signals', () => {
  const run = (events: Record<string, NormalizedEvent[]>) => {
    const sessions = Object.keys(events).map((sessionId) => session({ sessionId }))
    const input = {
      sessions,
      eventsBySession: new Map(Object.entries(events)),
      turnsBySession: new Map<string, SessionTurnRecord[]>(),
    }
    return computeOptimize({
      repoRoot: '/repo',
      ...input,
      insights: computeSessionsInsights(input),
      snapshotFiles: [],
      pricer: (model: string) => BUNDLED_PRICES[model] ?? null,
      env: emptyOptimizeEnvironment(),
    }).findings
  }

  test('repeated denials are a permissions finding, whatever the error says', () => {
    const denied = () => shell('git push origin main', { ok: false, failureKind: 'denied' })
    const findings = run({ a: [denied(), denied()], b: [denied()] })
    const f = findings.find((x) => x.rule === 'permission-denied')
    assert.ok(f, findings.map((x) => x.id).join(', '))
    assert.match(f.fix, /Bash\(git push \*\)/)
  })

  test('harness policy refusals are an FYI finding with nothing to allowlist', () => {
    const blocked = () => shell('sleep 60 ; cat out.txt', { ok: false, failureKind: 'policy' })
    const findings = run({ a: [blocked(), blocked()], b: [blocked()] })
    assert.equal(
      findings.some((x) => x.rule === 'permission-denied'),
      false,
    )
    const f = findings.find((x) => x.rule === 'harness-policy')
    assert.ok(f, findings.map((x) => x.id).join(', '))
    assert.equal(f.group, 'fyi')
    assert.doesNotMatch(f.fix, /permissions\.allow|Bash\(/)
  })

  test('a command not found from one directory and working from another is a wrong-cwd finding', () => {
    const findings = run({
      a: [
        shell('pnpm lint', { ok: false, failureKind: 'not_found', cwd: 'packages/a' }),
        shell('pnpm lint', { cwd: '.' }),
      ],
      b: [shell('pnpm lint', { ok: false, failureKind: 'not_found', cwd: 'packages/a' })],
    })
    const f = findings.find((x) => x.rule === 'wrong-cwd')
    assert.ok(f, findings.map((x) => x.id).join(', '))
    assert.equal(f.id, 'wrong-cwd:pnpm lint@packages/a')
    assert.match(f.fix, /from `\.` \(the repo root\)/)
    assert.equal(f.sessionCount, 2)
  })

  test('no wrong-cwd finding when the command never worked anywhere', () => {
    const fail = () =>
      shell('pnpm lint', { ok: false, failureKind: 'not_found', cwd: 'packages/a' })
    assert.equal(
      run({ a: [fail(), fail()] }).some((x) => x.rule === 'wrong-cwd'),
      false,
    )
  })
})

describe('one-shot uses the turn reactions', () => {
  test('a corrected turn, or one with a rejected call, is not one-shot', () => {
    const checkedEdit = (turn: number) => [edit('src/a.ts', turn), shell('pnpm test', { turn })]
    const s = session({ sessionId: 's', turns: 3 })
    const oneShot = computeOneShot({
      sessions: [s],
      eventsBySession: new Map([['s', [...checkedEdit(1), ...checkedEdit(2), ...checkedEdit(3)]]]),
      turnsBySession: new Map([
        [
          's',
          [
            turnRecord(1, { corrected: true, correctedRule: 'negation' }),
            turnRecord(2, { rejectedCalls: 1 }),
            turnRecord(3, { corrected: false, rejectedCalls: 0 }),
          ],
        ],
      ]),
    })
    assert.equal(oneShot.editTurns, 3)
    assert.equal(oneShot.oneShotTurns, 1)
    assert.equal(oneShot.ratePct, 33.3)
  })
})
