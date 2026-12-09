// Tests for the one-shot rate of edit turns in `reeval sessions`: retry detection, the
// metadata-only task classifier, and the overall, by-model and by-task-type rates.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { openSessionsDb, upsertSessionWithEvents } from '../src/sessions/db.ts'
import {
  analyzeSessionTurns,
  classifyTurn,
  computeOneShot,
  countRetries,
  isDocPath,
  isReadOnlyShell,
  isTestPath,
} from '../src/sessions/one-shot.ts'
import {
  buildSessionsReport,
  formatSessionsMarkdown,
  formatSessionsReport,
} from '../src/sessions/report.ts'
import type {
  NormalizedEvent,
  SessionAgentRecord,
  SessionRecord,
  SessionTurnRecord,
} from '../src/sessions/types.ts'

const dirs: string[] = []
let savedDbEnv: string | undefined

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-one-shot-db-'))
  dirs.push(dbDir)
  process.env.REEVAL_SESSIONS_DB = join(dbDir, 'sessions.db')
})

afterEach(() => {
  if (savedDbEnv === undefined) delete process.env.REEVAL_SESSIONS_DB
  else process.env.REEVAL_SESSIONS_DB = savedDbEnv
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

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

const turnRow = (turn: number): SessionTurnRecord => ({
  turn,
  startedAt: null,
  activeMs: null,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
})

type Opts = { turn?: number; agentId?: string }

const shell = (command: string, opts: Opts & { ok?: boolean } = {}): NormalizedEvent => ({
  type: 'shell_exec',
  tool: 'Bash',
  ts: '2026-12-01T10:00:00Z',
  turn: opts.turn ?? 1,
  command,
  ok: opts.ok ?? true,
  ...(opts.ok === false ? { exitCode: 1 } : {}),
  ...(opts.agentId ? { agentId: opts.agentId } : {}),
})

const edit = (path: string, opts: Opts & { ok?: boolean } = {}): NormalizedEvent => ({
  type: 'file_edit',
  tool: 'Edit',
  ts: '2026-12-01T10:00:00Z',
  turn: opts.turn ?? 1,
  path,
  ok: opts.ok ?? true,
  ...(opts.agentId ? { agentId: opts.agentId } : {}),
})

const read = (path: string, opts: Opts = {}): NormalizedEvent => ({
  type: 'file_read',
  tool: 'Read',
  ts: '2026-12-01T10:00:00Z',
  turn: opts.turn ?? 1,
  path,
  ...(opts.agentId ? { agentId: opts.agentId } : {}),
})

const tool = (name: string, opts: Opts = {}): NormalizedEvent => ({
  type: 'tool_call',
  tool: name,
  ts: '2026-12-01T10:00:00Z',
  turn: opts.turn ?? 1,
  ...(opts.agentId ? { agentId: opts.agentId } : {}),
})

const agent = (
  agentId: string,
  model: string | null,
): Pick<SessionAgentRecord, 'agentId' | 'model'> => ({
  agentId,
  model,
})

describe('countRetries', () => {
  test('a turn that edits, then runs a check once, is one-shot', () => {
    const r = countRetries([edit('src/a.ts'), edit('src/b.ts'), shell('pnpm test')])
    assert.deepEqual(r, { retries: 0, files: [] })
  })

  test('the same file edited again after a shell command is a retry', () => {
    const r = countRetries([
      edit('src/a.ts'),
      shell('pnpm test', { ok: false }),
      edit('src/a.ts'),
      shell('pnpm test'),
      edit('src/a.ts'),
    ])
    assert.deepEqual(r, { retries: 2, files: ['src/a.ts'] })
  })

  test('the shell command need not fail: re-editing after any check is a retry', () => {
    assert.equal(countRetries([edit('a.ts'), shell('pnpm build'), edit('a.ts')]).retries, 1)
  })

  test('different files across shell steps are not a retry', () => {
    const r = countRetries([
      edit('src/a.ts'),
      shell('pnpm test'),
      edit('src/b.ts'),
      shell('pnpm test'),
      edit('src/c.ts'),
    ])
    assert.equal(r.retries, 0)
  })

  test('editing a file twice with no shell command between is not a retry', () => {
    assert.equal(countRetries([edit('a.ts'), read('a.ts'), edit('a.ts')]).retries, 0)
  })

  test('a read-only shell command between edits is research, not a check', () => {
    const r = countRetries([
      edit('a.ts'),
      shell('rg foo src'),
      shell('git diff'),
      shell("sed -n '1,20p' a.ts"),
      edit('a.ts'),
    ])
    assert.equal(r.retries, 0)
    assert.equal(
      countRetries([edit('a.ts'), shell("sed -i '' s/a/b/ b.ts"), edit('a.ts')]).retries,
      1,
    )
  })

  test('a failed edit is not an edit', () => {
    const r = countRetries([edit('a.ts', { ok: false }), shell('pnpm test'), edit('a.ts')])
    assert.equal(r.retries, 0)
  })
})

describe('isReadOnlyShell', () => {
  test('lookups are read-only, checks and writes are not', () => {
    for (const c of ['cat a.ts', 'rg foo', 'ls -la', 'git log --oneline', 'git status']) {
      assert.equal(isReadOnlyShell(shell(c)), true, c)
    }
    for (const c of ['pnpm test', 'git commit -m x', 'node script.js', 'sed -i s/a/b/ f']) {
      assert.equal(isReadOnlyShell(shell(c)), false, c)
    }
  })

  test('every program on the command line must only read', () => {
    for (const c of ['cd pkg && rg foo | head', 'git status && git diff', "bash -lc 'cat a'"]) {
      assert.equal(isReadOnlyShell(shell(c)), true, c)
    }
    for (const c of ['rg foo && pnpm test', 'echo start; pnpm build', 'cat a.ts | node x.js']) {
      assert.equal(isReadOnlyShell(shell(c)), false, c)
    }
    assert.equal(countRetries([edit('a.ts'), shell('ls && pnpm test'), edit('a.ts')]).retries, 1)
  })
})

describe('classifyTurn', () => {
  test('file kinds', () => {
    assert.equal(isTestPath('packages/x/test/a.test.ts'), true)
    assert.equal(isTestPath('src/a.spec.tsx'), true)
    assert.equal(isTestPath('pkg/a_test.go'), true)
    assert.equal(isTestPath('tests/test_a.py'), true)
    assert.equal(isTestPath('src/contest.ts'), false)
    assert.equal(isDocPath('README.md'), true)
    assert.equal(isDocPath('docs/guide/x.mdx'), true)
    assert.equal(isDocPath('test/fixtures/README.md'), false)
    assert.equal(isDocPath('src/a.ts'), false)
  })

  test('edit turns: docs, testing, debugging, coding', () => {
    assert.equal(classifyTurn([edit('README.md'), edit('docs/a.mdx')]), 'docs')
    assert.equal(classifyTurn([edit('test/a.test.ts'), shell('pnpm test')]), 'testing')
    assert.equal(
      classifyTurn([shell('pnpm test', { ok: false }), read('src/a.ts'), edit('src/a.ts')]),
      'debugging',
    )
    assert.equal(
      classifyTurn([shell('rg missing', { ok: false }), edit('src/a.ts')]),
      'coding',
      'a search with no match is not a failure',
    )
    assert.equal(classifyTurn([edit('src/a.ts'), shell('pnpm test', { ok: false })]), 'coding')
    assert.equal(classifyTurn([edit('src/a.ts'), edit('test/a.test.ts')]), 'coding')
  })

  test('turns without edits go by what they ran', () => {
    assert.equal(classifyTurn([]), 'conversation')
    assert.equal(classifyTurn([tool('TodoWrite'), read('a.ts')]), 'planning')
    assert.equal(classifyTurn([tool('Agent'), read('a.ts', { agentId: 'x' })]), 'delegation')
    assert.equal(classifyTurn([shell('pnpm test'), shell('git commit -m x')]), 'testing')
    assert.equal(classifyTurn([shell('git commit -m x'), shell('git push')]), 'git')
    assert.equal(classifyTurn([shell('gh pr create --draft')]), 'git')
    assert.equal(classifyTurn([shell('pnpm build'), read('a.ts')]), 'build')
    assert.equal(classifyTurn([read('a.ts'), tool('Grep'), shell('rg foo')]), 'exploration')
    assert.equal(classifyTurn([tool('mcp__linear__get_issue')]), 'other')
  })

  test('context the harness loaded on its own is not tool use', () => {
    const rules: NormalizedEvent = { ...read('AGENTS.md'), loadReason: 'session_start' }
    assert.equal(classifyTurn([rules]), 'conversation')
  })
})

describe('analyzeSessionTurns', () => {
  test('subagent edits count toward the turn that spawned them, retries found per agent', () => {
    const turns = analyzeSessionTurns(
      { model: 'opus' },
      [
        tool('Agent'),
        edit('src/a.ts', { agentId: 'sub' }),
        shell('pnpm test'),
        edit('src/a.ts', { agentId: 'sub2' }),
      ],
      [agent('sub', 'sonnet'), agent('sub2', null)],
    )
    assert.equal(turns.length, 1)
    assert.equal(turns[0]?.hasEdits, true)
    assert.equal(turns[0]?.retries, 0, "another agent's shell command doesn't make a retry")
    assert.deepEqual(
      turns[0]?.models,
      ['opus', 'sonnet'],
      'a subagent with no model runs on the session model',
    )
  })

  test('turns with no events are conversation turns', () => {
    const turns = analyzeSessionTurns(
      { model: null },
      [edit('a.ts', { turn: 2 })],
      [],
      [turnRow(1), turnRow(2)],
    )
    assert.deepEqual(
      turns.map((t) => [t.turn, t.taskType, t.hasEdits, t.models]),
      [
        [1, 'conversation', false, []],
        [2, 'coding', true, ['(unknown)']],
      ],
    )
  })
})

describe('computeOneShot', () => {
  test('rates overall, by model and by task type, with mixed-model turns left out', () => {
    const sessions = [
      session({ sessionId: 's1', model: 'opus', turns: 3 }),
      session({ sessionId: 's2', model: 'sonnet', turns: 2 }),
    ]
    const eventsBySession = new Map<string, NormalizedEvent[]>([
      [
        's1',
        [
          // Turn 1: one-shot coding.
          edit('src/a.ts'),
          shell('pnpm test'),
          // Turn 2: retried coding.
          edit('src/a.ts', { turn: 2 }),
          shell('pnpm test', { turn: 2, ok: false }),
          edit('src/a.ts', { turn: 2 }),
          // Turn 3: opus and a haiku subagent both edit: mixed.
          edit('src/b.ts', { turn: 3 }),
          edit('src/c.ts', { turn: 3, agentId: 'h' }),
        ],
      ],
      [
        's2',
        [
          // Turn 1: one-shot docs.
          edit('README.md'),
          // Turn 2: exploration, no edits.
          read('src/a.ts', { turn: 2 }),
        ],
      ],
    ])
    const o = computeOneShot({
      sessions,
      eventsBySession,
      turnsBySession: new Map(),
      agentsBySession: new Map([['s1', [{ ...agent('h', 'haiku') } as SessionAgentRecord]]]),
    })
    assert.equal(o.editTurns, 4)
    assert.equal(o.oneShotTurns, 3)
    assert.equal(o.ratePct, 75)
    assert.equal(o.mixedModelTurns, 1)
    assert.deepEqual(
      o.byModel.map((m) => [m.model, m.editTurns, m.oneShotTurns, m.ratePct]),
      [
        ['opus', 2, 1, 50],
        ['sonnet', 1, 1, 100],
      ],
    )
    assert.deepEqual(
      o.byTaskType.map((t) => [t.taskType, t.turns, t.editTurns, t.ratePct]),
      [
        ['coding', 3, 3, 66.7],
        ['docs', 1, 1, 100],
        ['exploration', 1, 0, null],
      ],
    )
    assert.deepEqual(
      o.sessions.map((s) => [s.sessionId, s.editTurns, s.ratePct]),
      [
        ['s1', 3, 66.7],
        ['s2', 1, 100],
      ],
    )
    assert.deepEqual(
      o.retriedTurns.map((t) => [t.sessionId, t.turn, t.retries, t.files]),
      [['s1', 2, 1, ['src/a.ts']]],
    )
  })

  test('no edit turns leaves the rate null', () => {
    const o = computeOneShot({
      sessions: [session({ sessionId: 's' })],
      eventsBySession: new Map([['s', [read('a.ts')]]]),
      turnsBySession: new Map(),
    })
    assert.equal(o.editTurns, 0)
    assert.equal(o.ratePct, null)
  })
})

describe('report', () => {
  test('--json, --plain and markdown show the one-shot rate', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-one-shot-repo-')))
    dirs.push(repo)
    writeFileSync(join(repo, 'AGENTS.md'), '# Agents\n')
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
    const db = openSessionsDb()
    try {
      upsertSessionWithEvents(db, session({ sessionId: 'one', repoRoot: repo, model: 'opus' }), [
        edit('src/a.ts'),
        shell('pnpm test', { ok: false }),
        edit('src/a.ts'),
        edit('src/b.ts', { turn: 2 }),
      ])
    } finally {
      db.close()
    }
    const report = buildSessionsReport({ cwd: repo })
    const o = report.insights.oneShot
    assert.equal(o.editTurns, 2)
    assert.equal(o.ratePct, 50)
    assert.deepEqual(
      o.byModel.map((m) => m.model),
      ['opus'],
    )
    const plain = formatSessionsReport(report)
    assert.ok(plain.includes('One-shot rate (edit turns'), plain)
    assert.ok(plain.includes('50% of 2 edit turns (1 one-shot)'), plain)
    const md = formatSessionsMarkdown(report)
    assert.ok(md.includes('## One-shot rate'))
    assert.ok(md.includes('`opus`'))
  })
})
