// Tests for `reeval sessions` by-branch totals and yield: sessions matched to commits in a
// fixture git repository, squash merges, reverts, deleted branches, teammates' commits, copies of
// one commit, and the reflog branch preference.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, beforeEach, describe, test } from 'node:test'
import {
  BRANCH_RECORDED_NOTE,
  branchCost,
  branchCostWithNote,
  branchTable,
  buildBranchesReport,
  computeYield,
  readYieldGit,
  YIELD_WINDOW_PAD_MS,
  type YieldGit,
} from '../src/sessions/branches.ts'
import {
  buildSessionsReport,
  formatSessionsMarkdown,
  formatSessionsReport,
} from '../src/sessions/report.ts'
import { buildDashboardBoxes } from '../src/sessions/tui-dashboard.ts'
import type { NormalizedEvent, SessionRecord } from '../src/sessions/types.ts'
import { type SessionsHome, scan, sessionsHome, writeClaudeSession } from './support/sessions.ts'

const dirs: string[] = []
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
after(() => rmSync(process.env.XDG_CACHE_HOME as string, { recursive: true, force: true }))

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const ME = 'test@example.com'
const TEAMMATE = 'mate@example.com'

function git(repo: string, args: readonly string[], date?: string, email = ME): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: email,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  if (date) {
    env.GIT_AUTHOR_DATE = date
    env.GIT_COMMITTER_DATE = date
  }
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}

function commit(repo: string, file: string, date: string, email = ME): string {
  writeFileSync(join(repo, file), `${file} ${date}\n`)
  git(repo, ['add', file])
  git(repo, ['commit', '-m', `add ${file}`], date, email)
  return git(repo, ['rev-parse', 'HEAD'])
}

/** A repository on `main` with one base commit, whose `user.email` is {@link ME}. */
function initRepo(prefix: string): string {
  const repo = tempDir(prefix)
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', ME])
  commit(repo, 'base.txt', '2026-11-01T09:00:00Z')
  return repo
}

function session(
  repo: string,
  id: string,
  branch: string | null,
  startedAt: string,
  endedAt: string,
  extra: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    sessionId: id,
    repoRoot: repo,
    worktreePath: repo,
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    title: `session ${id}`,
    startedAt,
    endedAt,
    durationMs: 600_000,
    gitSha: null,
    gitBranch: branch,
    turns: 2,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 1000,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: 1,
    costSource: 'recorded',
    bundleHashStart: null,
    bundleHashEnd: null,
    bundleModified: false,
    eagerTokens: 0,
    lazyTokensAvailable: 0,
    lazyTokensRead: 0,
    toolCalls: 10,
    toolErrors: 1,
    preCompacts: 0,
    source: 'transcript',
    updatedAt: endedAt,
    ...extra,
  }
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

/**
 * A repository where each session's work ends differently: feat/a merged, feat/b squash-merged,
 * feat/c left unmerged, a commit on main reverted, and two parallel sessions on feat/f and feat/g.
 */
