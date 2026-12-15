// Tests for `reeval sessions optimize`: each rule's finding, cost and fix, ranking, the helpers
// the mechanical fixes rely on, the CLI output and the dashboard's Context and Optimize boxes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { sessionsCommand } from '../src/sessions/command.ts'
import { computeSessionsInsights } from '../src/sessions/insights.ts'
import {
  closestScript,
  computeOptimize,
  emptyOptimizeEnvironment,
  type Finding,
  isFullTestSuite,
  type OptimizeEnvironment,
  OVERSIZED_RULES_TOKENS,
  permissionRuleFor,
  readBinNames,
  readMcpServers,
  readPackageScripts,
  scriptOf,
  UNREAD_MIN_SESSIONS,
} from '../src/sessions/optimize.ts'
import { BUNDLED_PRICES } from '../src/sessions/pricing.ts'
import { buildDashboardBoxes } from '../src/sessions/tui-dashboard.ts'
import { loadTuiSnapshot } from '../src/sessions/tui-model.ts'
import type {
  ContextFileSnapshot,
  NormalizedEvent,
  SessionRecord,
  SessionTurnRecord,
} from '../src/sessions/types.ts'
import { type SessionsHome, scan, sessionsHome, writeClaudeSession } from './support/sessions.ts'

const dirs: string[] = []
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
let savedDbEnv: string | undefined
let h: SessionsHome

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-optimize-db-'))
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

const pricer = (model: string) => BUNDLED_PRICES[model] ?? null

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

function file(overrides: Partial<ContextFileSnapshot> & { path: string }): ContextFileSnapshot {
  return {
    kind: 'rules',
    sha256: 'x',
    bytes: 0,
    lines: 10,
    eagerTokensClaude: 0,
    eagerTokensCursor: 0,
    lazyTokens: 0,
    ...overrides,
  }
}

const shell = (
  command: string,
  opts: {
    turn?: number
    ok?: boolean
    errorSig?: string
    durationMs?: number
    ts?: string
  } = {},
): NormalizedEvent => ({
  type: 'shell_exec',
  tool: 'Bash',
  ts: opts.ts ?? '2026-12-01T10:00:00Z',
  turn: opts.turn ?? 1,
  command,
  program: command.split(' ')[0] as string,
  ok: opts.ok ?? true,
  ...(opts.ok === false ? { exitCode: 1 } : {}),
  ...(opts.errorSig ? { errorSig: opts.errorSig } : {}),
  ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
})

const edit = (path: string, ts: string, turn = 1): NormalizedEvent => ({
  type: 'file_edit',
  tool: 'Edit',
  ts,
  turn,
  path,
  ok: true,
})

function run(options: {
  sessions: SessionRecord[]
  events?: Record<string, NormalizedEvent[]>
  turns?: Record<string, SessionTurnRecord[]>
  files?: ContextFileSnapshot[]
  env?: Partial<OptimizeEnvironment>
}) {
  const eventsBySession = new Map(Object.entries(options.events ?? {}))
  const turnsBySession = new Map(Object.entries(options.turns ?? {}))
  const input = { sessions: options.sessions, eventsBySession, turnsBySession }
  return computeOptimize({
    repoRoot: '/repo',
    ...input,
    insights: computeSessionsInsights(input),
    snapshotFiles: options.files ?? [],
    pricer,
    env: { ...emptyOptimizeEnvironment(), ...options.env },
  })
}

const byId = (findings: readonly Finding[], id: string): Finding => {
  const f = findings.find((x) => x.id === id)
  assert.ok(f, `no finding ${id} in ${findings.map((x) => x.id).join(', ')}`)
  return f
}

const sessions = (n: number, overrides: Partial<SessionRecord> = {}): SessionRecord[] =>
  Array.from({ length: n }, (_, i) =>
    session({
      sessionId: `s${i}`,
      startedAt: `2026-12-0${(i % 9) + 1}T10:00:00Z`,
      ...overrides,
    }),
  )

