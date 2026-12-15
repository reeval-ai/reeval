// Tests for the local evidence store: pointers into transcripts for every turn and call, slices
// copied for flagged turns only (clipped, credentials masked, in their own 0600 database), the
// `sessions.evidence` setting, retention and the size cap, and the transcript retention warning.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { listSessionEvents, listTurnsForSessions, openSessionsDb } from '../src/sessions/db.ts'
import {
  capRepoEvidence,
  cutSlices,
  EVIDENCE_ITEM_CHARS,
  type EvidenceSlice,
  evidenceDbPath,
  flaggedTurns,
  maskCredentials,
  openEvidenceDb,
  readEvidenceMode,
  readSlices,
  saveSlices,
  tidyEvidence,
  transcriptRetentionWarning,
} from '../src/sessions/evidence.ts'
import { applyRetention, retentionInfo } from '../src/sessions/retention.ts'
import type { NormalizedEvent, SessionTurnRecord } from '../src/sessions/types.ts'
import {
  type SessionsHome,
  scan,
  sessionsHome,
  writeClaudeSession,
  writeCursorStore,
} from './support/sessions.ts'

const dirs: string[] = []
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
let savedDbEnv: string | undefined
let h: SessionsHome
let dbPath: string

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-evidence-db-'))
  dirs.push(dbDir)
  dbPath = join(dbDir, 'sessions.db')
  process.env.REEVAL_SESSIONS_DB = dbPath
  h = sessionsHome()
  dirs.push(h.home)
  h.env.REEVAL_SESSIONS_DB = dbPath
})

afterEach(() => {
  if (savedDbEnv === undefined) delete process.env.REEVAL_SESSIONS_DB
  else process.env.REEVAL_SESSIONS_DB = savedDbEnv
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-evidence-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
}

/** Writes reeval's settings: keep every session, and `sessions.evidence` when given. */
function settings(evidence?: string): void {
  const dir = join(h.home, '.config', 'reeval')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.yaml'),
    `sessions:\n  retentionDays: 0\n${evidence ? `  evidence: ${evidence}\n` : ''}`,
  )
}

const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
const at = (s: string) => `2026-12-01T10:${s}Z`

/** A session whose first turn fails a check and is corrected, and whose second is clean. */
function writeFlaggedSession(repo: string): void {
  writeClaudeSession(h, repo, 'ev', [
    {
      type: 'user',
      uuid: 'u1',
      timestamp: at('00:00'),
      cwd: repo,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>\nInjected.\n</system-reminder>' },
          { type: 'text', text: 'make the tests pass' },
        ],
      },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: at('00:05'),
      cwd: repo,
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Running them.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'pnpm test' } },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'r1',
      timestamp: at('00:10'),
      cwd: repo,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            is_error: true,
            content: `Exit code 1\nFAIL a.test.ts with token ${SECRET}\n${'x'.repeat(EVIDENCE_ITEM_CHARS - 70)} ${SECRET.replace('ghp_', 'ghp_Z')} ${'y'.repeat(EVIDENCE_ITEM_CHARS)}`,
          },
        ],
      },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      timestamp: at('00:15'),
      cwd: repo,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed the test.' }] },
    },
    {
      type: 'user',
      uuid: 'u2',
      timestamp: at('01:00'),
      cwd: repo,
      message: { role: 'user', content: 'no, revert that' },
    },
    {
      type: 'assistant',
      uuid: 'a3',
      timestamp: at('01:05'),
      cwd: repo,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Reverted.' }] },
    },
  ])
}

