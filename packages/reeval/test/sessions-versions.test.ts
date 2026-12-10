// Tests for `reeval sessions --versions`: grouping sessions by context bundle, each comparison's
// verdict and sample, the changed files, the TUI view, and `to-eval --against`.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { sessionsCommand } from '../src/sessions/command.ts'
import { openSessionsDb, saveContextSnapshot, upsertSessionWithEvents } from '../src/sessions/db.ts'
import { resolveCheckout } from '../src/sessions/paths.ts'
import { snapshotCommit } from '../src/sessions/snapshot.ts'
import {
  createInitialTuiState,
  loadTuiSnapshot,
  reduceTuiKey,
  renderTuiFrame,
} from '../src/sessions/tui-model.ts'
import type {
  ContextFileSnapshot,
  NormalizedEvent,
  SessionRecord,
  SessionTurnRecord,
} from '../src/sessions/types.ts'
import {
  compareBundleVersions,
  diffBundleFiles,
  formatVersionsReport,
  renderVersionsView,
  type VersionsInput,
  type VersionsReport,
} from '../src/sessions/versions.ts'
import { generateVersionsEval } from '../src/sessions/versions-eval.ts'
import { colors, stripAnsi } from '../src/ui/colors.ts'

const dirs: string[] = []
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'REEVAL_SESSIONS_DB',
]

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  const home = mkdtempSync(join(tmpdir(), 'reeval-versions-home-'))
  dirs.push(home)
  process.env.HOME = home
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.XDG_CONFIG_HOME = join(home, '.config')
  process.env.XDG_CACHE_HOME = join(home, '.cache')
  process.env.REEVAL_SESSIONS_DB = join(home, 'sessions.db')
  process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

const HASH_A = 'aaaa000000000000000000000000000000000000000000000000000000000001'
const HASH_B = '0bbb000000000000000000000000000000000000000000000000000000000002'
const HASH_C = 'cccc000000000000000000000000000000000000000000000000000000000003'

function session(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: id,
    repoRoot: '/repo',
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    title: id,
    startedAt: '2026-12-01T10:00:00.000Z',
    endedAt: '2026-12-01T10:10:00.000Z',
    durationMs: 600_000,
    gitSha: null,
    gitBranch: 'main',
    turns: 4,
    inputTokens: 4000,
    outputTokens: 1000,
    cacheReadTokens: 4000,
    cacheWriteTokens: 0,
    turn1InputTokens: 10_000,
    costUsd: 0.4,
    costSource: 'recorded',
    bundleHashStart: HASH_A,
    bundleHashEnd: HASH_A,
    bundleModified: false,
    eagerTokens: 0,
    lazyTokensAvailable: 0,
    lazyTokensRead: 0,
    toolCalls: 10,
    toolErrors: 3,
    preCompacts: 0,
    subagentCount: 0,
    subagentUsage: null,
    updatedAt: '2026-12-01T10:10:00.000Z',
    ...over,
  }
}

const turns = (activeMs: number, n = 4): SessionTurnRecord[] =>
  Array.from({ length: n }, (_, i) => ({
    turn: i + 1,
    startedAt: null,
    activeMs,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }))

function file(path: string, sha: string, eager: number, lazy = 0): ContextFileSnapshot {
  return {
    path,
    kind: 'rules',
    sha256: sha,
    bytes: 100,
    lines: 10,
    eagerTokensClaude: eager,
    eagerTokensCursor: eager,
    lazyTokens: lazy,
  }
}

/** `count` sessions on `hash`, each started a minute apart from `day`. */
function batch(
  prefix: string,
  hash: string,
  day: string,
  count: number,
  over: Partial<SessionRecord> = {},
) {
  return Array.from({ length: count }, (_, i) =>
    session(`${prefix}${i}`, {
      bundleHashStart: hash,
      bundleHashEnd: hash,
      startedAt: `${day}T10:${String(i).padStart(2, '0')}:00.000Z`,
      ...over,
    }),
  )
}