describe('context findings', () => {
  test('prices eager context as cache reads on every turn, and flags oversized rules', () => {
    // claude-opus-5-5 cache reads are $0.20 per million tokens.
    const r = run({
      sessions: [session({ sessionId: 'a', turns: 10 })],
      files: [
        file({ path: 'CLAUDE.md', eagerTokensClaude: 5_000 }),
        file({ path: '.cursor/rules/x.mdc', eagerTokensCursor: 900 }),
      ],
    })
    const eager = byId(r.findings, 'eager-context')
    assert.equal(eager.cost.tokens, 50_000)
    assert.equal(eager.cost.usd, 0.01)
    assert.equal(eager.cost.basis, 'estimated')
    assert.deepEqual(
      eager.files.map((f) => f.path),
      ['CLAUDE.md'],
      'Cursor-only rules do not load for a Claude Code session',
    )
    assert.equal(eager.area, 'context')

    const big = byId(r.findings, 'oversized-rules:CLAUDE.md')
    assert.equal(big.group, 'fix-now')
    assert.equal(big.cost.tokens, (50_000 * (5_000 - OVERSIZED_RULES_TOKENS)) / 5_000)
    assert.match(big.fix, /Split CLAUDE\.md/)
  })

  test('flags skills no session loaded, once enough sessions could have', () => {
    const skill = file({
      path: '.claude/skills/deploy/SKILL.md',
      kind: 'skill',
      skillName: 'deploy',
      eagerTokensClaude: 100,
      eagerTokensCursor: 100,
      lazyTokens: 2_000,
    })
    const few = run({ sessions: sessions(UNREAD_MIN_SESSIONS - 1), files: [skill] })
    assert.ok(!few.findings.some((f) => f.id === 'unread-skills'))

    const many = run({ sessions: sessions(UNREAD_MIN_SESSIONS, { turns: 4 }), files: [skill] })
    const unread = byId(many.findings, 'unread-skills')
    assert.equal(unread.cost.tokens, 100 * 4 * UNREAD_MIN_SESSIONS)
    assert.deepEqual(
      unread.files.map((f) => f.path),
      ['.claude/skills/deploy/SKILL.md'],
    )

    const read = run({
      sessions: sessions(UNREAD_MIN_SESSIONS),
      files: [skill],
      events: {
        s0: [{ type: 'skill_load', ts: '2026-12-01T10:00:00Z', skillName: 'deploy', turn: 1 }],
      },
    })
    assert.ok(!read.findings.some((f) => f.id === 'unread-skills'))
  })

  test('skills in a directory Claude Code never reads are not unread, but unloaded', () => {
    const skill = file({
      path: '.agents/skills/deploy/SKILL.md',
      kind: 'skill',
      skillName: 'deploy',
      eagerTokensClaude: 100,
      eagerTokensCursor: 100,
      lazyTokens: 2_000,
    })
    const r = run({ sessions: sessions(UNREAD_MIN_SESSIONS, { turns: 4 }), files: [skill] })
    assert.ok(!r.findings.some((f) => f.id === 'unread-skills'), 'Claude Code could not load it')
    const eager = r.findings.find((f) => f.id === 'eager-context')
    assert.ok(!eager?.files.some((f) => f.path === skill.path), 'no eager cost for Claude Code')
    const unloaded = byId(r.findings, 'unloaded-skills:.agents/skills')
    assert.match(unloaded.title, /Claude Code never loads/)
    assert.match(unloaded.fix, /ln -s \.\.\/\.agents\/skills \.claude\/skills/)

    // Cursor reads .agents/skills, so for Cursor sessions the skill is merely unread.
    const cursor = run({
      sessions: sessions(UNREAD_MIN_SESSIONS, { turns: 4, harness: 'cursor' }),
      files: [skill],
    })
    assert.ok(cursor.findings.some((f) => f.id === 'unread-skills'))
    assert.ok(!cursor.findings.some((f) => f.rule === 'unloaded-skills'))
  })

  test('a permission fix names the allowlist of each harness behind the finding', () => {
    const sig = 'permission to use <value> with command <value> has been denied'
    const denied = (cmd: string) => shell(cmd, { ok: false, errorSig: sig, failureKind: 'denied' })
    const cursorOnly = run({
      sessions: sessions(2, { harness: 'cursor' }),
      events: { s0: [denied('gh pr merge 1')], s1: [denied('gh pr merge 2')] },
    })
    const c = byId(cursorOnly.findings, 'permission-denied:gh pr merge <arg>')
    assert.match(c.fix, /"gh pr merge" to terminalAllowlist in \.cursor\/permissions\.json/)
    assert.doesNotMatch(c.fix, /\.claude|Bash\(/)
    assert.deepEqual(
      c.actions.map((a) => [a.harness, a.target]),
      [['cursor', '.cursor/permissions.json']],
    )

    const mixed = run({
      sessions: [...sessions(1), session({ sessionId: 's1', harness: 'cursor' })],
      events: { s0: [denied('gh pr merge 1')], s1: [denied('gh pr merge 2')] },
    })
    const m = byId(mixed.findings, 'permission-denied:gh pr merge <arg>')
    assert.match(m.fix, /^Claude Code: If it is safe, add "Bash\(gh pr merge \*\)"/)
    assert.match(m.fix, /Cursor: If it is safe, add "gh pr merge" to terminalAllowlist/)
    assert.equal(m.actions.length, 2)
  })

  test('every finding has an agent prompt; a mechanical one applies its fix as stated', () => {
    const r = run({
      sessions: sessions(2),
      files: [file({ path: 'CLAUDE.md', kind: 'rules', eagerTokensClaude: 5_000 })],
    })
    assert.ok(r.findings.length)
    for (const f of r.findings) assert.ok(f.agentPrompt, f.id)
    const big = byId(r.findings, 'oversized-rules:CLAUDE.md')
    assert.match(big.agentPrompt ?? '', /The fix: Split CLAUDE\.md/)
    assert.match(big.agentPrompt ?? '', /Apply exactly that change/)
    assert.match(
      big.agentPrompt ?? '',
      /reeval sessions dismiss oversized-rules:CLAUDE\.md --reason fixed/,
    )
  })

  test('prices re-reads of an unchanged file once at the cache-write rate', () => {
    const read = (): NormalizedEvent => ({
      type: 'file_read',
      tool: 'Read',
      ts: '2026-12-01T10:00:00Z',
      turn: 1,
      path: 'docs/big.md',
      estTokens: 4_000,
    })
    const r = run({
      sessions: [session({ sessionId: 'a' })],
      events: { a: [read(), read(), read(), read()] },
      env: { transcriptPaths: new Map([['a', '/home/u/.claude/projects/x/a.jsonl']]) },
    })
    const f = byId(r.findings, 'reread:docs/big.md')
    assert.equal(f.cost.tokens, 3 * 4_000)
    // claude-opus-5-5 cache writes are $5 per million tokens.
    assert.equal(f.cost.usd, 0.06)
    assert.equal(f.sessions[0]?.transcriptPath, '/home/u/.claude/projects/x/a.jsonl')
    assert.match(f.agentPrompt ?? '', /a\.jsonl/)
  })

  test('flags MCP servers no session called', () => {
    const r = run({
      sessions: sessions(3),
      events: {
        s0: [
          {
            type: 'tool_call',
            tool: 'mcp__github__get_issue',
            ts: '2026-12-01T10:00:00Z',
            turn: 1,
          },
        ],
      },
      env: {
        mcpServers: [
          { name: 'github', configPath: '.mcp.json', harness: 'claude-code' },
          { name: 'linear', configPath: '.mcp.json', harness: 'claude-code' },
          { name: 'figma', configPath: '.cursor/mcp.json', harness: 'cursor' },
        ],
      },
    })
    const f = byId(r.findings, 'unused-mcp:.mcp.json')
    assert.match(f.title, /1 MCP server in \.mcp\.json/)
    assert.match(f.fix, /"linear"/)
    assert.ok(
      !r.findings.some((x) => x.id === 'unused-mcp:.cursor/mcp.json'),
      'no Cursor sessions ran, so its servers are not judged',
    )
  })

  test('lists docs no session read, once enough sessions ran', () => {
    const files = [
      file({ path: 'docs/a.md', kind: 'doc', lazyTokens: 1_500 }),
      file({ path: 'docs/b.md', kind: 'spec_doc', lazyTokens: 800 }),
    ]
    const events = {
      s0: [
        {
          type: 'file_read',
          tool: 'Read',
          ts: '2026-12-01T10:00:00Z',
          turn: 1,
          path: 'docs/b.md',
        } satisfies NormalizedEvent,
      ],
    }
    const few = run({ sessions: sessions(UNREAD_MIN_SESSIONS - 1), files, events })
    assert.ok(!few.findings.some((f) => f.id === 'unread-docs'))

    const r = run({ sessions: sessions(UNREAD_MIN_SESSIONS), files, events })
    const f = byId(r.findings, 'unread-docs')
    assert.equal(f.group, 'fyi')
    assert.deepEqual(
      f.files.map((x) => x.path),
      ['docs/a.md'],
    )
    assert.equal(f.cost.tokens, 1_500)
    assert.equal(f.cost.usd, null, 'docs read on demand cost nothing per turn')
  })
})

describe('friction findings', () => {
  test('names the closest package script for a wrong one', () => {
    const r = run({
      sessions: sessions(2),
      events: {
        s0: [shell('pnpm typecheck', { ok: false, errorSig: 'missing <value>: <str>' })],
        s1: [shell('pnpm typecheck', { ok: false, errorSig: 'missing <value>: <str>' })],
      },
      env: {
        packageScripts: new Map([
          ['type-check', ['packages/app']],
          ['lint', ['.']],
        ]),
        packageManager: 'pnpm',
      },
    })
    const f = byId(r.findings, 'wrong-script:typecheck')
    assert.equal(f.group, 'fix-now')
    assert.equal(f.fixKind, 'mechanical')
    assert.match(f.fix, /`pnpm type-check` \(in packages\/app\)/)
    assert.equal(f.sessionCount, 2)
  })

  test('a command that ran and failed is not a wrong script', () => {
    const env = {
      packageScripts: new Map([
        ['test', ['packages/reeval']],
        ['lint', ['.']],
      ]),
      packageManager: 'pnpm' as const,
    }
    const failing = (sig: string) =>
      run({
        sessions: sessions(2),
        events: {
          s0: [shell('pnpm --filter reeval vitest run', { ok: false, errorSig: sig })],
          s1: [shell('pnpm --filter reeval vitest run', { ok: false, errorSig: sig })],
        },
        env,
      })
    const plain = failing('FAIL <path> > <value>')
    assert.ok(!plain.findings.some((f) => f.rule === 'wrong-script'))
    assert.ok(plain.findings.some((f) => f.rule === 'recurring-failure'))

    const installed = run({
      sessions: sessions(2),
      events: {
        s0: [shell('pnpm vitest run', { ok: false, errorSig: 'missing <value>: <str>' })],
        s1: [shell('pnpm vitest run', { ok: false, errorSig: 'missing <value>: <str>' })],
      },
      env: { ...env, binNames: new Set(['vitest']) },
    })
    assert.ok(
      !installed.findings.some((f) => f.rule === 'wrong-script'),
      'a binary in a package node_modules/.bin is not a wrong script',
    )
  })

  test('merges failures that map to the same finding', () => {
    const sig = 'missing <value>: <str>'
    const r = run({
      sessions: sessions(2),
      events: {
        s0: [
          shell('pnpm tset', { ok: false, errorSig: sig, durationMs: 1_000 }),
          shell('pnpm tset --watch', { ok: false, errorSig: sig, durationMs: 1_000 }),
        ],
        s1: [
          shell('pnpm tset', { ok: false, errorSig: sig, durationMs: 1_000 }),
          shell('pnpm tset --watch', { ok: false, errorSig: sig, durationMs: 1_000 }),
        ],
      },
      env: { packageScripts: new Map([['test', ['.']]]), packageManager: 'pnpm' },
    })
    const found = r.findings.filter((f) => f.id === 'wrong-script:tset')
    assert.equal(found.length, 1)
    const f = found[0] as Finding
    assert.match(f.title, /failed 4 times in 2 sessions/)
    assert.equal(f.cost.timeMs, 4_000)
    assert.equal(f.sessionCount, 2)
    assert.deepEqual(f.commands.toSorted(), ['pnpm tset', 'pnpm tset --watch'])
  })

  test('says to run a missing command through the package manager when it is installed', () => {
    const r = run({
      sessions: sessions(2),
      events: {
        s0: [shell('tsc --noEmit', { ok: false, errorSig: 'zsh: command not found: <value>' })],
        s1: [shell('tsc --noEmit', { ok: false, errorSig: 'zsh: command not found: <value>' })],
      },
      env: { binNames: new Set(['tsc']), packageManager: 'pnpm' },
    })
    assert.match(byId(r.findings, 'command-not-found:tsc').fix, /pnpm exec tsc/)
  })

  test('suggests a permission rule for calls the harness keeps refusing', () => {
    const sig = 'permission to use <value> with command <value> has been denied'
    const r = run({
      sessions: sessions(2),
      events: {
        s0: [shell('gh pr merge 12 --squash', { ok: false, errorSig: sig })],
        s1: [shell('gh pr merge 14 --squash', { ok: false, errorSig: sig })],
      },
    })
    const f = byId(r.findings, 'permission-denied:gh pr merge <arg> --squash')
    assert.match(f.fix, /"Bash\(gh pr merge \*\)"/)
  })

  test('hands other recurring failures to an agent with the transcripts to read', () => {
    const sig = 'GraphQL: Could not resolve to a <value>'
    const r = run({
      sessions: sessions(2),
      events: {
        s0: [shell('gh pr view 1', { ok: false, errorSig: sig, durationMs: 2_000, turn: 3 })],
        s1: [shell('gh pr view 2', { ok: false, errorSig: sig, durationMs: 1_000 })],
      },
      env: { transcriptPaths: new Map([['s0', '/t/s0.jsonl']]) },
    })
    const f = r.findings.find((x) => x.rule === 'recurring-failure')
    assert.ok(f)
    assert.equal(f.fixKind, 'judgment')
    assert.equal(f.cost.timeMs, 3_000)
    assert.equal(f.cost.basis, 'measured')
    assert.match(
      f.agentPrompt ?? '',
      /- `reeval sessions evidence s0#3` \(transcript: \/t\/s0\.jsonl\)/,
    )
  })
})

describe('thrash and time findings', () => {
  test('times a retry loop by its reruns and points at the turn', () => {
    const r = run({
      sessions: [session({ sessionId: 'a' })],
      events: {
        a: [
          shell('pnpm lint', { ok: false, durationMs: 10_000, turn: 2 }),
          shell('pnpm lint', { ok: false, durationMs: 12_000, turn: 2 }),
          shell('pnpm lint', { durationMs: 8_000, turn: 2 }),
        ],
      },
    })
    const f = byId(r.findings, 'retry-loop:pnpm lint')
    assert.equal(f.cost.timeMs, 20_000)
    assert.deepEqual(
      f.sessions.map((s) => [s.sessionId, s.turn]),
      [['a', 2]],
    )
    assert.ok(f.agentPrompt)
  })

  test('times a retry loop by its exact command, not others sharing its fingerprint', () => {
    const foo = () => shell('pnpm test foo.test.ts', { ok: false, durationMs: 10_000 })
    const bar = () => shell('pnpm test bar.test.ts', { ok: false, durationMs: 600_000 })
    const r = run({
      sessions: [session({ sessionId: 'a' })],
      events: { a: [foo(), bar(), foo(), bar(), foo()] },
    })
    const f = byId(r.findings, 'retry-loop:pnpm test <arg>')
    assert.equal(f.cost.timeMs, 20_000)
    assert.equal(f.severity, 'low')
    assert.deepEqual(f.commands, ['pnpm test foo.test.ts'])
  })

  test('times an edit/fail cycle from the first to the last edit', () => {
    const r = run({
      sessions: [session({ sessionId: 'a' })],
      events: {
        a: [
          edit('src/a.ts', '2026-12-01T10:00:00Z', 2),
          shell('pnpm typecheck', { ok: false, turn: 2, ts: '2026-12-01T10:00:30Z' }),
          edit('src/a.ts', '2026-12-01T10:01:00Z', 2),
          shell('pnpm typecheck', { ok: false, turn: 2, ts: '2026-12-01T10:01:30Z' }),
          edit('src/a.ts', '2026-12-01T10:03:00Z', 2),
        ],
      },
    })
    const f = byId(r.findings, 'edit-fail-cycle:src/a.ts')
    assert.equal(f.area, 'thrash')
    assert.equal(f.cost.timeMs, 180_000)
    assert.equal(f.cost.basis, 'estimated')
    assert.deepEqual(
      f.files.map((x) => x.path),
      ['src/a.ts'],
    )
    assert.deepEqual(
      f.sessions.map((s) => [s.sessionId, s.turn]),
      [['a', 2]],
    )
    assert.ok(f.agentPrompt)
  })

  test('groups slow runs of a full test suite and recommends targeted runs', () => {
    const r = run({
      sessions: sessions(2),
      events: {
        s0: [
          shell('pnpm test', { durationMs: 60_000 }),
          shell('pnpm test', { durationMs: 90_000 }),
        ],
        s1: [
          shell('pnpm test', { durationMs: 60_000 }),
          shell('pnpm test a.ts', { durationMs: 5_000 }),
        ],
      },
    })
    const f = byId(r.findings, 'slow-command:pnpm test')
    assert.equal(f.cost.timeMs, 210_000)
    assert.match(f.fix, /only the tests for the files they changed/)
  })

  test('flags long turns spent in the model', () => {
    const r = run({
      sessions: [session({ sessionId: 'a' })],
      turns: {
        a: [
          {
            turn: 1,
            startedAt: '2026-12-01T10:00:00Z',
            activeMs: 600_000,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ],
      },
    })
    const f = byId(r.findings, 'model-heavy-turns')
    assert.equal(f.cost.timeMs, 600_000)
    assert.equal(f.sessions[0]?.turn, 1)
  })
})

describe('token findings', () => {
  test('counts sessions that compacted', () => {
    const r = run({
      sessions: [
        session({ sessionId: 'a', preCompacts: 2 }),
        session({ sessionId: 'b', preCompacts: 1 }),
        session({ sessionId: 'c' }),
      ],
    })
    const f = byId(r.findings, 'compaction')
    assert.equal(f.title, '2 sessions ran out of context and compacted 3 times')
    assert.deepEqual(f.sessions.map((s) => s.sessionId).toSorted(), ['a', 'b'])
  })

  test('prices a low cache hit rate as input billed instead of cache reads', () => {
    const r = run({
      sessions: [
        // 25% hit over 400K input-side tokens.
        session({ sessionId: 'a', inputTokens: 300_000, cacheReadTokens: 100_000 }),
        // 95% hit.
        session({ sessionId: 'b', inputTokens: 20_000, cacheReadTokens: 380_000 }),
        // Too little input to judge.
        session({ sessionId: 'c', inputTokens: 100_000 }),
      ],
    })
    const f = byId(r.findings, 'low-cache-hit')
    assert.deepEqual(
      f.sessions.map((s) => s.sessionId),
      ['a'],
    )
    // (90% - 25%) of 400K, at claude-opus-5-5's $4 input less its $0.20 cache read.
    assert.equal(f.cost.tokens, 260_000)
    assert.equal(f.cost.usd, 0.988)
    assert.equal(f.cost.basis, 'estimated')
  })
})

describe('ranking', () => {
  test('orders by severity, then group, then cost', () => {
    const r = run({
      sessions: [session({ sessionId: 'a', turns: 2_000 })],
      files: [
        file({ path: 'CLAUDE.md', eagerTokensClaude: 20_000 }),
        file({ path: 'AGENTS.md', eagerTokensClaude: 4_000 }),
      ],
      events: {
        a: [shell('pnpm test', { durationMs: 60_000 }), shell('pnpm test', { durationMs: 60_000 })],
      },
    })
    const ids = r.findings.map((f) => f.id)
    const rank = { high: 0, medium: 1, low: 2 } as const
    const severities = r.findings.map((f) => rank[f.severity])
    assert.deepEqual(
      severities,
      [...severities].sort((a, b) => a - b),
      ids.join(', '),
    )
    assert.equal(ids[0], 'oversized-rules:CLAUDE.md')
    assert.equal(byId(r.findings, 'oversized-rules:CLAUDE.md').severity, 'high')
    // A cheap fix-now finding no longer ranks above a costlier FYI one.
    assert.equal(byId(r.findings, 'eager-context').severity, 'high')
    assert.ok(ids.indexOf('eager-context') < ids.indexOf('oversized-rules:AGENTS.md'))
    assert.ok(r.summary.usd !== null && r.summary.usd > 0)
    assert.equal(r.summary.byGroup['fix-now'], 2)
  })

  test('no sessions, no findings and no grade', () => {
    const r = run({ sessions: [] })
    assert.deepEqual(r.findings, [])
    assert.equal(r.summary.grade, null)
    assert.equal(r.summary.score, null)
  })
})

describe('helpers', () => {
  test('scriptOf reads the script a package manager runs', () => {
    assert.deepEqual(scriptOf('pnpm lint'), { pm: 'pnpm', script: 'lint' })
    assert.deepEqual(scriptOf('cd x && npm run build:all'), { pm: 'npm', script: 'build:all' })
    assert.deepEqual(scriptOf('pnpm --filter reeval schema:check'), {
      pm: 'pnpm',
      script: 'schema:check',
    })
    assert.deepEqual(scriptOf('npm test'), { pm: 'npm', script: 'test' })
    assert.deepEqual(scriptOf('yarn workspace app run build'), { pm: 'yarn', script: 'build' })
    assert.deepEqual(scriptOf('yarn workspace app build'), { pm: 'yarn', script: 'build' })
    assert.equal(scriptOf('pnpm install'), null)
    assert.equal(scriptOf('npm ci'), null)
    assert.equal(scriptOf('git status'), null)
  })

  test('closestScript only answers when a script is close', () => {
    assert.equal(closestScript('typecheck', ['type-check', 'lint']), 'type-check')
    assert.equal(closestScript('tset', ['test', 'lint']), 'test')
    assert.equal(closestScript('deploy', ['test', 'lint']), null)
  })

  test('permissionRuleFor keeps the command words before the first argument', () => {
    assert.equal(permissionRuleFor('gh pr merge <arg> --squash'), 'Bash(gh pr merge *)')
    assert.equal(permissionRuleFor('pnpm lint'), 'Bash(pnpm lint *)')
    assert.equal(permissionRuleFor('cat <arg>'), 'Bash(cat *)')
  })

  test('permissionRuleFor skips setup segments and never allows a whole program by accident', () => {
    // A flag before the subcommand leaves only the program, which would allow all of git.
    assert.equal(permissionRuleFor('git -C <arg> push <arg>'), null)
    assert.equal(permissionRuleFor('pnpm --filter <arg> build'), null)
    assert.equal(permissionRuleFor('sleep <arg> ; cat <arg>'), 'Bash(cat *)')
    assert.equal(permissionRuleFor('export <arg> ; pnpm test'), 'Bash(pnpm test *)')
    // The segment the error names wins over the first one.
    assert.equal(
      permissionRuleFor('gh pr view <arg> ; pnpm lint', 'pnpm lint: permission denied'),
      'Bash(pnpm lint *)',
    )
  })

  test('isFullTestSuite spots whole-suite runs only', () => {
    assert.ok(isFullTestSuite('pnpm test'))
    assert.ok(isFullTestSuite('npm run test:unit'))
    assert.ok(isFullTestSuite('npx vitest run'))
    assert.ok(!isFullTestSuite('pnpm test <arg>'))
    assert.ok(!isFullTestSuite('pnpm lint'))
  })

  test('reads workspace package scripts and MCP servers from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-optimize-pkg-'))
    dirs.push(dir)
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ scripts: { lint: 'x' }, workspaces: ['packages/*'] }),
    )
    mkdirSync(join(dir, 'packages', 'app'), { recursive: true })
    writeFileSync(
      join(dir, 'packages', 'app', 'package.json'),
      JSON.stringify({ scripts: { lint: 'y', 'type-check': 'z' } }),
    )
    const scripts = readPackageScripts(dir)
    assert.deepEqual(scripts.get('lint'), ['.', 'packages/app'])
    assert.deepEqual(scripts.get('type-check'), ['packages/app'])

    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', '.bin', 'tsc'), '')
    mkdirSync(join(dir, 'packages', 'app', 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(dir, 'packages', 'app', 'node_modules', '.bin', 'vitest'), '')
    assert.deepEqual([...readBinNames(dir)].toSorted(), ['tsc', 'vitest'])

    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { github: {} } }))
    assert.deepEqual(readMcpServers(dir), [
      { name: 'github', configPath: '.mcp.json', harness: 'claude-code' },
    ])
  })
})

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-optimize-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  writeFileSync(
    join(dir, 'CLAUDE.md'),
    `# Rules\n${'Always do the thing carefully. '.repeat(600)}\n`,
  )
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
}

