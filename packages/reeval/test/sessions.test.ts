// Unit and CLI integration tests for `reeval sessions` (Claude Code & Cursor), with sessions read
// from the transcripts and the Cursor store written under a temporary home.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { ran } from '../src/grade/match.ts'
import { configDir } from '../src/login/credentials.ts'
import { sessionsCommand, shouldUseSessionsTui } from '../src/sessions/command.ts'
import {
  deleteSessions,
  getSession,
  listAgentsForSessions,
  listSessionEvents,
  openSessionsDb,
  upsertSessionWithEvents,
} from '../src/sessions/db.ts'
import { defineSessionSpec, script } from '../src/sessions/define.ts'
import {
  normalizeSessionPath,
  readCheckoutFromGit,
  readGitHead,
  resolveCheckout,
  resolveRepoRoot,
  resolveWorktreeRoot,
  sanitizeSessionTitle,
  sessionsDbPath,
  summarizeShellProgram,
  summarizeToolDetail,
  synthesizeFallbackTitle,
} from '../src/sessions/paths.ts'
import { buildSessionsReport, formatSessionsReport } from '../src/sessions/report.ts'
import { scanSessions } from '../src/sessions/scan.ts'
import { harnessLazyTokens, snapshotContext } from '../src/sessions/snapshot.ts'
import { classifySessionSlice, evaluateSpec } from '../src/sessions/spec.ts'
import { type LoadedSessionSpec, loadSessionSpecs } from '../src/sessions/spec-load.ts'
import { generateSessionEval } from '../src/sessions/to-eval.ts'
import { parseTranscriptJsonl } from '../src/sessions/transcript.ts'
import {
  buildOverviewTables,
  buildTimelineEntries,
  createInitialTuiState,
  filterTuiThreads,
  loadTuiSnapshot,
  normalizeToolDisplayName,
  reduceTuiKey,
  renderTuiFrame,
} from '../src/sessions/tui-model.ts'
import type { SessionRecord } from '../src/sessions/types.ts'
import { uninstallSessionHooks } from '../src/sessions/uninstall.ts'
import { colors } from '../src/ui/colors.ts'
import { pkgRoot, runCli } from './helpers.ts'
import {
  type CursorBubble,
  type CursorComposer,
  type SessionsHome,
  sessionsHome,
  touch,
  writeClaudeSession,
  writeCursorStore,
} from './support/sessions.ts'

const dirs: string[] = []
// Sessions price from the bundled table only: no fetch, and no models.dev copy from this machine.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
const savedEnv: Record<string, string | undefined> = {}
/** The temporary home every test's sessions are written under and read from. */
let h: SessionsHome
const HOME_ENV = ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIRS', 'XDG_CONFIG_HOME', 'APPDATA']

beforeEach(() => {
  for (const key of ['REEVAL_SESSIONS_DB', ...HOME_ENV]) savedEnv[key] = process.env[key]
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-sessions-db-'))
  dirs.push(dbDir)
  process.env.REEVAL_SESSIONS_DB = join(dbDir, 'sessions.db')
  h = sessionsHome()
  dirs.push(h.home)
  // Code under test that reads `process.env` finds this home, never the machine's own sessions.
  for (const key of HOME_ENV) {
    const value = h.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  while (dirs.length > 0) {
    const d = dirs.pop() as string
    rmSync(d, { recursive: true, force: true })
  }
})

const gitEnv = (date?: string): NodeJS.ProcessEnv => ({
  ...process.env,
  ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}),
})

/**
 * A temporary repository with `files` committed before any session in these tests, so a session
 * reads its context from that commit. Returns its real path, as the harnesses record it.
 */
function makeTempRepo(files: Record<string, string> = {}, initGit = true): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-sessions-test-')))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  if (initGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' })
    if (Object.keys(files).length > 0) {
      execFileSync('git', ['commit', '-m', 'init'], {
        cwd: dir,
        stdio: 'ignore',
        env: gitEnv('2026-11-30T00:00:00Z'),
      })
    }
  }
  return dir
}

/** Commits `files` in `repo` at `date`. */
function commitAt(repo: string, date: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files))
    writeFileSync(join(repo, rel), content, 'utf8')
  execFileSync('git', ['commit', '-qam', 'edit'], { cwd: repo, stdio: 'ignore', env: gitEnv(date) })
}

function runSessionsCli(cwd: string, args: string[]) {
  return runCli(cwd, args, {
    env: {
      REEVAL_SESSIONS_DB: process.env.REEVAL_SESSIONS_DB,
      ...Object.fromEntries(HOME_ENV.map((key) => [key, h.env[key]])),
    },
  })
}

/** Reads the test home's sessions for `repo` into the sessions database. */
const scan = (repo: string, bundle?: string[]) =>
  scanSessions(repo, { env: h.env, home: h.home, ...(bundle ? { bundle } : {}) })

/** Resolves `reeval` in `repo` to this package, so its session specs import `reeval/sessions`. */
function linkReeval(repo: string): void {
  mkdirSync(join(repo, 'node_modules'), { recursive: true })
  symlinkSync(pkgRoot, join(repo, 'node_modules/reeval'), 'dir')
}

/** The lazy doc bundle of the subagent tests' repositories. */
const OKF_BUNDLE = ['okf-bundle/**/*.md']

const iso = (ms: number) => new Date(ms).toISOString()

type ClaudeTool = { id: string; name: string; input: Record<string, unknown> }

/** Claude Code transcript rows, timed from `start` (ms) in seconds. */
function claudeRows(start: number, cwd: string) {
  const at = (s: number) => iso(start + s * 1000)
  return {
    at,
    prompt: (s: number, content: string) => ({
      type: 'user',
      timestamp: at(s),
      cwd,
      message: { role: 'user', content },
    }),
    assistant: (
      s: number,
      id: string,
      tools: ClaudeTool[],
      extra: { model?: string; usage?: Record<string, number>; requestId?: string } = {},
    ) => ({
      type: 'assistant',
      timestamp: at(s),
      cwd,
      ...(extra.requestId ? { requestId: extra.requestId } : {}),
      message: {
        id,
        role: 'assistant',
        model: extra.model ?? 'claude-sonnet-5',
        ...(extra.usage ? { usage: extra.usage } : {}),
        content: tools.map((t) => ({ type: 'tool_use', ...t })),
      },
    }),
    results: (s: number, ids: string[], errors: string[] = []) => ({
      type: 'user',
      timestamp: at(s),
      cwd,
      message: {
        role: 'user',
        content: ids.map((id) => ({
          type: 'tool_result',
          tool_use_id: id,
          ...(errors.includes(id) ? { is_error: true, content: 'exit code 1' } : { content: 'ok' }),
        })),
      },
    }),
  }
}

/** Cursor bubbles timed from `start` (ms) in seconds. */
function cursorBubbles(start: number) {
  let n = 0
  const at = (s: number) => iso(start + s * 1000)
  return {
    ms: (s: number) => start + s * 1000,
    user: (s: number): CursorBubble => ({
      id: `b${String(++n).padStart(3, '0')}`,
      type: 1,
      createdAt: at(s),
    }),
    agent: (s: number): CursorBubble => ({
      id: `b${String(++n).padStart(3, '0')}`,
      type: 2,
      createdAt: at(s),
    }),
    /** A tool call that started at `s` and took `durationMs`. */
    tool: (
      s: number,
      name: string,
      params: Record<string, unknown>,
      opts: { durationMs?: number; exitCode?: number; callId?: string; subagent?: string } = {},
    ): CursorBubble => ({
      id: `b${String(++n).padStart(3, '0')}`,
      type: 2,
      createdAt: at(s),
      completedAtMs: start + s * 1000 + (opts.durationMs ?? 0),
      tool: {
        name,
        params,
        ...(opts.callId ? { callId: opts.callId } : {}),
        status: opts.exitCode ? 'error' : 'completed',
        ...(opts.exitCode !== undefined ? { result: { exitCode: opts.exitCode } } : {}),
        ...(opts.subagent ? { additionalData: { subagentComposerId: opts.subagent } } : {}),
      },
    }),
  }
}

/** A Cursor conversation in `folder` from its bubbles. */
function composer(
  id: string,
  folder: string,
  bubbles: CursorBubble[],
  extra: Partial<CursorComposer> = {},
): CursorComposer {
  const times = bubbles.map((b) => Math.max(Date.parse(b.createdAt), b.completedAtMs ?? 0))
  return {
    id,
    folder,
    createdAt: Math.min(...times),
    lastUpdatedAt: Math.max(...times),
    branch: 'main',
    bubbles,
    ...extra,
  }
}

function storedSession(id: string): SessionRecord {
  const db = openSessionsDb()
  try {
    const s = getSession(db, id)
    assert.ok(s, `session ${id} stored`)
    return s
  } finally {
    db.close()
  }
}

function storedEvents(id: string) {
  const db = openSessionsDb()
  try {
    return listSessionEvents(db, id)
  } finally {
    db.close()
  }
}

describe('reeval sessions uninstall and _hook', () => {
  const oldClaudeHook = (event: string) =>
    `[ -x ./node_modules/.bin/reeval ] && ./node_modules/.bin/reeval sessions _hook claude-code ${event} || true`
  const oldCursorHook = (event: string) =>
    `[ -x ./node_modules/.bin/reeval ] && ./node_modules/.bin/reeval sessions _hook cursor ${event} || true`

  function repoWithOldHooks(): string {
    return makeTempRepo({
      'package.json': '{"name":"demo"}\n',
      '.claude/settings.local.json': JSON.stringify(
        {
          permissions: { allow: ['Bash(pnpm test)'] },
          hooks: {
            SessionStart: [
              { hooks: [{ type: 'command', command: 'echo user-hook' }] },
              { hooks: [{ type: 'command', command: oldClaudeHook('SessionStart') }] },
            ],
            Stop: [{ hooks: [{ type: 'command', command: oldClaudeHook('Stop') }] }],
          },
        },
        null,
        2,
      ),
      '.cursor/hooks.json': JSON.stringify(
        {
          version: 1,
          hooks: {
            stop: [{ command: 'echo cursor-user-hook' }, { command: oldCursorHook('stop') }],
            sessionStart: [{ command: oldCursorHook('sessionStart') }],
          },
        },
        null,
        2,
      ),
    })
  }

  test('removes only the hooks an older reeval installed, keeping the user hooks, and is idempotent', async () => {
    const repo = repoWithOldHooks()
    const claudePath = join(repo, '.claude/settings.local.json')
    const cursorPath = join(repo, '.cursor/hooks.json')
    const before = [readFileSync(claudePath, 'utf8'), readFileSync(cursorPath, 'utf8')]

    const dry = uninstallSessionHooks({ cwd: repo, dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.deepEqual(
      dry.files.map((f) => [f.harness, f.status, f.eventsRemoved]),
      [
        ['claude-code', 'removed', 2],
        ['cursor', 'removed', 2],
      ],
    )
    assert.deepEqual([readFileSync(claudePath, 'utf8'), readFileSync(cursorPath, 'utf8')], before)

    const out: string[] = []
    assert.equal(
      await sessionsCommand({}, ['uninstall'], { out: (s) => out.push(s), cwd: repo }),
      0,
    )
    assert.match(out.join('\n'), /Removed reeval sessions hooks/)

    const claude = JSON.parse(readFileSync(claudePath, 'utf8'))
    assert.deepEqual(claude.permissions, { allow: ['Bash(pnpm test)'] })
    assert.deepEqual(claude.hooks, {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
    })
    const cursor = JSON.parse(readFileSync(cursorPath, 'utf8'))
    assert.equal(cursor.version, 1)
    assert.deepEqual(cursor.hooks, { stop: [{ command: 'echo cursor-user-hook' }] })

    const again = uninstallSessionHooks({ cwd: repo })
    assert.deepEqual(
      again.files.map((f) => f.status),
      ['unchanged', 'unchanged'],
    )

    const bare = makeTempRepo({ 'AGENTS.md': '# Agents\n' })
    assert.deepEqual(
      uninstallSessionHooks({ cwd: bare }).files.map((f) => f.status),
      ['missing', 'missing'],
    )
  })

  test('uninstall --dry-run --json via the CLI, and `sessions _hook` from an old hook is a silent no-op', async () => {
    const repo = repoWithOldHooks()
    const dry = await runSessionsCli(repo, ['sessions', 'uninstall', '--dry-run', '--json'])
    assert.equal(dry.code, 0, dry.stderr)
    const json = JSON.parse(dry.stdout)
    assert.equal(json.dryRun, true)
    assert.equal(json.files.length, 2)
    assert.match(readFileSync(join(repo, '.cursor/hooks.json'), 'utf8'), /sessions _hook cursor/)

    const cli = join(import.meta.dirname, '..', 'dist', 'cli.js')
    for (const [harness, event] of [
      ['claude-code', 'Stop'],
      ['cursor', 'stop'],
    ]) {
      const res = spawnSync(process.execPath, [cli, 'sessions', '_hook', harness, event], {
        cwd: repo,
        input: JSON.stringify({ session_id: 's1', cwd: repo }),
        encoding: 'utf8',
        env: { ...process.env, REEVAL_SESSIONS_DB: process.env.REEVAL_SESSIONS_DB },
      })
      assert.equal(res.status, 0)
      assert.equal(res.stdout, '')
      assert.equal(res.stderr, '')
    }
    assert.equal(existsSync(process.env.REEVAL_SESSIONS_DB as string), false, 'records nothing')
    assert.equal(existsSync(join(repo, '.reeval')), false)
  })
})

describe('context snapshotter', () => {
  test('scans AGENTS.md, CLAUDE.md, .cursor/rules, .agents/skills, .mcp.json, and spec lazy doc bundles without storing content', () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Repo instructions\nFollow standard style.\n',
      'CLAUDE.md': '# Claude rules\nUse pnpm.\n',
      '.cursor/rules/always.mdc': '---\nalwaysApply: true\n---\nAlways apply this rule.\n',
      '.cursor/rules/ts-only.mdc':
        '---\nalwaysApply: false\nglobs: ["src/**/*.ts"]\n---\nTypeScript rule.\n',
      '.agents/skills/validation/SKILL.md':
        '---\nname: validation\ndescription: Run repo validation.\n---\n# Body\nDetailed validation steps.\n',
      '.mcp.json': '{"mcpServers":{"docs":{"command":"npx","args":["docs-mcp"]}}}\n',
      'okf-bundle/testing/guide.md': '# Testing guide\n'.repeat(200),
    })

    const bundle = ['okf-bundle/**/*.md']
    const snap = snapshotContext(repo, bundle)

    assert.equal(snap.fileCount, 7)
    assert.ok(snap.hash.length === 64)
    assert.ok(snap.gitSha && snap.gitSha.length >= 7)
    assert.equal(snap.gitBranch, 'main')
    assert.ok(snap.eagerTokensClaude > 0)
    assert.ok(snap.eagerTokensCursor > 0)
    assert.ok(snap.lazyTokens > 500)

    const skill = snap.files.find((f) => f.path === '.agents/skills/validation/SKILL.md')
    assert.ok(skill)
    assert.equal(skill.kind, 'skill')
    assert.equal(skill.skillName, 'validation')
    // Cursor reads .agents/skills; Claude Code reads only .claude/skills.
    assert.ok(skill.eagerTokensCursor > 0, 'skill frontmatter is eager for Cursor')
    assert.equal(skill.eagerTokensClaude, 0, 'Claude Code never loads .agents/skills')
    assert.ok(skill.lazyTokens > 0, 'skill body is lazy')

    const alwaysRule = snap.files.find((f) => f.path === '.cursor/rules/always.mdc')
    assert.equal(alwaysRule?.alwaysApply, true)
    assert.ok((alwaysRule?.eagerTokensCursor ?? 0) > 0)
    assert.equal(alwaysRule?.eagerTokensClaude, 0)

    const globRule = snap.files.find((f) => f.path === '.cursor/rules/ts-only.mdc')
    assert.equal(globRule?.alwaysApply, false)
    assert.deepEqual(globRule?.globs, ['src/**/*.ts'])
    assert.equal(globRule?.eagerTokensCursor, 0)
    assert.ok((globRule?.lazyTokens ?? 0) > 0)

    const agentsMd = snap.files.find((f) => f.path === 'AGENTS.md')
    assert.equal(
      agentsMd?.eagerTokensClaude,
      0,
      'bare AGENTS.md is not auto-loaded by Claude Code when CLAUDE.md exists',
    )
    assert.ok((agentsMd?.eagerTokensCursor ?? 0) > 0)

    // Editing a spec doc changes the deterministic snapshot hash.
    writeFileSync(join(repo, 'okf-bundle/testing/guide.md'), '# Updated guide\n', 'utf8')
    const snap2 = snapshotContext(repo, bundle)
    assert.notEqual(snap2.hash, snap.hash)
  })

  test('classifies AGENTS.md and .claude/AGENTS.md (plus @-imports) as eager for Claude Code only when no CLAUDE*.md exists', () => {
    // 1. No CLAUDE.md / .claude/CLAUDE.md / CLAUDE.local.md: AGENTS.md and its @-imports are eager.
    const repoAgentsOnly = makeTempRepo({
      'AGENTS.md': '# Repo guide\n@docs/eager-shared.md\nSee [lazy](docs/lazy-link.md).\n',
      'docs/eager-shared.md': '# Shared eager standards\n'.repeat(15),
      'docs/lazy-link.md': '# Lazy reference doc\n'.repeat(15),
    })
    const snapAgentsOnly = snapshotContext(repoAgentsOnly)
    const byPath1 = new Map(snapAgentsOnly.files.map((f) => [f.path, f]))

    const agents1 = byPath1.get('AGENTS.md')!
    assert.ok(agents1.eagerTokensClaude > 0, 'AGENTS.md is eager for Claude Code without CLAUDE.md')
    assert.ok(agents1.eagerTokensCursor > 0, 'AGENTS.md is eager for Cursor')
    assert.equal(agents1.lazyTokens, 0)
    assert.equal(harnessLazyTokens(agents1, 'claude-code'), 0)

    const shared1 = byPath1.get('docs/eager-shared.md')!
    assert.ok(shared1.eagerTokensClaude > 0, '@-import in AGENTS.md is eager for Claude Code')
    assert.equal(shared1.eagerTokensCursor, 0)
    assert.equal(harnessLazyTokens(shared1, 'claude-code'), 0)
    assert.ok(harnessLazyTokens(shared1, 'cursor') > 0)

    const lazy1 = byPath1.get('docs/lazy-link.md')!
    assert.equal(lazy1.eagerTokensClaude, 0, 'regular markdown link stays lazy')
    assert.equal(lazy1.eagerTokensCursor, 0)
    assert.ok(harnessLazyTokens(lazy1, 'claude-code') > 0)

    // 2. .claude/AGENTS.md without any CLAUDE*.md: eager for Claude Code (and its @-imports), not Cursor.
    const repoDotClaudeAgents = makeTempRepo({
      '.claude/AGENTS.md': '# Claude agents guide\n@../docs/claude-imported.md\n',
      'docs/claude-imported.md': '# Imported from .claude/AGENTS.md\n'.repeat(10),
    })
    const snapDotClaudeAgents = snapshotContext(repoDotClaudeAgents)
    const byPath2 = new Map(snapDotClaudeAgents.files.map((f) => [f.path, f]))

    const dotAgents = byPath2.get('.claude/AGENTS.md')!
    assert.ok(dotAgents.eagerTokensClaude > 0)
    assert.equal(dotAgents.eagerTokensCursor, 0)
    assert.equal(dotAgents.lazyTokens, 0)
    assert.equal(harnessLazyTokens(dotAgents, 'claude-code'), 0)

    const dotImported = byPath2.get('docs/claude-imported.md')!
    assert.ok(dotImported.eagerTokensClaude > 0)
    assert.equal(harnessLazyTokens(dotImported, 'claude-code'), 0)

    // 3. Each CLAUDE*.md variant (CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md) suppresses bare
    //    AGENTS.md and .claude/AGENTS.md auto-loading unless explicitly @-imported.
    for (const claudeMdPath of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']) {
      const repoWithClaude = makeTempRepo({
        [claudeMdPath]: '# Claude rules\n@docs/from-claude.md\n',
        'AGENTS.md': '# Agents\n@docs/from-agents.md\n',
        '.claude/AGENTS.md': '# Dot Claude Agents\n@docs/from-dot-agents.md\n',
        'docs/from-claude.md': '# From Claude\n'.repeat(10),
        'docs/from-agents.md': '# From Agents\n'.repeat(10),
        'docs/from-dot-agents.md': '# From Dot Agents\n'.repeat(10),
      })
      const snapWithClaude = snapshotContext(repoWithClaude)
      const byPath3 = new Map(snapWithClaude.files.map((f) => [f.path, f]))

      const claudeFile = byPath3.get(claudeMdPath)!
      assert.ok(claudeFile.eagerTokensClaude > 0, `${claudeMdPath} is eager for Claude Code`)
      assert.equal(claudeFile.eagerTokensCursor, 0)
      assert.equal(claudeFile.lazyTokens, 0)

      assert.ok(
        (byPath3.get('docs/from-claude.md')?.eagerTokensClaude ?? 0) > 0,
        `@-import from ${claudeMdPath} is eager for Claude Code`,
      )

      const bareAgents = byPath3.get('AGENTS.md')!
      assert.equal(
        bareAgents.eagerTokensClaude,
        0,
        `AGENTS.md is not eager for Claude Code when ${claudeMdPath} exists`,
      )
      assert.ok(bareAgents.eagerTokensCursor > 0)
      assert.ok(bareAgents.lazyTokens > 0)
      assert.ok(harnessLazyTokens(bareAgents, 'claude-code') > 0)
      assert.equal(
        byPath3.get('docs/from-agents.md')?.eagerTokensClaude,
        0,
        `@-import inside bare AGENTS.md is not eager when ${claudeMdPath} exists`,
      )

      const bareDotAgents = byPath3.get('.claude/AGENTS.md')!
      assert.equal(
        bareDotAgents.eagerTokensClaude,
        0,
        `.claude/AGENTS.md is not eager when ${claudeMdPath} exists`,
      )
      assert.ok(bareDotAgents.lazyTokens > 0)
      assert.equal(byPath3.get('docs/from-dot-agents.md')?.eagerTokensClaude, 0)
    }

    // 4. When CLAUDE.md explicitly @-imports AGENTS.md, AGENTS.md and its transitive @-imports are eager.
    const repoImportedAgents = makeTempRepo({
      'CLAUDE.md': '# Claude\n@AGENTS.md\n',
      'AGENTS.md': '# Agents\n@docs/transitive.md\n',
      'docs/transitive.md': '# Transitive\n'.repeat(10),
    })
    const snapImported = snapshotContext(repoImportedAgents)
    const byPath4 = new Map(snapImported.files.map((f) => [f.path, f]))
    assert.ok((byPath4.get('AGENTS.md')?.eagerTokensClaude ?? 0) > 0)
    assert.equal(byPath4.get('AGENTS.md')?.lazyTokens, 0)
    assert.ok((byPath4.get('docs/transitive.md')?.eagerTokensClaude ?? 0) > 0)
  })
})