function input(
  sessions: SessionRecord[],
  activeMs: Record<string, number>,
  snapshots: VersionsInput['snapshots'],
): VersionsInput {
  return {
    sessions,
    eventsBySession: new Map(),
    turnsBySession: new Map(
      sessions.map((s) => [s.sessionId, turns(activeMs[s.bundleHashStart ?? ''] ?? 5000)]),
    ),
    snapshots,
  }
}

describe('compareBundleVersions', () => {
  test('orders versions by first session, leaves out modified and unbundled sessions, and judges each pair', () => {
    // HASH_B sorts before HASH_A by hash but its sessions start later.
    const v1 = batch('a', HASH_A, '2026-12-01', 6)
    const v2 = batch('b', HASH_B, '2026-12-02', 6, {
      toolErrors: 1,
      inputTokens: 2000,
      cacheReadTokens: 6000,
      costUsd: 0.25,
      turn1InputTokens: 9000,
    })
    const v3 = batch('c', HASH_C, '2026-12-03', 2)
    const modified = session('m', {
      bundleHashStart: HASH_B,
      bundleHashEnd: HASH_C,
      bundleModified: true,
      startedAt: '2026-12-02T12:00:00.000Z',
    })
    const unbundled = session('n', { bundleHashStart: null, bundleHashEnd: null })
    const snapshots = new Map([
      [
        HASH_A,
        { gitSha: 'sha-a', files: [file('CLAUDE.md', 'x1', 2000), file('AGENTS.md', 'y', 300)] },
      ],
      [
        HASH_B,
        { gitSha: 'sha-b', files: [file('CLAUDE.md', 'x2', 800), file('AGENTS.md', 'y', 300)] },
      ],
    ])
    const r = compareBundleVersions(
      input(
        [...v3, ...v1, modified, unbundled, ...v2],
        { [HASH_A]: 8000, [HASH_B]: 4000 },
        snapshots,
      ),
    )

    assert.deepEqual(
      r.versions.map((v) => [v.hash, v.sessions, v.bundleModified]),
      [
        [HASH_A, 6, 0],
        [HASH_B, 6, 1],
        [HASH_C, 2, 0],
      ],
    )
    assert.deepEqual(r.leftOut, { bundleModified: 1, noBundle: 1 })
    assert.equal(r.versions[0]?.gitSha, 'sha-a')
    assert.equal(r.versions[2]?.gitSha, null)

    const [ab, bc] = r.comparisons
    assert.ok(ab && bc)
    assert.equal(ab.from, HASH_A)
    assert.equal(ab.to, HASH_B)
    assert.deepEqual(ab.sample, { from: 6, to: 6 })
    assert.equal(ab.confidence, 'low')
    const metric = (key: string) => ab.metrics.find((m) => m.key === key)
    assert.equal(metric('toolErrorRatePct')?.from, 30)
    assert.equal(metric('toolErrorRatePct')?.to, 10)
    assert.equal(metric('toolErrorRatePct')?.trend, 'good')
    assert.equal(metric('turnActiveMs')?.to, 4000)
    assert.equal(metric('costPerSession')?.trend, 'good')
    assert.equal(metric('medianTurns')?.trend, null)
    assert.ok(ab.improved.includes('cacheHitPct'))
    assert.deepEqual(ab.regressed, [])
    // The cut removed 1,200 eager tokens; the first call shrank 1,000, over 70% of it.
    assert.deepEqual(ab.estimate, {
      harness: 'claude-code',
      eagerTokensDelta: -1200,
      expectedSaving: 1200,
      realizedSaving: 1000,
    })
    assert.equal(ab.verdict, 'worked')
    assert.deepEqual(
      ab.files?.map((f) => [f.path, f.change, f.eagerTokensClaude]),
      [['CLAUDE.md', 'modified', -1200]],
    )
    assert.equal(ab.toEval, `reeval sessions to-eval b5 --against ${HASH_A.slice(0, 12)}`)

    // Two sessions on the newest version: no verdict, and no files without its snapshot.
    assert.equal(bc.verdict, 'too-few')
    assert.equal(bc.files, null)
    assert.equal(bc.estimate, null)
  })

  test('a context cut the first call barely shows is under its estimate', () => {
    const v1 = batch('a', HASH_A, '2026-12-01', 5)
    const v2 = batch('b', HASH_B, '2026-12-02', 5, { toolErrors: 1, turn1InputTokens: 9800 })
    const r = compareBundleVersions(
      input(
        [...v1, ...v2],
        {},
        new Map([
          [HASH_A, { gitSha: null, files: [file('CLAUDE.md', 'x1', 2000)] }],
          [HASH_B, { gitSha: null, files: [file('CLAUDE.md', 'x2', 1000)] }],
        ]),
      ),
    )
    const cmp = r.comparisons[0]
    assert.equal(cmp?.estimate?.expectedSaving, 1000)
    assert.equal(cmp?.estimate?.realizedSaving, 200)
    assert.equal(cmp?.verdict, 'under-estimate')
  })

  test('more regressions than improvements did not help, and 20 a side is normal confidence', () => {
    const v1 = batch('a', HASH_A, '2026-12-01', 20, { toolErrors: 1 })
    const v2 = batch('b', HASH_B, '2026-12-02', 20, { toolErrors: 4, costUsd: 0.8 })
    const cmp = compareBundleVersions(input([...v1, ...v2], {}, new Map())).comparisons[0]
    assert.equal(cmp?.confidence, 'normal')
    assert.deepEqual(cmp?.regressed.sort(), ['costPerSession', 'toolErrorRatePct'])
    assert.equal(cmp?.verdict, 'did-not-help')
  })

  test('changes under the noise threshold count as neither', () => {
    const v1 = batch('a', HASH_A, '2026-12-01', 5, { costUsd: 0.4 })
    const v2 = batch('b', HASH_B, '2026-12-02', 5, { costUsd: 0.38, toolErrors: 3 })
    const cmp = compareBundleVersions(input([...v1, ...v2], {}, new Map())).comparisons[0]
    assert.deepEqual(cmp?.improved, [])
    assert.deepEqual(cmp?.regressed, [])
    assert.equal(cmp?.verdict, 'did-not-help')
  })
})

