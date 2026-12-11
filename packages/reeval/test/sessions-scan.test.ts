// Tests for reading `reeval sessions` from the files Claude Code and Cursor keep on disk: finding a
// repository's transcripts (its checkout, linked worktrees and subagents), skipping unchanged ones,
// not counting a forked session's copied rows twice, rereading sessions hooks recorded, rebuilding
// the context snapshot from git, Cursor's store and usage export, and never storing prompt text.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { storeCursorUsage } from '../src/sessions/cursor-usage.ts'
import {
  getSession,
  listAgentsForSessions,
  listSessionEvents,
  listSessions,
  listTurnsForSessions,
  openSessionsDb,
  upsertSessionWithEvents,
} from '../src/sessions/db.ts'
import { buildSessionsReport } from '../src/sessions/report.ts'
import type { SessionRecord } from '../src/sessions/types.ts'
import {
  type SessionsHome,
  scan,
  sessionsHome,
  touch,
  writeClaudeSession,
  writeCursorStore,
} from './support/sessions.ts'

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'

const dirs: string[] = []
let h: SessionsHome
let dbPath: string

beforeEach(() => {
  h = sessionsHome()
  dirs.push(h.home)
  dbPath = join(h.home, 'sessions.db')
})

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) => gitAt(cwd, undefined, ...args)

/** Runs git with its commit and reflog times set to `date`, when given. */
const gitAt = (cwd: string, date: string | undefined, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) },
  }).trim()

function makeRepo(
  files: Record<string, string> = { 'AGENTS.md': '# Agents\nUse pnpm.\n' },
  date = '2026-11-30T00:00:00Z',
  at?: string,
) {
  const dir = at ?? realpathSync(mkdtempSync(join(tmpdir(), 'reeval-scan-repo-')))
  if (at) execFileSync('mkdir', ['-p', at])
  dirs.push(dir)
  git(dir, 'init', '-q', '-b', 'main')
  for (const [rel, text] of Object.entries(files)) {
    execFileSync('mkdir', ['-p', join(dir, rel, '..')])
    writeFileSync(join(dir, rel), text)
  }
  git(dir, 'add', '-A')
  gitAt(dir, date, 'commit', '-qm', 'init')
  return dir
}

const SECRET_PROMPT = 'please fix the login bug, token sk-live-abcdef1234567890'

function claudeRows(
  id: string,
  cwd: string,
  day = '2026-12-01',
  extra: { model?: string; tool?: { name: string; input: Record<string, unknown> } } = {},
) {
  const base = { sessionId: id, cwd, gitBranch: 'main' }
  return [
    {
      ...base,
      type: 'attachment',
      timestamp: `${day}T10:00:00Z`,
      attachment: {
        type: 'instructions',
        files: [{ path: join(cwd, 'AGENTS.md'), type: 'Project' }],
      },
    },
    {
      ...base,
      type: 'user',
      uuid: `${id}-u1`,
      timestamp: `${day}T10:00:00Z`,
      message: { role: 'user', content: SECRET_PROMPT },
    },
    {
      ...base,
      type: 'assistant',
      uuid: `${id}-a1`,
      requestId: `${id}-r1`,
      timestamp: `${day}T10:00:05Z`,
      message: {
        id: `${id}-m1`,
        role: 'assistant',
        model: extra.model ?? 'claude-opus-5-5',
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 400 },
        content: [
          {
            type: 'tool_use',
            id: `${id}-t1`,
            name: extra.tool?.name ?? 'Read',
            input: extra.tool?.input ?? { file_path: join(cwd, 'AGENTS.md') },
          },
        ],
      },
    },
    {
      ...base,
      type: 'user',
      uuid: `${id}-u2`,
      timestamp: `${day}T10:00:08Z`,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `${id}-t1`, content: 'file contents here' }],
      },
    },
  ]
}

function stored(sessionId: string): SessionRecord | null {
  const db = openSessionsDb(dbPath)
  try {
    return getSession(db, sessionId)
  } finally {
    db.close()
  }
}