describe('Claude Code and Cursor session ingestion & privacy invariant', () => {
  test('reads a Claude Code transcript (dedup requestId, ignore drift rows, scale bounded reads, detect bundle edit, zero leaks)', () => {
    const PROMPT_SENTINEL = 'TOP_SECRET_USER_PROMPT_SENTINEL_9911'
    const ASSISTANT_SENTINEL = 'ASSISTANT_PRIVATE_RESPONSE_SENTINEL_8822'
    const FILE_CONTENT_SENTINEL = 'SOURCE_FILE_BODY_SENTINEL_7733'
    const STDOUT_SENTINEL = 'TOOL_STDOUT_SECRET_SENTINEL_6644'
    const SECRET_KEY = 'sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef'

    const bigDocLines = Array.from(
      { length: 1000 },
      (_, i) => `Line ${i + 1}: documentation content.`,
    ).join('\n')
    const repo = makeTempRepo({
      'CLAUDE.md': '# Claude instructions\nAlways run pnpm lint.\n',
      '.agents/skills/check-skill/SKILL.md': '---\nname: check-skill\n---\nSkill body text.\n',
      'docs-bundle/huge.md': bigDocLines,
      'src/app.ts': `export const x = '${FILE_CONTENT_SENTINEL}'\n`,
    })
    const bundle = ['docs-bundle/**/*.md']

    const base = { sessionId: 'cc-sess-001', cwd: repo, gitBranch: 'main' }
    const rows = [
      // Drift rows that must be ignored cleanly.
      { type: 'api-request-blob', body: PROMPT_SENTINEL },
      { type: 'file-history-snapshot', files: [] },
      {
        ...base,
        type: 'attachment',
        timestamp: '2026-12-03T10:00:00.500Z',
        attachment: {
          type: 'instructions',
          files: [{ path: join(repo, 'CLAUDE.md'), type: 'Project' }],
        },
      },
      // User prompt: only a short, secret-scrubbed 1-line title (<= 80 chars) is kept;
      // prompt tails past 80 chars and secrets must NEVER be stored.
      {
        ...base,
        type: 'user',
        timestamp: '2026-12-03T10:00:01.000Z',
        message: {
          role: 'user',
          content: `Investigate auth token ${SECRET_KEY} handling across packages and make sure the long body ${PROMPT_SENTINEL} is clipped`,
        },
      },
      // Streamed assistant chunk 1 for req_1 (partial output).
      {
        ...base,
        type: 'assistant',
        requestId: 'req_1',
        timestamp: '2026-12-03T10:00:05.000Z',
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'claude-sonnet-5',
          usage: {
            input_tokens: 500,
            output_tokens: 40,
            cache_read_input_tokens: 12000,
            cache_creation_input_tokens: 3000,
          },
          content: [
            { type: 'text', text: ASSISTANT_SENTINEL },
            {
              type: 'tool_use',
              id: 'tu_read_1',
              name: 'Read',
              input: { file_path: join(repo, 'docs-bundle/huge.md'), offset: 1, limit: 100 },
            },
            { type: 'tool_use', id: 'tu_skill_1', name: 'Skill', input: { skill: 'check-skill' } },
          ],
        },
      },
      // Duplicate chunk for req_1 with final output tokens (must dedup, NOT double-count).
      {
        ...base,
        type: 'assistant',
        requestId: 'req_1',
        timestamp: '2026-12-03T10:00:06.000Z',
        costUSD: 0.042,
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'claude-sonnet-5',
          usage: {
            input_tokens: 500,
            output_tokens: 120,
            cache_read_input_tokens: 12000,
            cache_creation_input_tokens: 3000,
          },
          content: [],
        },
      },
      // Tool results (not counted as a new user turn; stdout must NOT be stored).
      {
        ...base,
        type: 'user',
        timestamp: '2026-12-03T10:00:07.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_read_1', content: STDOUT_SENTINEL },
            { type: 'tool_result', tool_use_id: 'tu_skill_1', content: 'loaded' },
          ],
        },
      },
      // Second API call with Edit and Bash (with secret in command that must be redacted).
      {
        ...base,
        type: 'assistant',
        requestId: 'req_2',
        timestamp: '2026-12-03T10:00:12.000Z',
        costUSD: 0.018,
        message: {
          id: 'msg_2',
          role: 'assistant',
          model: 'claude-sonnet-5',
          usage: {
            input_tokens: 200,
            output_tokens: 80,
            cache_read_input_tokens: 15000,
            cache_creation_input_tokens: 0,
          },
          content: [
            {
              type: 'tool_use',
              id: 'tu_edit_1',
              name: 'Edit',
              input: {
                file_path: join(repo, 'src/app.ts'),
                old_string: FILE_CONTENT_SENTINEL,
                new_string: 'export const x = 2',
              },
            },
            {
              type: 'tool_use',
              id: 'tu_bash_1',
              name: 'Bash',
              input: { command: `API_KEY=${SECRET_KEY} pnpm test` },
            },
          ],
        },
      },
      {
        ...base,
        type: 'user',
        timestamp: '2026-12-03T10:00:15.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_edit_1', content: 'ok' },
            {
              type: 'tool_result',
              tool_use_id: 'tu_bash_1',
              is_error: true,
              content: 'exit code 1',
            },
          ],
        },
      },
    ]
    const transcript = writeClaudeSession(h, repo, 'cc-sess-001', rows)
    writeFileSync(transcript, `not valid json {\n${readFileSync(transcript, 'utf8')}`, 'utf8')
    // The bundle changed mid-session, in a commit made between the session's start and end.
    commitAt(repo, '2026-12-03T10:00:10Z', {
      'docs-bundle/huge.md': `${bigDocLines}\nAppended line.\n`,
    })

    // Reading twice stores the session once: no doubled tokens or events.
    assert.equal(scan(repo, bundle).read, 1)
    assert.equal(scan(repo, bundle).unchanged, 1)

    const dbPath = sessionsDbPath()
    const db = openSessionsDb(dbPath)
    try {
      const sess = getSession(db, 'cc-sess-001')
      assert.ok(sess)
      assert.equal(sess.harness, 'claude-code')
      assert.equal(sess.source, 'transcript')
      assert.equal(sess.model, 'claude-sonnet-5')
      assert.equal(sess.turns, 1)
      assert.equal(sess.inputTokens, 700) // 500 + 200 (req_1 deduped!)
      assert.equal(sess.outputTokens, 200) // 120 + 80
      assert.equal(sess.cacheReadTokens, 27000)
      assert.equal(sess.cacheWriteTokens, 3000)
      assert.equal(sess.turn1InputTokens, 15500)
      assert.equal(sess.costUsd, 0.06)
      assert.equal(sess.durationMs, 14_000) // active turn span 10:00:01 -> 10:00:15
      assert.equal(sess.toolCalls, 4)
      assert.equal(sess.toolErrors, 1)
      assert.equal(sess.bundleModified, true)
      assert.notEqual(sess.bundleHashStart, sess.bundleHashEnd)
      assert.ok(sess.eagerTokens > 0, 'CLAUDE.md is eager')
      // Bounded Read (100 / 1000 lines) scaled to ~10% of the huge doc's lazy tokens!
      assert.ok(sess.lazyTokensRead > 0 && sess.lazyTokensRead < sess.lazyTokensAvailable * 0.25)
      assert.ok(sess.title?.startsWith('Investigate auth token'))
      assert.ok((sess.title?.length ?? 0) <= 80)

      const events = listSessionEvents(db, 'cc-sess-001')
      assert.ok(events.some((e) => e.type === 'session_start'))
      assert.ok(
        events.some(
          (e) =>
            e.type === 'file_read' && e.path === 'CLAUDE.md' && e.loadReason === 'session_start',
        ),
      )
      assert.ok(
        events.some(
          (e) => e.type === 'file_read' && e.path === 'docs-bundle/huge.md' && e.lineLimit === 100,
        ),
      )
      assert.ok(events.some((e) => e.type === 'skill_load' && e.skillName === 'check-skill'))
      assert.ok(events.some((e) => e.type === 'file_edit' && e.path === 'src/app.ts'))
      const shell = events.find((e) => e.type === 'shell_exec')
      assert.ok(shell)
      assert.equal(shell.program, 'pnpm test')
      assert.equal(shell.ok, false)
      assert.equal(shell.exitCode, 1)
      assert.ok(shell.command && !shell.command.includes(SECRET_KEY))

      // Checkpoint WAL so raw file bytes contain everything persisted in SQLite.
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      db.close()
    }

    // Strict metadata-only privacy invariant: zero prompt/prose/code/stdout/secret bytes in DB.
    const rawDb = readFileSync(dbPath).toString('latin1')
    for (const forbidden of [
      PROMPT_SENTINEL,
      ASSISTANT_SENTINEL,
      FILE_CONTENT_SENTINEL,
      STDOUT_SENTINEL,
      SECRET_KEY,
    ]) {
      assert.equal(rawDb.includes(forbidden), false, `SQLite DB leaked ${forbidden}`)
    }
  })

  test('reads a Cursor conversation, simulates .mdc rules, counts tool errors, and stores no secrets', () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Agents\nUse strict mode.\n',
      '.cursor/rules/core.mdc': '---\nalwaysApply: true\n---\nCore rule.\n',
      '.cursor/rules/react.mdc':
        '---\nalwaysApply: false\nglobs: ["src/**/*.tsx"]\n---\nReact rule.\n',
      '.cursor/rules/unused.mdc':
        '---\nalwaysApply: false\nglobs: ["native/**"]\n---\nUnused rule.\n',
      'src/Button.tsx': 'export const Button = () => null\n',
    })
    const b = cursorBubbles(Date.parse('2026-12-03T11:00:00Z'))
    writeCursorStore(h, [
      composer(
        'cur-sess-001',
        repo,
        [
          b.user(1),
          b.tool(5, 'edit_file_v2', {
            relativeWorkspacePath: 'src/Button.tsx',
            streamingContent: 'SECRET_CODE_BODY',
          }),
          {
            id: 'b900',
            type: 2,
            createdAt: iso(b.ms(10)),
            completedAtMs: b.ms(12),
            tool: {
              name: 'run_terminal_command_v2',
              params: { command: 'pnpm typecheck' },
              status: 'error',
              result: { exitCode: 2, output: 'SECRET_TERMINAL_OUTPUT' },
            },
          },
          b.agent(20),
        ],
        {
          model: 'composer-2.5',
          name: 'Fix Button layout using key sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef',
        },
      ),
    ])
    scan(repo)

    const sess = storedSession('cur-sess-001')
    assert.equal(sess.harness, 'cursor')
    assert.equal(sess.model, 'composer-2.5')
    assert.equal(sess.turns, 1)
    assert.equal(sess.preCompacts, 0)
    assert.equal(sess.toolCalls, 2)
    assert.equal(sess.toolErrors, 1)
    assert.equal(sess.usageSource, 'none', 'Cursor keeps no tokens without a usage export')
    assert.equal(sess.inputTokens, 0)
    assert.equal(sess.costUsd, null)
    assert.ok(sess.title?.startsWith('Fix Button layout'))
    assert.equal(sess.title?.includes('sk-ant-api03'), false)

    const events = storedEvents('cur-sess-001')
    const edits = events.filter((e) => e.type === 'file_edit' && e.path === 'src/Button.tsx')
    assert.equal(edits.length, 1)
    const shell = events.find((e) => e.type === 'shell_exec')
    assert.equal(shell?.exitCode, 2)
    assert.equal(shell?.ok, false)
    assert.ok(
      events.some(
        (e) =>
          e.type === 'file_read' &&
          e.path === '.cursor/rules/core.mdc' &&
          e.loadReason === 'frontmatter_always_apply',
      ),
    )
    assert.ok(
      events.some(
        (e) =>
          e.type === 'file_read' &&
          e.path === '.cursor/rules/react.mdc' &&
          e.loadReason === 'frontmatter_glob_match',
      ),
    )
    assert.equal(
      events.some((e) => e.path === '.cursor/rules/unused.mdc'),
      false,
    )

    const db = openSessionsDb()
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    db.close()
    const rawDb = readFileSync(sessionsDbPath()).toString('latin1')
    assert.equal(rawDb.includes('sk-ant-api03-1234567890'), false)
    assert.equal(rawDb.includes('SECRET_CODE_BODY'), false)
    assert.equal(rawDb.includes('SECRET_TERMINAL_OUTPUT'), false)
  })

  test('parseTranscriptJsonl returns empty summary cleanly for missing file', () => {
    const parsed = parseTranscriptJsonl('/nonexistent/transcript.jsonl', '/tmp')
    assert.equal(parsed.turns, 0)
    assert.equal(parsed.events.length, 0)
  })
})