test('diffBundleFiles lists added, removed and modified files by token change', () => {
  const before = [file('A.md', '1', 100), file('B.md', '2', 50), file('C.md', '3', 10)]
  const after = [file('A.md', '1', 100), file('B.md', '9', 20, 400), file('D.md', '4', 0, 30)]
  assert.deepEqual(
    diffBundleFiles(before, after).map((f) => [
      f.path,
      f.change,
      f.eagerTokensClaude,
      f.lazyTokens,
    ]),
    [
      ['B.md', 'modified', -30, 400],
      ['D.md', 'added', 0, 30],
      ['C.md', 'removed', -10, 0],
    ],
  )
})

function sampleReport(): VersionsReport {
  const v1 = batch('a', HASH_A, '2026-12-01', 3)
  const v2 = batch('b', HASH_B, '2026-12-02', 6)
  return {
    repoRoot: '/repo',
    since: null,
    period: 'all',
    harnessFilter: null,
    ...compareBundleVersions(
      input(
        [...v1, ...v2],
        {},
        new Map([
          [HASH_A, { gitSha: 'abcdef1234', files: [file('CLAUDE.md', 'x1', 500)] }],
          [HASH_B, { gitSha: 'bcdef12345', files: [file('CLAUDE.md', 'x2', 700)] }],
        ]),
      ),
    ),
  }
}

