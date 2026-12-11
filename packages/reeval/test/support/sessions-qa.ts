// Fixture stores for the `reeval sessions` QA tests: Claude Code transcripts described as turns of
// tool steps, written under a temporary home, plus the env a spawned `reeval sessions` reads them with.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { type SessionsHome, sessionsHome, writeClaudeSession } from './sessions.ts'

export type Step =
  | {
      tool: 'Bash'
      command: string
      /** Claude Code's `is_error` on the result. */
      fail?: boolean
      /** The result's text; `Exit code 1\n…` for a failure when omitted. */
      output?: string
      secs?: number
      /** The call's `timeout` input; Claude Code's default is 2 minutes. */
      timeoutMs?: number
    }
  | {
      tool: 'Edit' | 'Read' | 'Write'
      /** Relative to the session's folder, or absolute. */
      file: string
      secs?: number
    }

export type Turn = {
  prompt: string
  steps: Step[]
  /** Idle time before the prompt, after the previous turn ended. */
  idleBeforeMs?: number
  /** A silent gap after the first step, as when the agent waited on something. */
  gapMs?: number
  /** Tokens per model call: input, output, cache read. */
  usage?: { input: number; output: number; cacheRead: number }
}

export type ClaudeSession = {
  id: string
  /** The folder the session ran in: the repo or one of its worktrees. */
  cwd: string
  startMs: number
  turns: Turn[]
  model?: string
  /** Written as Claude Code's cumulative `cost-state` row at the end, making the cost recorded. */
  recordedCostUsd?: number
  customTitle?: string
}

const iso = (ms: number) => new Date(ms).toISOString()

/** Claude Code transcript rows for `s`; returns the rows and when the session's last row was. */
export function claudeRows(s: ClaudeSession): { rows: unknown[]; endMs: number } {
  const rows: unknown[] = []
  const model = s.model ?? 'claude-opus-5-5'
  let t = s.startMs
  let req = 0
  let tool = 0
  const assistant = (content: unknown[], usage: Turn['usage']) => {
    const u = usage ?? { input: 1000, output: 200, cacheRead: 5000 }
    rows.push({
      type: 'assistant',
      requestId: `${s.id}-r${++req}`,
      timestamp: iso(t),
      message: {
        id: `${s.id}-m${req}`,
        role: 'assistant',
        model,
        usage: {
          input_tokens: u.input,
          output_tokens: u.output,
          cache_read_input_tokens: u.cacheRead,
        },
        content,
      },
    })
  }
  if (s.customTitle) rows.push({ type: 'custom-title', customTitle: s.customTitle })
  for (const [i, turn] of s.turns.entries()) {
    if (i > 0) t += turn.idleBeforeMs ?? 30_000
    rows.push({ type: 'user', timestamp: iso(t), message: { role: 'user', content: turn.prompt } })
    t += 2_000
    for (const [j, step] of turn.steps.entries()) {
      const id = `${s.id}-t${++tool}`
      const file =
        step.tool === 'Bash' ? '' : isAbsolute(step.file) ? step.file : join(s.cwd, step.file)
      const input =
        step.tool === 'Bash'
          ? { command: step.command, ...(step.timeoutMs ? { timeout: step.timeoutMs } : {}) }
          : step.tool === 'Edit'
            ? { file_path: file, old_string: 'a', new_string: 'b' }
            : step.tool === 'Write'
              ? { file_path: file, content: 'x' }
              : { file_path: file }
      assistant([{ type: 'tool_use', id, name: step.tool, input }], turn.usage)
      t += (step.secs ?? 3) * 1000
      const failed = step.tool === 'Bash' && step.fail === true
      const output =
        step.tool === 'Bash'
          ? (step.output ?? (failed ? 'Exit code 1\nError: it failed' : 'ok'))
          : 'done'
      rows.push({
        type: 'user',
        timestamp: iso(t),
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, is_error: failed, content: output }],
        },
      })
      t += 1_000
      if (j === 0 && turn.gapMs) t += turn.gapMs
    }
    assistant([{ type: 'text', text: 'Done.' }], turn.usage)
    t += 1_000
  }
  if (s.recordedCostUsd !== undefined) {
    rows.push({ type: 'cost-state', timestamp: iso(t), totalCostUSD: s.recordedCostUsd })
  }
  return { rows: rows.map((r) => ({ sessionId: s.id, cwd: s.cwd, ...(r as object) })), endMs: t }
}

export function writeSession(h: SessionsHome, s: ClaudeSession): string {
  return writeClaudeSession(h, s.cwd, s.id, claudeRows(s).rows)
}

export function makeRepo(dirs: string[], name = 'repo'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `reeval-qa-${name}-`)))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n\nRun `pnpm test` before you finish.\n')
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=qa@example.com', '-c', 'user.name=qa', 'add', '.'], {
    cwd: dir,
  })
  execFileSync(
    'git',
    ['-c', 'user.email=qa@example.com', '-c', 'user.name=qa', 'commit', '-q', '-m', 'init'],
    { cwd: dir },
  )
  return dir
}

export type QaHome = SessionsHome & { dbPath: string }

/**
 * A temporary home for a spawned `reeval sessions`: its own store, no price fetch, and colors on
 * (the TUI marks the focused box by color only).
 */