describe('reeval sessions, spec evaluation, and to-eval', () => {
  test('produces zero-config insights, evaluates optional spec with commission/omission split, and generates deterministic to-eval skeleton', async () => {
    const slices = [
      { name: 'okf-only', globs: ['okf-bundle/**', 'AGENTS.md'] },
      { name: 'native', globs: ['packages/*/specs/*.ts', 'packages/*/ios/**'] },
      { name: 'docs-only', globs: ['docs/**/*.mdx'] },
      { name: 'js-lib', globs: ['packages/*/lib/**/*.ts'] },
    ]
    const specSource = `import { ran } from 'reeval/graders/match'
import { defineSessionSpec, script } from 'reeval/sessions'

export default defineSessionSpec({
  name: 'okf-bundle',
  bundle: ['okf-bundle/**/*.md'],
  slices: ${JSON.stringify(slices)},
  checks: {
    'no-e2e': {
      kind: 'unnecessary',
      slice: ['okf-only', 'docs-only'],
      pass: (c) => ran(c, script('tests:e2e')) === 0,
    },
    'lint-ios': { kind: 'required', slice: 'native', pass: (c) => ran(c, script('lint:ios')) > 0 },
    'lint-markdown': {
      kind: 'required',
      slice: 'docs-only',
      pass: (c) => ran(c, script('lint:markdown')) > 0,
    },
    'lint-js': { kind: 'required', slice: 'js-lib', pass: (c) => ran(c, script('lint:js')) > 0 },
    jest: { kind: 'required', slice: 'js-lib', pass: (c) => ran(c, script('test:jest')) > 0 },
    'no-prepare': {
      kind: 'forbidden',
      pass: (c) => ran(c, { program: 'yarn', args: /^workspace \\S+ prepare$/ }) === 0,
    },
  },
  thresholds: { commissionPct: 20, oversizedReadTokens: 1000 },
})
`

    const repo = makeTempRepo({
      'AGENTS.md': '# Agents\n',
      'CLAUDE.md': '# Claude\n',
      '.agents/skills/used-skill/SKILL.md': '---\nname: used-skill\n---\nUsed skill body.\n',
      '.agents/skills/dead-skill/SKILL.md': '---\nname: dead-skill\n---\nNever read skill.\n',
      '.cursor/rules/dead-rule.mdc':
        '---\nalwaysApply: false\nglobs: ["never/**"]\n---\nDead rule.\n',
      'okf-bundle/testing/running-e2e.md': '# E2E guide\n'.repeat(600),
      'okf-bundle/testing/unused-doc.md': '# Unused doc\n'.repeat(50),
      'evals/okf.session.ts': specSource,
    })
    linkReeval(repo)

    // Verify ordered slice precedence directly.
    assert.equal(classifySessionSlice(['okf-bundle/testing/running-e2e.md'], slices), 'okf-only')
    assert.equal(classifySessionSlice(['packages/app/specs/NativeApp.ts'], slices), 'native')
    assert.equal(classifySessionSlice(['docs/guide.mdx'], slices), 'docs-only')
    assert.equal(classifySessionSlice(['packages/app/lib/index.ts'], slices), 'js-lib')
    assert.equal(classifySessionSlice(['README.md'], slices), 'unclassified')
    assert.equal(classifySessionSlice([], slices), 'read-only')

    // Session 1 (Claude Code): docs-only session that ran unnecessary e2e + forbidden cmd + thrashed a file + read huge doc.
    const cc = claudeRows(Date.parse('2026-12-03T09:00:00Z'), repo)
    writeClaudeSession(h, repo, 'sess-docs-bad', [
      cc.prompt(1, 'fix docs'),
      {
        ...cc.assistant(
          5,
          'm1',
          [
            {
              id: 'a1',
              name: 'Read',
              input: { file_path: join(repo, 'okf-bundle/testing/running-e2e.md') },
            },
            { id: 'a2', name: 'Skill', input: { skill: 'used-skill' } },
            { id: 'a3', name: 'Edit', input: { file_path: join(repo, 'docs/guide.mdx') } },
            { id: 'a4', name: 'Edit', input: { file_path: join(repo, 'docs/guide.mdx') } },
            { id: 'a5', name: 'Edit', input: { file_path: join(repo, 'docs/guide.mdx') } },
            { id: 'a6', name: 'Bash', input: { command: 'yarn tests:e2e' } },
            { id: 'a7', name: 'Bash', input: { command: 'yarn workspace app prepare' } },
          ],
          {
            requestId: 'r1',
            usage: {
              input_tokens: 1000,
              output_tokens: 200,
              cache_read_input_tokens: 8000,
              cache_creation_input_tokens: 2000,
            },
          },
        ),
        costUSD: 0.25,
      },
      cc.results(10, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'], ['a6', 'a7']),
    ])

    // Session 2 (Cursor): clean js-lib session running required lint + tests.
    const clean = cursorBubbles(Date.parse('2026-12-03T10:00:00Z'))
    // Session 3 (Cursor): paused WIP js-lib session (edited file, ran NO validation or git commit -> omission NOT scored!).
    const wip = cursorBubbles(Date.parse('2026-12-03T11:00:00Z'))
    writeCursorStore(h, [
      composer(
        'sess-js-clean',
        repo,
        [
          clean.user(5),
          clean.tool(10, 'edit_file_v2', { relativeWorkspacePath: 'packages/app/lib/index.ts' }),
          clean.tool(20, 'run_terminal_command_v2', { command: 'yarn lint:js && yarn test:jest' }),
          clean.agent(60),
        ],
        { model: 'composer-2.5' },
      ),
      composer(
        'sess-js-wip',
        repo,
        [
          wip.user(5),
          wip.tool(10, 'edit_file_v2', { relativeWorkspacePath: 'packages/app/lib/wip.ts' }),
        ],
        { model: 'composer-2.5' },
      ),
    ])

    const repoSpecs = await loadSessionSpecs(repo)
    assert.deepEqual(repoSpecs.errors, [])
    const report = buildSessionsReport({
      cwd: repo,
      specs: repoSpecs.specs,
      bundle: repoSpecs.bundle,
    })
    assert.equal(report.totalSessions, 3)
    assert.equal(report.harnessSplit['claude-code'].count, 1)
    assert.equal(report.harnessSplit.cursor.count, 2)
    assert.ok(report.models.some((m) => m.model === 'claude-sonnet-5'))
    assert.ok(report.models.some((m) => m.model === 'composer-2.5'))
    assert.ok(report.topReadDocs.some((d) => d.path === 'okf-bundle/testing/running-e2e.md'))
    // Dead rules & skills with 0 reads.
    assert.ok(report.deadAssets.some((a) => a.path === '.agents/skills/dead-skill/SKILL.md'))
    assert.ok(report.deadAssets.some((a) => a.path === '.cursor/rules/dead-rule.mdc'))
    assert.ok(report.deadAssets.some((a) => a.path === 'okf-bundle/testing/unused-doc.md'))
    assert.equal(
      report.deadAssets.some((a) => a.path === '.agents/skills/used-skill/SKILL.md'),
      false,
    )
    // Failing shell commands.
    assert.ok(
      report.topFailingCommands.some((c) => c.program === 'yarn tests:e2e' && c.failures === 1),
    )
    // Thrash file (edited 3 times in session 1).
    assert.ok(
      report.thrashFiles.some((f) => f.path === 'docs/guide.mdx' && f.maxEditsInSession === 3),
    )
    // Outlier session detected.
    assert.ok(report.outliers.some((o) => o.sessionId === 'sess-docs-bad'))

    // Spec evaluation: WIP session was NOT flagged as an omission error.
    const [sp] = report.specs
    assert.ok(sp)
    assert.equal(sp.specName, 'okf-bundle')
    assert.equal(sp.file, 'evals/okf.session.ts')
    assert.equal(sp.sessionsEvaluated, 3)
    assert.deepEqual(sp.commission, { failing: 1, of: 3, pct: 33.3 })
    assert.deepEqual(sp.omission, { failing: 1, of: 2, pct: 50 })
    const verdict = (id: string) => sp.verdicts.find((v) => v.sessionId === id)
    assert.deepEqual(verdict('sess-docs-bad')?.commission, ['no-e2e', 'no-prepare'])
    assert.deepEqual(verdict('sess-docs-bad')?.omission, ['lint-markdown'])
    assert.equal(verdict('sess-js-clean')?.slice, 'js-lib')
    assert.deepEqual(
      verdict('sess-js-clean')?.checks.map((r) => [r.check, r.status]),
      [
        ['lint-js', 'pass'],
        ['jest', 'pass'],
        ['no-prepare', 'pass'],
      ],
    )
    const wipVerdict = verdict('sess-js-wip')
    assert.equal(wipVerdict?.omissionEligible, false)
    assert.deepEqual(wipVerdict?.omission, [])
    assert.equal(sp.byCheck['lint-js']?.notEligible, 1)
    assert.deepEqual(sp.byCheck['no-prepare']?.failingSessions, ['sess-docs-bad'])
    assert.equal(sp.byCheck['lint-ios']?.sessions, 0)
    assert.ok(sp.remarks.some((r) => r.includes('commission failures in 33.3% of sessions')))
    assert.ok(sp.remarks.some((r) => r.includes('oversized lazy doc read')))
    assert.ok(
      sp.remarks.some((r) => r.includes('forbidden checks failed in 1 session: no-prepare')),
    )

    // Formatted CLI report contains all major sections.
    const formatted = formatSessionsReport(report)
    assert.ok(formatted.startsWith('reeval sessions'))
    assert.equal(formatted.includes('reeval sessions report'), false)
    for (const heading of [
      'Overview',
      'Tool breakdown',
      'Shell commands',
      'Context tokens (eager vs lazy)',
      'Files & docs read',
      'Unread context files (0 reads across 3 sessions)',
      'Most re-edited files',
      'Outlier sessions',
      'Spec okf-bundle  (evals/okf.session.ts)',
      'commission 1/3 (33.3%)',
    ]) {
      assert.ok(formatted.includes(heading), `report missing heading: ${heading}`)
    }

    // CLI `reeval sessions --harness claude-code --json` filters cleanly.
    const cliRep = await runSessionsCli(repo, ['sessions', '--harness', 'claude-code', '--json'])
    assert.equal(cliRep.code, 0, cliRep.stderr)
    const cliRepJson = JSON.parse(cliRep.stdout)
    assert.equal(cliRepJson.totalSessions, 1)
    assert.equal(cliRepJson.harnessFilter, 'claude-code')
    assert.deepEqual(
      cliRepJson.specs.map((s: { specName: string }) => s.specName),
      ['okf-bundle'],
    )

    // `--spec` selects by name or by path, and names the specs it has when none matches.
    const byName = await runSessionsCli(repo, ['sessions', '--spec', 'okf-bundle', '--json'])
    assert.equal(byName.code, 0, byName.stderr)
    assert.equal(JSON.parse(byName.stdout).specs[0].commission.failing, 1)
    const byPath = await runSessionsCli(repo, [
      'sessions',
      '--spec',
      'evals/okf.session.ts',
      '--json',
    ])
    assert.equal(byPath.code, 0, byPath.stderr)
    assert.equal(JSON.parse(byPath.stdout).specs[0].specName, 'okf-bundle')
    const unknownSpec = await runSessionsCli(repo, ['sessions', '--spec', 'okf', '--json'])
    assert.equal(unknownSpec.code, 2)
    assert.match(
      unknownSpec.stderr,
      /No session spec named "okf" \(the repository has okf-bundle\)/,
    )

    // Removed `reeval sessions report` subcommand fails with exit 2 (no backwards-compat alias).
    const removedSub = await runSessionsCli(repo, ['sessions', 'report'])
    assert.equal(removedSub.code, 2)

    // `reeval sessions to-eval <session-id>` via prefix and CLI.
    const dryEval = await runSessionsCli(repo, ['sessions', 'to-eval', 'sess-js-cl', '--dry-run'])
    assert.equal(dryEval.code, 0, dryEval.stderr)
    assert.match(dryEval.stdout, /import \{ defineEval \} from 'reeval'/)
    assert.match(dryEval.stdout, /hasFile\('packages\/app\/lib\/index\.ts'\)/)
    assert.match(dryEval.stdout, /succeeded\('yarn lint:js && yarn test:jest'\)/)
    assert.match(dryEval.stdout, /await c\.exec\('yarn lint:js && yarn test:jest'/)
    assert.match(dryEval.stdout, /Task slice: js-lib/)
    assert.doesNotMatch(dryEval.stdout, /\bname:/)

    const written = generateSessionEval({ cwd: repo, sessionRef: 'sess-js-clean' })
    assert.equal(existsSync(written.outPath), true)
    assert.throws(
      () => generateSessionEval({ cwd: repo, sessionRef: 'sess-js-clean' }),
      /already exists/,
    )
    const overwritten = generateSessionEval({ cwd: repo, sessionRef: 'sess-js-clean', force: true })
    assert.equal(overwritten.outPath, written.outPath)

    const emptySpec = evaluateSpec([], new Map(), (repoSpecs.specs[0] as LoadedSessionSpec).spec)
    assert.equal(emptySpec.sessionsEvaluated, 0)
    assert.deepEqual(emptySpec.commission, { failing: 0, of: 0, pct: 0 })
  })
})
describe('real-world regressions (shell signals, token math, active duration, doc discovery)', () => {
  test('unwraps cd/env shell commands and surfaces tool breakdown & slow calls from a Cursor conversation', () => {
    // Verify `summarizeShellProgram` unwraps `cd ... &&` and env prefixes directly.
    assert.equal(summarizeShellProgram('cd /Users/dev/repo && rg firebase packages/'), 'rg')
    assert.equal(summarizeShellProgram('cd /Users/dev/repo && FOO=bar gh pr view 123'), 'gh')
    assert.equal(summarizeShellProgram('cd /repo && git log -n 5'), 'git log')
    assert.equal(summarizeShellProgram('cd /repo && yarn test:unit'), 'yarn test:unit')
    assert.equal(summarizeShellProgram('cd /repo && npx tsc --noEmit'), 'tsc')
    assert.equal(summarizeShellProgram('mv "$f" "${f%'), 'mv', 'a clipped expansion')
    assert.equal(summarizeShellProgram('cd /repo && find / -name foo'), 'find')

    const repo = makeTempRepo({
      'AGENTS.md': '# RNFB\nUse yarn.\n'.repeat(120),
      '.agents/skills/ts-js-validation/SKILL.md':
        '---\nname: ts-js-validation\ndescription: Validate TS/JS\n---\n# TS/JS\n'.repeat(180),
      'okf-bundle/ios-spm-native-imports.md': '# iOS SPM\nNotes.\n'.repeat(60),
      'packages/app/firebase_spm.rb': 'Pod::Spec.new {}\n',
    })

    // Modeled on a real `react-native-firebase` conversation: 1 turn, 18 tool calls: 15 Shell
    // [2 failed gh, 1 slow 30s find], 3 Read.
    const shellCalls: Array<{ cmd: string; ok: boolean; durationMs: number }> = [
      { cmd: `cd ${repo} && gh pr list`, ok: true, durationMs: 800 },
      { cmd: `cd ${repo} && gh pr view 123`, ok: true, durationMs: 750 },
      { cmd: `cd ${repo} && gh pr diff 123`, ok: true, durationMs: 900 },
      { cmd: `cd ${repo} && gh api repos/o/r/pulls/123`, ok: false, durationMs: 400 },
      { cmd: `cd ${repo} && gh run view 999`, ok: false, durationMs: 350 },
      { cmd: `cd ${repo} && rg firebase_spm packages/`, ok: true, durationMs: 120 },
      { cmd: `cd ${repo} && rg import packages/app`, ok: true, durationMs: 110 },
      { cmd: `cd ${repo} && rg SPM okf-bundle/`, ok: true, durationMs: 90 },
      { cmd: `rg Podspec packages/`, ok: true, durationMs: 100 },
      { cmd: `git log -n 5`, ok: true, durationMs: 85 },
      { cmd: `git status`, ok: true, durationMs: 60 },
      { cmd: `find / -name "secret_token=SUPER_SECRET_123"`, ok: true, durationMs: 30_000 },
      { cmd: `cat packages/app/firebase_spm.rb`, ok: true, durationMs: 40 },
      { cmd: `npx tsc --noEmit`, ok: true, durationMs: 2500 },
      { cmd: `yarn test:unit`, ok: true, durationMs: 4200 },
    ]
    const b = cursorBubbles(Date.parse('2026-12-03T14:00:00Z'))
    const bubbles = [b.user(1)]
    for (const [i, c] of shellCalls.entries()) {
      bubbles.push(
        b.tool(
          10 + i * 40,
          'run_terminal_command_v2',
          { command: c.cmd },
          { durationMs: c.durationMs, exitCode: c.ok ? 0 : 1 },
        ),
      )
    }
    for (const [i, path] of [
      join(repo, 'packages/app/firebase_spm.rb'),
      join(repo, 'okf-bundle/ios-spm-native-imports.md'),
      '~/.cursor/projects/rnfb/terminals/729909.txt',
    ].entries()) {
      bubbles.push(b.tool(700 + i * 5, 'read_file_v2', { targetFile: path }, { durationMs: 35 }))
    }
    writeCursorStore(h, [
      composer('rnfb-cursor-1', repo, bubbles, { model: 'claude-sonnet-5-5-high' }),
    ])

    const report = buildSessionsReport({ cwd: repo, bundle: ['okf-bundle/**/*.md'] })
    assert.equal(report.totalSessions, 1)
    assert.equal(report.harnessSplit.cursor.count, 1)
    assert.equal(report.harnessSplit['claude-code'].count, 0)
    assert.equal(report.totalToolCalls, 18)
    assert.equal(report.totalToolErrors, 2)
    assert.equal(report.models[0]?.model, 'claude-sonnet-5-5-high')

    // AGENTS.md is eager for Cursor -> never listed as unread/dead, nor as a top-read doc.
    assert.equal(
      report.deadAssets.some((a) => a.path === 'AGENTS.md'),
      false,
    )
    assert.equal(
      report.topReadDocs.some((d) => d.path === 'AGENTS.md'),
      false,
    )
    assert.ok(report.topReadDocs.some((d) => d.path === 'okf-bundle/ios-spm-native-imports.md'))

    // Tool breakdown & unwrapped shell programs (never `cd`!) use normalized lowercase names.
    assert.equal(report.toolBreakdown.length, 2)
    assert.equal(report.toolBreakdown[0]?.tool, 'shell')
    assert.equal(report.toolBreakdown[0]?.calls, 15)
    assert.equal(report.toolBreakdown[0]?.errors, 2)
    assert.equal(report.toolBreakdown[0]?.maxDurationMs, 30_000)
    assert.equal(report.toolBreakdown[1]?.tool, 'read')
    assert.equal(report.toolBreakdown[1]?.calls, 3)
    assert.equal(report.toolBreakdown[1]?.errors, 0)
    assert.equal(
      report.topShellPrograms.some((p) => p.program === 'cd'),
      false,
    )
    assert.ok(
      report.topShellPrograms.some((p) => p.program === 'gh' && p.calls === 5 && p.errors === 2),
    )
    assert.ok(report.topShellPrograms.some((p) => p.program === 'rg' && p.calls === 4))

    // Slow tool calls (>= 10s): surfaces `find` (30.0s) with NO raw command/secret!
    assert.equal(report.slowToolCalls.length, 1)
    assert.equal(report.slowToolCalls[0]?.tool, 'shell')
    assert.equal(report.slowToolCalls[0]?.label, 'find')
    assert.equal(report.slowToolCalls[0]?.durationMs, 30_000)

    const formatted = formatSessionsReport(report)
    assert.match(formatted, /Tool\s+Calls\s+Errors\s+Avg dur\s+Max dur/)
    assert.match(formatted, /shell\s+15\s+2\s+[\d.]+s\s+30\.0s/)
    assert.match(formatted, /read\s+3\s+0/)
    assert.match(formatted, /Program\s+Calls\s+Errors\s+Fail %\s+Max dur/)
    assert.match(formatted, /gh\s+5\s+2\s+40%/)
    assert.match(formatted, /rg\s+4\s+0\s+0%/)
    assert.match(formatted, /Slow tool calls \(>= 10s\)/)
    assert.match(formatted, /30\.0s\s+shell\s+find/)
    assert.equal(formatted.includes('SUPER_SECRET_123'), false)
  })

  test('excludes human idle gaps from active duration', () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Guide\n'.repeat(150),
      'CLAUDE.md': '# Claude only\n'.repeat(40),
      '.agents/skills/ts-js-validation/SKILL.md':
        '---\nname: ts-js-validation\ndescription: Validate\n---\n# Body\n'.repeat(100),
      'okf-bundle/ios.md': '# iOS\n'.repeat(60),
    })
    const snap = snapshotContext(repo)

    // Turn 1: 15:39:34 -> 15:41:37 (123s = 2m 03s); an 8-minute human idle gap; Turn 2:
    // 15:49:24 -> 15:49:56 (32s).
    const b = cursorBubbles(Date.parse('2026-12-03T15:39:30Z'))
    writeCursorStore(h, [
      composer(
        'cur-idle-gap-1',
        repo,
        [
          b.user(4),
          b.tool(50, 'run_terminal_command_v2', { command: 'gh pr view 1' }, { durationMs: 500 }),
          b.agent(127),
          b.user(594),
          b.tool(610, 'run_terminal_command_v2', { command: 'rg foo' }, { durationMs: 200 }),
          b.agent(626),
        ],
        { model: 'claude-sonnet-5-5-high' },
      ),
    ])

    const report = buildSessionsReport({ cwd: repo })
    assert.equal(report.totalSessions, 1)
    // Cursor eager tokens include AGENTS.md + skill frontmatter, NOT CLAUDE.md.
    assert.equal(report.contextTokens.medianEagerCursor, snap.eagerTokensCursor)
    assert.equal(report.contextTokens.medianLazyRead, 0)
    assert.equal(report.topReadDocs.length, 0)
    // Active duration is 123s + 32s = 155s (2m 35s), NOT the 10m 22s wall-clock span!
    assert.equal(report.medianDurationMs, 155_000)
    const formatted = formatSessionsReport(report)
    assert.ok(formatted.includes('Median active duration: 2m 35s'))

    // Also verify multi-turn Claude Code transcript active duration excludes an 8-minute idle gap.
    const transcript = join(repo, 'cc-idle.jsonl')
    writeFileSync(
      transcript,
      `${[
        {
          type: 'user',
          timestamp: '2026-12-03T10:00:00Z',
          message: { role: 'user', content: 'turn 1' },
        },
        {
          type: 'assistant',
          requestId: 'r1',
          timestamp: '2026-12-03T10:01:05Z',
          message: { role: 'assistant', model: 'claude-sonnet-5', content: [] },
        },
        // 8-minute idle gap before turn 2
        {
          type: 'user',
          timestamp: '2026-12-03T10:09:05Z',
          message: { role: 'user', content: 'turn 2' },
        },
        {
          type: 'assistant',
          requestId: 'r2',
          timestamp: '2026-12-03T10:09:35Z',
          message: { role: 'assistant', model: 'claude-sonnet-5', content: [] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    )
    const parsed = parseTranscriptJsonl(transcript, repo)
    assert.equal(parsed.turns, 2)
    assert.equal(parsed.activeDurationMs, 95_000)
  })

  test('enforces Lazy available vs unread/dead token math invariant and small-sample pluralization', () => {
    const repo = makeTempRepo({
      // ~668 tok AGENTS.md, ~133 tok skill frontmatter + ~1,654 tok skill body, ~200 tok glob rule.
      // With CLAUDE.md present (not importing AGENTS.md), AGENTS.md is lazy for Claude Code and eager for Cursor.
      'CLAUDE.md': '# Claude instructions\nUse pnpm.\n',
      'AGENTS.md': 'A'.repeat(Math.round(668 * 3.8)),
      '.agents/skills/ts-js-validation/SKILL.md': `---\nname: ts-js-validation\ndescription: ${'D'.repeat(420)}\n---\n${'B'.repeat(Math.round(1654 * 3.8))}`,
      '.cursor/rules/legacy.mdc': `---\nalwaysApply: false\nglobs: "legacy/**"\n---\n${'R'.repeat(700)}`,
    })
    const snap = snapshotContext(repo)
    const agentsFile = snap.files.find((f) => f.path === 'AGENTS.md')!
    const skillFile = snap.files.find((f) => f.path === '.agents/skills/ts-js-validation/SKILL.md')!

    // 1. Single Claude Code session (0 reads): sum(deadAssets.lazyTokens) === latestLazyAvailable,
    //    AGENTS.md is NOT double-counted, and wording uses singular + small-sample label.
    const cc = claudeRows(Date.parse('2026-12-03T10:00:00Z'), repo)
    writeClaudeSession(h, repo, 'math-cc-1', [
      cc.prompt(0, 'Look around'),
      cc.assistant(60, 'm1', [], { model: 'claude-sonnet-5' }),
    ])
    const ccReport = buildSessionsReport({ cwd: repo, harness: 'claude-code' })
    assert.equal(ccReport.totalSessions, 1)
    const ccDeadSum = ccReport.deadAssets.reduce((acc, a) => acc + a.lazyTokens, 0)
    assert.equal(ccDeadSum, ccReport.contextTokens.latestLazyAvailable)
    const ccAgents = ccReport.deadAssets.find((a) => a.path === 'AGENTS.md')
    assert.equal(ccAgents?.lazyTokens, agentsFile.lazyTokens)
    const ccSkill = ccReport.deadAssets.find(
      (a) => a.path === '.agents/skills/ts-js-validation/SKILL.md',
    )
    assert.equal(ccSkill?.lazyTokens, skillFile.lazyTokens)

    const ccFormatted = formatSessionsReport(ccReport)
    assert.ok(ccFormatted.includes('Unread context files (0 reads across 1 session)'))
    assert.equal(ccFormatted.includes('1 sessions'), false)
    assert.equal(ccFormatted.includes('Dead rules & skills'), false)

    // 2. Cursor-only sessions (0 reads): AGENTS.md is eager for Cursor, NOT in deadAssets,
    //    and sum(deadAssets.lazyTokens) === latestLazyAvailable.
    const cursorSession = (i: number) => {
      const b = cursorBubbles(Date.parse(`2026-12-03T1${i}:00:00Z`))
      return composer(`math-cur-${i}`, repo, [b.user(0), b.agent(60)], { model: 'composer-2.5' })
    }
    writeCursorStore(h, [cursorSession(1)])
    const curReport = buildSessionsReport({ cwd: repo, harness: 'cursor' })
    assert.equal(curReport.totalSessions, 1)
    assert.equal(
      curReport.deadAssets.some((a) => a.path === 'AGENTS.md'),
      false,
    )
    const curDeadSum = curReport.deadAssets.reduce((acc, a) => acc + a.lazyTokens, 0)
    assert.equal(curDeadSum, curReport.contextTokens.latestLazyAvailable)

    // 3. At >= 5 sessions, heading stays neutral (`Unread context files (0 reads across 5 sessions)`).
    writeCursorStore(h, [2, 3, 4, 5].map(cursorSession))
    const bigReport = buildSessionsReport({ cwd: repo, harness: 'cursor' })
    assert.equal(bigReport.totalSessions, 5)
    const bigFormatted = formatSessionsReport(bigReport)
    assert.ok(bigFormatted.includes('Unread context files (0 reads across 5 sessions)'))
    assert.equal(bigFormatted.includes('Dead rules & skills'), false)
  })

  test('zero-config link/import discovery from AGENTS.md/CLAUDE.md/.cursor/rules and unlinked repo .md tracking', () => {
    const repo = makeTempRepo({
      'AGENTS.md': [
        '# Repo Guide',
        'Read [iOS SPM](okf-bundle/ios-spm-native-imports.md#section) when touching iOS.',
        'Ignore [external](https://example.com/guide.md), [anchor](#top), [missing](okf-bundle/nope.md),',
        'and [deps](node_modules/pkg/README.md) or [escape](../outside.md).',
        '```md',
        '[code-example](okf-bundle/in-code-block.md)',
        '```',
      ].join('\n'),
      'CLAUDE.md': '# Claude\n@AGENTS.md\n@docs/standards.md\n',
      '.cursor/rules/testing.mdc':
        '---\nalwaysApply: false\nglobs: "test/**"\n---\nSee [testing](okf-bundle/testing.md).\n',
      'okf-bundle/ios-spm-native-imports.md':
        '# iOS SPM\nAlso see [nested](./sub/hop2.md).\n'.repeat(20),
      'okf-bundle/sub/hop2.md': '# Hop 2\nSee [hop3](./hop3.md).\n'.repeat(15),
      'okf-bundle/sub/hop3.md': '# Hop 3 (beyond 2-hop cap)\n'.repeat(10),
      'okf-bundle/in-code-block.md': '# Should not be followed\n',
      'okf-bundle/testing.md': '# Testing bundle\n'.repeat(25),
      'docs/standards.md': '# Standards\n'.repeat(30),
      'docs/unlinked-notes.md': '# Architecture notes\n'.repeat(20),
      'node_modules/pkg/README.md': '# Dependency readme\n',
    })

    // Zero specs configured: links and @-imports are discovered automatically.
    const snap = snapshotContext(repo)
    const byPath = new Map(snap.files.map((f) => [f.path, f]))

    // Linked docs up to 2 hops discovered as `doc`.
    assert.equal(byPath.get('okf-bundle/ios-spm-native-imports.md')?.kind, 'doc')
    assert.equal(byPath.get('okf-bundle/sub/hop2.md')?.kind, 'doc')
    assert.equal(byPath.get('okf-bundle/testing.md')?.kind, 'doc')
    assert.equal(byPath.get('docs/standards.md')?.kind, 'doc')

    // Beyond 2 hops, inside fenced code blocks, node_modules, and unlinked docs are NOT in snapshot.
    assert.equal(byPath.has('okf-bundle/sub/hop3.md'), false)
    assert.equal(byPath.has('okf-bundle/in-code-block.md'), false)
    assert.equal(byPath.has('node_modules/pkg/README.md'), false)
    assert.equal(byPath.has('docs/unlinked-notes.md'), false)

    // `@AGENTS.md` and `@docs/standards.md` in `CLAUDE.md` are eager for Claude Code!
    const agentsFile = byPath.get('AGENTS.md')!
    assert.ok(agentsFile.eagerTokensClaude > 0)
    assert.ok(agentsFile.eagerTokensCursor > 0)
    assert.equal(agentsFile.lazyTokens, 0)

    const standardsFile = byPath.get('docs/standards.md')!
    assert.ok(standardsFile.eagerTokensClaude > 0)
    assert.equal(standardsFile.eagerTokensCursor, 0)
    assert.ok(standardsFile.lazyTokens > 0)

    // Cursor session reads:
    //  - linked `okf-bundle/ios-spm-native-imports.md` (zero-config lazy doc -> counts in Lazy read & Top-read!)
    //  - unlinked repo `docs/unlinked-notes.md` (surfaces in Top-read docs & skills!)
    //  - `node_modules/pkg/README.md` & external `~/.cursor/notes.md` (must NOT appear in Top-read!)
    const b = cursorBubbles(Date.parse('2026-12-03T16:00:00Z'))
    writeCursorStore(h, [
      composer(
        'cur-zero-config-docs',
        repo,
        [
          b.user(1),
          ...[
            join(repo, 'okf-bundle/ios-spm-native-imports.md'),
            join(repo, 'docs/unlinked-notes.md'),
            join(repo, 'node_modules/pkg/README.md'),
            '~/.cursor/notes.md',
          ].map((target, idx) => b.tool(10 + idx * 5, 'read_file_v2', { targetFile: target })),
          b.agent(40),
        ],
        { model: 'composer-2.5' },
      ),
    ])

    const report = buildSessionsReport({ cwd: repo })
    assert.ok(report.contextTokens.latestLazyAvailable > 0)
    assert.ok(report.contextTokens.medianLazyRead > 0)
    assert.ok(
      report.topReadDocs.some(
        (d) => d.path === 'okf-bundle/ios-spm-native-imports.md' && d.kind === 'doc',
      ),
    )
    assert.ok(
      report.topReadDocs.some((d) => d.path === 'docs/unlinked-notes.md' && d.kind === 'doc'),
    )
    assert.equal(
      report.topReadDocs.some((d) => d.path === 'node_modules/pkg/README.md'),
      false,
    )
    assert.equal(
      report.topReadDocs.some((d) => d.path.includes('.cursor/notes.md')),
      false,
    )
    // Unread linked docs (`okf-bundle/testing.md`, `okf-bundle/sub/hop2.md`, `docs/standards.md`) are tracked;
    // the read one (`ios-spm-native-imports.md`) is NOT in deadAssets.
    assert.equal(
      report.deadAssets.some((a) => a.path === 'okf-bundle/ios-spm-native-imports.md'),
      false,
    )
    assert.ok(report.deadAssets.some((a) => a.path === 'okf-bundle/testing.md'))
    assert.ok(report.deadAssets.some((a) => a.path === 'okf-bundle/sub/hop2.md'))
    // Token math invariant still holds strictly: sum(deadAssets.lazyTokens) <= latestLazyAvailable.
    const deadSum = report.deadAssets.reduce((acc, a) => acc + a.lazyTokens, 0)
    assert.ok(deadSum < report.contextTokens.latestLazyAvailable)
  })
})