describe('flaggedTurns', () => {
  test('flags thrash, classified failures, corrections, interrupts and long turns', () => {
    const fail = (turn: number, failureKind: NormalizedEvent['failureKind']): NormalizedEvent => ({
      type: 'shell_exec',
      ts: 'x',
      tool: 'Bash',
      command: 'pnpm test',
      turn,
      ok: false,
      exitCode: 1,
      ...(failureKind ? { failureKind } : {}),
    })
    const turn = (n: number, extra: Partial<SessionTurnRecord> = {}): SessionTurnRecord => ({
      turn: n,
      startedAt: null,
      activeMs: 1000,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      ...extra,
    })
    const flags = flaggedTurns(
      [fail(1, 'check_failed'), fail(2, 'other'), fail(3, undefined)],
      [
        turn(1),
        turn(2),
        turn(3),
        turn(4, { corrected: true, interrupted: true }),
        turn(5, { activeMs: 60 * 60_000 }),
      ],
      [{ kind: 'retry_loop', target: 'x', repeats: 3, turn: 6 }],
    )
    assert.deepEqual(Object.fromEntries(flags), {
      1: ['failure:check_failed'],
      4: ['corrected', 'interrupted'],
      5: ['long'],
      6: ['thrash'],
    })
  })
})

describe('evidence read from a Claude Code transcript', () => {
  test('stores pointers, and a masked, clipped slice for the flagged turn only', () => {
    const repo = makeRepo()
    settings()
    writeFlaggedSession(repo)
    scan(repo, h)

    const db = openSessionsDb(dbPath)
    try {
      const [call] = listSessionEvents(db, 'ev').filter((e) => e.type === 'shell_exec')
      assert.equal(call?.entryRef, 'toolu_1')
      assert.deepEqual(
        listTurnsForSessions(db, ['ev'])
          .get('ev')
          ?.map((t) => t.entryRef),
        ['u1', 'u2'],
      )
      // The sessions database still holds no raw text.
      const rows = JSON.stringify(db.prepare('SELECT * FROM events').all())
      assert.ok(!rows.includes('FAIL a.test.ts'))
    } finally {
      db.close()
    }

    const path = evidenceDbPath(dbPath)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const evidence = openEvidenceDb(path)
    try {
      const slices = readSlices(evidence, 'ev')
      assert.deepEqual(
        slices.map((s) => [s.turn, s.reasons]),
        [[1, ['corrected', 'failure:check_failed']]],
      )
      const [slice] = slices as [EvidenceSlice]
      assert.equal(slice.prompt, 'make the tests pass')
      assert.equal(slice.reply, 'Fixed the test.')
      assert.equal(slice.entryRef, 'u1')
      assert.ok(slice.transcriptPath?.endsWith('ev.jsonl'))
      const [failing] = slice.calls
      assert.equal(failing?.command, 'pnpm test')
      assert.equal(failing?.entryRef, 'toolu_1')
      assert.equal(failing?.failureKind, 'check_failed')
      assert.match(failing?.error ?? '', /FAIL a\.test\.ts/)
      assert.ok(!/ghp_\w/.test(failing?.error ?? ''), 'every token is masked, one at the clip too')
      assert.ok((failing?.error?.length ?? 0) <= EVIDENCE_ITEM_CHARS + 20, 'the error is clipped')
    } finally {
      evidence.close()
    }
  })

  test('`pointers` keeps pointers and copies nothing; `off` keeps neither', () => {
    const repo = makeRepo()
    settings('pointers')
    writeFlaggedSession(repo)
    scan(repo, h)
    assert.equal(existsSync(evidenceDbPath(dbPath)), false)
    let db = openSessionsDb(dbPath)
    try {
      assert.equal(listTurnsForSessions(db, ['ev']).get('ev')?.[0]?.entryRef, 'u1')
    } finally {
      db.close()
    }

    // Changing the mode reads every session again, under the new mode.
    settings('off')
    scan(repo, h)
    assert.equal(existsSync(evidenceDbPath(dbPath)), false)
    db = openSessionsDb(dbPath)
    try {
      assert.ok(listSessionEvents(db, 'ev').every((e) => e.entryRef === undefined))
      assert.ok(
        listTurnsForSessions(db, ['ev'])
          .get('ev')
          ?.every((t) => t.entryRef === undefined),
      )
    } finally {
      db.close()
    }
  })
})

