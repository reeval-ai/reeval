// Tests for agent access to evidence: `reeval sessions evidence <session>[#turn]` (a kept slice,
// or one read from the transcript while it exists) and the evidence pointers on optimize findings.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { sessionsCommand } from '../src/sessions/command.ts'
import { openSessionsDb } from '../src/sessions/db.ts'
import { parseEvidenceRef, readEvidence } from '../src/sessions/evidence-view.ts'
import { computeSessionsInsights } from '../src/sessions/insights.ts'
import { computeOptimize, emptyOptimizeEnvironment } from '../src/sessions/optimize.ts'
import { BUNDLED_PRICES } from '../src/sessions/pricing.ts'
import type { NormalizedEvent, SessionRecord, SessionTurnRecord } from '../src/sessions/types.ts'
import { type SessionsHome, scan, sessionsHome, writeClaudeSession } from './support/sessions.ts'

const dirs: string[] = []
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
let h: SessionsHome
let dbPath: string

beforeEach(() => {
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-evview-db-'))
  dirs.push(dbDir)
  dbPath = join(dbDir, 'sessions.db')
  h = sessionsHome()
  dirs.push(h.home)
  h.env.REEVAL_SESSIONS_DB = dbPath
})

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-evview-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
}

function settings(evidence: string): void {
  const dir = join(h.home, '.config', 'reeval')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.yaml'),
    `sessions:\n  retentionDays: 0\n  evidence: ${evidence}\n`,
  )
}

/** A session whose first turn fails `pnpm lint`; its second is clean. Returns its transcript. */
function writeSession(repo: string, id = 'sess-aaaa1111'): string {
  const at = (s: string) => `2026-12-01T10:${s}Z`
  return writeClaudeSession(h, repo, id, [
    {
      type: 'user',
      uuid: 'u1',
      timestamp: at('00:00'),
      cwd: repo,
      message: { role: 'user', content: 'lint it' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: at('00:05'),
      cwd: repo,
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_lint', name: 'Bash', input: { command: 'pnpm lint' } },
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
            tool_use_id: 'toolu_lint',
            is_error: true,
            content: 'Exit code 1\nsrc/a.ts: no-unused-vars',
          },
        ],
      },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      timestamp: at('00:15'),
      cwd: repo,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Lint fails on src/a.ts.' }] },
    },
    {
      type: 'user',
      uuid: 'u2',
      timestamp: at('01:00'),
      cwd: repo,
      message: { role: 'user', content: 'thanks, now commit' },
    },
    {
      type: 'assistant',
      uuid: 'a3',
      timestamp: at('01:05'),
      cwd: repo,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Committed.' }] },
    },
  ])
}

async function evidence(repo: string, ref: string, json = true) {
  const out: string[] = []
  await sessionsCommand(json ? { json: true } : {}, ['evidence', ref], {
    out: (t) => out.push(t),
    cwd: repo,
    dbPath,
  })
  return json ? JSON.parse(out.join('')) : out.join('')
}