test('the plain report shows each sample, says when it is too small, and hands off to to-eval', () => {
  const text = formatVersionsReport(sampleReport())
  assert.match(text, /v1 +aaaa00000000 +abcdef1 .* 3 sessions/)
  assert.match(text, /v2 0bbb00000000 vs v1 aaaa00000000/)
  assert.match(text, /too few sessions to judge/)
  assert.match(text, /n=3 vs 6 · too few to trust \(need 5 sessions on each side\)/)
  assert.match(text, /M CLAUDE\.md {2}\+200 eager/)
  assert.match(text, /Prove it: reeval sessions to-eval b5 --against aaaa00000000/)
  assert.match(text, /only once it's committed/)
})

test('the TUI view shows the selected comparison', () => {
  const lines = renderVersionsView(sampleReport(), null, 100, colors(false)).map((l) => l.text)
  const text = lines.join('\n')
  assert.match(text, /Context versions/)
  assert.match(text, /▸ v2/)
  assert.match(text, /Tool error rate/)
  assert.match(stripAnsi(text), /Changed files \(1\)/)
})

function saveSessions(dbPath: string, sessions: SessionRecord[], events: NormalizedEvent[] = []) {
  const db = openSessionsDb(dbPath)
  try {
    for (const s of sessions) upsertSessionWithEvents(db, s, events.length ? events : [])
  } finally {
    db.close()
  }
}

function gitRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-versions-repo-')))
  dirs.push(repo)
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\nAlways run pnpm test.\nAnd lint.\n')
  writeFileSync(join(repo, 'AGENTS.md'), '# Agents\n')
  git('add', '-A')
  git('commit', '-qm', 'one')
  writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\nRun pnpm test.\n')
  mkdirSync(join(repo, '.claude/skills/ship'), { recursive: true })
  writeFileSync(
    join(repo, '.claude/skills/ship/SKILL.md'),
    '---\nname: ship\ndescription: Ship it\n---\nShip.\n',
  )
  git('add', '-A')
  git('commit', '-qm', 'two')
  return repo
}

/** Stores both commits' snapshots and sessions on each, returning the two bundle hashes. */
function recordVersions(repo: string, dbPath: string) {
  const sha = (ref: string) =>
    execFileSync('git', ['rev-parse', ref], { cwd: repo }).toString().trim()
  const checkout = resolveCheckout(repo)
  const one = snapshotCommit(checkout, sha('HEAD~1'), 'main')
  const two = snapshotCommit(checkout, sha('HEAD'), 'main')
  assert.ok(one && two)
  const db = openSessionsDb(dbPath)
  try {
    saveContextSnapshot(db, one, '2026-12-01T09:00:00.000Z')
    saveContextSnapshot(db, two, '2026-12-02T09:00:00.000Z')
  } finally {
    db.close()
  }
  const events: NormalizedEvent[] = [
    { type: 'file_edit', ts: '2026-12-02T10:00:01.000Z', path: 'src/app.ts' },
    {
      type: 'shell_exec',
      ts: '2026-12-02T10:00:02.000Z',
      command: 'pnpm test',
      program: 'pnpm test',
      ok: true,
    },
  ]
  const over = (hash: string, gitSha: string) => ({
    repoRoot: repo,
    bundleHashStart: hash,
    bundleHashEnd: hash,
    gitSha,
  })
  saveSessions(
    dbPath,
    batch('old', one.hash, '2026-12-01', 5, over(one.hash, one.gitSha as string)),
  )
  saveSessions(
    dbPath,
    batch('new', two.hash, '2026-12-02', 5, over(two.hash, two.gitSha as string)),
    events,
  )
  return { one, two }
}

