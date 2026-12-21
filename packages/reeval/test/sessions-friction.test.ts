// Tests for acting on a friction item: its detail shows the kept evidence (the real command, error
// and prompt) or falls back to the scrubbed template, a likely cause with fix options, the agent
// prompt `p` copies, and dismissals that hold until the failure recurs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { osc52 } from '../src/sessions/clipboard.ts'
import {
  dismissFinding,
  findingDismissalsPath,
  readFindingDismissals,
} from '../src/sessions/dismissals.ts'
import { findingPrompt } from '../src/sessions/finding-prompt.ts'
import {
  errorExcerpt,
  frictionDetailLines,
  frictionFinding,
  frictionGuidance,
  frictionRowKey,
} from '../src/sessions/friction.ts'
import { profilesOf } from '../src/sessions/harness-profile.ts'
import type { FrictionItem } from '../src/sessions/insights.ts'
import type { Finding } from '../src/sessions/optimize.ts'
import { formatSessionsMarkdown, formatSessionsReport } from '../src/sessions/report.ts'
import {
  buildDashboardBoxes,
  type DashboardState,
  renderDashboardLines,
  wrapLine,
} from '../src/sessions/tui-dashboard.ts'
import {
  createInitialTuiState,
  loadTuiSnapshot,
  reduceTuiKey,
  renderTuiFrame,
  type TuiState,
} from '../src/sessions/tui-model.ts'
import { colors } from '../src/ui/colors.ts'
import { type SessionsHome, scan, sessionsHome, writeClaudeSession } from './support/sessions.ts'

const dirs: string[] = []
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
let savedDbEnv: string | undefined
let dbPath: string
let h: SessionsHome

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-friction-db-'))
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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-friction-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
}

/** Node's output for a missing module: a code frame above the message. */
const MODULE_ERROR = (repo: string) =>
  [
    'Exit code 1',
    'node:internal/modules/esm/resolve:272',
    '    throw new ERR_MODULE_NOT_FOUND(',
    '          ^',
    '',
    `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${repo}/scripts/lib/util.mjs' imported from ${repo}/scripts/gen.mjs`,
    '    at finalizeResolution (node:internal/modules/esm/resolve:272:11)',
    '    at moduleResolve (node:internal/modules/esm/resolve:851:10)',
    '    at defaultResolve (node:internal/modules/esm/resolve:975:11)',
    '    at nextResolve (node:internal/modules/esm/hooks:748:28)',
    '',
    'Node.js v24.22.3',
  ].join('\n')