describe('RNFB real-agent dogfood regressions', () => {
  test('ignores Claude Code api-request-blob rows, reads cost-state, computes Bash tool durationMs, and titles the session from its first prompt', () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Guide\nStart with `okf-bundle/index.md`.\n',
      'okf-bundle/index.md': '# Index\n- [SPM](/ios-spm-native-imports.md)\n',
      'okf-bundle/ios-spm-native-imports.md': '# SPM\n'.repeat(120),
    })

    // Backtick-quoted path in AGENTS.md + leading-slash bundle-root link in okf-bundle/index.md.
    const snap = snapshotContext(repo)
    assert.ok(snap.files.some((f) => f.path === 'okf-bundle/index.md' && f.kind === 'doc'))
    assert.ok(
      snap.files.some((f) => f.path === 'okf-bundle/ios-spm-native-imports.md' && f.kind === 'doc'),
    )

    const transcriptPath = writeClaudeSession(h, repo, 'cc-dogfood-1', [])
    // Captured real Claude Code 2.1.335 transcript structure:
    // - `api-request-blob` carries `message.role === 'user'` with NO timestamp and replays prior tool_results
    // - `cost-state` carries `totalCostUSD`
    // - `tool_use` -> `tool_result` timestamps give Bash duration (11.03s sleep)
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-03T16:05:27.738Z',
          message: {
            role: 'user',
            content:
              'Run checks and sleep 11 with sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef',
          },
        }),
        JSON.stringify({
          type: 'api-request-blob',
          message: { role: 'user', content: [{ type: 'text', text: 'replayed prompt blob' }] },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-03T16:05:29.000Z',
          message: {
            id: 'msg_1',
            role: 'assistant',
            model: 'claude-haiku-4-5-20251001',
            usage: {
              input_tokens: 10,
              output_tokens: 50,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 1000,
            },
            content: [
              { type: 'tool_use', id: 'tu_fail', name: 'Bash', input: { command: 'ls /nope' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-03T16:05:29.050Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_fail',
                is_error: true,
                content: 'Exit code 2',
              },
            ],
          },
        }),
        // Replayed `api-request-blob` containing the previous error tool_result must NOT double-count errors or turns.
        JSON.stringify({
          type: 'api-request-blob',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_fail',
                is_error: true,
                content: 'Exit code 2',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-03T16:05:30.000Z',
          message: {
            id: 'msg_2',
            role: 'assistant',
            model: 'claude-haiku-4-5-20251001',
            usage: {
              input_tokens: 12,
              output_tokens: 40,
              cache_read_input_tokens: 5200,
              cache_creation_input_tokens: 0,
            },
            content: [
              { type: 'tool_use', id: 'tu_sleep', name: 'Bash', input: { command: 'sleep 11' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-03T16:05:41.032Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu_sleep', is_error: false, content: '' },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-03T16:05:42.000Z',
          message: {
            id: 'msg_3',
            role: 'assistant',
            model: 'claude-haiku-4-5-20251001',
            content: [{ type: 'text', text: 'DONE' }],
          },
        }),
        JSON.stringify({
          type: 'cost-state',
          totalCostUSD: 0.025599,
          hasUnknownModelCost: false,
        }),
      ].join('\n'),
      'utf8',
    )
    scan(repo)

    const db = openSessionsDb()
    try {
      const sess = getSession(db, 'cc-dogfood-1')
      assert.ok(sess)
      assert.equal(sess.turns, 1, 'api-request-blob must not inflate turns')
      assert.equal(sess.toolCalls, 2)
      assert.equal(sess.toolErrors, 1, 'api-request-blob must not double-count tool errors')
      assert.equal(sess.costUsd, 0.025599)
      assert.ok(
        sess.durationMs !== null && sess.durationMs >= 14_000,
        `expected ~14.2s active duration, got ${sess.durationMs}`,
      )
      assert.ok(sess.title?.startsWith('Run checks and sleep 11'))
      assert.equal(sess.title?.includes('sk-ant-api03'), false, 'title must redact secrets')
    } finally {
      db.close()
    }

    const report = buildSessionsReport({ cwd: repo })
    assert.equal(report.slowToolCalls.length, 1)
    assert.equal(report.slowToolCalls[0]?.tool, 'shell')
    assert.equal(report.slowToolCalls[0]?.label, 'sleep')
    assert.ok((report.slowToolCalls[0]?.durationMs ?? 0) >= 11_000)
  })

  test('reads a Cursor CLI agent transcript: title from the <user_query> envelope, each prompt a turn, and its tool calls', () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Guide\n- [SPM](okf-bundle/ios-spm-native-imports.md)\n',
      'okf-bundle/ios-spm-native-imports.md': '# SPM\n'.repeat(400),
      'CODE_OF_CONDUCT.md': '# Code of Conduct\n',
    })
    const sid = 'cur-cli-001'
    const dir = join(
      h.home,
      '.cursor',
      'projects',
      repo.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, ''),
      'agent-transcripts',
      sid,
    )
    mkdirSync(dir, { recursive: true })
    const tool = (name: string, input: Record<string, unknown>) => ({
      role: 'assistant',
      message: {
        content: [{ type: 'tool_use', name, id: `${name}-${JSON.stringify(input).length}`, input }],
      },
    })
    const rows = [
      {
        role: 'user',
        message: {
          content: [
            {
              type: 'text',
              text: '<timestamp>Thursday, Dec 3, 2026, 4:06 PM (UTC)</timestamp>\n<user_query>\nInspect iOS SPM doc and update AGENTS.md\n</user_query>',
            },
          ],
        },
      },
      tool('Read', { path: join(repo, 'okf-bundle/ios-spm-native-imports.md') }),
      tool('Write', { path: join(repo, 'AGENTS.md') }),
      tool('Write', { path: join(repo, 'CODE_OF_CONDUCT.md') }),
      {
        role: 'user',
        message: {
          content: [{ type: 'text', text: '<user_query>\nRun shell checks\n</user_query>' }],
        },
      },
      tool('Shell', { command: 'cd packages/app && rg --files' }),
    ]
    writeFileSync(join(dir, `${sid}.jsonl`), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)

    const report = buildSessionsReport({ cwd: repo })
    const sess = storedSession(sid)
    assert.equal(sess.harness, 'cursor')
    assert.equal(sess.title, 'Inspect iOS SPM doc and update AGENTS.md')
    assert.equal(sess.turns, 2)
    assert.equal(sess.toolCalls, 4)
    assert.equal(sess.usageSource, 'none')
    assert.equal(report.thrashFiles.length, 0)
    assert.ok(report.topReadDocs.some((d) => d.path === 'okf-bundle/ios-spm-native-imports.md'))
    assert.ok(report.topShellPrograms.some((p) => p.program === 'rg' && p.calls === 1))
  })
})