describe('evidence read from Cursor’s store', () => {
  test('cuts a slice from the conversation’s bubbles, pointing at them', () => {
    const repo = makeRepo()
    settings()
    const ms = (t: string) => Date.parse(`2026-12-01T${t}Z`)
    const iso = (t: string) => new Date(ms(t)).toISOString()
    writeCursorStore(h, [
      {
        id: 'cur',
        folder: repo,
        createdAt: ms('10:00:00'),
        lastUpdatedAt: ms('10:01:00'),
        bubbles: [
          { id: 'b1', type: 1, createdAt: iso('10:00:00'), text: 'build it' },
          {
            id: 'b2',
            type: 2,
            createdAt: iso('10:00:10'),
            tool: {
              name: 'run_terminal_command_v2',
              params: { command: 'pnpm build', cwd: repo },
              result: { output: 'error TS2304: nope', exitCode: 1 },
            },
          },
          { id: 'b3', type: 2, createdAt: iso('10:00:20'), text: 'The build fails.' },
        ],
      },
    ])
    scan(repo, h)
    const evidence = openEvidenceDb(evidenceDbPath(dbPath))
    try {
      const [slice] = readSlices(evidence, 'cur')
      assert.deepEqual(slice?.reasons, ['failure:check_failed'])
      assert.equal(slice?.prompt, 'build it')
      assert.equal(slice?.reply, 'The build fails.')
      assert.equal(slice?.entryRef, 'b1')
      assert.equal(slice?.calls[0]?.entryRef, 'b2')
      assert.equal(slice?.calls[0]?.error, 'error TS2304: nope')
    } finally {
      evidence.close()
    }
  })
})

describe('evidence store', () => {
  const slice = (sessionId: string, endedAt: string, size = 10): EvidenceSlice => ({
    sessionId,
    repoRoot: '/r',
    turn: 1,
    reasons: ['corrected'],
    transcriptPath: null,
    entryRef: null,
    prompt: 'p'.repeat(size),
    reply: null,
    calls: [],
    endedAt,
  })

  test('retention deletes slices of sessions it deletes, and keeps the rest', () => {
    const path = evidenceDbPath(dbPath)
    const evidence = openEvidenceDb(path)
    saveSlices(evidence, 'old', '/r', [slice('old', '2020-01-01T00:00:00Z')])
    saveSlices(evidence, 'new', '/r', [slice('new', '2026-12-01T00:00:00Z')])
    evidence.close()
    const db = openSessionsDb(dbPath)
    try {
      applyRetention(db, retentionInfo(30, Date.parse('2026-12-10T00:00:00Z')), path)
    } finally {
      db.close()
    }
    const after = openEvidenceDb(path)
    try {
      assert.deepEqual(readSlices(after, 'old'), [])
      assert.equal(readSlices(after, 'new').length, 1)
    } finally {
      after.close()
    }
  })

  test('holds a repository under its size cap, deleting the oldest first', () => {
    const evidence = openEvidenceDb(evidenceDbPath(dbPath))
    try {
      saveSlices(evidence, 'a', '/r', [slice('a', '2026-12-01T00:00:00Z', 600)])
      saveSlices(evidence, 'b', '/r', [slice('b', '2026-12-02T00:00:00Z', 600)])
      capRepoEvidence(evidence, '/r', 1000)
      assert.deepEqual(readSlices(evidence, 'a'), [])
      assert.equal(readSlices(evidence, 'b').length, 1)
    } finally {
      evidence.close()
    }
  })
})