/** One session whose single turn runs `command` and gets `error` back. */
function recordFailure(
  repo: string,
  id: string,
  when: string,
  command: string,
  error: string,
  prompt = `regenerate the fixtures (${id})`,
): void {
  const at = (s: number) => new Date(Date.parse(when) + s * 1000).toISOString()
  const rows = [
    { type: 'user', timestamp: at(0), message: { role: 'user', content: prompt } },
    {
      type: 'assistant',
      requestId: `${id}-r1`,
      timestamp: at(5),
      message: {
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 1000, output_tokens: 200 },
        content: [{ type: 'tool_use', id: `${id}-a`, name: 'Bash', input: { command } }],
      },
    },
    {
      type: 'user',
      timestamp: at(9),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `${id}-a`, is_error: true, content: error }],
      },
    },
    {
      type: 'assistant',
      requestId: `${id}-r2`,
      timestamp: at(12),
      message: {
        role: 'assistant',
        usage: { input_tokens: 10, output_tokens: 20 },
        content: [{ type: 'text', text: 'The generator is missing a helper.' }],
      },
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

/** A repo where `node scripts/gen.mjs` failed with a missing module in two sessions. */
function moduleRepo(): string {
  const repo = makeRepo()
  recordFailure(
    repo,
    'sess-1111',
    '2026-12-01T10:00:00Z',
    'node scripts/gen.mjs',
    MODULE_ERROR(repo),
  )
  recordFailure(
    repo,
    'sess-2222',
    '2026-12-02T10:00:00Z',
    'node scripts/gen.mjs',
    MODULE_ERROR(repo),
  )
  return repo
}

const snapshotOf = (repo: string) => loadTuiSnapshot({ env: h.env, cwd: repo, dbPath })

function expandedFriction(st: TuiState): TuiState {
  return [{ input: '2' }, { input: '', return: true }, { input: '', rightArrow: true }].reduce(
    (s, k) => reduceTuiKey(s, { columns: 140, ...k }),
    st,
  )
}

describe('friction detail', () => {
  test('shows the kept command, error and prompt, with a cause and fix options', () => {
    const repo = moduleRepo()
    const snap = snapshotOf(repo)
    const item = snap.report.insights.friction[0] as FrictionItem
    assert.equal(item.failureKind, 'not_found')
    assert.ok(item.errorSig?.includes('<str>'), 'the grouping key stays a template')
    assert.equal(item.evidence?.sessionId, 'sess-2222', 'the newest failure')
    assert.equal(item.refs[0]?.turn, 1)

    const state: DashboardState = {
      box: 'friction',
      open: 'friction',
      row: frictionRowKey(item),
      expanded: new Set([frictionRowKey(item)]),
    }
    const text = renderDashboardLines(state, buildDashboardBoxes(snap.report), 160, colors(false))
      .map((l) => l.text)
      .join('\n')
    assert.match(text, /Ran: node scripts\/gen\.mjs/)
    assert.match(text, /Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module\s/)
    assert.match(text, /'[^']*\/scripts\/lib\/util\.mjs' imported from/)
    assert.match(text, /at finalizeResolution/)
    assert.doesNotMatch(text, /throw new ERR_MODULE_NOT_FOUND/, 'the code frame is skipped')
    assert.match(text, /Prompt: "regenerate the fixtures \(sess-2222\)" \(sess-222 turn 1\)/)
    assert.match(text, /Likely cause: A missing dependency or script/)
    assert.match(text, /1\. AGENTS\.md: /)
    assert.match(text, /2\. package\.json: /)
    assert.doesNotMatch(text, /No kept evidence/)
    const row = buildDashboardBoxes(snap.report).find((b) => b.id === 'friction')?.rows[0]
    assert.ok(row?.prompt, 'the row copies its finding’s prompt')
    assert.ok(row?.dismissKey)
  })

  test('keeps the raw error out of sessions.db', () => {
    moduleRepo()
    const stored = [dbPath, `${dbPath}-wal`]
      .filter(existsSync)
      .map((p) => readFileSync(p).toString('latin1'))
      .join('')
    assert.ok(stored.length > 0)
    assert.ok(!stored.includes('lib/util.mjs'))
    assert.ok(!stored.includes('ERR_MODULE_NOT_FOUND'))
  })

  test('falls back to the template and the evidence command when nothing was kept', () => {
    const repo = makeRepo()
    const error = 'Exit code 1\nGraphQL: Could not resolve to a PullRequest with the number of 9.'
    recordFailure(repo, 'sess-aaaa', '2026-12-01T10:00:00Z', 'gh pr view 9 --repo a/b', error)
    recordFailure(repo, 'sess-bbbb', '2026-12-02T10:00:00Z', 'gh pr view 7 --repo a/b', error)
    const snap = snapshotOf(repo)
    const item = snap.report.insights.friction[0] as FrictionItem
    assert.equal(item.evidence, null, 'an unclassified failure keeps no slice')
    const lines = buildDashboardBoxes(snap.report).find((b) => b.id === 'friction')?.rows[0]
      ?.detail as string[]
    assert.ok(lines.some((l) => l.startsWith('Error: GraphQL: Could not resolve')))
    assert.ok(
      lines.some((l) => l.includes('Try: reeval sessions evidence sess-bbbb#1')),
      lines.join('\n'),
    )
  })

  test('the plain and markdown reports show the kept text', () => {
    const repo = moduleRepo()
    const report = snapshotOf(repo).report
    const plain = formatSessionsReport(report)
    assert.match(plain, /1\. node gen\.mjs \[not_found\]/)
    assert.match(plain, /Error: Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module/)
    assert.match(plain, /Cannot find module '.*lib\/util\.mjs'/)
    assert.match(plain, /Options:/)
    const md = formatSessionsMarkdown(report)
    assert.match(md, /### 1\. `node gen\.mjs`/)
    assert.match(md, /````text\n {2}Error \[ERR_MODULE_NOT_FOUND\]/)
    assert.match(md, /- \*\*Likely cause:\*\*/)
  })
})

describe('guidance', () => {
  const base: FrictionItem = {
    kind: 'shell',
    fingerprint: 'gh pr merge <arg>',
    errorSig: 'Permission to use Bash with command <str> has been denied.',
    failureKind: 'denied',
    failures: 4,
    sessions: 2,
    days: 2,
    lastSeen: '2026-12-02T10:00:00Z',
    sampleCommand: 'gh pr merge 9',
    sessionIds: ['sess-2', 'sess-1'],
    refs: [
      { sessionId: 'sess-2', turn: 3, entryRef: 'toolu_2' },
      { sessionId: 'sess-1', turn: 1, entryRef: 'toolu_1' },
    ],
    hint: 'Refused by the harness.',
  }

  test('denied points at settings permissions, a deny rule, or dismissing it', () => {
    const g = frictionGuidance(base, [], ['claude-code'])
    assert.deepEqual(
      g.options.map((o) => o.target),
      ['.claude/settings.json', '.claude/settings.json + AGENTS.md', 'dismiss'],
    )
    assert.match(g.options[0]?.change ?? '', /"Bash\(gh pr merge \*\)" to permissions\.allow/)
  })

  test("denied leaves out optimize's permission fix, which the options already state", () => {
    const finding = {
      id: 'permission-denied:gh pr merge <arg>',
      rule: 'permission-denied',
      sessions: [],
      fixKind: 'mechanical',
      fix: 'If it is safe, add "Bash(gh pr merge *)" to permissions.allow in .claude/settings.json.',
      frictionKeys: [`shell\u0000${base.fingerprint}\u0000${base.errorSig}`],
    } as unknown as Finding
    const g = frictionGuidance(base, [finding])
    assert.equal(g.mechanical, null)
    assert.ok(!frictionDetailLines(base, [finding]).some((l) => l.startsWith('Fix:')))
    // Another kind keeps a mechanical fix, which names what the generic options can't.
    const notFound = {
      ...base,
      fingerprint: 'tsx <arg>',
      errorSig: 'tsx: command not found',
      failureKind: 'not_found' as const,
    }
    const cnf = {
      ...finding,
      id: 'command-not-found:tsx',
      rule: 'command-not-found',
      fix: 'Add to AGENTS.md: "Run tsx through `pnpm exec tsx`".',
      frictionKeys: [`shell\u0000tsx <arg>\u0000tsx: command not found`],
    } as unknown as Finding
    assert.equal(frictionGuidance(notFound, [cnf]).mechanical, cnf.fix)
  })

  test('check_failed says it is usually the task, shell_syntax offers the global file', () => {
    const check = frictionGuidance({
      ...base,
      fingerprint: 'pnpm test',
      failureKind: 'check_failed',
    })
    assert.match(check.cause, /usually that is the task itself/i)
    assert.equal(check.options[0]?.target, 'dismiss')
    const syntax = frictionGuidance({ ...base, failureKind: 'shell_syntax' }, [], ['claude-code'])
    assert.equal(syntax.options[0]?.target, '~/.claude/CLAUDE.md')
  })

  test('the agent prompt points at the evidence and asks for options before applying one', () => {
    const evidence = (id: string, turn: number) =>
      ({ command: `reeval sessions evidence ${id}#${turn}`, transcriptPath: null }) as never
    const prompt = findingPrompt({
      repoRoot: '/repo',
      id: 'recurring-failure:x',
      title: 'x failed',
      detail: 'Seen on 2 days.',
      fixKind: 'judgment',
      fix: 'Document it.',
      evidence: [evidence('sess-2', 3), evidence('sess-1', 1)],
      profiles: profilesOf(['claude-code']),
      ask: null,
      guidance: frictionGuidance(base, [], ['claude-code']),
    })
    assert.match(prompt, /`reeval sessions evidence sess-2#3`/)
    assert.match(prompt, /`reeval sessions evidence sess-1#1`/)
    assert.match(prompt, /Present 2 to 3 fix options, each naming the file it changes/)
    assert.match(prompt, /~\/\.claude\/CLAUDE\.md for habits that hold across repositories/)
    assert.match(prompt, /Wait for me to pick one, then apply only that one/)
    assert.match(prompt, /- \.claude\/settings\.json: If it is safe/)
    assert.doesNotMatch(prompt, /- dismiss:/)
    assert.match(prompt, /reeval sessions dismiss recurring-failure:x --reason fixed/)
  })

  test('a Cursor finding targets Cursor files, never Claude Code ones', () => {
    const g = frictionGuidance(base, [], ['cursor'])
    assert.deepEqual(
      g.options.map((o) => o.target),
      ['.cursor/permissions.json', '.cursor/permissions.json + AGENTS.md', 'dismiss'],
    )
    assert.match(g.options[0]?.change ?? '', /"gh pr merge" to terminalAllowlist/)
    const prompt = findingPrompt({
      repoRoot: '/repo',
      id: 'recurring-failure:x',
      title: 'x failed',
      detail: '',
      fixKind: 'judgment',
      fix: 'Document it.',
      evidence: [
        { command: 'reeval sessions evidence c1#2', transcriptPath: 'cursor:c1' } as never,
      ],
      profiles: profilesOf(['cursor']),
      ask: null,
      guidance: g,
    })
    assert.doesNotMatch(prompt, /\.claude|CLAUDE\.md for/)
    assert.match(prompt, /Cursor settings, under Rules for habits/)
    assert.doesNotMatch(prompt, /transcript: cursor:/)
  })

  test('wrapLine wraps at spaces and indents continuations under the label', () => {
    const lines = wrapLine('Likely cause: one two three four five six seven', 30)
    assert.deepEqual(lines, [
      'Likely cause: one two three',
      '              four five six',
      '              seven',
    ])
    assert.deepEqual(wrapLine('short', 24), ['short'])
  })

  test('the error excerpt starts at the line its template came from', () => {
    const text = MODULE_ERROR('/repo')
    const lines = errorExcerpt(
      text,
      'Error [<value>]: Cannot find module <str> imported from <path>',
    )
    assert.equal(lines.length, 4)
    assert.match(lines[0] ?? '', /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '\/repo/)
    assert.match(lines[1] ?? '', /at finalizeResolution/)
    // No template: the first line that reads as an error, past `Exit code 1`.
    assert.match(errorExcerpt(text, null)[0] ?? '', /^Error \[ERR_MODULE_NOT_FOUND\]/)
    // Nothing reads as an error: from the top.
    assert.deepEqual(errorExcerpt('one\ntwo', null), ['one', 'two'])
  })

  test('osc52 base64-encodes the text', () => {
    assert.equal(osc52('hi'), '\x1b]52;c;aGk=\x07')
  })
})

describe('row actions in the TUI', () => {
  test('p copies the agent prompt on a friction row instead of opening the project switcher', () => {
    const repo = moduleRepo()
    let st = expandedFriction(createInitialTuiState(snapshotOf(repo)))
    assert.equal(st.dashboard.open, 'friction')
    st = reduceTuiKey(st, { input: 'p', columns: 140 })
    assert.equal(st.projectPicker, null)
    assert.equal(st.pendingAct?.type, 'copyPrompt')
    const prompt = st.pendingAct?.type === 'copyPrompt' ? st.pendingAct.prompt : ''
    assert.match(prompt, /reeval sessions evidence sess-2222#1/)
    assert.match(prompt, /Likely cause: A missing dependency or script/)
    assert.ok(!prompt.includes('lib/util.mjs'), 'the prompt points at the evidence, not quote it')

    const frame = renderTuiFrame(
      { ...st, notice: 'Agent prompt copied (pbcopy).' },
      160,
      colors(false),
    )
    assert.ok(frame.footer.some((l) => l.includes('Agent prompt copied')))
    assert.ok(frame.footer.some((l) => l.includes('p copy agent prompt')))
    const next = reduceTuiKey(
      { ...st, pendingAct: null, notice: 'x' },
      { input: 'j', columns: 140 },
    )
    assert.equal(next.notice, null, 'the notice clears on the next key')
  })

  test('a launches the recording harness when its CLI is on PATH, f and x dismiss', () => {
    const repo = moduleRepo()
    const st = expandedFriction(createInitialTuiState(snapshotOf(repo)))
    assert.equal(reduceTuiKey(st, { input: 'a' }).pendingAct, null, 'no CLI found, no launch')
    const withClaude = { ...st, launchBins: { 'claude-code': 'claude' } }
    assert.deepEqual(reduceTuiKey(withClaude, { input: 'a' }).pendingAct, {
      type: 'launchAgent',
      prompt: buildDashboardBoxes(st.snapshot.report).find((b) => b.id === 'friction')?.rows[0]
        ?.prompt,
      harness: 'claude-code',
    })
    const fixed = reduceTuiKey(st, { input: 'f' }).pendingAct
    const notProblem = reduceTuiKey(st, { input: 'x' }).pendingAct
    assert.deepEqual(
      [
        fixed?.type === 'dismiss' && fixed.reason,
        notProblem?.type === 'dismiss' && notProblem.reason,
      ],
      ['fixed', 'not-a-problem'],
    )
  })

  test('p still opens the project switcher on the grid', () => {
    const repo = moduleRepo()
    const st = reduceTuiKey(createInitialTuiState(snapshotOf(repo)), { input: 'p' })
    assert.equal(st.projectPicker, repo)
    assert.equal(st.pendingAct, null)
  })
})

describe('dismissals', () => {
  test('hide a friction item with its finding, until it fails again', () => {
    const repo = moduleRepo()
    const before = snapshotOf(repo).report
    const item = before.insights.friction[0] as FrictionItem
    const finding = frictionFinding(item, before.optimize.findings)
    assert.ok(finding)
    dismissFinding(dbPath, repo, finding.id, 'fixed', '2026-12-03T00:00:00Z')
    assert.equal(readFindingDismissals(dbPath, repo).get(finding.id)?.reason, 'fixed')
    assert.equal(readFileSync(findingDismissalsPath(dbPath)).length > 0, true)

    let report = snapshotOf(repo).report
    assert.equal(report.insights.friction.length, 0)
    assert.equal(report.insights.frictionDismissed, 1)
    const key = `shell\u0000${item.fingerprint}\u0000${item.errorSig}`
    assert.ok(!report.optimize.findings.some((f) => f.frictionKeys?.includes(key)))
    assert.match(
      formatSessionsReport(report),
      /1 dismissed friction item hidden until it fails again/,
    )

    recordFailure(
      repo,
      'sess-3333',
      '2026-12-04T10:00:00Z',
      'node scripts/gen.mjs',
      MODULE_ERROR(repo),
    )
    report = snapshotOf(repo).report
    assert.equal(report.insights.friction.length, 1, 'back once it recurs')
    assert.equal(report.insights.frictionDismissed, 0)
    assert.ok(report.optimize.findings.some((f) => f.id === finding.id))
    assert.deepEqual(report.optimize.dismissed, [])
  })

  test('f on an Optimize row dismisses its finding, which no friction row covers', () => {
    const repo = moduleRepo()
    let st = createInitialTuiState(snapshotOf(repo))
    st = reduceTuiKey(st, { input: 'o', columns: 140 })
    st = reduceTuiKey(st, { input: '', return: true, columns: 140 })
    const row = st.dashboard.row
    assert.ok(row)
    st = reduceTuiKey(st, { input: 'x', columns: 140 })
    assert.deepEqual(st.pendingAct, { type: 'dismiss', key: row, reason: 'not-a-problem' })
    dismissFinding(dbPath, repo, row, 'not-a-problem')
    const report = snapshotOf(repo).report
    assert.ok(!report.optimize.findings.some((f) => f.id === row))
    assert.deepEqual(
      report.optimize.dismissed.map((d) => d.id),
      [row],
    )
  })
})