describe('Claude Code transcripts', () => {
  test('finds the checkout and linked worktree sessions, with snapshot, instructions and subagents', () => {
    const repo = makeRepo()
    const wt = join(repo, '.claude', 'worktrees', 'feature')
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', wt)
    writeClaudeSession(h, repo, 'sess-main', claudeRows('sess-main', repo))
    writeClaudeSession(
      h,
      wt,
      'sess-wt',
      claudeRows('sess-wt', wt).map((r) => ({ ...r, gitBranch: 'feature' })),
      {
        subagents: {
          aaa: {
            rows: [
              {
                type: 'assistant',
                timestamp: '2026-12-01T10:00:06Z',
                requestId: 'sub-r1',
                message: {
                  role: 'assistant',
                  model: 'claude-haiku-5-5',
                  usage: { input_tokens: 10, output_tokens: 5 },
                  content: [
                    {
                      type: 'tool_use',
                      id: 'sub-t1',
                      name: 'Bash',
                      input: { command: 'pnpm lint' },
                    },
                  ],
                },
              },
            ],
            meta: { agentType: 'Explore', description: 'look around', toolUseId: 'sess-wt-t1' },
          },
        },
      },
    )
    // Another repository's session is left alone.
    const other = makeRepo()
    writeClaudeSession(h, other, 'sess-other', claudeRows('sess-other', other))

    const result = scan(repo, h, dbPath)
    assert.equal(result.read, 2)

    const main = stored('sess-main') as SessionRecord
    assert.equal(main.source, 'transcript')
    assert.equal(main.repoRoot, repo)
    assert.equal(main.worktreePath, repo)
    assert.equal(main.turns, 1)
    assert.equal(main.inputTokens, 100)
    assert.equal(main.gitSha, git(repo, 'rev-parse', 'HEAD'))
    assert.ok(main.bundleHashStart)
    assert.ok(main.eagerTokens > 0, 'AGENTS.md is eager for Claude Code without a CLAUDE.md')
    assert.equal(main.title?.includes('sk-live'), false)

    const wtSession = stored('sess-wt') as SessionRecord
    assert.equal(wtSession.repoRoot, repo)
    assert.equal(wtSession.worktreePath, wt)
    assert.equal(wtSession.gitBranch, 'feature')
    assert.equal(wtSession.subagentCount, 1)
    assert.equal(wtSession.inputTokens, 110, 'subagent tokens count toward the session')

    const db = openSessionsDb(dbPath)
    try {
      const events = listSessionEvents(db, 'sess-main')
      const load = events.find((e) => e.type === 'file_read' && e.loadReason === 'session_start')
      assert.equal(load?.path, 'AGENTS.md')
      const agents = listAgentsForSessions(db, ['sess-wt']).get('sess-wt') ?? []
      assert.equal(agents[0]?.agentType, 'Explore')
      assert.equal(listSessions(db, other).length, 0)
    } finally {
      db.close()
    }
  })

  test('skips unchanged transcripts and rereads a changed one', () => {
    const repo = makeRepo()
    const path = writeClaudeSession(h, repo, 'sess-a', claudeRows('sess-a', repo))
    assert.deepEqual(scan(repo, h, dbPath), { read: 1, unchanged: 0, hookReplaced: 0, expired: 0 })
    assert.deepEqual(scan(repo, h, dbPath), { read: 0, unchanged: 1, hookReplaced: 0, expired: 0 })

    const rows = [
      ...claudeRows('sess-a', repo),
      ...claudeRows('sess-a', repo, '2026-12-01').map((r) => ({
        ...r,
        uuid: `${String((r as { uuid?: string }).uuid)}-2`,
        requestId: 'sess-a-r2',
        timestamp: '2026-12-01T11:00:00Z',
      })),
    ]
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
    touch(path)
    assert.equal(scan(repo, h, dbPath).read, 1)
    const s = stored('sess-a') as SessionRecord
    assert.equal(s.turns, 2)
    assert.equal(s.inputTokens, 200)
  })

  test('counts a forked session only for its own rows', () => {
    const repo = makeRepo()
    writeClaudeSession(h, repo, 'sess-orig', claudeRows('sess-orig', repo))
    // A fork copies the original's rows under the original's session id, then adds its own.
    const own = claudeRows('sess-fork', repo, '2026-12-02')
    writeClaudeSession(h, repo, 'sess-fork', [...claudeRows('sess-orig', repo), ...own])
    scan(repo, h, dbPath)
    assert.equal((stored('sess-orig') as SessionRecord).inputTokens, 100)
    const fork = stored('sess-fork') as SessionRecord
    assert.equal(fork.inputTokens, 100)
    assert.equal(fork.turns, 1)
    assert.equal(fork.startedAt, '2026-12-02T10:00:00Z')
  })

  /** A session as reeval's old hooks stored it: `source` null, with numbers of its own. */
  function storeHooked(repo: string, sessionId: string): void {
    const db = openSessionsDb(dbPath)
    try {
      const hooked: SessionRecord = {
        sessionId,
        repoRoot: repo,
        harness: 'claude-code',
        model: 'claude-opus-5-5',
        startedAt: '2026-12-01T10:00:00Z',
        endedAt: null,
        durationMs: 68_000_000,
        gitSha: null,
        gitBranch: 'main',
        turns: 7,
        inputTokens: 999,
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
        toolCalls: 100,
        toolErrors: 9,
        preCompacts: 0,
        updatedAt: '2026-12-01T10:00:00Z',
      }
      upsertSessionWithEvents(
        db,
        hooked,
        [{ type: 'shell_exec', ts: '2026-12-01T10:00:01Z', turn: 3, tool: 'Bash', ok: false }],
        [],
        undefined,
        [
          {
            turn: 3,
            startedAt: '2026-12-01T10:00:00Z',
            activeMs: 68_000_000,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ],
      )
    } finally {
      db.close()
    }
  }

  test('rereads a session hooks recorded from its transcript, replacing it whole', () => {
    const repo = makeRepo()
    writeClaudeSession(h, repo, 'sess-hooked', claudeRows('sess-hooked', repo))
    storeHooked(repo, 'sess-hooked')
    assert.equal((stored('sess-hooked') as SessionRecord).source, 'hook')
    assert.deepEqual(scan(repo, h, dbPath), { read: 1, unchanged: 0, hookReplaced: 1, expired: 0 })
    const s = stored('sess-hooked') as SessionRecord
    assert.equal(s.source, 'transcript')
    assert.equal(s.turns, 1)
    assert.equal(s.toolCalls, 1)
    assert.equal(s.toolErrors, 0)
    assert.equal(s.inputTokens, 100)
    const db = openSessionsDb(dbPath)
    try {
      const turns = listTurnsForSessions(db, ['sess-hooked']).get('sess-hooked') ?? []
      assert.deepEqual(
        turns.map((t) => t.turn),
        [1],
        "the hooks' 19-hour turn 3 is gone",
      )
      assert.ok(listSessionEvents(db, 'sess-hooked').every((e) => e.ok !== false))
    } finally {
      db.close()
    }
    // Reading again changes nothing.
    assert.deepEqual(scan(repo, h, dbPath), { read: 0, unchanged: 1, hookReplaced: 0, expired: 0 })
    assert.deepEqual(stored('sess-hooked'), s)
  })

  test('rereads a hooked session whose transcript a scan already skipped as unchanged', () => {
    const repo = makeRepo()
    writeClaudeSession(h, repo, 'sess-hooked', claudeRows('sess-hooked', repo))
    scan(repo, h, dbPath)
    // An older reeval kept the hooks' row and remembered the transcript as read.
    storeHooked(repo, 'sess-hooked')
    assert.equal(scan(repo, h, dbPath).hookReplaced, 1)
    assert.equal((stored('sess-hooked') as SessionRecord).turns, 1)
  })

  test('keeps a session hooks recorded with no transcript left, marked as hook data', () => {
    const repo = makeRepo()
    storeHooked(repo, 'sess-gone')
    assert.deepEqual(scan(repo, h, dbPath), { read: 0, unchanged: 0, hookReplaced: 0, expired: 0 })
    const s = stored('sess-gone') as SessionRecord
    assert.equal(s.source, 'hook')
    assert.equal(s.turns, 7)
    const report = buildSessionsReport({ cwd: repo, dbPath, env: h.env })
    assert.equal(report.sessions[0]?.source, 'hook')
    assert.ok(
      report.warnings.some((w) => /old hooks and has no transcript left/.test(w)),
      JSON.stringify(report.warnings),
    )
  })

  test('reports a file in a linked worktree by its path there, from whichever checkout', () => {
    const repo = makeRepo()
    const wt = join(repo, '.claude', 'worktrees', 'feature')
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', wt)
    writeClaudeSession(
      h,
      repo,
      'sess-from-main',
      claudeRows('sess-from-main', repo, '2026-12-01', {
        tool: { name: 'Edit', input: { file_path: join(wt, 'src', 'login.ts') } },
      }),
    )
    scan(repo, h, dbPath)
    const db = openSessionsDb(dbPath)
    try {
      const edits = listSessionEvents(db, 'sess-from-main').filter((e) => e.type === 'file_edit')
      assert.deepEqual(
        edits.map((e) => e.path),
        ['src/login.ts'],
      )
    } finally {
      db.close()
    }
  })

  test('counts as failed only what the tool reports, or an exit code it leads with', () => {
    const repo = makeRepo()
    const rows = claudeRows('sess-exit', repo, '2026-12-01', {
      tool: { name: 'Bash', input: { command: 'gh run view 99 --log' } },
    })
    const result = rows[3] as { message: { content: Array<Record<string, unknown>> } }
    // A successful command whose output mentions an exit code.
    ;(result.message.content[0] as Record<string, unknown>).content =
      'build  ##[error]Process completed with exit code 1.'
    writeClaudeSession(h, repo, 'sess-exit', rows)
    const failing = claudeRows('sess-fail', repo, '2026-12-02', {
      tool: { name: 'Bash', input: { command: 'pnpm test' } },
    })
    const failed = (failing[3] as { message: { content: Array<Record<string, unknown>> } }).message
      .content[0] as Record<string, unknown>
    failed.is_error = true
    failed.content = 'Exit code 2\nERR_PNPM_RECURSIVE_RUN_FIRST_FAIL'
    writeClaudeSession(h, repo, 'sess-fail', failing)
    scan(repo, h, dbPath)
    assert.equal((stored('sess-exit') as SessionRecord).toolErrors, 0)
    assert.equal((stored('sess-fail') as SessionRecord).toolErrors, 1)
    const db = openSessionsDb(dbPath)
    try {
      const ok = listSessionEvents(db, 'sess-exit').find((e) => e.type === 'shell_exec')
      assert.equal(ok?.exitCode, undefined)
      const bad = listSessionEvents(db, 'sess-fail').find((e) => e.type === 'shell_exec')
      assert.equal(bad?.exitCode, 2)
    } finally {
      db.close()
    }
    const report = buildSessionsReport({ cwd: repo, dbPath, env: h.env })
    assert.equal(report.totalToolErrors, 1)
    assert.equal(
      report.toolBreakdown.reduce((n, t) => n + t.errors, 0),
      1,
    )
    assert.equal(report.topShellPrograms.find((p) => p.program.startsWith('gh'))?.errors, 0)
  })

  test('a session stored again takes the new source and usage source', () => {
    const repo = makeRepo()
    const db = openSessionsDb(dbPath)
    const session: SessionRecord = {
      sessionId: 'sess-restored',
      repoRoot: repo,
      harness: 'cursor',
      model: null,
      startedAt: '2026-12-01T10:00:00Z',
      endedAt: null,
      durationMs: null,
      gitSha: null,
      gitBranch: 'main',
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
      source: 'transcript',
      usageSource: 'none',
      updatedAt: '2026-12-01T10:00:00Z',
    }
    try {
      upsertSessionWithEvents(db, session, [])
      upsertSessionWithEvents(db, { ...session, usageSource: 'usage_export', inputTokens: 50 }, [])
    } finally {
      db.close()
    }
    const s = stored('sess-restored') as SessionRecord
    assert.equal(s.source, 'transcript')
    assert.equal(s.usageSource, 'usage_export')
    assert.equal(s.inputTokens, 50)
  })

  test('marks a bundle changed during the session, and leaves the snapshot unknown without git', () => {
    const repo = makeRepo()
    writeClaudeSession(h, repo, 'sess-edit', [
      ...claudeRows('sess-edit', repo),
      { type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-01T10:00:09Z' },
      { type: 'custom-title', customTitle: 'Refactor login', sessionId: 'sess-edit' },
    ])
    // The session started on the first commit and ended after the second.
    const first = git(repo, 'rev-parse', 'HEAD')
    writeFileSync(join(repo, 'AGENTS.md'), '# Agents\nUse pnpm. Always run lint.\n')
    gitAt(repo, '2026-12-01T10:00:06Z', 'commit', '-qam', 'edit agents')
    scan(repo, h, dbPath)
    const s = stored('sess-edit') as SessionRecord
    assert.equal(s.preCompacts, 1)
    assert.equal(s.title, 'Refactor login')
    assert.equal(s.gitSha, first)
    assert.equal(s.bundleModified, true)
    assert.notEqual(s.bundleHashStart, s.bundleHashEnd)

    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-scan-nogit-')))
    dirs.push(plain)
    writeClaudeSession(h, plain, 'sess-nogit', claudeRows('sess-nogit', plain))
    scan(plain, h, dbPath)
    const nogit = stored('sess-nogit') as SessionRecord
    assert.equal(nogit.gitSha, null)
    assert.equal(nogit.bundleHashStart, null)
  })

  test("a sibling repository whose folder name extends this one's keeps its own sessions", () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-scan-siblings-')))
    dirs.push(parent)
    const app = makeRepo(undefined, undefined, join(parent, 'app'))
    const sibling = makeRepo(undefined, undefined, join(parent, 'app-two'))
    writeClaudeSession(h, sibling, 'sess-sibling', claudeRows('sess-sibling', sibling))
    scan(app, h, dbPath)
    assert.equal(stored('sess-sibling'), null)
    assert.equal(scan(sibling, h, dbPath).read, 1)
    assert.equal((stored('sess-sibling') as SessionRecord).repoRoot, sibling)
  })

  test('stores no secrets or tool output, only a scrubbed one-line title', () => {
    const repo = makeRepo()
    writeClaudeSession(h, repo, 'sess-private', claudeRows('sess-private', repo))
    scan(repo, h, dbPath)
    const bytes = readFileSync(dbPath)
    for (const needle of ['sk-live-abcdef1234567890', 'file contents here']) {
      assert.equal(bytes.includes(needle), false, needle)
    }
  })
})

describe('Cursor store and transcripts', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 3, 9, 0, s)).toISOString()
  const ms = (s: number) => Date.UTC(2026, 11, 3, 9, 0, s)

  test('reads a conversation in the repository with its tools, subagents and usage-export rows', () => {
    const repo = makeRepo({
      'AGENTS.md': '# Agents\n',
      '.cursor/rules/ts.mdc': '---\nglobs: src/**\n---\nTS\n',
    })
    const other = makeRepo()
    writeCursorStore(h, [
      {
        id: 'cur-1',
        folder: repo,
        createdAt: ms(0),
        lastUpdatedAt: ms(60),
        name: 'Fix the build',
        model: 'claude-opus-5-5',
        branch: 'main',
        subagentIds: ['cur-sub'],
        bubbles: [
          { id: 'b1', type: 1, createdAt: at(0) },
          {
            id: 'b2',
            type: 2,
            createdAt: at(2),
            completedAtMs: ms(4),
            tool: {
              name: 'read_file_v2',
              params: { targetFile: 'src/app.ts', offset: 1, limit: 20 },
            },
          },
          {
            id: 'b3',
            type: 2,
            createdAt: at(5),
            completedAtMs: ms(9),
            tool: {
              name: 'run_terminal_command_v2',
              params: { command: 'pnpm test', cwd: repo },
              result: { exitCode: 1, output: 'secret test output' },
              status: 'error',
              additionalData: { startedAtMs: ms(5) },
            },
          },
          {
            id: 'b4',
            type: 2,
            createdAt: at(10),
            tool: {
              name: 'task_v2',
              callId: 'call-task',
              params: {
                description: 'Explore tests',
                subagentType: 'explore',
                prompt: SECRET_PROMPT,
              },
              result: { agentId: 'x', isBackground: false },
              additionalData: { subagentComposerId: 'cur-sub' },
            },
          },
          { id: 'b5', type: 1, createdAt: at(30) },
          {
            id: 'b6',
            type: 2,
            createdAt: at(31),
            tool: { name: 'edit_file_v2', params: { relativeWorkspacePath: 'src/app.ts' } },
          },
        ],
      },
      {
        id: 'cur-sub',
        folder: repo,
        createdAt: ms(11),
        lastUpdatedAt: ms(20),
        isSubagent: true,
        subagentType: 'explore',
        parentId: 'cur-1',
        bubbles: [
          { id: 's1', type: 1, createdAt: at(11) },
          {
            id: 's2',
            type: 2,
            createdAt: at(12),
            tool: { name: 'ripgrep_raw_search', params: { pattern: 'describe', path: 'test' } },
          },
        ],
      },
      { id: 'cur-draft', folder: repo, createdAt: ms(40), bubbles: [] },
      {
        id: 'cur-other',
        folder: other,
        createdAt: ms(0),
        bubbles: [{ id: 'o1', type: 1, createdAt: at(0) }],
      },
    ])

    const db = openSessionsDb(dbPath)
    storeCursorUsage(
      db,
      [
        {
          ts: at(3),
          kind: 'Included',
          model: 'claude-opus-5-5',
          maxMode: 'No',
          inputTokens: 1000,
          cacheWriteTokens: 0,
          cacheReadTokens: 5000,
          outputTokens: 200,
          costUsd: 0.5,
          costLabel: null,
        },
      ],
      { start: ms(0), end: ms(59) },
    )
    db.close()

    scan(repo, h, dbPath)
    const s = stored('cur-1') as SessionRecord
    assert.equal(s.harness, 'cursor')
    assert.equal(s.title, 'Fix the build')
    assert.equal(s.turns, 2)
    assert.equal(s.toolCalls, 5)
    assert.equal(s.toolErrors, 1)
    assert.equal(s.subagentCount, 1)
    assert.equal(s.usageSource, 'usage_export')
    assert.equal(s.inputTokens, 1000)
    assert.equal(s.costUsd, 0.5)
    assert.ok(s.gitSha)
    assert.equal(stored('cur-draft'), null)
    assert.equal(stored('cur-other'), null)
    assert.equal(stored('cur-sub'), null, 'a subagent is filed under its parent')

    const db2 = openSessionsDb(dbPath)
    try {
      const events = listSessionEvents(db2, 'cur-1')
      const shell = events.find((e) => e.type === 'shell_exec')
      assert.equal(shell?.program, 'pnpm test')
      assert.equal(shell?.exitCode, 1)
      assert.equal(shell?.ok, false)
      assert.equal(shell?.durationMs, 4000)
      assert.equal(events.find((e) => e.type === 'file_read' && e.tool === 'Read')?.lineLimit, 20)
      assert.ok(
        events.some(
          (e) => e.loadReason === 'frontmatter_glob_match' && e.path === '.cursor/rules/ts.mdc',
        ),
        'a rule whose globs match an edited path is loaded',
      )
      assert.ok(events.some((e) => e.agentId === 'cur-sub' && e.tool === 'Grep'))
      const agent = (listAgentsForSessions(db2, ['cur-1']).get('cur-1') ?? [])[0]
      assert.equal(agent?.spawnToolUseId, 'call-task')
      assert.equal(agent?.inputTokens, null)
    } finally {
      db2.close()
    }
    const bytes = readFileSync(dbPath)
    for (const needle of ['secret test output', 'sk-live-abcdef1234567890']) {
      assert.equal(bytes.includes(needle), false, needle)
    }
  })

  test('marks tokens unknown without a usage export, and rereads when one is imported', () => {
    const repo = makeRepo()
    writeCursorStore(h, [
      {
        id: 'cur-2',
        folder: repo,
        createdAt: ms(0),
        lastUpdatedAt: ms(5),
        bubbles: [
          { id: 'b1', type: 1, createdAt: at(0) },
          { id: 'b2', type: 2, createdAt: at(1) },
        ],
      },
    ])
    scan(repo, h, dbPath)
    let s = stored('cur-2') as SessionRecord
    assert.equal(s.usageSource, 'none')
    assert.equal(s.costUsd, null)
    assert.equal(scan(repo, h, dbPath).unchanged, 1)

    const db = openSessionsDb(dbPath)
    storeCursorUsage(
      db,
      [
        {
          ts: at(1),
          kind: 'Included',
          model: 'gpt-5',
          maxMode: 'No',
          inputTokens: 50,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 5,
          costUsd: null,
          costLabel: 'Included',
        },
      ],
      { start: ms(0), end: ms(10) },
    )
    db.close()
    assert.equal(scan(repo, h, dbPath).read, 1)
    s = stored('cur-2') as SessionRecord
    assert.equal(s.usageSource, 'usage_export')
    assert.equal(s.inputTokens, 50)
  })

  test('skips a chat nothing answered, and removes one stored before', () => {
    const repo = makeRepo()
    // Archived, with the user's message and no reply: its conversation moved to another workspace.
    writeCursorStore(h, [
      {
        id: 'cur-moved',
        folder: repo,
        createdAt: ms(0),
        name: 'PR review and CI fix',
        bubbles: [{ id: 'u1', type: 1, createdAt: at(0) }],
      },
    ])
    const db = openSessionsDb(dbPath)
    try {
      upsertSessionWithEvents(
        db,
        {
          sessionId: 'cur-moved',
          repoRoot: repo,
          harness: 'cursor',
          model: null,
          startedAt: at(0),
          endedAt: at(0),
          durationMs: 0,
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
          source: 'transcript',
          updatedAt: at(0),
        },
        [],
      )
    } finally {
      db.close()
    }
    scan(repo, h, dbPath)
    assert.equal(stored('cur-moved'), null)
  })

  test("counts a completed call's non-zero exit code as a failure, and leaves unknown tokens unknown", () => {
    const repo = makeRepo()
    writeCursorStore(h, [
      {
        id: 'cur-lint',
        folder: repo,
        createdAt: ms(0),
        lastUpdatedAt: ms(40),
        bubbles: [
          { id: 'u1', type: 1, createdAt: at(0), turnDurationMs: 600_000 },
          {
            id: 'a1',
            type: 2,
            createdAt: at(2),
            completedAtMs: ms(8),
            tool: {
              name: 'run_terminal_cmd',
              params: { command: 'pnpm lint' },
              result: { exitCode: 1 },
              status: 'completed',
            },
          },
        ],
      },
    ])
    scan(repo, h, dbPath)
    assert.equal((stored('cur-lint') as SessionRecord).toolErrors, 1)
    const report = buildSessionsReport({ cwd: repo, dbPath, env: h.env })
    assert.equal(report.totalToolErrors, 1)
    assert.equal(report.topShellPrograms[0]?.errors, 1)
    const long = report.insights.longTurns.find((t) => t.sessionId === 'cur-lint')
    assert.ok(long, JSON.stringify(report.insights.longTurns))
    assert.equal(long.tokens, null)
  })

  test("reads a CLI agent transcript that isn't in the IDE store", () => {
    const repo = makeRepo()
    const dir = join(
      h.home,
      '.cursor',
      'projects',
      repo.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, ''),
      'agent-transcripts',
      'cli-1',
    )
    execFileSync('mkdir', ['-p', dir])
    const rows = [
      { role: 'user', message: { content: [{ type: 'text', text: SECRET_PROMPT }] } },
      {
        role: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Shell', id: 't1', input: { command: 'pnpm build' } },
          ],
        },
      },
    ]
    writeFileSync(join(dir, 'cli-1.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
    scan(repo, h, dbPath)
    const s = stored('cli-1') as SessionRecord
    assert.equal(s.harness, 'cursor')
    assert.equal(s.usageSource, 'none')
    assert.equal(s.durationMs, null)
    const db = openSessionsDb(dbPath)
    try {
      assert.ok(listSessionEvents(db, 'cli-1').some((e) => e.program === 'pnpm build'))
    } finally {
      db.close()
    }
  })
})
