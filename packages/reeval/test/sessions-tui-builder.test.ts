// Tests for keeping the sessions TUI cheap as history grows: a refresh builds nothing when no
// transcript changed, each session's events and the insights computed from them are kept until a
// scan replaces it, and a shell command line is parsed once.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { parseCommand } from '../src/sessions/calls.ts'
import { listSessions, openSessionsDb } from '../src/sessions/db.ts'
import { retentionInfo } from '../src/sessions/retention.ts'
import { loadSessionData, memoBySession } from '../src/sessions/session-data.ts'
import { SnapshotBuilds } from '../src/sessions/tui-builder.ts'
import { pkgRoot } from './helpers.ts'
import { type SessionsHome, scan, sessionsHome, writeClaudeSession } from './support/sessions.ts'

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'

const dirs: string[] = []
let h: SessionsHome
let dbPath: string
const saved: Record<string, string | undefined> = {}
const HOME_ENV = ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIRS', 'XDG_CONFIG_HOME', 'APPDATA']

beforeEach(() => {
  h = sessionsHome()
  dirs.push(h.home)
  dbPath = join(h.home, 'sessions.db')
  // The builder reads the harnesses' folders from `process.env`, as the TUI does.
  for (const key of HOME_ENV) {
    saved[key] = process.env[key]
    const value = h.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-builder-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  return dir
}

function writeSession(repo: string, id: string, minutesAgo: number): void {
  const ms = Date.now() - minutesAgo * 60_000
  const base = { sessionId: id, cwd: repo, gitBranch: 'main' }
  writeClaudeSession(h, repo, id, [
    {
      ...base,
      type: 'user',
      uuid: `${id}-u1`,
      timestamp: new Date(ms).toISOString(),
      message: { role: 'user', content: `task ${id}` },
    },
    {
      ...base,
      type: 'assistant',
      uuid: `${id}-a1`,
      requestId: `${id}-r1`,
      timestamp: new Date(ms + 5_000).toISOString(),
      message: {
        id: `${id}-m1`,
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 100, output_tokens: 20 },
        content: [{ type: 'tool_use', id: `${id}-t1`, name: 'Bash', input: { command: 'ls' } }],
      },
    },
  ])
}

describe('snapshot builds', () => {
  test('build nothing until a transcript or session spec changes, unless forced', async () => {
    const repo = makeRepo()
    writeSession(repo, 'sess-a', 30)
    const builds = new SnapshotBuilds({
      dbPath,
      specRepoRoot: repo,
      specCwd: repo,
      retention: retentionInfo(0),
    })
    const req = {
      repoRoot: repo,
      scope: { period: 'all' } as const,
      compare: false,
      versions: false,
      force: false,
    }
    const now = Date.now()
    const first = await builds.build(req, now)
    assert.equal(first?.report.totalSessions, 1)
    assert.deepEqual(first?.report.specs, [])
    assert.equal(await builds.build(req, now + 1_000), null, 'nothing changed')
    assert.equal(await builds.build(req, now + 2_000), null)
    assert.equal(
      (await builds.build({ ...req, force: true }, now + 3_000))?.report.totalSessions,
      1,
    )

    writeSession(repo, 'sess-b', 5)
    assert.equal(
      (await builds.build(req, now + 4_000))?.report.totalSessions,
      2,
      'a new transcript',
    )
    assert.equal(await builds.build(req, now + 5_000), null)
    // What moves with the clock (live sessions, today) is built again within a minute.
    assert.ok(await builds.build(req, now + 70_000))
    // Another period is its own snapshot.
    assert.ok(await builds.build({ ...req, scope: { period: '7d' } }, now + 71_000))

    // A spec file added, then broken, is built again: its checks, then its error.
    mkdirSync(join(repo, 'node_modules'), { recursive: true })
    symlinkSync(pkgRoot, join(repo, 'node_modules/reeval'), 'dir')
    mkdirSync(join(repo, 'evals'))
    const specFile = join(repo, 'evals/repo.session.ts')
    writeFileSync(
      specFile,
      `import { ran } from 'reeval/graders/match'
import { defineSessionSpec } from 'reeval/sessions'
export default defineSessionSpec({
  name: 'repo',
  checks: { 'no-ls': { kind: 'forbidden', pass: (c) => ran(c, 'ls') === 0 } },
})
`,
    )
    const withSpec = await builds.build(req, now + 72_000)
    assert.equal(withSpec?.report.specs[0]?.byCheck['no-ls']?.failed, 2)
    writeFileSync(specFile, 'export default {}\n')
    const broken = await builds.build(req, now + 73_000)
    assert.deepEqual(broken?.report.specs, [])
    assert.match(broken?.report.specErrors[0]?.message ?? '', /doesn't export a session spec/)
  })
})

describe('per-session caches', () => {
  test("keep a session's events until a scan stores it again, and compute from them once", () => {
    const repo = makeRepo()
    writeSession(repo, 'sess-a', 30)
    writeSession(repo, 'sess-b', 20)
    scan(repo, h, dbPath)
    const read = () => {
      const db = openSessionsDb(dbPath)
      try {
        return loadSessionData(db, listSessions(db, repo)).eventsBySession
      } finally {
        db.close()
      }
    }
    const one = read()
    const two = read()
    assert.equal(two.get('sess-a'), one.get('sess-a'), 'the same list while unchanged')
    let computed = 0
    const count = (id: string, events: ReturnType<typeof read>) =>
      memoBySession('test-count', id, events.get(id) ?? [], () => ++computed)
    count('sess-a', one)
    count('sess-a', two)
    assert.equal(computed, 1)

    // The session's transcript grows: it's read again, and computed again.
    writeSession(repo, 'sess-a', 1)
    scan(repo, h, dbPath)
    const three = read()
    assert.notEqual(three.get('sess-a'), one.get('sess-a'))
    assert.equal(three.get('sess-b'), one.get('sess-b'))
    count('sess-a', three)
    assert.equal(computed, 2)
  })

  test('a shell command line is parsed once', () => {
    const line = 'cd packages/x && pnpm --filter reeval test -- --grep "sessions"'
    assert.equal(parseCommand(line), parseCommand(line))
    assert.deepEqual(
      parseCommand(line).map((s) => s.program),
      ['cd', 'pnpm'],
    )
  })
})