describe('parseEvidenceRef', () => {
  test('reads a session, or a session and a turn', () => {
    assert.deepEqual(parseEvidenceRef('abc'), { session: 'abc', turn: null })
    assert.deepEqual(parseEvidenceRef('abc#4'), { session: 'abc', turn: 4 })
    assert.throws(() => parseEvidenceRef('abc#x'), /<session>#<turn>/)
    assert.throws(() => parseEvidenceRef('abc#0'), /from 1/)
  })
})

describe('reeval sessions evidence', () => {
  test('prints the kept slice of a flagged turn, by a prefix of the session id', async () => {
    const repo = makeRepo()
    settings('flagged')
    writeSession(repo)
    scan(repo, h)
    const r = await evidence(repo, 'sess-aaaa')
    assert.equal(r.sessionId, 'sess-aaaa1111')
    assert.deepEqual(
      r.slices.map((s: { turn: number; source: string; reasons: string[] }) => [
        s.turn,
        s.source,
        s.reasons,
      ]),
      [[1, 'stored', ['failure:check_failed']]],
    )
    assert.equal(r.slices[0].calls[0].error, 'Exit code 1\nsrc/a.ts: no-unused-vars')
    const text = await evidence(repo, 'sess-aaaa1111#1', false)
    assert.match(text, /turn 1 \(kept copy\): failure:check_failed/)
    assert.match(text, /Prompt:\n {4}lint it/)
    assert.match(text, /Bash \[check_failed\] \(toolu_lint\): pnpm lint/)
  })

  test('reads a turn it kept nothing of from the transcript, while it exists', async () => {
    const repo = makeRepo()
    settings('pointers')
    const path = writeSession(repo)
    scan(repo, h)
    const r = await evidence(repo, 'sess-aaaa1111#2')
    assert.equal(r.slices[0].source, 'transcript')
    assert.equal(r.slices[0].prompt, 'thanks, now commit')
    assert.equal(r.slices[0].reply, 'Committed.')
    assert.deepEqual(r.slices[0].reasons, [])
    // With no turn named, the flagged ones.
    const all = await evidence(repo, 'sess-aaaa1111')
    assert.deepEqual(
      all.slices.map((s: { turn: number }) => s.turn),
      [1],
    )
    rmSync(path)
    const gone = await evidence(repo, 'sess-aaaa1111#2')
    assert.deepEqual(gone.slices, [])
    assert.match(gone.note, /is gone/)
  })

  test('names an unknown or ambiguous session', async () => {
    const repo = makeRepo()
    settings('flagged')
    writeSession(repo, 'sess-aaaa1111')
    writeSession(repo, 'sess-aaaa2222')
    scan(repo, h)
    await assert.rejects(evidence(repo, 'sess-aaaa'), /more than one session/)
    await assert.rejects(evidence(repo, 'nope'), /No recorded session/)
  })
})

describe('reeval sessions evidence, read as the scan reads', () => {
  test('a resumed session’s turns number as stored, its copied rows left to the session they came from', async () => {
    const repo = makeRepo()
    settings('pointers')
    const at = (s: string) => `2026-12-01T10:${s}Z`
    const row = (sessionId: string, uuid: string, ts: string, text: string) => [
      {
        type: 'user',
        sessionId,
        uuid,
        timestamp: at(ts),
        cwd: repo,
        message: { role: 'user', content: text },
      },
      {
        type: 'assistant',
        sessionId,
        uuid: `${uuid}-a`,
        timestamp: at(ts.replace(/:00$/, ':05')),
        cwd: repo,
        message: { role: 'assistant', content: [{ type: 'text', text: `re: ${text}` }] },
      },
    ]
    writeClaudeSession(h, repo, 'old-1111', row('old-1111', 'o1', '00:00', 'OLD PROMPT'))
    writeClaudeSession(h, repo, 'new-2222', [
      ...row('old-1111', 'o1', '00:00', 'OLD PROMPT'),
      ...row('new-2222', 'n1', '01:00', 'NEW ONE'),
      ...row('new-2222', 'n2', '02:00', 'NEW TWO'),
    ])
    scan(repo, h)
    const r = await evidence(repo, 'new-2222#1')
    assert.equal(r.slices[0].prompt, 'NEW ONE')
    assert.equal(r.slices[0].entryRef, 'n1')
  })

  test('reads nothing with sessions.evidence off, and only this repository’s sessions', async () => {
    const repo = makeRepo()
    settings('flagged')
    writeSession(repo)
    scan(repo, h)
    const db = openSessionsDb(dbPath)
    try {
      const off = readEvidence(db, dbPath, repo, 'sess-aaaa1111#1', 'off')
      assert.deepEqual(off.slices, [])
      assert.match(off.note ?? '', /sessions\.evidence is off/)
      assert.throws(
        () => readEvidence(db, dbPath, makeRepo(), 'sess-aaaa1111', 'flagged'),
        /No recorded session "sess-aaaa1111" in this repository/,
      )
    } finally {
      db.close()
    }
  })
})

describe('optimize findings point at their evidence', () => {
  test('each finding session carries its evidence command, and whether a copy was kept', () => {
    const session = (sessionId: string): SessionRecord => ({
      sessionId,
      repoRoot: '/repo',
      worktreePath: null,
      harness: 'claude-code',
      model: 'claude-opus-5-5',
      title: null,
      startedAt: `2026-12-0${sessionId === 'a' ? 1 : 2}T10:00:00Z`,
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
    })
    const fail: NormalizedEvent = {
      type: 'shell_exec',
      tool: 'Bash',
      ts: '2026-12-01T10:00:00Z',
      turn: 1,
      command: 'gh api repos/x',
      program: 'gh api',
      ok: false,
      exitCode: 1,
      errorSig: 'HTTP <n>',
    }
    const turn: SessionTurnRecord = {
      turn: 1,
      startedAt: null,
      activeMs: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      entryRef: 'u-1',
    }
    const input = {
      sessions: [session('a'), session('b')],
      eventsBySession: new Map([
        ['a', [fail]],
        ['b', [fail]],
      ]),
      turnsBySession: new Map([
        ['a', [turn]],
        ['b', [turn]],
      ]),
    }
    const { findings } = computeOptimize({
      repoRoot: '/repo',
      ...input,
      insights: computeSessionsInsights(input),
      snapshotFiles: [],
      pricer: (m: string) => BUNDLED_PRICES[m] ?? null,
      env: { ...emptyOptimizeEnvironment(), evidenceTurns: new Set(['a#1']) },
    })
    const f = findings.find((x) => x.rule === 'recurring-failure')
    assert.ok(f, findings.map((x) => x.id).join(', '))
    assert.deepEqual(
      f.evidence.map((e) => [e.sessionId, e.turn, e.stored, e.entryRef, e.command]),
      [
        ['b', 1, false, 'u-1', 'reeval sessions evidence b#1'],
        ['a', 1, true, 'u-1', 'reeval sessions evidence a#1'],
      ],
    )
    assert.match(f.agentPrompt ?? '', /`reeval sessions evidence a#1`/)
    assert.match(f.agentPrompt ?? '', /Confirm the finding against the evidence first/)
  })
})