function fixture() {
  const repo = initRepo('reeval-branches-repo-')

  git(repo, ['checkout', '-b', 'feat/a'])
  const a = commit(repo, 'a.txt', '2026-11-02T10:10:00Z')
  git(repo, ['checkout', 'main'])
  git(repo, ['merge', '--no-ff', 'feat/a', '-m', 'merge feat/a'], '2026-11-02T10:50:00Z')

  git(repo, ['checkout', '-b', 'feat/b'])
  const b = commit(repo, 'b.txt', '2026-11-03T10:10:00Z')
  git(repo, ['checkout', 'main'])
  git(repo, ['merge', '--squash', 'feat/b'])
  git(repo, ['commit', '-m', 'squash feat/b'], '2026-11-04T09:00:00Z')

  git(repo, ['checkout', '-b', 'feat/c'])
  const c = commit(repo, 'c.txt', '2026-11-05T10:10:00Z')
  git(repo, ['checkout', 'main'])

  const d = commit(repo, 'd.txt', '2026-11-06T10:10:00Z')
  git(repo, ['revert', '--no-edit', 'HEAD'], '2026-11-07T09:00:00Z')

  git(repo, ['checkout', '-b', 'feat/f'])
  const f = commit(repo, 'f.txt', '2026-11-08T10:40:00Z')
  git(repo, ['checkout', 'main'])

  const sessions = [
    session(repo, 'aaaa', 'feat/a', '2026-11-02T10:00:00Z', '2026-11-02T10:30:00Z'),
    // Longer window on the same branch: loses feat/a's commits to the tighter session.
    session(repo, 'eeee', 'feat/a', '2026-11-02T09:00:00Z', '2026-11-02T12:00:00Z'),
    session(repo, 'bbbb', 'feat/b', '2026-11-03T10:00:00Z', '2026-11-03T10:30:00Z'),
    session(repo, 'cccc', 'feat/c', '2026-11-05T10:00:00Z', '2026-11-05T10:30:00Z', {
      worktreePath: join(repo, '.worktrees', 'c'),
    }),
    session(repo, 'dddd', 'main', '2026-11-06T10:00:00Z', '2026-11-06T10:30:00Z'),
    session(repo, 'ffff', 'feat/f', '2026-11-08T10:00:00Z', '2026-11-08T12:00:00Z'),
    // Tighter window around feat/f's commit, but on another branch.
    session(repo, 'gggg', 'feat/g', '2026-11-08T10:30:00Z', '2026-11-08T10:45:00Z'),
    session(repo, 'nnnn', null, '2026-11-09T10:00:00Z', '2026-11-09T10:30:00Z', {
      costUsd: null,
      costSource: null,
      usageSource: 'none',
    }),
  ]
  return { repo, sessions, shas: { a, b, c, d, f } }
}