describe('Claude Code subagents', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, s)).toISOString()
  const userPrompt = (s: number, text: string, cwd: string) => ({
    type: 'user',
    timestamp: at(s),
    cwd,
    message: { role: 'user', content: text },
  })
  const assistantTools = (
    s: number,
    id: string,
    cwd: string,
    tools: Array<{ id: string; name: string; input: Record<string, unknown> }>,
    usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100 },
  ) => ({
    type: 'assistant',
    timestamp: at(s),
    cwd,
    message: {
      id,
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      usage,
      content: tools.map((t) => ({ type: 'tool_use', ...t })),
    },
  })
  const toolResults = (s: number, cwd: string, ids: string[]) => ({
    type: 'user',
    timestamp: at(s),
    cwd,
    message: {
      role: 'user',
      content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })),
    },
  })

  /**
   * Session `sessionId`, whose main agent spawns `aaa` (foreground, working in a nested git repo
   * inside the checkout) and a workflow agent `ccc` (background, unfinished); `aaa` spawns `bbb`,
   * which runs in a linked worktree of the repo. `followUp` adds a second human turn after them.
   */
  function writeSessionWithSubagents(
    repo: string,
    sessionId: string,
    followUp = false,
  ): { transcript: string; worktree: string } {
    const nested = join(repo, '.agents')
    mkdirSync(nested, { recursive: true })
    execFileSync('git', ['init', '-q', nested], { stdio: 'ignore' })
    const worktreeParent = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-subagent-wt-')))
    dirs.push(worktreeParent)
    const worktree = join(worktreeParent, 'wt')
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/sub', worktree], {
      cwd: repo,
      stdio: 'ignore',
    })

    const transcript = writeClaudeSession(
      h,
      repo,
      sessionId,
      [
        userPrompt(0, 'Fix the bug and validate it', repo),
        assistantTools(1, 'msg_main_1', repo, [
          { id: 'tu_agent_aaa', name: 'Agent', input: { description: 'Implement fix' } },
        ]),
        toolResults(30, repo, ['tu_agent_aaa']),
        assistantTools(31, 'msg_main_2', repo, [
          { id: 'tu_workflow', name: 'Workflow', input: { name: 'review' } },
        ]),
        toolResults(32, repo, ['tu_workflow']),
        ...(followUp
          ? [
              userPrompt(60, 'Follow-up check', repo),
              assistantTools(61, 'msg_main_3', repo, [
                { id: 'tu_main_t2', name: 'Read', input: { file_path: join(repo, 'src/app.ts') } },
              ]),
              toolResults(62, repo, ['tu_main_t2']),
            ]
          : []),
      ],
      {
        subagents: {
          aaa: {
            meta: {
              agentType: 'general-purpose',
              description:
                'Implement fix with sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef',
              toolUseId: 'tu_agent_aaa',
              spawnDepth: 1,
              requestShape: 'foreground',
              model: 'sonnet',
              finished: true,
            },
            rows: [
              userPrompt(2, 'Implement the fix', nested),
              assistantTools(3, 'msg_aaa_1', nested, [
                {
                  id: 'tu_aaa_read',
                  name: 'Read',
                  input: { file_path: join(repo, 'okf-bundle/guide.md') },
                },
                { id: 'tu_aaa_edit', name: 'Edit', input: { file_path: join(repo, 'src/app.ts') } },
              ]),
              toolResults(4, nested, ['tu_aaa_read', 'tu_aaa_edit']),
              assistantTools(5, 'msg_aaa_2', nested, [
                { id: 'tu_nested', name: 'Agent', input: { description: 'Run the tests' } },
              ]),
              toolResults(20, nested, ['tu_nested']),
            ],
          },
          bbb: {
            meta: {
              agentType: 'Explore',
              description: 'Run the tests',
              toolUseId: 'tu_nested',
              spawnDepth: 2,
              requestShape: 'foreground',
              finished: true,
            },
            rows: [
              userPrompt(6, 'Run the tests', worktree),
              assistantTools(7, 'msg_bbb_1', worktree, [
                {
                  id: 'tu_bbb_read',
                  name: 'Read',
                  input: { file_path: join(worktree, 'okf-bundle/guide.md') },
                },
                { id: 'tu_bbb_test', name: 'Bash', input: { command: 'pnpm test' } },
              ]),
              toolResults(10, worktree, ['tu_bbb_read', 'tu_bbb_test']),
            ],
          },
        },
      },
    )

    // Workflow agents live one level down, in `subagents/workflows/<runId>/`.
    const workflowDir = join(
      transcript.slice(0, -'.jsonl'.length),
      'subagents',
      'workflows',
      'run-1',
    )
    mkdirSync(workflowDir, { recursive: true })
    writeFileSync(
      join(workflowDir, 'agent-ccc.meta.json'),
      JSON.stringify({
        agentType: 'workflow-subagent',
        requestShape: 'background',
        finished: false,
      }),
      'utf8',
    )
    writeFileSync(
      join(workflowDir, 'agent-ccc.jsonl'),
      [
        userPrompt(31, 'Review the diff', repo),
        assistantTools(33, 'msg_ccc_1', repo, [], {
          input_tokens: 5,
          output_tokens: 7,
          cache_read_input_tokens: 0,
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n'),
      'utf8',
    )
    return { transcript, worktree }
  }

  function makeSubagentRepo(): string {
    return makeTempRepo({
      'AGENTS.md': '# Guide\n',
      'okf-bundle/guide.md': '# Bundle guide\nHow to validate a change.\n'.repeat(40),
      'src/app.ts': 'export const app = 1\n',
    })
  }

  test('groups subagent transcripts under the parent session, with one row per subagent', () => {
    const repo = makeSubagentRepo()
    writeSessionWithSubagents(repo, 'cc-sub-1')
    scan(repo, OKF_BUNDLE)

    const db = openSessionsDb()
    try {
      const sess = getSession(db, 'cc-sub-1')
      assert.ok(sess)
      assert.equal(sess.subagentCount, 3)
      assert.equal(sess.subagentUsage, 'counted')
      assert.equal(sess.turns, 1, 'subagent prompts are not human turns')
      // main: 2 calls; aaa: Read, Edit, Agent; bbb: Read, Bash; ccc: none
      assert.equal(sess.toolCalls, 7)
      // 2 main + 2 aaa + 1 bbb assistant messages at 10 input each, plus ccc's 5
      assert.equal(sess.inputTokens, 55)
      assert.equal(sess.outputTokens, 107)

      const agents = listAgentsForSessions(db, ['cc-sub-1']).get('cc-sub-1') ?? []
      const byId = new Map(agents.map((a) => [a.agentId, a]))
      assert.deepEqual([...byId.keys()].sort(), ['aaa', 'bbb', 'ccc'])

      const aaa = byId.get('aaa')
      assert.ok(aaa)
      assert.equal(aaa.parentAgentId, null)
      assert.equal(aaa.spawnToolUseId, 'tu_agent_aaa')
      assert.equal(aaa.agentType, 'general-purpose')
      assert.equal(aaa.depth, 1)
      assert.equal(aaa.finished, true)
      assert.equal(aaa.model, 'claude-sonnet-5-5')
      assert.equal(aaa.toolCalls, 3)
      assert.ok(aaa.description?.startsWith('Implement fix'))
      assert.equal(aaa.description?.includes('sk-ant-api03'), false, 'descriptions are scrubbed')
      assert.ok(aaa.lazyTokensRead > 0)

      const bbb = byId.get('bbb')
      assert.ok(bbb)
      assert.equal(bbb.parentAgentId, 'aaa')
      assert.equal(bbb.depth, 2)
      assert.ok(bbb.lazyTokensRead > 0)

      const ccc = byId.get('ccc')
      assert.ok(ccc)
      assert.equal(ccc.agentType, 'workflow-subagent')
      assert.equal(ccc.spawnToolUseId, null)
      assert.equal(ccc.background, true)
      assert.equal(ccc.finished, false)

      assert.equal(
        sess.lazyTokensRead,
        aaa.lazyTokensRead + bbb.lazyTokensRead,
        'only subagents read the bundle here',
      )

      const events = listSessionEvents(db, 'cc-sub-1')
      const bbbRead = events.find((e) => e.agentId === 'bbb' && e.type === 'file_read')
      assert.equal(bbbRead?.path, 'okf-bundle/guide.md', 'paths normalize against the worktree')
      assert.equal(bbbRead?.turn, 1, 'a nested subagent inherits the turn that spawned its parent')
      assert.ok(events.some((e) => e.agentId === 'bbb' && e.command === 'pnpm test'))
      assert.equal(
        events.find((e) => e.agentId === 'aaa' && e.type === 'file_edit')?.path,
        'src/app.ts',
        'a nested repo inside the checkout still reports checkout-relative paths',
      )
      assert.equal(
        events.some((e) => e.agentId && e.type === 'turn_start'),
        false,
        'subagent prompts add no turn_start rows',
      )
      assert.equal(
        events.find((e) => !e.agentId && e.tool === 'Agent')?.durationMs,
        aaa.durationMs,
        'the spawning call counts only what its subagent did (18s of the 29s it was open)',
      )
      assert.equal(aaa.durationMs, 18_000)
      assert.equal(sess.durationMs, 21_000)
    } finally {
      db.close()
    }
  })

  test('spec verdicts count commands subagents ran, and a rescan stores them once', () => {
    const repo = makeSubagentRepo()
    const { transcript } = writeSessionWithSubagents(repo, 'cc-sub-2')
    scan(repo, OKF_BUNDLE)
    touch(transcript)
    assert.equal(scan(repo, OKF_BUNDLE).read, 1, 'a changed transcript is read again')
    const db = openSessionsDb()
    try {
      const sess = getSession(db, 'cc-sub-2')
      assert.ok(sess)
      assert.equal(sess.subagentCount, 3)
      assert.equal(sess.toolCalls, 7)
      const events = listSessionEvents(db, 'cc-sub-2')
      assert.equal(events.filter((e) => e.agentId === 'bbb' && e.command === 'pnpm test').length, 1)

      const spec = defineSessionSpec({
        name: 'okf',
        slices: [{ name: 'src', globs: ['src/**'] }],
        checks: {
          test: { kind: 'required', slice: 'src', pass: (c) => ran(c, script('test')) > 0 },
          'subagent-tested': {
            kind: 'required',
            pass: (c) => c.turns[0]?.trajectory.some((e) => e.subagent === 'bbb') ?? false,
          },
        },
      })
      const summary = evaluateSpec([sess], new Map([['cc-sub-2', events]]), spec)
      assert.equal(summary.verdicts[0]?.slice, 'src')
      assert.equal(summary.verdicts[0]?.omissionEligible, true)
      assert.deepEqual(summary.verdicts[0]?.omission, [])
      assert.deepEqual(
        summary.verdicts[0]?.checks.map((r) => r.status),
        ['pass', 'pass'],
      )
    } finally {
      db.close()
    }

    const report = buildSessionsReport({ cwd: repo, verbose: true })
    const item = report.sessions.find((s) => s.sessionId === 'cc-sub-2')
    assert.equal(item?.subagents, 3)
    assert.equal(item?.subagentUsage, 'counted')
    assert.deepEqual(report.warnings, [])
    assert.equal(item?.agents?.length, 3)
    const text = formatSessionsReport(report, { verbose: true })
    assert.ok(text.includes('Subagents:'))
    assert.ok(text.includes('Explore: Run the tests'))
    assert.ok(text.includes('background · unfinished'))
  })

  test('a subagent in a nested repo keeps the parent repoRoot, and multi-turn timelines stay chronological in TUI', () => {
    const repo = makeSubagentRepo()
    writeSessionWithSubagents(repo, 'cc-sub-3', true)
    scan(repo, OKF_BUNDLE)

    const db = openSessionsDb()
    try {
      const sess = getSession(db, 'cc-sub-3')
      assert.ok(sess)
      assert.equal(sess.repoRoot, realpathSync(repo), 'parent repoRoot is not overwritten')
      assert.ok(sess.lazyTokensRead > 0, 'parent snapshot files still attribute lazy reads')
      assert.equal(sess.subagentCount, 3)
      assert.equal(sess.turns, 2)
    } finally {
      db.close()
    }

    // TUI loads the thread with subagentCount and chronological timeline (Turn 1 subagents before Turn 2).
    const snapshot = loadTuiSnapshot({ cwd: repo })
    const thread = [...snapshot.active, ...snapshot.historic].find(
      (t) => t.sessionId === 'cc-sub-3',
    )
    assert.ok(thread)
    assert.equal(thread.subagentCount, 3)
    assert.equal(thread.turns, 2)
    assert.equal(thread.toolCalls, 8)

    const entries = buildTimelineEntries(thread)
    const turn2Idx = entries.findIndex((e) => e.kind === 'turn_divider' && e.turn === 2)
    const subReadIdx = entries.findIndex(
      (e) => e.kind === 'event' && e.event.agentId === 'aaa' && e.event.type === 'file_read',
    )
    const turn2ReadIdx = entries.findIndex(
      (e) => e.kind === 'event' && !e.event.agentId && e.event.path === 'src/app.ts',
    )
    assert.ok(turn2Idx > 0, 'Turn 2 divider present')
    assert.ok(subReadIdx >= 0 && subReadIdx < turn2Idx, 'Turn 1 subagent stays before Turn 2')
    assert.ok(turn2ReadIdx > turn2Idx, 'Turn 2 main read appears after Turn 2 divider')
  })
})

