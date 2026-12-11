// Tests for how long `reeval sessions` keeps session data: the `sessions.retentionDays` setting in
// reeval's config.yaml, pruning whole sessions and what only they used, never reading pruned
// sessions back from transcripts still on disk, and reports saying how far back their data goes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { UsageError } from '../src/errors.ts'
import { sessionsCommand } from '../src/sessions/command.ts'
import {
  getScanSource,
  getSession,
  listAgentsForSessions,
  listSessionEvents,
  listTurnsForSessions,
  openSessionsDb,
  readSnapshotFiles,
  saveContextSnapshot,
  saveScanSource,
  upsertSessionWithEvents,
} from '../src/sessions/db.ts'
import { buildSessionsReport } from '../src/sessions/report.ts'
import {
  applyRetention,
  DEFAULT_RETENTION_DAYS,
  readRetentionDays,
  reevalConfigPath,
  retentionCutoffMs,
  retentionInfo,
} from '../src/sessions/retention.ts'
import type { ContextSnapshot, SessionRecord } from '../src/sessions/types.ts'
import {
  type SessionsHome,
  scan,
  sessionsHome,
  writeClaudeSession,
  writeRetentionDays,
} from './support/sessions.ts'

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'

const DAY = 86_400_000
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

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-retention-repo-')))
  dirs.push(dir)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: dir,
      stdio: 'ignore',
    })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  git('add', '-A')
  git('commit', '-qm', 'init')
  return dir
}

const iso = (ms: number) => new Date(ms).toISOString()

function session(id: string, repo: string, endedMs: number, bundle: string | null): SessionRecord {
  return {
    sessionId: id,
    repoRoot: repo,
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    startedAt: iso(endedMs - 60_000),
    endedAt: iso(endedMs),
    durationMs: 60_000,
    gitSha: null,
    gitBranch: 'main',
    turns: 1,
    inputTokens: 10,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: null,
    bundleHashStart: bundle,
    bundleHashEnd: bundle,
    bundleModified: false,
    eagerTokens: 0,
    lazyTokensAvailable: 0,
    lazyTokensRead: 0,
    toolCalls: 1,
    toolErrors: 0,
    preCompacts: 0,
    source: 'transcript',
    updatedAt: iso(endedMs),
  }
}

function snapshot(repo: string, hash: string): ContextSnapshot {
  return {
    hash,
    repoRoot: repo,
    gitSha: null,
    gitBranch: 'main',
    eagerTokensClaude: 1,
    eagerTokensCursor: 1,
    lazyTokens: 0,
    fileCount: 1,
    files: [
      {
        path: 'AGENTS.md',
        kind: 'rules',
        sha256: hash,
        bytes: 1,
        lines: 1,
        eagerTokensClaude: 1,
        eagerTokensCursor: 1,
        lazyTokens: 0,
      },
    ],
  }
}