describe('yield', () => {
  test('classifies sessions from local git and states the method', () => {
    const { repo, sessions, shas } = fixture()
    const report = buildBranchesReport({ repoRoot: repo, sessions, eventsBySession: new Map() })
    const y = report.yield
    assert.ok(y)
    assert.equal(y.method.attribution, 'timestamp-window')
    assert.equal(y.method.windowPadMs, YIELD_WINDOW_PAD_MS)
    assert.ok(y.method.rules.some((r) => r.includes('squash merge')))
    assert.equal(y.defaultBranch, 'main')

    const byId = new Map(y.sessions.map((s) => [s.sessionId, s]))
    const a = byId.get('aaaa')
    assert.equal(a?.category, 'productive')
    assert.ok(a?.commitShas.includes(shas.a))
    assert.equal(byId.get('eeee')?.category, 'ambiguous')
    assert.equal(byId.get('bbbb')?.category, 'productive')
    assert.equal(byId.get('bbbb')?.rescuedBy, 'squash_merge')
    assert.deepEqual(byId.get('bbbb')?.commitShas, [shas.b])
    assert.equal(byId.get('cccc')?.category, 'abandoned')
    assert.deepEqual(byId.get('cccc')?.commitShas, [shas.c])
    assert.equal(byId.get('dddd')?.category, 'reverted')
    assert.deepEqual(byId.get('dddd')?.commitShas, [shas.d])
    // The reflog says feat/f's commit was made on feat/f, so the wider feat/f session gets it.
    assert.deepEqual(byId.get('ffff')?.commitShas, [shas.f])
    assert.equal(byId.get('gggg')?.category, 'abandoned')
    assert.equal(byId.get('gggg')?.commits, 0)
    assert.equal(byId.get('nnnn')?.category, 'abandoned')

    assert.equal(y.summary.productive.sessions, 2)
    assert.equal(y.summary.productive.costUsd, 2)
    assert.equal(y.summary.total.sessions, 8)
    assert.equal(y.summary.total.costUsd, 7)
    assert.equal(y.summary.productive.costPct, 28.6)
  })

  test('without a reflog branch, the tightest window wins', () => {
    const start = Date.parse('2026-11-08T10:00:00Z')
    const git: YieldGit = {
      defaultBranch: 'main',
      commits: [
        {
          sha: 'f'.repeat(40),
          authoredMs: start + 40 * 60_000,
          onDefault: false,
          reverted: false,
          madeOn: null,
        },
      ],
      defaultPatchIds: new Set(),
      tips: new Map(),
    }
    const y = computeYield(
      [
        session('/r', 'ffff', 'feat/f', '2026-11-08T10:00:00Z', '2026-11-08T12:00:00Z'),
        session('/r', 'gggg', 'feat/g', '2026-11-08T10:30:00Z', '2026-11-08T10:45:00Z'),
      ],
      git,
    )
    const byId = new Map(y.sessions.map((s) => [s.sessionId, s]))
    assert.equal(byId.get('gggg')?.commits, 1)
    assert.equal(byId.get('ffff')?.category, 'ambiguous')
  })

  test("a teammate's fetched commit in the window doesn't make a session productive", () => {
    const origin = initRepo('reeval-branches-origin-')
    const parent = tempDir('reeval-branches-clone-')
    git(parent, ['clone', origin, 'repo'])
    const repo = join(parent, 'repo')
    git(repo, ['config', 'user.email', ME])
    const theirs = commit(origin, 'theirs.txt', '2026-11-02T10:10:00Z', TEAMMATE)
    // Your own commit, pushed from another clone, still counts.
    const mine = commit(origin, 'mine.txt', '2026-11-03T10:10:00Z')
    git(repo, ['fetch', 'origin'])

    const y = computeYield(
      [
        session(repo, 'aaaa', 'feat/a', '2026-11-02T10:00:00Z', '2026-11-02T10:30:00Z'),
        session(repo, 'bbbb', 'feat/b', '2026-11-03T10:00:00Z', '2026-11-03T10:30:00Z'),
      ],
      readYieldGit(
        repo,
        Date.parse('2026-11-02T00:00:00Z'),
        new Set(['feat/a', 'feat/b']),
      ) as YieldGit,
    )
    const byId = new Map(y.sessions.map((s) => [s.sessionId, s]))
    assert.equal(byId.get('aaaa')?.category, 'abandoned')
    assert.equal(byId.get('aaaa')?.commits, 0)
    assert.ok(!y.sessions.some((s) => s.commitShas.includes(theirs)))
    assert.equal(byId.get('bbbb')?.category, 'productive')
    assert.deepEqual(byId.get('bbbb')?.commitShas, [mine])
    assert.ok(y.method.rules[0]?.includes('user.email'))
  })

  test('a squash merge counts after the default branch moved on', () => {
    const repo = initRepo('reeval-branches-squash-')
    git(repo, ['checkout', '-b', 'feat/x'])
    commit(repo, 'x1.txt', '2026-11-02T10:05:00Z')
    commit(repo, 'x2.txt', '2026-11-02T10:10:00Z')
    git(repo, ['checkout', 'main'])
    commit(repo, 'other.txt', '2026-11-02T13:00:00Z')
    git(repo, ['merge', '--squash', 'feat/x'])
    git(repo, ['commit', '-m', 'squash feat/x'], '2026-11-03T09:00:00Z')

    const report = buildBranchesReport({
      repoRoot: repo,
      sessions: [session(repo, 'aaaa', 'feat/x', '2026-11-02T10:00:00Z', '2026-11-02T10:30:00Z')],
      eventsBySession: new Map(),
    })
    const s = report.yield?.sessions[0]
    assert.equal(s?.category, 'productive')
    assert.equal(s?.rescuedBy, 'squash_merge')
    assert.equal(s?.commits, 2)
    assert.equal(report.branches[0]?.shipped, 'squash_merged')
  })

  test("a squash-merged branch that was deleted is read from HEAD's reflog", () => {
    const repo = initRepo('reeval-branches-deleted-')
    git(repo, ['checkout', '-b', 'feat/x'])
    const x = commit(repo, 'x.txt', '2026-11-02T10:10:00Z')
    git(repo, ['checkout', 'main'])
    commit(repo, 'other.txt', '2026-11-02T13:00:00Z')
    git(repo, ['merge', '--squash', 'feat/x'])
    git(repo, ['commit', '-m', 'squash feat/x'], '2026-11-03T09:00:00Z')
    git(repo, ['branch', '-D', 'feat/x'])

    const report = buildBranchesReport({
      repoRoot: repo,
      sessions: [session(repo, 'aaaa', 'feat/x', '2026-11-02T10:00:00Z', '2026-11-02T10:30:00Z')],
      eventsBySession: new Map(),
    })
    const s = report.yield?.sessions[0]
    assert.equal(s?.category, 'productive')
    assert.equal(s?.rescuedBy, 'squash_merge')
    assert.deepEqual(s?.commitShas, [x])
    assert.equal(report.branches[0]?.shipped, 'squash_merged')
  })

  test('a cherry-picked commit counts once, as the copy on the default branch', () => {
    const repo = initRepo('reeval-branches-pick-')
    git(repo, ['checkout', '-b', 'feat/x'])
    const x = commit(repo, 'x.txt', '2026-11-02T10:10:00Z')
    git(repo, ['checkout', 'main'])
    commit(repo, 'other.txt', '2026-11-02T13:00:00Z')
    git(repo, ['cherry-pick', x], '2026-11-03T09:00:00Z')
    const copy = git(repo, ['rev-parse', 'HEAD'])
    assert.notEqual(copy, x)

    const y = computeYield(
      [session(repo, 'aaaa', 'feat/x', '2026-11-02T10:00:00Z', '2026-11-02T10:30:00Z')],
      readYieldGit(repo, Date.parse('2026-11-02T00:00:00Z'), new Set(['feat/x'])) as YieldGit,
    )
    const s = y.sessions[0]
    assert.equal(s?.category, 'productive')
    assert.equal(s?.rescuedBy, null)
    assert.deepEqual(s?.commitShas, [copy])
    assert.equal(s?.commitsOnDefault, 1)
  })

  test('reads nothing outside a git repository', () => {
    const dir = tempDir('reeval-branches-nogit-')
    assert.equal(readYieldGit(dir, 0, new Set()), null)
    const report = buildBranchesReport({
      repoRoot: dir,
      sessions: [session(dir, 'aaaa', null, '2026-11-02T10:00:00Z', '2026-11-02T10:30:00Z')],
      eventsBySession: new Map(),
    })
    assert.equal(report.yield, null)
    assert.equal(report.branches[0]?.shipped, 'unknown')
    assert.match(report.notes.join('\n'), /No yield/)
  })
})