describe('Cursor subagents', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 11, 0, s)).toISOString()
  // Conversation ids shaped like Cursor 3.32's: the main chat P, its Task subagents A and B, and
  // C, which B spawns.
  const P = 'cb93b844-c2e1-4225-b71a-a16c5132da83'
  const A = 'effdb8dc-2d73-4637-adc6-d54618e6aecb'
  const B = '123a3f59-c3a9-49f8-9e52-13625114e6d2'
  const C = '7f1d2e3c-4b5a-4c6d-8e9f-0a1b2c3d4e5f'

  function makeCursorRepo(): string {
    return makeTempRepo({
      'okf-bundle/guide.md': '# Guide\nHow to validate a change.\n'.repeat(40),
      'src/a.ts': 'export const a = 1\n',
    })
  }

  test('files subagent conversations under the parent session, with one row per subagent', () => {
    const repo = makeCursorRepo()
    const b = cursorBubbles(Date.parse(at(0)))
    const task = (s: number, callId: string, child: string, type: string, description: string) =>
      b.tool(
        s,
        'task_v2',
        { description, subagentType: type, prompt: 'SECRET_TASK_PROMPT' },
        { callId, subagent: child, durationMs: 1000 },
      )
    writeCursorStore(h, [
      composer(
        P,
        repo,
        [
          b.user(1),
          task(2, 'toolu_A', A, 'general-purpose', 'Implement the fix'),
          task(2.5, 'toolu_B', B, 'general-purpose', 'Validate it'),
          b.agent(20),
        ],
        { name: 'Fix a.ts and validate it', model: 'claude-sonnet-5-5-high', subagentIds: [A, B] },
      ),
      composer(
        A,
        repo,
        [
          b.user(3),
          b.tool(3.5, 'read_file_v2', { targetFile: join(repo, 'okf-bundle/guide.md') }),
          b.tool(4, 'edit_file_v2', { relativeWorkspacePath: 'src/a.ts' }),
        ],
        { isSubagent: true, subagentType: 'general-purpose', parentId: P },
      ),
      composer(B, repo, [b.user(4), task(4.5, 'toolu_C', C, 'explore', 'Run the tests')], {
        isSubagent: true,
        subagentType: 'general-purpose',
        parentId: P,
        subagentIds: [C],
      }),
      composer(
        C,
        repo,
        [
          b.user(5),
          b.tool(5.5, 'run_terminal_command_v2', { command: 'pnpm test' }, { exitCode: 0 }),
        ],
        { isSubagent: true, subagentType: 'explore', parentId: B },
      ),
    ])
    scan(repo, OKF_BUNDLE)

    const sess = storedSession(P)
    assert.equal(sess.subagentCount, 3)
    assert.equal(sess.subagentUsage, 'unknown', 'no usage export: nothing counts the subagents')
    assert.equal(sess.turns, 1, 'subagent prompts are not human turns')
    // P: 2 Task calls; A: Read, Edit; B: Task; C: Shell
    assert.equal(sess.toolCalls, 6)
    const db = openSessionsDb()
    try {
      for (const id of [A, B, C]) assert.equal(getSession(db, id), null, `${id} is filed under P`)
      const agents = listAgentsForSessions(db, [P]).get(P) ?? []
      const byId = new Map(agents.map((a) => [a.agentId, a]))
      assert.deepEqual([...byId.keys()].sort(), [A, B, C].sort())
      assert.equal(byId.get(A)?.parentAgentId, null)
      assert.equal(byId.get(A)?.depth, 1)
      assert.equal(byId.get(A)?.spawnToolUseId, 'toolu_A')
      assert.equal(byId.get(A)?.description, 'Implement the fix')
      assert.ok((byId.get(A)?.lazyTokensRead ?? 0) > 0)
      assert.equal(byId.get(C)?.parentAgentId, B)
      assert.equal(byId.get(C)?.depth, 2)
      assert.equal(byId.get(C)?.agentType, 'explore')
      assert.equal(byId.get(C)?.spawnToolUseId, 'toolu_C')
      assert.equal(byId.get(C)?.inputTokens, null)

      const events = listSessionEvents(db, P)
      const shell = events.find((e) => e.agentId === C && e.type === 'shell_exec')
      assert.equal(shell?.command, 'pnpm test')
      assert.equal(shell?.turn, 1, 'a nested subagent inherits the turn that spawned its parent')
      assert.ok(
        events.some((e) => e.agentId === A && e.type === 'file_edit' && e.path === 'src/a.ts'),
      )
    } finally {
      db.close()
    }

    // The TUI thread carries one subagentCount; the report says the session's tokens are unknown.
    const snapshot = loadTuiSnapshot({ cwd: repo, nowMs: Date.parse(at(0)) + 86_400_000 })
    const thread = [...snapshot.active, ...snapshot.historic].find((t) => t.sessionId === P)
    assert.ok(thread)
    assert.equal(thread.subagentCount, 3)
    assert.equal(thread.subagentUsage, 'unknown')
    assert.equal(Object.hasOwn(thread, 'subagents'), false, 'no duplicate subagents property')

    let st = createInitialTuiState(snapshot, 'threads')
    st = reduceTuiKey(st, { input: '', return: true })
    const body = renderTuiFrame(st, 120, colors(false))
      .body.map((l) => l.text)
      .join('\n')
    assert.ok(body.includes('Subagents'), 'expanded thread meta displays Subagents line')
    const report = buildSessionsReport({ cwd: repo })
    assert.equal(report.totalSessions, 1)
    assert.ok(
      report.warnings.some((w) => w.includes('Tokens and cost are unknown for 1 Cursor session')),
    )

    const checkpoint = openSessionsDb()
    checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    checkpoint.close()
    const raw = readFileSync(sessionsDbPath()).toString('latin1')
    assert.equal(raw.includes('SECRET_TASK_PROMPT'), false)
  })

  test('upsertSessionWithEvents removes orphan sessions atomically and deleteSessions is transactional', () => {
    const repo = makeCursorRepo()
    const makeRow = (id: string): SessionRecord => ({
      sessionId: id,
      repoRoot: realpathSync(repo),
      worktreePath: realpathSync(repo),
      harness: 'cursor',
      model: 'claude-sonnet-5-5-high',
      title: id,
      startedAt: at(0),
      endedAt: at(10),
      durationMs: 10_000,
      gitSha: null,
      gitBranch: 'main',
      turns: 1,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      turn1InputTokens: 100,
      costUsd: null,
      bundleHashStart: null,
      bundleHashEnd: null,
      bundleModified: false,
      eagerTokens: 0,
      lazyTokensAvailable: 0,
      lazyTokensRead: 0,
      toolCalls: 1,
      toolErrors: 0,
      preCompacts: 0,
      subagentCount: 0,
      subagentUsage: null,
      updatedAt: at(10),
    })

    const db = openSessionsDb()
    try {
      upsertSessionWithEvents(db, makeRow(A), [
        { type: 'shell_exec', ts: at(2), command: 'echo a' },
      ])
      upsertSessionWithEvents(db, makeRow(B), [
        { type: 'shell_exec', ts: at(3), command: 'echo b' },
      ])
      upsertSessionWithEvents(
        db,
        { ...makeRow(P), subagentCount: 1 },
        [{ type: 'shell_exec', ts: at(4), command: 'echo p' }],
        [],
        [A, P], // P itself must never be deleted even if passed in orphans
      )
      assert.ok(getSession(db, P), 'parent session persisted')
      assert.equal(getSession(db, A), null, 'orphan A deleted atomically')
      assert.deepEqual(listSessionEvents(db, A), [], 'orphan A events deleted atomically')

      deleteSessions(db, [B])
      assert.equal(getSession(db, B), null, 'deleteSessions removes session B')
      assert.deepEqual(listSessionEvents(db, B), [], 'deleteSessions removes B events')
    } finally {
      db.close()
    }
  })

  test('openSessionsDb migrates legacy pre-subagent schema atomically and is idempotent', () => {
    const dbFile = process.env.REEVAL_SESSIONS_DB as string
    const legacy = new DatabaseSync(dbFile)
    try {
      legacy.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          repo_root TEXT NOT NULL,
          worktree_path TEXT,
          harness TEXT NOT NULL,
          model TEXT,
          title TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          duration_ms INTEGER,
          git_sha TEXT,
          git_branch TEXT,
          turns INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          turn1_input_tokens INTEGER,
          cost_usd REAL,
          bundle_hash_start TEXT,
          bundle_hash_end TEXT,
          bundle_modified INTEGER NOT NULL DEFAULT 0,
          eager_tokens INTEGER NOT NULL DEFAULT 0,
          lazy_tokens_available INTEGER NOT NULL DEFAULT 0,
          lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
          tool_calls INTEGER NOT NULL DEFAULT 0,
          tool_errors INTEGER NOT NULL DEFAULT 0,
          pre_compacts INTEGER NOT NULL DEFAULT 0,
          subagent_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          repo_root TEXT NOT NULL,
          seq INTEGER NOT NULL,
          type TEXT NOT NULL,
          ts TEXT NOT NULL,
          turn INTEGER,
          path TEXT,
          tool TEXT,
          command TEXT,
          program TEXT,
          exit_code INTEGER,
          ok INTEGER,
          skill_name TEXT,
          duration_ms INTEGER,
          line_offset INTEGER,
          line_limit INTEGER,
          est_tokens INTEGER,
          load_reason TEXT
        );
        CREATE TABLE session_agents (
          session_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          parent_agent_id TEXT,
          spawn_tool_use_id TEXT,
          agent_type TEXT,
          description TEXT,
          model TEXT,
          depth INTEGER NOT NULL DEFAULT 1,
          background INTEGER NOT NULL DEFAULT 0,
          finished INTEGER NOT NULL DEFAULT 1,
          started_at TEXT,
          ended_at TEXT,
          duration_ms INTEGER,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          tool_calls INTEGER NOT NULL DEFAULT 0,
          tool_errors INTEGER NOT NULL DEFAULT 0,
          lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (session_id, agent_id)
        );
      `)
    } finally {
      legacy.close()
    }

    const db1 = openSessionsDb(dbFile)
    const db2 = openSessionsDb(dbFile)
    try {
      const colsOf = (table: string) =>
        (db1.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        )
      assert.ok(colsOf('sessions').includes('subagent_usage'))
      assert.ok(colsOf('events').includes('detail'))
      assert.ok(colsOf('events').includes('agent_id'))
      assert.ok(colsOf('session_agents').includes('tokens_reported'))
    } finally {
      db1.close()
      db2.close()
    }
  })
})

describe('sessions title and live TUI model', () => {
  test('sanitizes titles (1-line, <=80 chars, strips XML envelopes & secrets) and synthesizes fallback labels', () => {
    const cleaned = sanitizeSessionTitle(
      '<timestamp>2026-12-03</timestamp>\n<user_query>\nFix   login\nwith key sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef\n</user_query>',
    )
    assert.ok(cleaned)
    assert.equal(cleaned.includes('\n'), false)
    assert.equal(cleaned.includes('<timestamp>'), false)
    assert.equal(cleaned.includes('sk-ant-api03'), false)

    const longTitle = sanitizeSessionTitle('a'.repeat(120))
    assert.ok(longTitle && longTitle.length === 80 && longTitle.endsWith('…'))

    const fallback = synthesizeFallbackTitle('feat/auth', [
      { type: 'file_edit', path: 'packages/auth/lib/index.ts' },
      { type: 'file_edit', path: 'packages/auth/lib/token.ts' },
      { type: 'file_edit', path: 'packages/app/index.ts' },
    ])
    assert.equal(fallback, 'feat/auth · packages/auth, packages/app')
  })

  test('splits live and historic sessions in the TUI snapshot, supports expand/collapse, search filter, and overview toggle', () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Agents\n',
      'docs/auth-guide.md': '# Auth\n',
    })

    // Historic Claude Code session: its last activity is past the active window.
    const cc = claudeRows(Date.parse('2026-12-03T09:00:00Z'), repo)
    writeClaudeSession(h, repo, 'hist-cc-1', [
      cc.prompt(0, 'Audit authentication middleware'),
      cc.assistant(2, 'm1', [
        { id: 'tu1', name: 'Read', input: { file_path: join(repo, 'docs/auth-guide.md') } },
      ]),
      cc.results(3, ['tu1']),
    ])

    // A Cursor conversation still going on: its last activity is inside the active window.
    const b = cursorBubbles(Date.parse('2026-12-03T10:05:00Z'))
    writeCursorStore(h, [
      composer(
        'live-cur-1',
        repo,
        [
          b.user(0),
          b.tool(
            0.5,
            'run_terminal_command_v2',
            { command: 'xcodebuild test' },
            {
              exitCode: 65,
              durationMs: 12_500,
            },
          ),
          b.agent(13),
        ],
        { model: 'composer-2.5', name: 'Fix iOS build failure' },
      ),
    ])

    const snap = loadTuiSnapshot({ cwd: repo, nowMs: Date.parse('2026-12-03T10:05:20Z') })
    assert.equal(snap.active.length, 1)
    assert.equal(snap.active[0]?.sessionId, 'live-cur-1')
    assert.equal(snap.active[0]?.isLive, true)
    assert.equal(snap.active[0]?.title, 'Fix iOS build failure')
    assert.equal(snap.active[0]?.shellFailures.length, 1)
    assert.equal(snap.active[0]?.slowCalls.length, 1)
    assert.equal(snap.historic.length, 1)
    assert.equal(snap.historic[0]?.sessionId, 'hist-cc-1')
    assert.equal(snap.historic[0]?.isLive, false)

    // Search filtering across title, harness, model, branch, and read docs.
    assert.equal(filterTuiThreads([...snap.active, ...snap.historic], 'auth-guide').length, 1)
    assert.equal(filterTuiThreads([...snap.active, ...snap.historic], 'composer-2.5').length, 1)
    assert.equal(filterTuiThreads([...snap.active, ...snap.historic], 'xcodebuild').length, 1)
    assert.equal(filterTuiThreads([...snap.active, ...snap.historic], 'nonexistent-xyz').length, 0)

    // Reducer: expand/collapse via Enter & Space, navigate, search mode, Tab overview, q quit.
    let st = createInitialTuiState(snap, 'threads')
    assert.equal(st.selectedId, 'live-cur-1')
    st = reduceTuiKey(st, { input: '', return: true })
    assert.equal(st.expandedIds.has('live-cur-1'), true)
    const expandedFrame = renderTuiFrame(st, 100, colors(false))
    assert.ok(expandedFrame.body.some((l) => l.text.includes('Shell failures:')))
    assert.ok(expandedFrame.body.some((l) => l.text.includes('Slow calls:')))
    assert.ok(expandedFrame.body.some((l) => l.text.includes('13.0s active')))

    st = reduceTuiKey(st, { input: ' ' })
    assert.equal(st.expandedIds.has('live-cur-1'), false)

    // Move down to historic thread, enter search, filter to 'audit', Esc clears.
    st = reduceTuiKey(st, { input: 'j' })
    assert.equal(st.selectedId, 'hist-cc-1')
    st = reduceTuiKey(st, { input: '/' })
    assert.equal(st.searchActive, true)
    for (const ch of 'audit') st = reduceTuiKey(st, { input: ch })
    assert.equal(st.searchQuery, 'audit')
    assert.equal(st.selectedId, 'hist-cc-1')
    st = reduceTuiKey(st, { input: '', escape: true })
    assert.equal(st.searchActive, false)
    assert.equal(st.searchQuery, '')

    // Tab switches to Overview tab.
    st = reduceTuiKey(st, { input: '', tab: true })
    assert.equal(st.tab, 'overview')
    const overviewFrame = renderTuiFrame(st, 100, colors(false))
    assert.ok(overviewFrame.body.some((l) => l.text.includes('Shell commands')))

    // q quits cleanly.
    st = reduceTuiKey(st, { input: 'q' })
    assert.equal(st.quit, true)
  })

  test('TUI UX: arrow keybindings, de-squashed header, explicit units, tool details, full scrollable timeline, interactive overview, and turn dividers', () => {
    // 1. summarizeToolDetail metadata extraction & privacy redaction.
    const repoRoot = '/tmp/my-app'
    assert.equal(
      summarizeToolDetail(
        'Grep',
        { pattern: 'authToken', path: '/tmp/my-app/src/auth.ts', glob: '*.ts' },
        repoRoot,
      ),
      '"authToken" src/auth.ts *.ts',
    )
    assert.equal(
      summarizeToolDetail(
        'Glob',
        { pattern: '**/*.test.ts', path: '/tmp/my-app/packages' },
        repoRoot,
      ),
      '**/*.test.ts packages',
    )
    assert.equal(
      summarizeToolDetail('WebSearch', { query: 'firebase ios podspec' }, repoRoot),
      '"firebase ios podspec"',
    )
    assert.equal(
      summarizeToolDetail(
        'WebFetch',
        {
          url: 'https://user:pass@docs.example.com/guide/auth?api_key=sk-secret-12345678901234567890#sec',
        },
        repoRoot,
      ),
      'docs.example.com/guide/auth',
    )
    assert.equal(
      summarizeToolDetail(
        'Task',
        {
          subagent_type: 'explore',
          description: 'Find iOS podspec files',
          prompt: 'SUPER SECRET PROMPT BODY',
        },
        repoRoot,
      ),
      'explore: Find iOS podspec files',
    )
    const mcpDetail = summarizeToolDetail(
      'mcp__github__search_code',
      {
        query: 'token=ghp_1234567890abcdefghijklmnopqrstuvwx',
        repo: 'invertase/react-native-firebase',
        content: 'RAW FILE CONTENTS MUST NEVER APPEAR',
        authorization: 'Bearer sk-proj-should-never-appear',
      },
      repoRoot,
    )
    assert.ok(mcpDetail)
    assert.ok(!mcpDetail.includes('ghp_1234567890'))
    assert.ok(!mcpDetail.includes('RAW FILE CONTENTS'))
    assert.ok(!mcpDetail.includes('sk-proj-'))
    assert.ok(mcpDetail.includes('invertase/react-native-firebase'))

    // 2. Multi-turn Claude Code transcript with 22 tool calls, Grep/Glob/WebSearch/WebFetch/Task details,
    //    a 4m 12s idle gap before Turn 2, and a tiny 1s gap before Turn 3.
    const repo = makeTempRepo({
      'CLAUDE.md':
        '# Guide\nUse pnpm.\nSee [Auth](docs/auth.md), [Unused](docs/unused-guide.md), [E1](docs/extra-1.md), [E2](docs/extra-2.md), [E3](docs/extra-3.md), [E4](docs/extra-4.md), [E5](docs/extra-5.md).\n',
      'docs/auth.md': '# Auth\nUse OAuth.\n',
      'docs/unused-guide.md': '# Unused\nOnly read when needed.\n',
      'docs/extra-1.md': '# Extra 1\nNotes.\n',
      'docs/extra-2.md': '# Extra 2\nNotes.\n',
      'docs/extra-3.md': '# Extra 3\nNotes.\n',
      'docs/extra-4.md': '# Extra 4\nNotes.\n',
      'docs/extra-5.md': '# Extra 5\nNotes.\n',
      '.claude/skills/ios-build/SKILL.md': '---\nname: ios-build\n---\n# iOS\n',
      '.claude/skills/release/SKILL.md': '---\nname: release\n---\n# Release\n',
      'src/app.ts': 'export const app = 1\n',
    })

    const lines: string[] = [
      // Turn 1: 19:53:00 -> 19:53:56
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T19:53:00Z',
        message: { role: 'user', content: 'Audit auth and search docs' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-03T19:53:01Z',
        message: {
          model: 'claude-sonnet-4-6',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'Read',
              input: { file_path: join(repo, 'docs/auth.md') },
            },
            {
              type: 'tool_use',
              id: 't2',
              name: 'Grep',
              input: { pattern: 'OAuth', path: join(repo, 'src'), glob: '*.ts' },
            },
            {
              type: 'tool_use',
              id: 't3',
              name: 'Skill',
              input: { skill: 'ios-build' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T19:53:02Z',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: '# Auth' },
            { type: 'tool_result', tool_use_id: 't2', content: 'src/app.ts:1' },
            { type: 'tool_result', tool_use_id: 't3', content: 'loaded' },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-03T19:53:45Z',
        message: {
          model: 'claude-sonnet-4-6',
          content: [
            {
              type: 'tool_use',
              id: 't4',
              name: 'Bash',
              input: { command: 'pnpm test --filter auth' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T19:53:56Z',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't4', is_error: true, content: 'exit 1' }],
        },
      }),
      // Turn 2: 19:58:08 (exactly 4m 12s = 252s after 19:53:56)
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T19:58:08Z',
        message: { role: 'user', content: 'Now check web docs and glob tests' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-03T19:58:09Z',
        message: {
          model: 'claude-sonnet-4-6',
          content: [
            {
              type: 'tool_use',
              id: 't5',
              name: 'WebSearch',
              input: { query: 'oauth pkce flow' },
            },
            {
              type: 'tool_use',
              id: 't6',
              name: 'WebFetch',
              input: { url: 'https://oauth.net/2/pkce/?secret=abc' },
            },
            {
              type: 'tool_use',
              id: 't7',
              name: 'Glob',
              input: { pattern: '**/*.ts', path: join(repo, 'src') },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T19:58:10Z',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't5', content: 'ok' },
            { type: 'tool_result', tool_use_id: 't6', content: 'ok' },
            { type: 'tool_result', tool_use_id: 't7', content: 'ok' },
          ],
        },
      }),
      // Turn 3: 19:58:12 (only 2s after 19:58:10 — tiny gap, should omit idle parenthetical)
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T19:58:12Z',
        message: { role: 'user', content: 'Run extra read checks' },
      }),
    ]
    // Add 14 more Read calls in Turn 3 so timeline has > 20 entries and requires scrolling.
    for (let i = 0; i < 14; i++) {
      const id = `extra-${i}`
      const sec = 13 + i * 2
      lines.push(
        JSON.stringify({
          type: 'assistant',
          timestamp: `2026-12-03T19:58:${String(sec).padStart(2, '0')}Z`,
          message: {
            model: 'claude-sonnet-4-6',
            content: [
              {
                type: 'tool_use',
                id,
                name: 'Read',
                input: { file_path: join(repo, 'src/app.ts') },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: `2026-12-03T19:58:${String(sec + 1).padStart(2, '0')}Z`,
          message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
        }),
      )
    }

    const tPath = writeClaudeSession(h, repo, 'multi-cc-1', [])
    writeFileSync(tPath, lines.join('\n'), 'utf8')

    // Also a multi-turn Cursor session, to verify turn_start + turn stamps persist.
    const cur = cursorBubbles(Date.parse('2026-12-03T20:00:00Z'))
    writeCursorStore(h, [
      composer(
        'multi-cur-1',
        repo,
        [
          cur.user(0),
          cur.tool(
            2,
            'ripgrep_raw_search',
            { pattern: 'export const', path: join(repo, 'src') },
            {
              durationMs: 142,
            },
          ),
          cur.user(182),
          cur.tool(184, 'run_terminal_command_v2', { command: 'pnpm lint' }, { durationMs: 850 }),
          cur.agent(185),
        ],
        { model: 'composer-2.5', name: 'Turn one prompt' },
      ),
    ])
    scan(repo)

    const db = openSessionsDb()
    const ccEvents = listSessionEvents(db, 'multi-cc-1')
    const curEvents = listSessionEvents(db, 'multi-cur-1')
    db.close()
    assert.ok(ccEvents.some((e) => e.type === 'turn_start' && e.turn === 2))
    assert.ok(ccEvents.some((e) => e.tool === 'Grep' && e.detail === '"OAuth" src *.ts'))
    assert.ok(ccEvents.some((e) => e.tool === 'WebFetch' && e.detail === 'oauth.net/2/pkce/'))
    assert.ok(curEvents.some((e) => e.type === 'turn_start' && e.turn === 2))
    assert.ok(
      curEvents.some((e) => e.tool === 'Grep' && e.turn === 1 && e.detail === '"export const" src'),
    )
    assert.ok(curEvents.some((e) => e.tool === 'Shell' && e.turn === 2))

    const snap = loadTuiSnapshot({ cwd: repo, nowMs: Date.parse('2026-12-03T20:05:00Z') })
    let st = createInitialTuiState(snap, 'threads')
    // Cursor session is newer, so select Claude session via ↓.
    assert.equal(st.selectedId, 'multi-cur-1')

    // 3. Header de-squashing (4 lines) + neutral unread styling (no yellow ANSI).
    const coloredFrame = renderTuiFrame(st, 110, colors(true))
    assert.equal(coloredFrame.header.length, 4)
    assert.ok(coloredFrame.header[0]?.includes('reeval sessions'))
    assert.ok(coloredFrame.header[1]?.includes('Threads'))
    assert.ok(coloredFrame.header[1]?.includes('Overview'))
    assert.ok(coloredFrame.header[2]?.includes('Unread'))
    // Unread segment must not use yellow (\u001b[33m).
    // The segment after it (a token-totals warning, as the Cursor session has no usage export) is
    // its own.
    const unreadSegment =
      coloredFrame.header[2]?.slice(coloredFrame.header[2].indexOf('Unread')) ?? ''
    const unreadPart = unreadSegment.split('·')[0] ?? ''
    assert.ok(
      !unreadPart.includes('\u001b[33m'),
      `expected neutral styling for Unread, got ${JSON.stringify(unreadPart)}`,
    )

    // Footer uses reeval run arrow conventions.
    const plainFrame = renderTuiFrame(st, 110, colors(false))
    const plainFooter = plainFrame.footer.join('\n')
    assert.ok(plainFooter.includes('↑↓ move'))
    assert.ok(plainFooter.includes('→ open'))
    assert.ok(plainFooter.includes('← close'))

    // Explicit units on thread rows (never bare `2t` or `~123t`).
    const allCollapsedText = plainFrame.body.map((l) => l.text).join('\n')
    assert.ok(allCollapsedText.includes('2 turns'))
    assert.ok(allCollapsedText.includes('3 turns'))
    assert.ok(!/\b\d+t\b/.test(allCollapsedText), `found bare turn suffix in:\n${allCollapsedText}`)

    // 4. Arrow keybindings: ↓ selects Claude thread, → expands inline, second → opens full scrollable timeline,
    //    ← returns to expanded thread, second ← collapses.
    st = reduceTuiKey(st, { input: '', downArrow: true })
    assert.equal(st.selectedId, 'multi-cc-1')
    st = reduceTuiKey(st, { input: '', rightArrow: true })
    assert.equal(st.expandedIds.has('multi-cc-1'), true)
    assert.equal(st.detailSessionId, null)

    const expanded = renderTuiFrame(st, 110, colors(false))
    const expandedColored = renderTuiFrame(st, 110, colors(true))
    const expandedText = expanded.body.map((l) => l.text).join('\n')
    assert.ok(expandedText.includes('Context:'))
    assert.ok(expandedText.includes('✓ CLAUDE.md'))
    assert.ok(expandedText.includes('eager (~'))
    assert.ok(expandedText.includes('✓ docs/auth.md'))
    assert.ok(expandedText.includes('· docs/unused-guide.md'))
    assert.ok(expandedText.includes('… 1 more not loaded'))
    assert.ok(expandedText.includes('not loaded'))
    assert.ok(expandedText.includes('Skills:'))
    assert.ok(expandedText.includes('✓ ios-build'))
    assert.ok(expandedText.includes('· release'))
    assert.ok(expandedText.includes('1 read'))
    assert.ok(!expandedText.includes('Docs read:'))
    assert.ok(!expandedText.includes('Docs/Skills:'))
    assert.ok(!expandedText.includes('1x'))
    // Unread context rows must never use yellow warning ANSI.
    const unusedLine = expandedColored.body.find((l) => l.text.includes('docs/unused-guide.md'))
    assert.ok(unusedLine && !unusedLine.text.includes('\u001b[33m'))
    assert.ok(expandedText.includes('started '))
    assert.ok(expandedText.includes('→ open full scrollable timeline'))
    assert.ok(expanded.footer.join('\n').includes('→ timeline'))

    // Second → enters full scrollable timeline view.
    st = reduceTuiKey(st, { input: '', rightArrow: true })
    assert.equal(st.detailSessionId, 'multi-cc-1')
    const ccThread = [...snap.active, ...snap.historic].find((t) => t.sessionId === 'multi-cc-1')
    assert.ok(ccThread)
    const timelineEntries = buildTimelineEntries(ccThread)
    const turn2Divider = timelineEntries.find((e) => e.kind === 'turn_divider' && e.turn === 2)
    const turn3Divider = timelineEntries.find((e) => e.kind === 'turn_divider' && e.turn === 3)
    assert.ok(turn2Divider && turn2Divider.kind === 'turn_divider')
    assert.equal(turn2Divider.idleMs, 252_000)
    assert.ok(turn3Divider && turn3Divider.kind === 'turn_divider')
    assert.equal(turn3Divider.idleMs, 2_000)

    const detailTop = renderTuiFrame(st, 110, colors(false), 0, 22)
    const detailTopText = detailTop.body.map((l) => l.text).join('\n')
    assert.ok(
      !detailTopText.includes('earlier events'),
      'full timeline view must not drop earlier events',
    )
    assert.ok(detailTopText.includes('"OAuth" src *.ts'))
    assert.ok(detailTopText.includes('Turn 2'))
    assert.ok(detailTopText.includes('(after 4m 12s idle)'))
    assert.ok(detailTopText.includes('Turn 3'))
    assert.ok(
      !detailTopText.includes('(after 2s idle)'),
      'tiny idle gaps should omit idle parenthetical',
    )
    assert.ok(detailTopText.includes('11.0s'), 'actual per-event duration should render')
    assert.ok(detailTopText.includes('oauth.net/2/pkce/'))

    // Scroll to bottom with G and verify later events become visible.
    st = reduceTuiKey(st, { input: 'G', pageSize: 22 })
    assert.equal(st.timelineCursor, timelineEntries.length - 1)
    const detailBottom = renderTuiFrame(st, 110, colors(false), 0, 22)
    assert.ok(detailBottom.body.some((l) => l.text.includes(`of ${timelineEntries.length}`)))
    // Scroll back to top with g, step back with ← to expanded thread, then ← to collapse.
    st = reduceTuiKey(st, { input: 'g', pageSize: 22 })
    assert.equal(st.timelineCursor, 0)
    st = reduceTuiKey(st, { input: '', leftArrow: true })
    assert.equal(st.detailSessionId, null)
    assert.equal(st.expandedIds.has('multi-cc-1'), true)
    st = reduceTuiKey(st, { input: '', leftArrow: true })
    assert.equal(st.expandedIds.has('multi-cc-1'), false)

    // 5. Interactive Overview tab: structured tables, row expand/collapse, sort cycling, section jump.
    st = reduceTuiKey(st, { input: '', tab: true })
    assert.equal(st.tab, 'overview')
    const tables = buildOverviewTables(snap, st.overviewSort)
    assert.ok(tables.tools.length >= 4)
    assert.ok(tables.docs.some((d) => d.path === 'docs/auth.md'))
    assert.ok(tables.shell.some((s) => s.program === 'pnpm test'))
    assert.ok(tables.unread.some((u) => u.path === 'docs/unused-guide.md'))

    const ovFrame = renderTuiFrame(st, 110, colors(true), 0, 30)
    const ovPlain = renderTuiFrame(st, 110, colors(false), 0, 30)
      .body.map((l) => l.text)
      .join('\n')
    assert.ok(ovPlain.includes('[1] Tool breakdown'))
    assert.ok(ovPlain.includes('[2] Files & docs read'))
    assert.ok(ovPlain.includes('[3] Shell commands'))
    assert.ok(ovPlain.includes('[4] Unread context files'))
    assert.ok(ovPlain.includes('Avg dur'))
    assert.ok(ovPlain.includes('Max dur'))
    // Unread section heading must be neutral (no yellow ANSI).
    const unreadHeading = ovFrame.body.find((l) => l.text.includes('Unread context files'))
    assert.ok(unreadHeading && !unreadHeading.text.includes('\u001b[33m'))

    // Expand active tool row with →, verify detail line appears, collapse with ←.
    st = reduceTuiKey(st, { input: '', rightArrow: true })
    assert.equal(st.overviewExpandedKeys.size, 1)
    const ovExpanded = renderTuiFrame(st, 110, colors(false), 0, 30)
      .body.map((l) => l.text)
      .join('\n')
    assert.ok(ovExpanded.includes('Error rate'))
    st = reduceTuiKey(st, { input: '', leftArrow: true })
    assert.equal(st.overviewExpandedKeys.size, 0)

    // Cycle sort with s, jump to section 2 with '2', cycle its sort too.
    assert.equal(st.overviewSort.tools, 'calls')
    st = reduceTuiKey(st, { input: 's' })
    assert.equal(st.overviewSort.tools, 'errors')
    st = reduceTuiKey(st, { input: 's' })
    assert.equal(st.overviewSort.tools, 'duration')
    st = reduceTuiKey(st, { input: '2' })
    assert.equal(st.overviewSort.docs, 'reads')
    st = reduceTuiKey(st, { input: 's' })
    assert.equal(st.overviewSort.docs, 'tokens')
  })

  test('TUI follow-up: Cursor/Claude Grep variants, expandable timeline rows, and lowercase tool names', () => {
    // 1. Consistent lowercase tool name normalization.
    assert.equal(normalizeToolDisplayName('Read'), 'read')
    assert.equal(normalizeToolDisplayName(undefined, 'file_read'), 'read')
    assert.equal(normalizeToolDisplayName('StrReplace'), 'edit')
    assert.equal(normalizeToolDisplayName('afterFileEdit', 'file_edit'), 'edit')
    assert.equal(normalizeToolDisplayName('Shell'), 'shell')
    assert.equal(normalizeToolDisplayName('afterShellExecution', 'shell_exec'), 'shell')
    assert.equal(normalizeToolDisplayName('Bash'), 'bash')
    assert.equal(normalizeToolDisplayName('Grep'), 'grep')
    assert.equal(normalizeToolDisplayName('ripgrep'), 'grep')
    assert.equal(normalizeToolDisplayName('Glob'), 'glob')
    assert.equal(normalizeToolDisplayName('Skill', 'skill_load'), 'skill')
    assert.equal(normalizeToolDisplayName('WebSearch'), 'web_search')
    assert.equal(normalizeToolDisplayName('WebFetch'), 'web_fetch')
    assert.equal(normalizeToolDisplayName('Task'), 'task')
    assert.equal(normalizeToolDisplayName('MCP:GitHub:SearchCode'), 'mcp:github:searchcode')
    assert.equal(normalizeToolDisplayName('EnterPlanMode'), 'enter_plan_mode')

    // 2. summarizeToolDetail covers all Grep variants & argument keys.
    const repoRoot = '/tmp/grep-app'
    assert.equal(
      summarizeToolDetail(
        'rg',
        {
          regex: 'useEffect\\(',
          search: 'fallback',
          target_directory: '/tmp/grep-app/src',
          include: '*.tsx',
        },
        repoRoot,
      ),
      '"useEffect\\(" src *.tsx',
    )
    assert.equal(
      summarizeToolDetail(
        'ripgrep',
        { search: 'firebaseAuth', path: '/tmp/grep-app/packages/auth' },
        repoRoot,
      ),
      '"firebaseAuth" packages/auth',
    )
    assert.equal(
      summarizeToolDetail(
        'codebase_search',
        { query: 'how are hooks installed', target_directories: ['/tmp/grep-app/src/sessions'] },
        repoRoot,
      ),
      '"how are hooks installed" src/sessions',
    )

    // 3. Cursor postToolUse with JSON-string, double-encoded, and object tool_input + long shell command & ranged Read.
    const repo = makeTempRepo({
      'AGENTS.md': '# Repo\n',
      'src/index.ts': `${Array.from({ length: 220 }, (_, i) => `export const line${i} = ${i}`).join('\n')}\n`,
    })

    const longCmd =
      'pnpm --filter @react-native-firebase/auth test -- --runInBand --testPathPattern=oauth-pkce-refresh-token-flow-integration-spec'

    const b = cursorBubbles(Date.parse('2026-12-03T18:00:00Z'))
    writeCursorStore(h, [
      composer(
        'cur-detail-1',
        repo,
        [
          b.user(0),
          b.tool(
            1,
            'ripgrep_raw_search',
            { pattern: 'line42', path: join(repo, 'src'), glob: '*.ts' },
            {
              durationMs: 85,
            },
          ),
          b.tool(
            2,
            'codebase_search',
            { query: 'oauth token refresh', target_directories: [join(repo, 'src')] },
            { durationMs: 210 },
          ),
          // Ranged Read (lines 1-200).
          b.tool(
            3,
            'read_file_v2',
            { targetFile: join(repo, 'src/index.ts'), offset: 1, limit: 200 },
            {
              durationMs: 45,
            },
          ),
          // Failed Shell with long untruncated command and exit code 1.
          b.tool(
            15,
            'run_terminal_command_v2',
            { command: longCmd },
            { exitCode: 1, durationMs: 11_400 },
          ),
          b.agent(27),
        ],
        { model: 'composer-2.5', name: 'Inspect grep and expand timeline rows' },
      ),
    ])
    scan(repo)

    const db = openSessionsDb()
    const events = listSessionEvents(db, 'cur-detail-1')
    db.close()
    assert.ok(events.some((e) => e.tool === 'Grep' && e.detail === '"line42" src *.ts'))
    assert.ok(
      events.some((e) => e.tool === 'codebase_search' && e.detail === '"oauth token refresh" src'),
    )

    const snap = loadTuiSnapshot({ cwd: repo, nowMs: Date.parse('2026-12-03T18:01:00Z') })
    let st = createInitialTuiState(snap, 'threads')

    // Overview table uses consistent lowercase tool names (no uppercase Grep/Read/Shell).
    const tables = buildOverviewTables(snap, st.overviewSort)
    const toolNames = tables.tools.map((t) => t.tool)
    assert.ok(toolNames.includes('grep'))
    assert.ok(toolNames.includes('codebase_search'))
    assert.ok(toolNames.includes('read'))
    assert.ok(toolNames.includes('shell'))
    assert.ok(toolNames.every((name) => name === name.toLowerCase()))

    // Open thread -> verify Skills: is omitted when repo has no skills & no skills loaded, then open full timeline view.
    st = reduceTuiKey(st, { input: '', rightArrow: true })
    const expandedNoSkills = renderTuiFrame(st, 96, colors(false), 0, 22)
      .body.map((l) => l.text)
      .join('\n')
    assert.ok(expandedNoSkills.includes('Context:'))
    assert.ok(expandedNoSkills.includes('✓ AGENTS.md'))
    assert.ok(!expandedNoSkills.includes('Skills:'))

    st = reduceTuiKey(st, { input: '', rightArrow: true })
    assert.equal(st.detailSessionId, 'cur-detail-1')
    assert.equal(st.timelineCursor, 0)

    // Footer shows `↑↓ select  ·  → details  ·  ← back` on an unexpanded tool row.
    const collapsedDetail = renderTuiFrame(st, 96, colors(false), 0, 22)
    assert.ok(collapsedDetail.footer.join('\n').includes('↑↓ select'))
    assert.ok(collapsedDetail.footer.join('\n').includes('→ details'))
    assert.ok(collapsedDetail.footer.join('\n').includes('← back'))
    const collapsedBody = collapsedDetail.body.map((l) => l.text).join('\n')
    assert.ok(collapsedBody.includes('grep'))
    assert.ok(collapsedBody.includes('"line42" src *.ts'))
    assert.ok(!collapsedBody.includes('Grep'))

    // Expand row 0 (grep) with →: shows Args, Status ok, Duration 85ms, Turn 1, wall-clock Time.
    st = reduceTuiKey(st, { input: '', rightArrow: true })
    assert.equal(st.timelineExpandedIndices.has(0), true)
    const grepExpandedFrame = renderTuiFrame(st, 96, colors(false), 0, 22)
    assert.ok(grepExpandedFrame.footer.join('\n').includes('← close'))
    const grepExpandedText = grepExpandedFrame.body.map((l) => l.text).join('\n')
    assert.ok(grepExpandedText.includes('Args: "line42" src *.ts'))
    assert.ok(grepExpandedText.includes('Status ok'))
    assert.ok(grepExpandedText.includes('Duration 85ms'))
    assert.ok(grepExpandedText.includes('Turn 1'))
    assert.ok(grepExpandedText.includes('2026-12-03'))

    // Move to row 2 (read with lines 1–200) and expand with Enter.
    st = reduceTuiKey(st, { input: '', downArrow: true })
    st = reduceTuiKey(st, { input: '', downArrow: true })
    assert.equal(st.timelineCursor, 2)
    st = reduceTuiKey(st, { input: '', return: true })
    const readExpandedText = renderTuiFrame(st, 96, colors(false), 0, 26)
      .body.map((l) => l.text)
      .join('\n')
    assert.ok(readExpandedText.includes('Path: src/index.ts (lines 1–200)'))
    assert.ok(readExpandedText.includes('Duration 45ms'))

    // Move to row 3 (failed shell with long command) and expand with Space.
    st = reduceTuiKey(st, { input: '', downArrow: true })
    assert.equal(st.timelineCursor, 3)
    st = reduceTuiKey(st, { input: ' ' })
    const shellExpandedText = renderTuiFrame(st, 96, colors(false), 0, 26)
      .body.map((l) => l.text)
      .join('\n')
    assert.ok(shellExpandedText.includes('Command:'))
    assert.ok(shellExpandedText.includes('oauth-pkce-refresh-token-flow-integration-spec'))
    assert.ok(shellExpandedText.includes('Status failed (exit 1)'))
    assert.ok(shellExpandedText.includes('Duration 11.4s'))

    // Pressing ← collapses the selected expanded tool row FIRST (staying in full timeline view).
    st = reduceTuiKey(st, { input: '', leftArrow: true })
    assert.equal(st.detailSessionId, 'cur-detail-1')
    assert.equal(st.timelineExpandedIndices.has(3), false)

    // Pressing ← a SECOND time exits back to Threads list.
    st = reduceTuiKey(st, { input: '', leftArrow: true })
    assert.equal(st.detailSessionId, null)
    assert.equal(st.expandedIds.has('cur-detail-1'), true)
  })

  test('routes sessions to TUI only on TTY without --plain/--no-interactive/--markdown/--json', async () => {
    // shouldUseSessionsTui matrix.
    assert.equal(
      shouldUseSessionsTui(
        { plain: false, 'no-interactive': false, markdown: false, json: false },
        true,
      ),
      true,
    )
    assert.equal(
      shouldUseSessionsTui(
        { plain: true, 'no-interactive': false, markdown: false, json: false },
        true,
      ),
      false,
    )
    assert.equal(
      shouldUseSessionsTui(
        { plain: false, 'no-interactive': true, markdown: false, json: false },
        true,
      ),
      false,
    )
    assert.equal(
      shouldUseSessionsTui(
        { plain: false, 'no-interactive': false, markdown: true, json: false },
        true,
      ),
      false,
    )
    assert.equal(
      shouldUseSessionsTui(
        { plain: false, 'no-interactive': false, markdown: false, json: true },
        true,
      ),
      false,
    )
    assert.equal(
      shouldUseSessionsTui(
        { plain: false, 'no-interactive': false, markdown: false, json: false },
        false,
      ),
      false,
    )

    const repo = makeTempRepo({ 'AGENTS.md': '# Agents\n' })
    const out: string[] = []
    const fakeTtyIn = { isTTY: true } as unknown as NodeJS.ReadStream
    const fakeTtyOut = { isTTY: true } as unknown as NodeJS.WriteStream

    // `reeval sessions` on TTY launches TUI; --plain, --no-interactive, --markdown, --json bypass TUI cleanly.
    let tuiLaunched = false
    await sessionsCommand({}, [], {
      out: (s) => out.push(s),
      cwd: repo,
      stdin: fakeTtyIn,
      stdout: fakeTtyOut,
      launchTui: async () => {
        tuiLaunched = true
        return 0
      },
    })
    assert.equal(tuiLaunched, true)

    for (const bypassFlags of [
      { plain: true },
      { 'no-interactive': true },
      { markdown: true },
      { json: true },
    ] as const) {
      let captured = ''
      tuiLaunched = false
      await sessionsCommand(bypassFlags, [], {
        out: (s) => {
          captured = s
        },
        cwd: repo,
        stdin: fakeTtyIn,
        stdout: fakeTtyOut,
        launchTui: async () => {
          tuiLaunched = true
          return 0
        },
      })
      assert.equal(tuiLaunched, false)
      assert.ok(captured.length > 0)
      if ('plain' in bypassFlags || 'no-interactive' in bypassFlags) {
        assert.ok(captured.startsWith('reeval sessions'))
        assert.equal(captured.includes('reeval sessions report'), false)
      }
      if ('markdown' in bypassFlags) {
        assert.ok(captured.startsWith('# reeval sessions'))
      }
    }

    // `sessions init` is gone: sessions are read from disk with nothing to install.
    await assert.rejects(
      sessionsCommand({}, ['init'], { out: (s) => out.push(s), cwd: repo }),
      /Unknown command "sessions init"/,
    )
  })

  test('supports --plain, --plain --verbose (-v), --markdown, --json, and --json --verbose with aligned tables and lowercase tool names', async () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Repo guide\nRead [Guide](docs/guide.md).\n'.repeat(20),
      'docs/guide.md': '# Guide\nDetails here.\n'.repeat(30),
      'docs/unused.md': '# Unused doc\nNot read in this session.\n'.repeat(30),
      '.agents/skills/build-check/SKILL.md': '# Build Check\nRun build.\n'.repeat(20),
      '.agents/skills/unused-skill/SKILL.md': '# Unused Skill\nNothing.\n'.repeat(20),
      'src/app.ts': 'export const app = 1\n',
    })

    const fakeGhToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234'

    // Turn 1: grep (with a secret to redact), read doc & skill; turn 2: edit file, shell command.
    const b = cursorBubbles(Date.parse('2026-12-03T14:00:00Z'))
    writeCursorStore(h, [
      composer(
        'sess-verbose-01',
        repo,
        [
          b.user(1),
          b.tool(
            2,
            'ripgrep_raw_search',
            { pattern: `API_KEY=${fakeGhToken}`, path: 'src' },
            {
              durationMs: 420,
            },
          ),
          b.tool(
            3,
            'read_file_v2',
            { targetFile: join(repo, 'docs/guide.md') },
            { durationMs: 180 },
          ),
          b.tool(
            4,
            'read_file_v2',
            { targetFile: join(repo, '.agents/skills/build-check/SKILL.md') },
            { durationMs: 150 },
          ),
          b.user(10),
          b.tool(11, 'edit_file_v2', { relativeWorkspacePath: 'src/app.ts' }, { durationMs: 210 }),
          b.tool(
            13,
            'run_terminal_command_v2',
            { command: `pnpm test --token=${fakeGhToken}` },
            {
              exitCode: 0,
              durationMs: 2_300,
            },
          ),
          b.agent(20),
        ],
        { model: 'composer-2.5', name: 'Check docs and fix src/app.ts' },
      ),
    ])

    // 1. `--plain` (compact): header is `reeval sessions`, aligned tables, lowercase tools, no per-session timeline.
    const plainRes = await runSessionsCli(repo, ['sessions', '--plain'])
    assert.equal(plainRes.code, 0, plainRes.stderr)
    assert.ok(plainRes.stdout.startsWith('reeval sessions'))
    assert.equal(plainRes.stdout.includes('reeval sessions report'), false)
    assert.match(plainRes.stdout, /Tool breakdown\n {2}Tool\s+Calls\s+Errors\s+Avg dur\s+Max dur/)
    assert.match(plainRes.stdout, / {2}read\s+2\s+0/)
    assert.match(plainRes.stdout, / {2}grep\s+1\s+0\s+420ms\s+420ms/)
    assert.match(plainRes.stdout, / {2}edit\s+1\s+0\s+210ms\s+210ms/)
    assert.match(plainRes.stdout, / {2}shell\s+1\s+0\s+2\.3s\s+2\.3s/)
    assert.match(plainRes.stdout, /Shell commands\n {2}Program\s+Calls\s+Errors\s+Fail %\s+Max dur/)
    assert.match(plainRes.stdout, / {2}pnpm test\s+1\s+0\s+0%\s+2\.3s/)
    assert.match(plainRes.stdout, /Files & docs read\n {2}Path\s+Kind\s+Reads\s+Sessions\s+Est tok/)
    assert.ok(plainRes.stdout.includes('docs/guide.md'))
    assert.ok(plainRes.stdout.includes('Unread context files (0 reads across 1 session)'))
    assert.equal(plainRes.stdout.includes('Dead rules & skills'), false)
    assert.equal(plainRes.stdout.includes('Timeline:'), false)
    assert.equal(plainRes.stdout.includes(fakeGhToken), false)

    // 2. `--plain -v` / `--plain --verbose`: appends Sessions section with Context/Skills checklists & timeline.
    const plainVerboseRes = await runSessionsCli(repo, ['sessions', '--plain', '-v'])
    assert.equal(plainVerboseRes.code, 0, plainVerboseRes.stderr)
    assert.ok(plainVerboseRes.stdout.includes('Sessions (1)'))
    assert.ok(plainVerboseRes.stdout.includes('sess-verbose'))
    assert.ok(plainVerboseRes.stdout.includes('Context:'))
    assert.match(plainVerboseRes.stdout, /✓ AGENTS\.md\s+\(eager/)
    assert.match(plainVerboseRes.stdout, /✓ docs\/guide\.md\s+\(read 1x/)
    assert.ok(plainVerboseRes.stdout.includes('Skills:'))
    assert.match(plainVerboseRes.stdout, /✓ build-check\s+\(read 1x/)
    assert.match(plainVerboseRes.stdout, /○ unused-skill\s+\(unread/)
    assert.ok(plainVerboseRes.stdout.includes('Timeline:'))
    assert.match(plainVerboseRes.stdout, /─── Turn 1 · \d{2}:\d{2}:\d{2}/)
    assert.match(plainVerboseRes.stdout, /─── Turn 2 · \d{2}:\d{2}:\d{2}/)
    assert.match(plainVerboseRes.stdout, /\d{2}:\d{2}:\d{2}\s+✓\s+grep\b.*\[REDACTED\].*420ms/)
    assert.match(plainVerboseRes.stdout, /\d{2}:\d{2}:\d{2}\s+✓\s+read\b.*docs\/guide\.md.*180ms/)
    assert.match(plainVerboseRes.stdout, /\d{2}:\d{2}:\d{2}\s+✓\s+edit\b.*src\/app\.ts.*210ms/)
    assert.match(
      plainVerboseRes.stdout,
      /\d{2}:\d{2}:\d{2}\s+✓\s+shell\b.*pnpm test.*\[REDACTED\].*2\.3s/,
    )
    assert.equal(plainVerboseRes.stdout.includes(fakeGhToken), false)

    // 3. `--json` (compact): normalized lowercase tool names + session rollups, NO events/context/skills.
    const jsonRes = await runSessionsCli(repo, ['sessions', '--json'])
    assert.equal(jsonRes.code, 0, jsonRes.stderr)
    const compact = JSON.parse(jsonRes.stdout)
    assert.equal(compact.totalSessions, 1)
    assert.ok(compact.toolBreakdown.every((t: { tool: string }) => t.tool === t.tool.toLowerCase()))
    assert.ok(compact.toolBreakdown.some((t: { tool: string }) => t.tool === 'grep'))
    assert.ok(compact.toolBreakdown.some((t: { tool: string }) => t.tool === 'read'))
    assert.ok(compact.toolBreakdown.some((t: { tool: string }) => t.tool === 'edit'))
    assert.ok(compact.toolBreakdown.some((t: { tool: string }) => t.tool === 'shell'))
    assert.equal(compact.sessions.length, 1)
    assert.equal(compact.sessions[0].sessionId, 'sess-verbose-01')
    assert.equal(compact.sessions[0].events, undefined)
    assert.equal(compact.sessions[0].context, undefined)
    assert.equal(compact.sessions[0].skills, undefined)

    // 4. `--json --verbose`: includes per-session context, skills, and events timelines with lowercase tools.
    const jsonVerboseRes = await runSessionsCli(repo, ['sessions', '--json', '--verbose'])
    assert.equal(jsonVerboseRes.code, 0, jsonVerboseRes.stderr)
    const verboseJson = JSON.parse(jsonVerboseRes.stdout)
    assert.equal(verboseJson.sessions.length, 1)
    const sess = verboseJson.sessions[0]
    assert.ok(Array.isArray(sess.context) && sess.context.length > 0)
    assert.ok(Array.isArray(sess.skills) && sess.skills.length > 0)
    assert.ok(Array.isArray(sess.events) && sess.events.length > 0)
    assert.ok(
      sess.events
        .filter((e: { tool?: string }) => typeof e.tool === 'string')
        .every((e: { tool: string }) => e.tool === e.tool.toLowerCase()),
    )
    assert.ok(sess.events.some((e: { type: string }) => e.type === 'turn_start'))
    assert.equal(jsonVerboseRes.stdout.includes(fakeGhToken), false)

    // 5. `--markdown` and `--markdown --verbose`.
    const mdRes = await runSessionsCli(repo, ['sessions', '--markdown', '--verbose'])
    assert.equal(mdRes.code, 0, mdRes.stderr)
    assert.ok(mdRes.stdout.startsWith('# reeval sessions'))
    assert.ok(mdRes.stdout.includes('## Tool breakdown'))
    assert.ok(mdRes.stdout.includes('| Tool | Calls | Errors | Avg dur | Max dur |'))
    assert.ok(mdRes.stdout.includes('## Sessions (1)'))
    assert.ok(mdRes.stdout.includes('**Timeline:**'))
  })
})

describe('global sessions.db and linked git worktree support', () => {
  test('resolves global DB path via configDir(env), XDG_CONFIG_HOME, and REEVAL_SESSIONS_DB with 0700 dir, WAL, and busy_timeout=5000', () => {
    const xdgBase = mkdtempSync(join(tmpdir(), 'reeval-xdg-'))
    dirs.push(xdgBase)

    const envXdg: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: xdgBase }
    assert.equal(sessionsDbPath(envXdg), join(configDir(envXdg), 'sessions.db'))
    assert.equal(sessionsDbPath(envXdg), join(xdgBase, 'reeval', 'sessions.db'))

    const customDb = join(xdgBase, 'custom-dir', 'custom-sessions.db')
    assert.equal(
      sessionsDbPath({ XDG_CONFIG_HOME: xdgBase, REEVAL_SESSIONS_DB: customDb }),
      customDb,
    )

    const db = openSessionsDb(customDb)
    try {
      const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string }
      const busy = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number }
      assert.equal(journal.journal_mode?.toLowerCase(), 'wal')
      assert.equal(busy.timeout, 5000)
    } finally {
      db.close()
    }

    if (process.platform !== 'win32') {
      const mode = statSync(dirname(customDb)).mode & 0o777
      assert.equal(mode, 0o700)
    }

    // Reading sessions never writes `<repo>/.reeval/sessions.db` or touches `.gitignore`.
    const repo = makeTempRepo({ 'AGENTS.md': '# Repo\n' })
    const b = cursorBubbles(Date.parse('2026-12-04T09:00:00Z'))
    writeCursorStore(h, [composer('global-path-check', repo, [b.user(0), b.agent(5)])])
    assert.equal(scanSessions(repo, { env: h.env, home: h.home, dbPath: customDb }).read, 1)
    assert.equal(existsSync(join(repo, '.reeval', 'sessions.db')), false)
    assert.equal(existsSync(join(repo, '.gitignore')), false)
    const check = openSessionsDb(customDb)
    try {
      assert.ok(getSession(check, 'global-path-check'))
    } finally {
      check.close()
    }
  })

  test('isolates sessions across distinct repos sharing the same global DB', async () => {
    const repoA = makeTempRepo({ 'AGENTS.md': '# Repo A\n', 'src/a.ts': 'export const a = 1\n' })
    const repoB = makeTempRepo({ 'AGENTS.md': '# Repo B\n', 'src/b.ts': 'export const b = 2\n' })
    const a = cursorBubbles(Date.parse('2026-12-04T09:10:00Z'))
    const b = cursorBubbles(Date.parse('2026-12-04T09:11:00Z'))
    writeCursorStore(h, [
      composer('sess-repo-a', repoA, [a.user(1), a.agent(10)], { name: 'Work on repo A' }),
      composer('sess-repo-b', repoB, [b.user(1), b.agent(10)], { name: 'Work on repo B' }),
    ])
    const cc = claudeRows(Date.parse('2026-12-04T09:12:00Z'), repoB)
    writeClaudeSession(h, repoB, 'cc-repo-b', [
      cc.prompt(0, 'Claude in repo B'),
      cc.assistant(5, 'm1', []),
    ])

    const cliA = await runSessionsCli(repoA, ['sessions', '--json'])
    assert.equal(cliA.code, 0, cliA.stderr)
    const reportA = JSON.parse(cliA.stdout)
    assert.equal(reportA.totalSessions, 1)
    assert.equal(reportA.sessions.length, 1)
    assert.equal(reportA.sessions[0].sessionId, 'sess-repo-a')

    const cliB = await runSessionsCli(repoB, ['sessions', '--json'])
    assert.equal(cliB.code, 0, cliB.stderr)
    const reportB = JSON.parse(cliB.stdout)
    assert.equal(reportB.totalSessions, 2)
    assert.deepEqual(reportB.sessions.map((s: { sessionId: string }) => s.sessionId).sort(), [
      'cc-repo-b',
      'sess-repo-b',
    ])
  })

  test('collapses linked git worktrees to canonical repo_root, survives worktree deletion, and surfaces worktreePath', async () => {
    const mainRepo = makeTempRepo({
      'AGENTS.md': '# Main repo guide\nRead [Guide](docs/guide.md).\n'.repeat(15),
      'docs/guide.md': '# Guide\nShared docs.\n'.repeat(20),
      'src/app.ts': 'export const app = 1\n',
    })
    const canonicalMain = realpathSync(mainRepo)

    // Bare repo & non-git directory resolution checks.
    const bareDir = mkdtempSync(join(tmpdir(), 'reeval-bare-'))
    dirs.push(bareDir)
    execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' })
    assert.equal(resolveRepoRoot(bareDir), realpathSync(bareDir))

    const nonGitDir = mkdtempSync(join(tmpdir(), 'reeval-nongit-'))
    dirs.push(nonGitDir)
    assert.equal(resolveRepoRoot(nonGitDir), realpathSync(nonGitDir))

    // Create a real linked git worktree off `mainRepo`.
    const wtParent = mkdtempSync(join(tmpdir(), 'reeval-wt-parent-'))
    dirs.push(wtParent)
    const wtDir = join(wtParent, 'feat-worktree')
    execFileSync('git', ['worktree', 'add', '-b', 'feat/worktree-test', wtDir], {
      cwd: mainRepo,
      stdio: 'ignore',
    })
    const realWtDir = realpathSync(wtDir)

    assert.equal(resolveRepoRoot(mainRepo), canonicalMain)
    assert.equal(resolveRepoRoot(wtDir), canonicalMain)
    assert.equal(resolveRepoRoot(join(wtDir, 'src')), canonicalMain)
    assert.equal(resolveWorktreeRoot(wtDir), realWtDir)
    assert.equal(resolveWorktreeRoot(join(wtDir, 'src')), realWtDir)
    assert.notEqual(realWtDir, canonicalMain)

    // A session in the main checkout, and one inside the linked worktree (its file paths
    // normalized against the worktree), read while the worktree still exists.
    const main = cursorBubbles(Date.parse('2026-12-04T09:20:00Z'))
    const wt = cursorBubbles(Date.parse('2026-12-04T09:25:00Z'))
    writeCursorStore(h, [
      composer('sess-main-01', mainRepo, [main.user(1), main.agent(10)], {
        model: 'composer-2.5',
        name: 'Main checkout session',
      }),
      composer(
        'sess-wt-01',
        wtDir,
        [
          wt.user(1),
          wt.tool(
            2,
            'read_file_v2',
            { targetFile: join(wtDir, 'docs/guide.md') },
            { durationMs: 140 },
          ),
          wt.tool(3, 'edit_file_v2', { relativeWorkspacePath: 'src/app.ts' }, { durationMs: 180 }),
          wt.agent(10),
        ],
        {
          model: 'composer-2.5',
          name: 'Linked worktree feature edit',
          branch: 'feat/worktree-test',
        },
      ),
    ])
    assert.equal(scan(mainRepo).read, 2)

    // Delete the linked worktree completely.
    execFileSync('git', ['worktree', 'remove', '--force', wtDir], {
      cwd: mainRepo,
      stdio: 'ignore',
    })
    assert.equal(existsSync(wtDir), false)

    // From the main checkout, both sessions appear together and the worktree session survives deletion.
    const jsonRes = await runSessionsCli(mainRepo, ['sessions', '--json', '--verbose'])
    assert.equal(jsonRes.code, 0, jsonRes.stderr)
    const report = JSON.parse(jsonRes.stdout)
    assert.equal(report.repoRoot, canonicalMain)
    assert.equal(report.totalSessions, 2)
    const mainSess = report.sessions.find(
      (s: { sessionId: string }) => s.sessionId === 'sess-main-01',
    )
    const wtSess = report.sessions.find((s: { sessionId: string }) => s.sessionId === 'sess-wt-01')
    assert.ok(mainSess)
    assert.ok(wtSess)
    assert.equal(mainSess.worktreePath, undefined)
    assert.equal(wtSess.worktreePath, realWtDir)
    assert.equal(wtSess.gitBranch, 'feat/worktree-test')
    assert.ok(
      wtSess.events.some(
        (e: { type: string; path?: string }) =>
          e.type === 'file_read' && e.path === 'docs/guide.md',
      ),
    )
    assert.ok(
      wtSess.events.some(
        (e: { type: string; path?: string }) => e.type === 'file_edit' && e.path === 'src/app.ts',
      ),
    )

    // `--plain --verbose` shows `Worktree: <path>` for the linked worktree session only.
    const plainVerbose = await runSessionsCli(mainRepo, ['sessions', '--plain', '--verbose'])
    assert.equal(plainVerbose.code, 0, plainVerbose.stderr)
    assert.ok(plainVerbose.stdout.includes(`Worktree: ${realWtDir}`))
    assert.equal((plainVerbose.stdout.match(/Worktree:/g) ?? []).length, 1)

    // TUI session details also display the linked worktree path.
    const tuiSnap = loadTuiSnapshot({ cwd: mainRepo, nowMs: Date.parse('2026-12-04T10:30:00Z') })
    const tuiWt = tuiSnap.historic.find((t) => t.sessionId === 'sess-wt-01')
    assert.equal(tuiWt?.worktreePath, realWtDir)
    let state = createInitialTuiState(tuiSnap, 'threads')
    state = { ...state, selectedId: 'sess-wt-01', expandedIds: new Set(['sess-wt-01']) }
    const frame = renderTuiFrame(state, 120, colors(false, 0), 0, 30)
    const bodyText = frame.body.map((l) => l.text).join('\n')
    assert.ok(bodyText.includes('Worktree'))
    assert.ok(bodyText.includes('feat-worktree'))
  })
})

describe('git layout in linked worktrees', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

  function addWorktree(mainRepo: string, branch: string): string {
    const parent = mkdtempSync(join(tmpdir(), 'reeval-wt-'))
    dirs.push(parent)
    const wt = join(parent, 'wt')
    git(mainRepo, 'worktree', 'add', '-b', branch, wt)
    return wt
  }

  /** Runs `fn` with no `git` on PATH, so anything it resolves comes from the files on disk. */
  function withoutGit<T>(fn: () => T): T {
    const saved = process.env.PATH
    process.env.PATH = ''
    try {
      return fn()
    } finally {
      process.env.PATH = saved
    }
  }

  test('resolves roots and HEAD of a linked worktree from disk, with branch refs packed in the main repo', () => {
    const mainRepo = makeTempRepo({ 'a.txt': 'a\n' })
    const wt = addWorktree(mainRepo, 'feat/disk')
    git(mainRepo, 'pack-refs', '--all')
    const sha = git(wt, 'rev-parse', 'HEAD')
    const deep = join(wt, 'src', 'deep')
    mkdirSync(deep, { recursive: true })

    withoutGit(() => {
      assert.equal(resolveWorktreeRoot(deep), realpathSync(wt))
      assert.equal(resolveRepoRoot(deep), realpathSync(mainRepo))
      assert.deepEqual(readGitHead(realpathSync(wt)), { sha, branch: 'feat/disk' })
      assert.deepEqual(readGitHead(realpathSync(mainRepo)), { sha, branch: 'main' })
    })
  })

  test('a separate git dir is its own repo, and a bare repo worktree resolves to the bare repo', () => {
    const base = mkdtempSync(join(tmpdir(), 'reeval-layouts-'))
    dirs.push(base)
    const checkout = join(base, 'checkout')
    execFileSync(
      'git',
      ['init', '-b', 'main', '--separate-git-dir', join(base, 'gitdir'), checkout],
      {
        stdio: 'ignore',
      },
    )

    const source = makeTempRepo({ 'a.txt': 'a\n' })
    const bare = join(base, 'bare.git')
    execFileSync('git', ['clone', '-q', '--bare', source, bare], { stdio: 'ignore' })
    const bareWt = join(base, 'bare-wt')
    git(bare, 'worktree', 'add', bareWt, 'main')

    withoutGit(() => {
      assert.equal(resolveRepoRoot(checkout), realpathSync(checkout))
      assert.equal(resolveWorktreeRoot(checkout), realpathSync(checkout))
      assert.equal(resolveRepoRoot(bareWt), realpathSync(bare))
      assert.equal(resolveWorktreeRoot(bareWt), realpathSync(bareWt))
    })
  })

  test('the disk reader and the git fallback resolve the same checkout in every layout', () => {
    const mainRepo = makeTempRepo({ 'a.txt': 'a\n' })
    const wt = addWorktree(mainRepo, 'feat/parity')
    const base = mkdtempSync(join(tmpdir(), 'reeval-parity-'))
    dirs.push(base)
    const separate = join(base, 'separate')
    execFileSync(
      'git',
      ['init', '-b', 'main', '--separate-git-dir', join(base, 'gitdir'), separate],
      {
        stdio: 'ignore',
      },
    )
    const bare = join(base, 'bare.git')
    execFileSync('git', ['clone', '-q', '--bare', mainRepo, bare], { stdio: 'ignore' })
    const bareWt = join(base, 'bare-wt')
    git(bare, 'worktree', 'add', bareWt, 'main')
    const deep = join(wt, 'src', 'deep')
    mkdirSync(deep, { recursive: true })

    for (const dir of [mainRepo, wt, deep, separate, bareWt]) {
      const fromDisk = withoutGit(() => resolveCheckout(dir))
      assert.ok(fromDisk.gitDir, `disk reader found ${dir}`)
      assert.deepEqual(readCheckoutFromGit(realpathSync(dir)), fromDisk, dir)
    }
    const realBare = realpathSync(bare)
    assert.deepEqual(resolveCheckout(bare), {
      worktreeRoot: realBare,
      repoRoot: realBare,
      gitDir: realBare,
      commonDir: realBare,
    })
  })

  test('snapshotContext uses a resolved checkout as given instead of reading .git again', () => {
    const repo = makeTempRepo({ 'AGENTS.md': '# Guide\n' })
    const checkout = resolveCheckout(repo)
    const elsewhere = mkdtempSync(join(tmpdir(), 'reeval-elsewhere-'))
    dirs.push(elsewhere)
    const snap = withoutGit(() => snapshotContext({ ...checkout, repoRoot: elsewhere }))
    assert.equal(snap.repoRoot, elsewhere)
    assert.equal(snap.gitSha, git(repo, 'rev-parse', 'HEAD'))
    assert.equal(snapshotContext(repo).repoRoot, checkout.repoRoot)
  })

  test('normalizes non-existent file paths through symlinked repo roots (e.g. macOS /var -> /private/var)', () => {
    const repo = makeTempRepo({ 'AGENTS.md': '# Repo\n' })
    const linkParent = mkdtempSync(join(tmpdir(), 'reeval-symlink-'))
    dirs.push(linkParent)
    const symlinkRepo = join(linkParent, 'repo-link')
    symlinkSync(repo, symlinkRepo, 'dir')

    // Non-existent nested path passed via the symlink must still normalize relative to physical repoRoot.
    assert.equal(
      normalizeSessionPath(realpathSync(repo), join(symlinkRepo, 'docs/guide.mdx')),
      'docs/guide.mdx',
    )

    // End-to-end thrash check when tool edits reference non-existent paths through a symlinked repo root.
    // End-to-end thrash check when a conversation in the symlinked folder edits a non-existent path
    // through it.
    const b = cursorBubbles(Date.parse('2026-12-03T13:00:00Z'))
    writeCursorStore(h, [
      composer('sess-symlink-thrash', symlinkRepo, [
        b.user(1),
        ...[5, 10, 15].map((s) =>
          b.tool(s, 'edit_file_v2', { targetFile: join(symlinkRepo, 'docs/guide.mdx') }),
        ),
        b.agent(20),
      ]),
    ])

    const report = buildSessionsReport({ cwd: repo })
    assert.ok(
      report.thrashFiles.some((f) => f.path === 'docs/guide.mdx' && f.maxEditsInSession === 3),
    )
  })
})