describe('evidence safety', () => {
  test('masks named secrets, URL passwords and auth headers, not just token shapes', () => {
    const masked = maskCredentials(
      [
        'postgres://admin:hunter2pass@db.internal:5432/app',
        'PASSWORD=Sup3rS3cretValue123',
        '{"api_key":"q8Zr2LmN0pXv7TyU1"}',
        'Authorization: Bearer abcdefghijklmnop',
        'tokens: 12345 used',
      ].join('\n'),
    )
    for (const secret of [
      'hunter2pass',
      'Sup3rS3cretValue123',
      'q8Zr2LmN0pXv7TyU1',
      'abcdefghijklmnop',
    ]) {
      assert.ok(!masked.includes(secret), secret)
    }
    assert.match(masked, /tokens: 12345 used/)
  })

  test('a subagent’s failure flags its turn, and the slice lists it as the subagent’s', () => {
    const sub: NormalizedEvent = {
      type: 'shell_exec',
      ts: 'x',
      tool: 'Bash',
      command: 'pnpm test',
      turn: 1,
      ok: false,
      exitCode: 1,
      failureKind: 'check_failed',
      agentId: 'agent-1',
      entryRef: 'toolu_sub',
    }
    assert.deepEqual(Object.fromEntries(flaggedTurns([sub], [], [])), {
      1: ['failure:check_failed'],
    })
    const [slice] = cutSlices({
      sessionId: 's',
      repoRoot: '/r',
      transcriptPath: null,
      endedAt: 'x',
      events: [sub],
      turns: [],
      thrash: [],
      text: new Map(),
      // Its raw text is in the subagent's transcript, never taken from the main one.
      errors: new Map([['toolu_sub', 'should not be copied']]),
    })
    assert.deepEqual(slice?.calls, [
      {
        tool: 'Bash',
        command: 'pnpm test',
        error: null,
        failureKind: 'check_failed',
        entryRef: 'toolu_sub',
        agentId: 'agent-1',
      },
    ])
  })

  test('a scan drops slices whose session is no longer stored', () => {
    const repo = makeRepo()
    settings()
    writeFlaggedSession(repo)
    scan(repo, h)
    const evidence = openEvidenceDb(evidenceDbPath(dbPath))
    try {
      saveSlices(evidence, 'gone', repo, [
        {
          sessionId: 'gone',
          repoRoot: repo,
          turn: 1,
          reasons: ['corrected'],
          transcriptPath: null,
          entryRef: null,
          prompt: 'x',
          reply: null,
          calls: [],
          endedAt: '2026-12-01T00:00:00Z',
        },
      ])
      tidyEvidence(evidence, repo, new Set(['ev']))
      assert.deepEqual(readSlices(evidence, 'gone'), [])
      assert.equal(readSlices(evidence, 'ev').length, 1)
    } finally {
      evidence.close()
    }
  })

  test('switching to `off` deletes the evidence; switching back cuts it again', () => {
    const repo = makeRepo()
    settings()
    writeFlaggedSession(repo)
    scan(repo, h)
    assert.ok(existsSync(evidenceDbPath(dbPath)))
    settings('off')
    scan(repo, h)
    assert.equal(existsSync(evidenceDbPath(dbPath)), false)
    settings('flagged')
    scan(repo, h)
    const evidence = openEvidenceDb(evidenceDbPath(dbPath))
    try {
      assert.equal(readSlices(evidence, 'ev').length, 1)
    } finally {
      evidence.close()
    }
  })
})

describe('evidence settings', () => {
  test('reads sessions.evidence, flagged by default', () => {
    assert.equal(readEvidenceMode(h.env), 'flagged')
    settings('pointers')
    assert.equal(readEvidenceMode(h.env), 'pointers')
    settings('everything')
    assert.throws(() => readEvidenceMode(h.env), /must be flagged, pointers, off/)
  })

  test('warns when Claude Code deletes transcripts sooner than reeval keeps sessions', () => {
    const claude = join(h.home, '.claude')
    mkdirSync(claude, { recursive: true })
    assert.match(transcriptRetentionWarning(claude, 90, 'flagged') ?? '', /after 30 days/)
    assert.match(transcriptRetentionWarning(claude, 0, 'pointers') ?? '', /gone with them/)
    assert.equal(transcriptRetentionWarning(claude, 90, 'off'), null)
    assert.equal(transcriptRetentionWarning(claude, 14, 'flagged'), null)
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 365 }))
    assert.equal(transcriptRetentionWarning(claude, 90, 'flagged'), null)
  })
})