describe('by branch', () => {
  test('totals spend, friction and thrash per start branch, worktree sessions included', () => {
    const { repo, sessions } = fixture()
    const failing = (turn: number): NormalizedEvent => ({
      type: 'shell_exec',
      ts: '2026-11-02T10:05:00Z',
      turn,
      tool: 'Bash',
      command: 'pnpm test',
      exitCode: 1,
      ok: false,
    })
    const report = buildBranchesReport({
      repoRoot: repo,
      sessions,
      eventsBySession: new Map([['aaaa', [failing(1), failing(1), failing(1)]]]),
    })
    assert.equal(report.branchRecorded, 'start')
    assert.ok(report.notes.includes(BRANCH_RECORDED_NOTE))

    const by = new Map(report.branches.map((b) => [b.branch, b]))
    const a = by.get('feat/a')
    assert.ok(a)
    assert.equal(a.sessions, 2)
    assert.equal(a.turns, 4)
    assert.equal(a.activeMs, 1_200_000)
    assert.equal(a.tokens, 2300)
    assert.equal(a.costUsd, 2)
    assert.equal(a.toolErrors, 2)
    assert.equal(a.toolErrorRatePct, 10)
    assert.equal(a.thrash.retry_loop, 1)
    assert.deepEqual(a.yield, { productive: 1, reverted: 0, abandoned: 0, ambiguous: 1 })
    assert.equal(a.shipped, 'shipped')
    assert.deepEqual(a.sessionIds, ['aaaa', 'eeee'])

    assert.equal(by.get('feat/b')?.shipped, 'squash_merged')
    assert.equal(by.get('feat/c')?.shipped, 'not_shipped')
    assert.equal(by.get('feat/c')?.worktreeSessions, 1)
    assert.equal(by.get('main')?.shipped, 'default_branch')
    const none = by.get(null)
    assert.equal(none?.shipped, 'unknown')
    assert.equal(none?.tokensUnknown, 1)
    assert.equal(none?.tokens, 0)
    assert.equal(none?.costUsd, null)
    // Highest cost first.
    assert.equal(report.branches[0]?.branch, 'feat/a')
  })
})