/** Stores a session with an event, a turn, a subagent and its scan bookkeeping. */
function storeSession(repo: string, id: string, endedMs: number, bundle: string | null): void {
  const db = openSessionsDb(dbPath)
  try {
    if (bundle) saveContextSnapshot(db, snapshot(repo, bundle), iso(endedMs - 60_000))
    upsertSessionWithEvents(
      db,
      session(id, repo, endedMs, bundle),
      [{ type: 'shell_exec', ts: iso(endedMs - 30_000), turn: 1, tool: 'Bash', command: 'ls' }],
      [
        {
          sessionId: id,
          agentId: `${id}-agent`,
          parentAgentId: null,
          spawnToolUseId: null,
          agentType: 'Explore',
          description: null,
          model: null,
          depth: 1,
          background: false,
          finished: true,
          startedAt: null,
          endedAt: null,
          durationMs: null,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          toolCalls: 0,
          toolErrors: 0,
          lazyTokensRead: 0,
        },
      ],
      undefined,
      [
        {
          turn: 1,
          startedAt: iso(endedMs - 60_000),
          activeMs: 60_000,
          inputTokens: 10,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      ],
    )
    saveScanSource(db, {
      path: `/transcripts/${id}.jsonl`,
      harness: 'claude-code',
      sessionId: id,
      repoRoot: repo,
      fingerprint: 'x',
      scannedAt: iso(endedMs),
    })
  } finally {
    db.close()
  }
}

/** One turn of Claude Code transcript rows at `ms`. */
function claudeRows(id: string, cwd: string, ms: number): unknown[] {
  const base = { sessionId: id, cwd, gitBranch: 'main' }
  return [
    {
      ...base,
      type: 'user',
      uuid: `${id}-u1`,
      timestamp: iso(ms),
      message: { role: 'user', content: 'look at the agents file' },
    },
    {
      ...base,
      type: 'assistant',
      uuid: `${id}-a1`,
      requestId: `${id}-r1`,
      timestamp: iso(ms + 5_000),
      message: {
        id: `${id}-m1`,
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 100, output_tokens: 20 },
        content: [{ type: 'text', text: 'done' }],
      },
    },
  ]
}