test('reeval sessions --versions --json and the TUI read versions from the database', async () => {
  const repo = gitRepo()
  const dbPath = process.env.REEVAL_SESSIONS_DB as string
  const { one, two } = recordVersions(repo, dbPath)

  let out = ''
  const code = await sessionsCommand({ versions: true, json: true }, [], {
    cwd: repo,
    out: (t) => {
      out += t
    },
    dbPath,
  })
  assert.equal(code, 0)
  const report = JSON.parse(out) as VersionsReport
  assert.deepEqual(
    report.versions.map((v) => [v.hash, v.sessions, v.gitSha]),
    [
      [one.hash, 5, one.gitSha],
      [two.hash, 5, two.gitSha],
    ],
  )
  const files = report.comparisons[0]?.files?.map((f) => [f.path, f.change])
  assert.deepEqual(files?.sort(), [
    ['.claude/skills/ship/SKILL.md', 'added'],
    ['CLAUDE.md', 'modified'],
  ])

  await assert.rejects(
    sessionsCommand({ versions: true, compare: true }, [], { cwd: repo, out: () => {}, dbPath }),
    /--compare and --versions/,
  )

  const snapshot = loadTuiSnapshot({ cwd: repo, dbPath, versions: true })
  let state = createInitialTuiState(snapshot)
  assert.equal(state.versions, true)
  const frame = renderTuiFrame(state, 120, colors(false), 0, 40)
  assert.match(frame.body.map((l) => l.text).join('\n'), /v2 .* vs v1/)
  assert.match(frame.footer.join('\n'), /v\/Esc close versions/)
  state = reduceTuiKey(state, { input: 'v' })
  assert.equal(state.versions, false)
  state = reduceTuiKey(state, { input: 'c' })
  state = reduceTuiKey(state, { input: 'v' })
  assert.equal(state.versions, true)
  assert.equal(state.compare, false)
  assert.equal(reduceTuiKey(state, { input: '', escape: true }).versions, false)
})

test('to-eval --against scaffolds a baseline/variant eval with each version’s changed files', () => {
  const repo = gitRepo()
  const dbPath = process.env.REEVAL_SESSIONS_DB as string
  const { one, two } = recordVersions(repo, dbPath)

  const result = generateVersionsEval({
    cwd: repo,
    sessionRef: 'new4',
    against: one.hash.slice(0, 8),
    dbPath,
  })
  assert.equal(result.baseline.hash, one.hash)
  assert.equal(result.variant.hash, two.hash)
  const evalPath = join(
    repo,
    'evals',
    `bundles-${one.hash.slice(0, 8)}-${two.hash.slice(0, 8)}.eval.ts`,
  )
  assert.equal(result.outPath, evalPath)
  const source = readFileSync(evalPath, 'utf8')
  assert.match(source, /compare: \{ baseline, variants: \[variant\] \}/)
  assert.match(
    source,
    new RegExp(`'CLAUDE.md': file\\('./bundles/${one.hash.slice(0, 12)}/CLAUDE.md'\\)`),
  )
  assert.match(source, /'\.claude\/skills\/ship\/SKILL\.md': file\(/)
  assert.match(source, /hasFile\('src\/app\.ts'\)/)
  assert.match(source, /await c\.exec\('pnpm test'/)
  // The skill only exists on the variant; each side's CLAUDE.md is its commit's.
  assert.equal(result.baseline.files.length, 1)
  assert.equal(result.variant.files.length, 2)
  assert.match(
    readFileSync(join(repo, 'evals/bundles', one.hash.slice(0, 12), 'CLAUDE.md'), 'utf8'),
    /And lint/,
  )
  assert.equal(
    readFileSync(join(repo, 'evals/bundles', two.hash.slice(0, 12), 'CLAUDE.md'), 'utf8'),
    '# Rules\nRun pnpm test.\n',
  )

  assert.throws(
    () =>
      generateVersionsEval({
        cwd: repo,
        sessionRef: 'new4',
        against: one.hash.slice(0, 8),
        dbPath,
      }),
    /already exists/,
  )
  assert.throws(
    () =>
      generateVersionsEval({
        cwd: repo,
        sessionRef: 'new4',
        against: two.hash.slice(0, 8),
        dbPath,
      }),
    /already started on bundle/,
  )
  const dry = generateVersionsEval({
    cwd: repo,
    sessionRef: 'old0',
    against: two.hash.slice(0, 8),
    dbPath,
    dryRun: true,
    out: 'evals/dry.eval.ts',
  })
  // The older version is the baseline whichever side the session ran on.
  assert.equal(dry.baseline.hash, one.hash)
  assert.equal(existsSync(join(repo, 'evals/dry.eval.ts')), false)
})