export function qaHome(dirs: string[]): QaHome {
  const h = sessionsHome()
  dirs.push(h.home)
  const dbPath = join(h.home, 'sessions.db')
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: h.home,
    TMPDIR: process.env.TMPDIR,
    LANG: 'en_US.UTF-8',
    CLAUDE_CONFIG_DIR: join(h.home, '.claude'),
    XDG_CONFIG_HOME: join(h.home, '.config'),
    XDG_CACHE_HOME: join(h.home, '.cache'),
    APPDATA: join(h.home, 'AppData', 'Roaming'),
    REEVAL_SESSIONS_DB: dbPath,
    REEVAL_SESSIONS_NO_PRICE_FETCH: '1',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  return { home: h.home, env, dbPath }
}

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/**
 * The main fixture: sessions spread over periods, a failure that recurs across sessions, an
 * edit/fail loop, one-shot and retried edit turns, a turn with a long idle gap, a recorded cost, a
 * model with no price, and a title with wide characters.
 */
export function richSessions(repo: string, nowMs: number): ClaudeSession[] {
  const ghFail: Step = {
    tool: 'Bash',
    command: 'gh pr view 12 --repo acme/thing',
    fail: true,
    output: 'Exit code 1\nGraphQL: Could not resolve to a PullRequest',
  }
  return [
    {
      id: 'qa-today-edit-loop',
      cwd: repo,
      // Five minutes before now: "Today" unless the test runs just after midnight.
      startMs: nowMs - 5 * MIN,
      recordedCostUsd: 1.25,
      turns: [
        {
          prompt: 'fix the login bug',
          steps: [
            { tool: 'Read', file: 'src/login.ts' },
            { tool: 'Edit', file: 'src/login.ts' },
            { tool: 'Bash', command: 'pnpm test', fail: true },
            { tool: 'Edit', file: 'src/login.ts' },
            { tool: 'Bash', command: 'pnpm test', fail: true },
            { tool: 'Edit', file: 'src/login.ts' },
            { tool: 'Bash', command: 'pnpm test', fail: true },
            { tool: 'Edit', file: 'src/login.ts' },
            { tool: 'Bash', command: 'pnpm test' },
          ],
        },
        { prompt: 'check the PR', steps: [ghFail] },
      ],
    },
    {
      id: 'qa-3d-wide-title',
      cwd: repo,
      startMs: nowMs - 3 * DAY,
      turns: [
        {
          prompt: '修复登录页面的错误 🚀 and 👨‍👩‍👧 family emoji in the title',
          steps: [
            ghFail,
            { tool: 'Edit', file: 'src/a.ts' },
            { tool: 'Bash', command: 'pnpm test' },
          ],
        },
        {
          prompt: 'read the CI log',
          // A successful command whose output only mentions an exit code.
          steps: [
            {
              tool: 'Bash',
              command: 'gh run view 99 --log',
              output: 'build  ##[error]Process completed with exit code 1.',
            },
          ],
        },
      ],
    },
    {
      id: 'qa-20d-unpriced',
      cwd: repo,
      startMs: nowMs - 20 * DAY,
      model: 'acme-unknown-model-1',
      turns: [{ prompt: 'refactor utils', steps: [{ tool: 'Edit', file: 'src/utils.ts' }] }],
    },
    {
      id: 'qa-45d-idle-gap',
      cwd: repo,
      startMs: nowMs - 45 * DAY,
      turns: [
        {
          prompt: 'run the slow migration',
          gapMs: 9 * HOUR,
          steps: [
            { tool: 'Bash', command: 'pnpm migrate', secs: 200, timeoutMs: 600_000 },
            { tool: 'Bash', command: 'pnpm migrate --verify', secs: 30 },
          ],
        },
      ],
    },
  ]
}

/** A session of `turns` turns of three tool calls each, for load-time checks. */
export function hugeSession(repo: string, nowMs: number, turns: number): ClaudeSession {
  return {
    id: 'qa-huge',
    cwd: repo,
    startMs: nowMs - 2 * DAY,
    turns: Array.from({ length: turns }, (_, i) => ({
      prompt: `step ${i}`,
      idleBeforeMs: 5_000,
      steps: [
        { tool: 'Read', file: `src/f${i % 50}.ts` },
        { tool: 'Edit', file: `src/f${i % 50}.ts` },
        { tool: 'Bash', command: 'pnpm test', fail: i % 7 === 0 },
      ],
    })),
  }
}

/**
 * `count` sessions over the last `days` days, each of `turns` turns with reads, edits and shell
 * commands (some failing): a store like a busy repository's months of history.
 */
export function largeStore(
  repo: string,
  nowMs: number,
  count: number,
  turns = 12,
): ClaudeSession[] {
  const commands = ['pnpm test', 'pnpm lint', 'gh pr view 12', 'git status', 'rg describe src']
  return Array.from({ length: count }, (_, s) => ({
    id: `qa-large-${String(s).padStart(4, '0')}`,
    cwd: repo,
    startMs: nowMs - (s / count) * 60 * DAY - 2 * 3_600_000,
    turns: Array.from({ length: turns }, (_, i) => ({
      prompt: `task ${s} step ${i}`,
      idleBeforeMs: 30_000,
      usage: { input: 2_000, output: 300, cacheRead: 40_000 },
      steps: [
        { tool: 'Read', file: `src/m${(s + i) % 40}.ts` },
        { tool: 'Edit', file: `src/m${(s + i) % 40}.ts` },
        {
          tool: 'Bash',
          command: `${commands[(s + i) % commands.length]} --run ${i}`,
          fail: (s + i) % 5 === 0,
        },
      ],
    })),
  }))
}