describe('branch cost', () => {
  test('marks part-estimated and partly priced branch costs, and says why', () => {
    const report = buildBranchesReport({
      repoRoot: '/r',
      sessions: [
        session('/r', 'aaaa', 'feat/a', '2026-11-02T10:00:00Z', '2026-11-02T10:30:00Z'),
        session('/r', 'bbbb', 'feat/a', '2026-11-02T11:00:00Z', '2026-11-02T11:30:00Z', {
          costSource: 'estimated',
        }),
        session('/r', 'cccc', 'feat/a', '2026-11-02T12:00:00Z', '2026-11-02T12:30:00Z', {
          costUsd: null,
          costSource: null,
        }),
        session('/r', 'dddd', 'feat/b', '2026-11-03T10:00:00Z', '2026-11-03T10:30:00Z', {
          costSource: 'estimated',
        }),
      ],
      eventsBySession: new Map(),
      readGit: () => null,
    })
    const by = new Map(report.branches.map((b) => [b.branch, b]))
    const a = by.get('feat/a')
    assert.ok(a)
    assert.equal(a.costUsd, 2)
    assert.equal(a.costSource, 'mixed')
    assert.equal(a.costUnknown, 1)
    assert.equal(branchCost(a), '$2.000*+')
    assert.equal(
      branchCostWithNote(a),
      '$2.000 (part estimated from tokens), 1 session with no cost left out',
    )
    const b = by.get('feat/b')
    assert.ok(b)
    assert.equal(b.costUnknown, 0)
    assert.equal(branchCost(b), '~$1.000')
    assert.deepEqual(branchTable(report).notes, [
      '* part estimated from tokens',
      '+ leaves out sessions with no cost',
    ])
  })
})

describe('sessions report', () => {
  let saved: string | undefined
  let h: SessionsHome
  beforeEach(() => {
    saved = process.env.REEVAL_SESSIONS_DB
    process.env.REEVAL_SESSIONS_DB = join(tempDir('reeval-branches-db-'), 'sessions.db')
    h = sessionsHome()
    dirs.push(h.home)
    h.env.REEVAL_SESSIONS_DB = process.env.REEVAL_SESSIONS_DB
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.REEVAL_SESSIONS_DB
    else process.env.REEVAL_SESSIONS_DB = saved
  })

  test('a scanned session shows under its start branch in JSON, text and the dashboard', () => {
    const repo = tempDir('reeval-branches-scan-')
    writeFileSync(join(repo, 'AGENTS.md'), '# Agents\n')
    git(repo, ['init', '-b', 'main'])
    commit(repo, 'AGENTS.md', '2026-11-01T09:00:00Z')
    git(repo, ['checkout', '-b', 'feat/x'])
    const sha = commit(repo, 'x.txt', '2026-11-02T10:01:00Z')
    git(repo, ['checkout', 'main'])
    git(repo, ['merge', '--no-ff', 'feat/x', '-m', 'merge feat/x'], '2026-11-02T10:30:00Z')

    const rows = [
      { type: 'user', timestamp: '2026-11-02T10:00:00Z', message: { role: 'user', content: 'go' } },
      {
        type: 'assistant',
        requestId: 'r1',
        timestamp: '2026-11-02T10:00:05Z',
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 1000, output_tokens: 200 },
          content: [],
        },
      },
    ].map((r) => ({ ...r, sessionId: 's1', cwd: repo, gitBranch: 'feat/x' }))
    writeClaudeSession(h, repo, 's1', rows)
    scan(repo, h)

    const report = buildSessionsReport({ cwd: repo, env: h.env })
    const branch = report.branches.branches[0]
    assert.equal(branch?.branch, 'feat/x')
    assert.equal(branch?.shipped, 'shipped')
    assert.deepEqual(report.branches.yield?.sessions[0]?.commitShas.includes(sha), true)
    assert.equal(
      JSON.parse(JSON.stringify(report)).branches.yield.method.attribution,
      'timestamp-window',
    )

    const text = formatSessionsReport(report)
    assert.match(text, /By branch/)
    assert.match(text, /feat\/x/)
    assert.match(text, /Method: timestamp window against main/)
    assert.match(text, /started on/)

    const md = formatSessionsMarkdown(report)
    assert.match(md, /## By branch/)
    assert.match(md, /\| feat\/x \|/)
    assert.match(md, /## Yield/)
    assert.match(md, /- productive .*1 session shipped to the default branch/)
    assert.match(md, /> reeval records the branch each session started on/)

    const boxes = buildDashboardBoxes(report)
    const byBranch = boxes.find((b) => b.id === 'branches')
    assert.equal(byBranch?.rows[0]?.cells.at(-1), 'feat/x')
    const yieldBox = boxes.find((b) => b.id === 'yield')
    assert.equal(yieldBox?.rows.find((r) => r.key === 'yield:productive')?.cells[2], '1')
  })
})