/** A Claude Code session whose one turn runs a failing `gh` call. */
function recordSession(repo: string, id: string, day: string): void {
  const rows = [
    { type: 'user', timestamp: `${day}T10:00:00Z`, message: { role: 'user', content: 'task' } },
    {
      type: 'assistant',
      requestId: `${id}-r1`,
      timestamp: `${day}T10:00:05Z`,
      message: {
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000 },
        content: [
          { type: 'tool_use', id: `${id}-a`, name: 'Bash', input: { command: 'gh pr view 3' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: `${day}T10:00:20Z`,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: `${id}-a`,
            is_error: true,
            content: 'Exit code 1\nGraphQL: Could not resolve to a PullRequest',
          },
        ],
      },
    },
    {
      type: 'assistant',
      requestId: `${id}-r2`,
      timestamp: `${day}T10:00:30Z`,
      message: { role: 'assistant', usage: { input_tokens: 10, output_tokens: 20 }, content: [] },
    },
  ]
  writeClaudeSession(
    h,
    repo,
    id,
    rows.map((r) => ({ ...r, sessionId: id, cwd: repo })),
  )
  scan(repo, h)
}

function recordedRepo(): string {
  const repo = makeRepo()
  recordSession(repo, 'sess-aaaa', '2026-12-01')
  recordSession(repo, 'sess-bbbb', '2026-12-02')
  return repo
}