describe('the retention setting', () => {
  const envFor = (home: string): NodeJS.ProcessEnv => ({ XDG_CONFIG_HOME: join(home, '.config') })

  test('is 90 days without a config.yaml, read beside the credentials through XDG_CONFIG_HOME', () => {
    const home = mkdtempSync(join(tmpdir(), 'reeval-retention-home-'))
    dirs.push(home)
    assert.equal(readRetentionDays(envFor(home)), DEFAULT_RETENTION_DAYS)
    assert.equal(DEFAULT_RETENTION_DAYS, 90)
    assert.equal(reevalConfigPath(envFor(home)), join(home, '.config', 'reeval', 'config.yaml'))
    writeRetentionDays(home, 30)
    assert.equal(readRetentionDays(envFor(home)), 30)
    writeFileSync(reevalConfigPath(envFor(home)), 'sessions: {}\n')
    assert.equal(readRetentionDays(envFor(home)), 90)
  })

  test('0 keeps everything', () => {
    writeRetentionDays(h.home, 0)
    assert.equal(readRetentionDays(h.env), 0)
    assert.equal(retentionCutoffMs(0), null)
    assert.deepEqual(retentionInfo(0), { days: 0, cutoff: null })
    const repo = makeRepo()
    storeSession(repo, 'ancient', Date.now() - 5000 * DAY, null)
    const db = openSessionsDb(dbPath)
    try {
      assert.equal(applyRetention(db, retentionInfo(0)), 0)
      assert.ok(getSession(db, 'ancient'))
    } finally {
      db.close()
    }
  })

  test('refuses a setting that is not a whole number of days', () => {
    for (const bad of ['-1', '1.5', 'forever', '"90"']) {
      writeRetentionDays(h.home, bad)
      assert.throws(() => readRetentionDays(h.env), UsageError, bad)
    }
    writeFileSync(reevalConfigPath(h.env), 'sessions: [\n')
    assert.throws(() => readRetentionDays(h.env), /isn't valid YAML/)
  })
})

describe('pruning', () => {
  test('deletes whole sessions that ended before the cutoff, and what only they used', () => {
    const repo = makeRepo()
    const now = Date.now()
    storeSession(repo, 'old', now - 120 * DAY, 'bundle-old')
    storeSession(repo, 'recent', now - 2 * DAY, 'bundle-recent')
    // A snapshot from before the cutoff that a kept session still started on stays.
    storeSession(repo, 'recent-on-old-bundle', now - DAY, 'bundle-shared')
    const db = openSessionsDb(dbPath)
    try {
      saveContextSnapshot(db, snapshot(repo, 'bundle-shared'), iso(now - 200 * DAY))
      assert.equal(applyRetention(db, retentionInfo(90, now)), 1)
      assert.equal(getSession(db, 'old'), null)
      assert.deepEqual(listSessionEvents(db, 'old'), [])
      assert.deepEqual(listTurnsForSessions(db, ['old']).get('old'), [])
      assert.deepEqual(listAgentsForSessions(db, ['old']).get('old'), [])
      assert.equal(getScanSource(db, repo, '/transcripts/old.jsonl'), null)
      assert.deepEqual(readSnapshotFiles(db, repo, 'bundle-old'), [])

      assert.ok(getSession(db, 'recent'))
      assert.equal(listSessionEvents(db, 'recent').length, 1)
      assert.equal(listTurnsForSessions(db, ['recent']).get('recent')?.length, 1)
      assert.ok(getScanSource(db, repo, '/transcripts/recent.jsonl'))
      assert.equal(readSnapshotFiles(db, repo, 'bundle-recent').length, 1)
      assert.equal(readSnapshotFiles(db, repo, 'bundle-shared').length, 1)
      // Pruning again finds nothing more.
      assert.equal(applyRetention(db, retentionInfo(90, now)), 0)
    } finally {
      db.close()
    }
  })

  test('a scan does not read a pruned session back from its transcript', () => {
    const repo = makeRepo()
    const now = Date.now()
    const oldMs = now - 120 * DAY
    const path = writeClaudeSession(h, repo, 'sess-old', claudeRows('sess-old', repo, oldMs))
    utimesSync(path, new Date(oldMs), new Date(oldMs))
    writeClaudeSession(h, repo, 'sess-new', claudeRows('sess-new', repo, now - DAY))
    // Stored before retention was set.
    assert.equal(scan(repo, h, dbPath).read, 2)

    writeRetentionDays(h.home, 90)
    const db = openSessionsDb(dbPath)
    try {
      assert.equal(applyRetention(db, retentionInfo(readRetentionDays(h.env), now)), 1)
    } finally {
      db.close()
    }
    for (let i = 0; i < 2; i++) {
      const result = scan(repo, h, dbPath, now - 90 * DAY)
      assert.equal(result.read, 0)
      assert.equal(result.expired, 1)
    }
    const report = buildSessionsReport({ cwd: repo, dbPath, env: h.env })
    assert.deepEqual(
      report.sessions.map((s) => s.sessionId),
      ['sess-new'],
    )
  })

  test('reeval sessions prunes as it opens, and --json says how far back its data goes', async () => {
    const repo = makeRepo()
    const now = Date.now()
    storeSession(repo, 'old', now - 120 * DAY, null)
    storeSession(repo, 'recent', now - 2 * DAY, null)
    writeRetentionDays(h.home, 90)
    const saved = { ...process.env }
    Object.assign(process.env, h.env)
    try {
      const out: string[] = []
      await sessionsCommand({ json: true }, [], { out: (s) => out.push(s), cwd: repo, dbPath })
      const report = JSON.parse(out.join('\n'))
      assert.deepEqual(
        report.sessions.map((s: { sessionId: string }) => s.sessionId),
        ['recent'],
      )
      assert.equal(report.retention.days, 90)
      assert.ok(Math.abs(Date.parse(report.retention.cutoff) - (now - 90 * DAY)) < 60_000)

      const today: string[] = []
      await sessionsCommand({ json: true, period: '7d' }, [], {
        out: (s) => today.push(s),
        cwd: repo,
        dbPath,
      })
      assert.equal(JSON.parse(today.join('\n')).retention, null, 'a week is inside the cutoff')

      const plain: string[] = []
      await sessionsCommand({ plain: true }, [], { out: (s) => plain.push(s), cwd: repo, dbPath })
      assert.match(plain.join('\n'), /Kept since: +\d{4}-\d{2}-\d{2} \(sessions\.retentionDays: 90/)
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
      Object.assign(process.env, saved)
    }
    const db = openSessionsDb(dbPath)
    try {
      assert.equal(getSession(db, 'old'), null)
    } finally {
      db.close()
    }
  })
})
