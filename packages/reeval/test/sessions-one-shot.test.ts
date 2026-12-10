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

  test('touching a file again after a check has run on it is a retry', () => {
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

  test('moving on to other files after each check is not a retry', () => {
    const r = countRetries([
      edit('src/a.ts'),
      shell('pnpm test'),
      edit('src/b.ts'),
      shell('pnpm test'),
      edit('src/c.ts'),
    ])
    assert.equal(r.retries, 0)
  })

  test('editing a file twice before any check runs is not a retry', () => {
    assert.equal(countRetries([edit('a.ts'), read('a.ts'), edit('a.ts')]).retries, 0)
  })

  test('lookups like rg, git diff and sed -n between edits do not count as a check', () => {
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
    const errored: NormalizedEvent = { ...edit('a.ts'), errorSig: 'no match' }
    assert.equal(countRetries([errored, shell('pnpm test'), edit('a.ts')]).retries, 0)
  })

  test('each file needs a check after its own last edit, and files come back sorted', () => {
    const r = countRetries([
      edit('b.ts'),
      edit('a.ts'),
      shell('pnpm test'),
      edit('c.ts'),
      edit('a.ts'),
      edit('a.ts'),
      edit('b.ts'),
      shell('pnpm test'),
      edit('c.ts'),
    ])
    assert.deepEqual(r, { retries: 3, files: ['a.ts', 'b.ts', 'c.ts'] })
  })

  test('a check before the first edit makes no retry', () => {
    assert.equal(countRetries([shell('pnpm test'), edit('a.ts'), edit('a.ts')]).retries, 0)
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

  test('a turn without edits that matches several types takes the first that applies', () => {
    assert.equal(classifyTurn([tool('Agent'), tool('TodoWrite')]), 'planning')
    assert.equal(classifyTurn([shell('pnpm test', { agentId: 'x' })]), 'delegation')
    assert.equal(classifyTurn([tool('Task'), shell('pnpm test')]), 'delegation')
    assert.equal(classifyTurn([shell('pnpm build'), shell('git push')]), 'git')
    assert.equal(classifyTurn([shell('node --test a.test.ts'), shell('git push')]), 'testing')
    assert.equal(classifyTurn([shell('pnpm build'), tool('WebSearch')]), 'build')
    assert.equal(classifyTurn([shell('cat build.log')]), 'exploration')
    assert.equal(classifyTurn([tool('web_fetch')]), 'exploration')
    assert.equal(classifyTurn([shell('node script.js')]), 'other')
  })

  test('context the harness loaded on its own is not tool use', () => {
    const rules: NormalizedEvent = { ...read('AGENTS.md'), loadReason: 'session_start' }
    assert.equal(classifyTurn([rules]), 'conversation')
    const skillFile: NormalizedEvent = {
      type: 'skill_load',
      tool: 'Read',
      ts: '2026-12-01T10:00:00Z',
      turn: 1,
      loadReason: 'skill_file_read',
    }
    assert.equal(classifyTurn([skillFile]), 'conversation')
    assert.equal(classifyTurn([{ ...read('a.ts'), loadReason: 'tool_read' }]), 'exploration')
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

  test('an edit turn is checked only by a shell command that runs after its first edit', () => {
    const checked = (events: NormalizedEvent[]) =>
      analyzeSessionTurns({ model: 'opus' }, events)[0]?.checked
    assert.equal(checked([edit('a.ts'), shell('pnpm test', { ok: false })]), true)
    assert.equal(checked([edit('a.ts', { agentId: 'sub' }), shell('pnpm test')]), true)
    assert.equal(checked([shell('pnpm test'), edit('a.ts')]), false, 'a check before the edits')
    assert.equal(checked([edit('a.ts'), shell('rg foo'), shell('git diff')]), false)
    assert.equal(checked([edit('a.ts'), edit('b.ts')]), false)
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
  test('rates overall, by model and by task type, with unchecked and mixed-model turns left out', () => {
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
          // Turn 3: opus and a haiku subagent both edit: mixed, and nothing checks it.
          edit('src/b.ts', { turn: 3 }),
          edit('src/c.ts', { turn: 3, agentId: 'h' }),
          // Turn 4: unchecked coding.
          edit('src/d.ts', { turn: 4 }),
        ],
      ],
      [
        's2',
        [
          // Turn 1: one-shot docs.
          edit('README.md'),
          shell('pnpm docs:check'),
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
    assert.equal(o.editTurns, 5)
    assert.equal(o.uncheckedTurns, 2)
    assert.equal(o.oneShotTurns, 2)
    assert.equal(o.ratePct, 66.7)
    assert.equal(o.mixedModelTurns, 1)
    assert.deepEqual(
      o.byModel.map((m) => [m.model, m.editTurns, m.uncheckedTurns, m.oneShotTurns, m.ratePct]),
      [
        ['opus', 3, 1, 1, 50],
        ['sonnet', 1, 0, 1, 100],
      ],
    )
    assert.deepEqual(
      o.byTaskType.map((t) => [t.taskType, t.turns, t.editTurns, t.uncheckedTurns, t.ratePct]),
      [
        ['coding', 4, 4, 2, 50],
        ['docs', 1, 1, 0, 100],
        ['exploration', 1, 0, 0, null],
      ],
    )
    assert.deepEqual(
      o.sessions.map((s) => [s.sessionId, s.editTurns, s.uncheckedTurns, s.ratePct]),
      [
        ['s1', 4, 2, 50],
        ['s2', 1, 0, 100],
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

  test('edit turns nothing checked leave the rate null, not 100%', () => {
    const o = computeOneShot({
      sessions: [session({ sessionId: 's' })],
      eventsBySession: new Map([['s', [edit('a.ts'), edit('b.ts', { turn: 2 })]]]),
      turnsBySession: new Map(),
    })
    assert.deepEqual([o.editTurns, o.uncheckedTurns, o.oneShotTurns, o.ratePct], [2, 2, 0, null])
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
        shell('pnpm test', { turn: 2 }),
        edit('src/c.ts', { turn: 3 }),
      ])
    } finally {
      db.close()
    }
    const report = buildSessionsReport({ cwd: repo })
    const o = report.insights.oneShot
    assert.equal(o.editTurns, 3)
    assert.equal(o.uncheckedTurns, 1)
    assert.equal(o.ratePct, 50)
    assert.deepEqual(
      o.byModel.map((m) => m.model),
      ['opus'],
    )
    const plain = formatSessionsReport(report)
    assert.ok(plain.includes('One-shot rate (checked edit turns'), plain)
    assert.ok(plain.includes('50% of 2 checked edit turns (1 one-shot)'), plain)
    assert.ok(plain.includes('1 unchecked edit turn left out of the rate'), plain)
    const md = formatSessionsMarkdown(report)
    assert.ok(md.includes('## One-shot rate'))
    assert.ok(md.includes('`opus`'))
  })
})