describe('reeval sessions optimize', () => {
  test('--json lists ranked findings with evidence pointers', async () => {
    const repo = recordedRepo()
    const out: string[] = []
    await sessionsCommand({ json: true }, ['optimize'], { out: (s) => out.push(s), cwd: repo })
    const json = JSON.parse(out.join('\n'))
    assert.equal(json.totalSessions, 2)
    const ids: string[] = json.findings.map((f: Finding) => f.id)
    assert.ok(ids.includes('eager-context'))
    assert.ok(ids.includes('oversized-rules:CLAUDE.md'))
    const failure = json.findings.find((f: Finding) => f.rule === 'recurring-failure')
    assert.equal(failure.sessionCount, 2)
    assert.match(failure.sessions[0].transcriptPath, /sess-bbbb\.jsonl$/)
    assert.match(failure.agentPrompt, /sess-bbbb\.jsonl/)
    assert.equal(failure.evidence.length, failure.sessions.length)
    assert.match(failure.evidence[0].command, /^reeval sessions evidence sess-bbbb/)
    assert.equal(typeof failure.evidence[0].stored, 'boolean')
    assert.ok(['A', 'B', 'C', 'D', 'F'].includes(json.summary.grade))
  })

  test('--plain prints findings by group with fixes', async () => {
    const repo = recordedRepo()
    const out: string[] = []
    await sessionsCommand({ plain: true }, ['optimize'], { out: (s) => out.push(s), cwd: repo })
    const text = out.join('\n')
    assert.match(text, /Setup grade [A-F]/)
    assert.match(text, /^Fix now \(\d+\)$/m)
    assert.match(text, /Fix: Split CLAUDE\.md/)
  })

  test('--prompt prints one finding’s agent prompt, and an unknown id is an error', async () => {
    const repo = recordedRepo()
    const json: string[] = []
    await sessionsCommand({ json: true }, ['optimize'], { out: (s) => json.push(s), cwd: repo })
    const failure = JSON.parse(json.join('\n')).findings.find(
      (f: Finding) => f.rule === 'recurring-failure',
    )
    const out: string[] = []
    await sessionsCommand({ prompt: failure.id, harness: 'claude-code' }, ['optimize'], {
      out: (s) => out.push(s),
      cwd: repo,
    })
    assert.equal(out.join('\n'), failure.agentPrompt)
    await assert.rejects(
      sessionsCommand({ prompt: 'nope' }, ['optimize'], { out: () => {}, cwd: repo }),
      /No finding "nope" in this window/,
    )
  })

  test('reeval sessions dismiss hides a finding by id, as the agent prompts say', async () => {
    const repo = recordedRepo()
    const optimize = async () => {
      const out: string[] = []
      await sessionsCommand({ json: true }, ['optimize'], { out: (s) => out.push(s), cwd: repo })
      return JSON.parse(out.join('\n'))
    }
    const before = await optimize()
    const failure = before.findings.find((f: Finding) => f.rule === 'recurring-failure')
    assert.match(failure.agentPrompt, /reeval sessions dismiss '.*' --reason not-a-problem/)
    await assert.rejects(
      sessionsCommand({ reason: 'meh' }, ['dismiss', failure.id], { out: () => {}, cwd: repo }),
      /--reason must be one of fixed, not-a-problem/,
    )
    const out: string[] = []
    await sessionsCommand({ reason: 'not-a-problem' }, ['dismiss', failure.id], {
      out: (s) => out.push(s),
      cwd: repo,
    })
    assert.match(out.join('\n'), /hides it until it happens again/)
    const after = await optimize()
    assert.ok(!after.findings.some((f: Finding) => f.id === failure.id))
    assert.deepEqual(
      after.dismissed.map((d: { id: string }) => d.id),
      [failure.id],
    )
    assert.equal(after.summary.findings, before.summary.findings - 1)
  })

  test('--json in a repo with no sessions has no grade', async () => {
    const out: string[] = []
    await sessionsCommand({ json: true }, ['optimize'], {
      out: (s) => out.push(s),
      cwd: makeRepo(),
    })
    const json = JSON.parse(out.join('\n'))
    assert.equal(json.totalSessions, 0)
    assert.equal(json.summary.grade, null)
    assert.equal(json.summary.score, null)
  })

  test('rejects --compare', async () => {
    await assert.rejects(
      sessionsCommand({ compare: true }, ['optimize'], { out: () => {}, cwd: makeRepo() }),
      /takes no --compare/,
    )
  })

  test('rejects --versions', async () => {
    await assert.rejects(
      sessionsCommand({ versions: true }, ['optimize'], { out: () => {}, cwd: makeRepo() }),
      /takes no --versions/,
    )
  })

  test('the TTY launches the TUI opened on the Optimize list', async () => {
    const repo = makeRepo()
    let optimize: boolean | undefined
    const tty = { isTTY: true } as NodeJS.WriteStream & NodeJS.ReadStream
    await sessionsCommand({}, ['optimize'], {
      out: () => {},
      cwd: repo,
      stdout: tty,
      stdin: tty,
      launchTui: async (o) => {
        optimize = o.optimize
        return 0
      },
    })
    assert.equal(optimize, true)
  })
})

describe('dashboard', () => {
  test('the Context box lists context findings, and opening one shows its files', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo() })
    const boxes = buildDashboardBoxes(snap.report)
    const context = boxes.find((b) => b.id === 'context')
    assert.ok(context)
    const keys = context.rows.map((r) => r.key)
    assert.ok(keys.includes('oversized-rules:CLAUDE.md'))
    assert.ok(keys.includes('eager-context'))
    const eager = context.rows.find((r) => r.key === 'eager-context')
    assert.ok(eager?.detail.some((l) => l.trim().startsWith('CLAUDE.md')))
    assert.ok(eager?.detail.some((l) => l.startsWith('Fix: ')))

    const optimize = boxes.find((b) => b.id === 'optimize')
    assert.ok(optimize)
    assert.equal(optimize.rows.length, snap.report.optimize.findings.length)
    assert.match(optimize.summary, /grade [A-F]/)
  })
})
