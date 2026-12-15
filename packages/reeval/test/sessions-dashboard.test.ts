// Tests for the `reeval sessions` TUI dashboard: boxes, grid and list navigation, opening a
// session from a box, and switching projects.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import stringWidth from 'string-width'
import { ran, searched } from '../src/grade/match.ts'
import { copyPromptNotice } from '../src/sessions/clipboard.ts'
import { defineSessionSpec } from '../src/sessions/define.ts'
import { findLaunchBins } from '../src/sessions/harness-profile.ts'
import type { Finding } from '../src/sessions/optimize.ts'
import {
  buildDashboardBoxes,
  DASHBOARD_BOX_ROWS,
  type DashboardState,
  dashboardFocusId,
  initialDashboardState,
  reduceDashboardKey,
  renderDashboardBox,
  renderDashboardLines,
} from '../src/sessions/tui-dashboard.ts'
import {
  applyTuiSnapshot,
  createInitialTuiState,
  fitHints,
  loadTuiSnapshot,
  reduceTuiKey,
  renderTuiFrame,
  type TuiSnapshot,
  type TuiState,
} from '../src/sessions/tui-model.ts'
import { colors, stripAnsi } from '../src/ui/colors.ts'
import { type SessionsHome, scan, sessionsHome, writeClaudeSession } from './support/sessions.ts'

const dirs: string[] = []
// Sessions price from the bundled table only: no fetch, and no models.dev copy from this machine.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
let savedDbEnv: string | undefined
let h: SessionsHome

beforeEach(() => {
  savedDbEnv = process.env.REEVAL_SESSIONS_DB
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-dashboard-db-'))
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

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-dashboard-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
}

/** Writes and scans a Claude Code session with one failing `gh` call in a 190s turn. */
function recordSession(repo: string, id: string, day: string): void {
  const rows = [
    {
      type: 'user',
      timestamp: `${day}T10:00:00Z`,
      message: { role: 'user', content: `task ${id}` },
    },
    {
      type: 'assistant',
      requestId: `${id}-r1`,
      timestamp: `${day}T10:00:05Z`,
      message: {
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000 },
        content: [
          {
            type: 'tool_use',
            id: `${id}-a`,
            name: 'Bash',
            input: { command: `gh pr view ${id.length} --repo acme/thing`, timeout: 300_000 },
          },
        ],
      },
    },
    {
      type: 'user',
      timestamp: `${day}T10:03:00Z`,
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
      timestamp: `${day}T10:03:10Z`,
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

const press = (st: TuiState, ...keys: Array<Parameters<typeof reduceTuiKey>[1]>): TuiState =>
  keys.reduce((s, k) => reduceTuiKey(s, { columns: 140, ...k }), st)

describe('dashboard boxes', () => {
  test('summarize sessions, friction, long turns and tokens from the report', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo() })
    const boxes = buildDashboardBoxes(snap.report)
    assert.deepEqual(
      boxes.map((b) => b.id),
      [
        'sessions',
        'friction',
        'thrash',
        'oneShot',
        'longTurns',
        'tokens',
        'context',
        'branches',
        'yield',
        'optimize',
        'specs',
      ],
    )
    const byId = Object.fromEntries(boxes.map((b) => [b.id, b]))

    assert.deepEqual(
      byId.sessions?.rows.map((r) => r.cells[0]),
      ['2026-12-02', '2026-12-01'],
    )
    assert.equal(byId.sessions?.rows[0]?.sessionId, 'sess-bbbb')
    assert.match(byId.sessions?.summary ?? '', /median 3m 10s active/)

    const friction = byId.friction?.rows[0]
    assert.equal(friction?.cells[2], 'gh pr view <arg> --repo <arg>')
    assert.equal(friction?.cells[1], '2')
    assert.equal(friction?.sessionId, 'sess-bbbb')
    assert.ok(friction?.detail.some((d) => d.startsWith('Error: GraphQL')))

    assert.equal(byId.longTurns?.rows.length, 2)
    assert.match(byId.longTurns?.summary ?? '', /fixed until 20 turns/)
    assert.equal(byId.tokens?.rows.length, 2)
    assert.equal(byId.tokens?.rows[0]?.share, 1, 'the heaviest session gets a full bar')
    assert.match(byId.tokens?.summary ?? '', /cache hit/)
    assert.equal(byId.thrash?.rows.length, 0)
  })

  test('the specs box rows each check; its list, the sessions that failed one', () => {
    const spec = defineSessionSpec({
      name: 'repo',
      checks: {
        'no-gh': { kind: 'forbidden', pass: (c) => ran(c, { program: 'gh' }) === 0 },
        'no-web': { kind: 'unnecessary', pass: (c) => searched(c) === 0 },
      },
    })
    const snap = loadTuiSnapshot({
      env: h.env,
      cwd: recordedRepo(),
      specs: [{ spec, file: 'evals/repo.session.ts' }],
      specErrors: [{ file: 'evals/broken.session.ts', message: 'Failed to load: boom' }],
    })
    const box = buildDashboardBoxes(snap.report).find((b) => b.id === 'specs')
    assert.ok(box)
    assert.equal(box.title, 'Session specs')
    assert.equal(box.summary, 'commission 2/2 (100%)  ·  omission 0/0 (0%)')
    assert.deepEqual(
      box.rows.map((r) => r.cells),
      [
        ['—', 'error', 'evals/broken.session.ts'],
        ['2/2', 'forbidden', 'no-gh'],
        ['0/0', 'unnecessary', 'no-web'],
      ],
    )
    assert.match(box.rows[2]?.detail.join('\n') ?? '', /2 not checkable/)
    assert.match(box.rows[2]?.detail.join('\n') ?? '', /web searches/)
    const list = box.list
    assert.deepEqual(
      list?.rows.map((r) => [r.cells[1], r.sessionId]),
      [
        ['error', null],
        ['no-gh', 'sess-bbbb'],
        ['no-gh', 'sess-aaaa'],
      ],
    )
    const boxes = buildDashboardBoxes(snap.report)
    const opened: DashboardState = {
      box: 'specs',
      open: 'specs',
      row: list?.rows[1]?.key ?? null,
      expanded: new Set(),
    }
    assert.deepEqual(reduceDashboardKey(opened, boxes, { input: '', return: true }), {
      kind: 'openSession',
      sessionId: 'sess-bbbb',
    })
  })

  test('show an empty message when there is nothing to report', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: makeRepo() })
    const lines = renderDashboardLines(
      initialDashboardState(),
      buildDashboardBoxes(snap.report),
      140,
      colors(false),
    ).map((l) => l.text)
    assert.ok(lines.some((l) => l.includes('No sessions recorded yet')))
    assert.ok(lines.some((l) => l.includes('No failure has recurred.')))
  })
})

describe('dashboard rendering', () => {
  for (const width of [140, 80]) {
    test(`grid lines fit a ${width}-column terminal`, () => {
      const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo() })
      const boxes = buildDashboardBoxes(snap.report)
      const lines = renderDashboardLines(initialDashboardState(), boxes, width, colors(false))
      for (const l of lines) {
        assert.ok(stripAnsi(l.text).length <= width, `too wide: ${l.text}`)
      }
      const perBox = DASHBOARD_BOX_ROWS + 4
      const rowsOfBoxes = width >= 110 ? 6 : 11
      assert.equal(lines.length, perBox * rowsOfBoxes)
      assert.ok(lines[0]?.text.includes('1 Session log'))
      // Colors on: same visible layout.
      const colored = renderDashboardLines(initialDashboardState(), boxes, width, colors(true))
      assert.deepEqual(
        colored.map((l) => stripAnsi(l.text)),
        lines.map((l) => l.text),
      )
    })
  }

  test('an opened box lists every row and expands details', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo() })
    const boxes = buildDashboardBoxes(snap.report)
    const state: DashboardState = {
      box: 'friction',
      open: 'friction',
      row: 'shell:gh pr view <arg> --repo <arg>:GraphQL: Could not resolve to a <value>',
      expanded: new Set([
        'shell:gh pr view <arg> --repo <arg>:GraphQL: Could not resolve to a <value>',
      ]),
    }
    const text = renderDashboardLines(state, boxes, 120, colors(false)).map((l) => l.text)
    assert.ok(text[0]?.includes('Friction'))
    assert.ok(text.some((l) => l.includes('❯') && l.includes('gh pr view <arg> --repo <arg>')))
    assert.ok(text.some((l) => l.includes('sessions: sess-bbb, sess-aaa')))
  })
})

describe('reduceDashboardKey', () => {
  // The suite body runs before `beforeEach` sets up a home and DB, so make its own.
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-dashboard-db-'))
  dirs.push(dbDir)
  const home = sessionsHome()
  dirs.push(home.home)
  const boxes = buildDashboardBoxes(
    loadTuiSnapshot({ env: home.env, cwd: makeRepo(), dbPath: join(dbDir, 'sessions.db') }).report,
  )
  const step = (s: DashboardState, key: Parameters<typeof reduceDashboardKey>[2]) => {
    const a = reduceDashboardKey(s, boxes, key)
    assert.equal(a.kind, 'state')
    return a.kind === 'state' ? a.state : s
  }

  test('moves around a two-column grid', () => {
    let s = initialDashboardState()
    s = step(s, { input: '', rightArrow: true, columns: 140 })
    assert.equal(s.box, 'friction')
    s = step(s, { input: '', rightArrow: true, columns: 140 })
    assert.equal(s.box, 'friction', 'no wrap past the right edge')
    s = step(s, { input: '', downArrow: true, columns: 140 })
    assert.equal(s.box, 'oneShot')
    s = step(s, { input: '', leftArrow: true, columns: 140 })
    assert.equal(s.box, 'thrash')
    s = step(s, { input: '', downArrow: true, columns: 140 })
    s = step(s, { input: '', downArrow: true, columns: 140 })
    s = step(s, { input: '', downArrow: true, columns: 140 })
    s = step(s, { input: '', downArrow: true, columns: 140 })
    s = step(s, { input: '', downArrow: true, columns: 140 })
    assert.equal(s.box, 'specs', 'stops at the last row')
    s = step(s, { input: '2', columns: 140 })
    assert.equal(s.box, 'friction')
  })

  test('moves one box at a time in a single column, where → opens', () => {
    let s = initialDashboardState()
    s = step(s, { input: '', downArrow: true, columns: 80 })
    assert.equal(s.box, 'friction')
    s = step(s, { input: '', rightArrow: true, columns: 80 })
    assert.equal(s.open, 'friction')
    s = step(s, { input: '', escape: true })
    assert.equal(s.open, null)
    assert.equal(s.box, 'friction')
  })
})

describe('dashboard in the TUI', () => {
  test('is the first tab and Tab cycles dashboard, threads, overview', () => {
    let st = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: makeRepo() }))
    assert.equal(st.tab, 'dashboard')
    st = press(st, { input: '', tab: true })
    assert.equal(st.tab, 'threads')
    st = press(st, { input: '', tab: true })
    assert.equal(st.tab, 'overview')
    st = press(st, { input: '', tab: true })
    assert.equal(st.tab, 'dashboard')
    const frame = renderTuiFrame(st, 140, colors(false))
    assert.ok(frame.header.some((l) => l.includes('▸ Dashboard')))
    assert.ok(frame.footer.some((l) => l.includes('p project')))
  })

  test('Enter on a row opens its session, and closing it returns to the dashboard', () => {
    let st = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: recordedRepo() }))
    st = press(st, { input: '2' }, { input: '', return: true })
    assert.equal(st.dashboard.open, 'friction')
    st = press(st, { input: '', return: true })
    assert.equal(st.tab, 'threads')
    assert.equal(st.detailSessionId, 'sess-bbbb')
    assert.equal(st.returnToDashboard, true)
    st = press(st, { input: '', escape: true })
    assert.equal(st.tab, 'dashboard')
    assert.equal(st.dashboard.open, 'friction', 'the opened box stays open')
    assert.equal(st.returnToDashboard, false)
  })

  test('a thread opened from the threads list does not jump to the dashboard', () => {
    let st = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: recordedRepo() }), 'threads')
    st = press(st, { input: '', rightArrow: true }, { input: '', rightArrow: true })
    assert.notEqual(st.detailSessionId, null)
    st = press(st, { input: '', escape: true })
    assert.equal(st.tab, 'threads')
  })

  test('p switches between projects with recorded sessions', () => {
    const a = recordedRepo()
    const b = makeRepo()
    recordSession(b, 'sess-cccc', '2026-12-03')
    let st = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: a }))
    assert.deepEqual(
      st.snapshot.projects.map((p) => [p.repoRoot, p.sessions]),
      [
        [b, 1],
        [a, 2],
      ],
    )
    st = press(st, { input: 'p' })
    assert.equal(st.projectPicker, a, 'the cursor starts on the current project')
    const picker = renderTuiFrame(st, 140, colors(false))
    assert.ok(picker.body.some((l) => l.text.includes(a) && l.text.includes('● current')))
    st = press(st, { input: '', return: true })
    assert.equal(st.requestedRepoRoot, null, 'choosing the current project is a no-op')
    st = press(st, { input: 'p' }, { input: '', upArrow: true }, { input: '', return: true })
    assert.equal(st.projectPicker, null)
    assert.equal(st.requestedRepoRoot, b)
    st = press(st, { input: 'p' }, { input: '', escape: true })
    assert.equal(st.projectPicker, null)

    const switched = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: b }))
    assert.equal(switched.snapshot.repoRoot, b)
    assert.equal(switched.snapshot.report.totalSessions, 1)
  })
})

describe('dashboard review fixes', () => {
  test('wide characters keep every grid line within the terminal width', () => {
    const repo = makeRepo()
    recordSession(repo, 'sess-wide', '2026-12-01')
    const snap = loadTuiSnapshot({ env: h.env, cwd: repo })
    const report = {
      ...snap.report,
      sessions: snap.report.sessions.map((s) => ({
        ...s,
        title: '修复登录页面的错误 🚀🚀 并更新文档',
      })),
      insights: {
        ...snap.report.insights,
        tokens: {
          ...snap.report.insights.tokens,
          topSessions: snap.report.insights.tokens.topSessions.map((s) => ({
            ...s,
            title: '修复登录页面的错误 🚀🚀 并更新文档和测试用例',
          })),
        },
      },
    }
    const boxes = buildDashboardBoxes(report)
    for (const width of [80, 110, 140]) {
      for (const l of renderDashboardLines(initialDashboardState(), boxes, width, colors(true))) {
        assert.ok(stringWidth(l.text) <= width, `${width}: ${stripAnsi(l.text)}`)
      }
      const open: DashboardState = { ...initialDashboardState(), box: 'sessions', open: 'sessions' }
      for (const l of renderDashboardLines(open, boxes, width, colors(true))) {
        assert.ok(stringWidth(l.text) <= width, `list ${width}: ${stripAnsi(l.text)}`)
      }
    }
  })

  test('a zero share draws no bar block', () => {
    const box = {
      id: 'tokens' as const,
      title: 'Token usage',
      summary: '',
      empty: '',
      headers: ['Cost'],
      numeric: [true],
      rows: [
        { key: 'a', cells: ['$1'], detail: [], sessionId: null, share: 1 },
        { key: 'b', cells: ['$0'], detail: [], sessionId: null, share: 0 },
      ],
    }
    const lines = renderDashboardBox(box, 40, false, colors(false), 0)
    assert.ok(lines.some((l) => l.includes('████████ ')))
    assert.ok(lines.some((l) => l.includes('░░░░░░░░ ')))
  })

  test('the session log lists one row per session, and Enter opens that session', () => {
    let st = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: recordedRepo() }))
    st = press(st, { input: '', return: true })
    assert.equal(st.dashboard.open, 'sessions')
    assert.equal(st.dashboard.row, 'sess-bbbb')
    st = press(st, { input: '', downArrow: true })
    assert.equal(st.dashboard.row, 'sess-aaaa')
    st = press(st, { input: '', return: true })
    assert.equal(st.detailSessionId, 'sess-aaaa')
  })

  test("the session log's +N more counts day rows left out, not sessions", () => {
    const repo = makeRepo()
    for (let i = 0; i < DASHBOARD_BOX_ROWS + 2; i++) {
      recordSession(repo, `sess-same-day-${i}`, '2026-12-01')
    }
    recordSession(repo, 'sess-next-day', '2026-12-02')
    const box = buildDashboardBoxes(loadTuiSnapshot({ env: h.env, cwd: repo }).report).find(
      (b) => b.id === 'sessions',
    )
    assert.ok(box)
    assert.equal(box.rows.length, 2, 'two days')
    const bottom = renderDashboardBox(box, 80, false, colors(false), 0).at(-1) ?? ''
    assert.doesNotMatch(bottom, /more/, bottom)

    for (let d = 3; d <= DASHBOARD_BOX_ROWS + 4; d++) {
      recordSession(repo, `sess-day-${d}`, `2026-12-${String(d).padStart(2, '0')}`)
    }
    const days = buildDashboardBoxes(loadTuiSnapshot({ env: h.env, cwd: repo }).report).find(
      (b) => b.id === 'sessions',
    )
    assert.ok(days)
    const last = renderDashboardBox(days, 80, false, colors(false), 0).at(-1) ?? ''
    assert.match(last, new RegExp(`\\+${days.rows.length - DASHBOARD_BOX_ROWS} more`), last)
  })

  test('the selection and expanded rows follow their items when rows reorder', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo() })
    let st = createInitialTuiState(snap)
    st = press(st, { input: '6' }, { input: '', return: true }, { input: '', downArrow: true })
    const selected = st.dashboard.row
    st = press(st, { input: '', rightArrow: true })
    assert.ok(selected && st.dashboard.expanded.has(selected))
    const reordered: TuiSnapshot = {
      ...snap,
      report: {
        ...snap.report,
        insights: {
          ...snap.report.insights,
          tokens: {
            ...snap.report.insights.tokens,
            topSessions: [...snap.report.insights.tokens.topSessions].reverse(),
          },
        },
      },
    }
    st = applyTuiSnapshot(st, reordered)
    const boxes = buildDashboardBoxes(st.snapshot.report)
    assert.equal(dashboardFocusId(st.dashboard, boxes), `row:${selected}`)
    const text = renderTuiFrame(st, 140, colors(false)).body.map((l) => l.text)
    const pointer = text.findIndex((l) => l.includes('❯'))
    assert.ok(text[pointer + 1]?.includes(selected?.slice(0, 8) ?? '?'), 'details stay under it')
  })

  test('Esc and ← collapse an expanded row before closing the list', () => {
    let st = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: recordedRepo() }))
    st = press(st, { input: '2' }, { input: '', return: true }, { input: '', rightArrow: true })
    assert.equal(st.dashboard.expanded.size, 1)
    st = press(st, { input: '', escape: true })
    assert.equal(st.dashboard.expanded.size, 0)
    assert.equal(st.dashboard.open, 'friction')
    st = press(st, { input: 'l' }, { input: 'h' })
    assert.equal(st.dashboard.open, 'friction', 'h collapses first, like ←')
    st = press(st, { input: 'h' })
    assert.equal(st.dashboard.open, null)
  })

  test('/ inside a thread opened from the dashboard searches threads', () => {
    let st = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: recordedRepo() }))
    st = press(st, { input: '2' }, { input: '', return: true }, { input: '', return: true })
    assert.equal(st.detailSessionId, 'sess-bbbb')
    st = press(st, { input: '/' })
    assert.equal(st.tab, 'threads')
    assert.equal(st.searchActive, true)
    st = press(st, { input: 's' })
    assert.equal(st.tab, 'threads')
    assert.equal(st.searchQuery, 's')
  })

  test('the picker follows its repo when the list reorders, and p types while searching', () => {
    const a = recordedRepo()
    const b = makeRepo()
    recordSession(b, 'sess-cccc', '2026-12-03')
    let st = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: a }))
    st = press(st, { input: 'p' })
    assert.equal(st.projectPicker, a)
    st = applyTuiSnapshot(st, {
      ...st.snapshot,
      projects: [...st.snapshot.projects].reverse(),
    })
    st = press(st, { input: '', return: true })
    assert.equal(st.requestedRepoRoot, null, 'still on the current repo after the reorder')
    st = press(st, { input: 'p' }, { input: 'q' })
    assert.equal(st.quit, true)

    let search = createInitialTuiState(loadTuiSnapshot({ env: h.env, cwd: a }), 'threads')
    search = press(search, { input: '/' }, { input: 'p' })
    assert.equal(search.projectPicker, null)
    assert.equal(search.searchQuery, 'p')
  })
})

describe('opened rows offer only the keys that act on them', () => {
  const LONG_FIX =
    'Delete or archive skills nobody uses. If one should have been used, make its description say when, using the task words an agent would see in the prompt, ending here.'
  const finding = (id: string, agentPrompt: string | null): Finding =>
    ({
      id,
      rule: 'unread-skills',
      area: 'context',
      group: 'fix-now',
      severity: 'low',
      title: `finding ${id}`,
      detail: 'Some detail.',
      cost: { tokens: null, usd: null, timeMs: null, basis: 'estimated' },
      sessions: [],
      sessionCount: 0,
      files: [],
      commands: [],
      fixKind: agentPrompt ? 'judgment' : 'mechanical',
      fix: LONG_FIX,
      agentPrompt,
      evidence: [],
    }) as unknown as Finding

  /** A TUI state on the recorded repo whose Optimize box holds a mechanical then a judgment finding. */
  const withFindings = (): TuiState => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo() })
    const report = {
      ...snap.report,
      optimize: {
        ...snap.report.optimize,
        findings: [finding('mech', null), finding('judge', 'Read the transcripts.')],
      },
    }
    return createInitialTuiState({ ...snap, report })
  }

  test('p on an opened row without a prompt does not open the project picker', () => {
    let st = press(withFindings(), { input: 'o' }, { input: '', return: true })
    assert.equal(st.dashboard.open, 'optimize')
    assert.equal(st.dashboard.row, 'mech')
    st = press(st, { input: 'p' })
    assert.equal(st.projectPicker, null)
    assert.equal(st.pendingAct, null)
    const footer = stripAnsi(renderTuiFrame(st, 140, colors(false)).footer.at(-1) ?? '')
    assert.doesNotMatch(footer, /p project|p copy/)

    st = press(st, { input: '', downArrow: true }, { input: 'p' })
    assert.equal(st.projectPicker, null)
    assert.deepEqual(st.pendingAct, {
      type: 'copyPrompt',
      prompt: 'Read the transcripts.',
      harness: null,
    })
  })

  test('finding details wrap instead of cutting the fix', () => {
    for (const box of ['optimize', 'context'] as const) {
      const st = press(
        withFindings(),
        { input: box === 'optimize' ? 'o' : '7' },
        { input: '', return: true },
        { input: '', rightArrow: true },
      )
      assert.equal(st.dashboard.open, box)
      const body = renderTuiFrame(st, 100, colors(false)).body.map((l) => stripAnsi(l.text))
      assert.ok(
        body.every((l) => !l.includes('…')),
        `${box}: ${body.join('\n')}`,
      )
      assert.match(body.join(' '), /ending\s+here\./, box)
    }
  })

  test('0 and o reach the Optimize box, which the grid labels 0', () => {
    let s = initialDashboardState()
    const boxes = buildDashboardBoxes(withFindings().snapshot.report)
    const step = (key: Parameters<typeof reduceDashboardKey>[2]) => {
      const a = reduceDashboardKey(s, boxes, key)
      s = a.kind === 'state' ? a.state : s
    }
    step({ input: '0' })
    assert.equal(s.box, 'optimize')
    step({ input: '1' })
    assert.equal(s.box, 'sessions')
    step({ input: 'o' })
    assert.equal(s.box, 'optimize')
    const grid = renderDashboardLines(initialDashboardState(), boxes, 140, colors(false))
      .map((l) => l.text)
      .join('\n')
    assert.match(grid, / 0 Optimize /)
    assert.match(grid, /╭─ Session specs /)
    assert.doesNotMatch(grid, / 1[01] /)
  })

  test('Enter open session shows only on rows that open a session', () => {
    const optimize = press(withFindings(), { input: 'o' }, { input: '', return: true })
    const hint = (st: TuiState) =>
      stripAnsi(renderTuiFrame(st, 200, colors(false)).footer.at(-1) ?? '')
    assert.doesNotMatch(hint(optimize), /Enter open session/)

    const friction = press(withFindings(), { input: '2' }, { input: '', return: true })
    assert.match(hint(friction), /Enter open session/)

    const specs = press(
      withFindings(),
      { input: '9' },
      { input: '', downArrow: true },
      { input: '', return: true },
    )
    assert.equal(specs.dashboard.open, 'specs')
    assert.equal(specs.dashboard.row, null)
    assert.doesNotMatch(hint(specs), /Enter open session|→ details/)
  })

  test('the copy notice suggests a only when a can launch an agent', () => {
    assert.doesNotMatch(copyPromptNotice(null, null), /press a/)
    assert.match(copyPromptNotice(null, 'Cursor'), /press a to open Cursor with it/)
    assert.doesNotMatch(copyPromptNotice('pbcopy', 'Claude Code'), /press a/)
  })

  test('a narrow friction footer keeps q quit', () => {
    const hint = `↑↓ move  ·  → details  ·  p copy agent prompt  ·  a open in Claude Code  ·  f fixed  ·  x not a problem  ·  Enter open session  ·  ← back  ·  q quit`
    for (const room of [40, 78, 98]) {
      const fitted = fitHints(hint, room)
      assert.ok(stringWidth(fitted) <= room, `${room}: ${fitted}`)
      assert.match(fitted, /q quit$/)
    }
    const st = press(withFindings(), { input: '2' }, { input: '', return: true })
    const footer = stripAnsi(renderTuiFrame(st, 80, colors(false)).footer.at(-1) ?? '')
    assert.ok(stringWidth(footer) <= 80, footer)
    assert.match(footer, /q quit$/)
  })
})

describe('rows that belong to a finding act on it', () => {
  const finding = (over: Partial<Finding>): Finding =>
    ({
      rule: 'retry-loop',
      area: 'thrash',
      group: 'habits',
      severity: 'medium',
      title: 'a finding',
      detail: '',
      cost: { tokens: null, usd: null, timeMs: null, basis: 'measured' },
      sessions: [],
      sessionCount: 0,
      files: [],
      commands: [],
      fixKind: 'judgment',
      fix: 'Document what to check before rerunning.',
      agentPrompt: 'Read the evidence.',
      evidence: [],
      actions: [],
      ...over,
    }) as Finding

  test('a thrash row links its retry-loop finding, with its prompt and dismissal', () => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo() })
    const report = {
      ...snap.report,
      insights: {
        ...snap.report.insights,
        thrash: [
          {
            kind: 'retry_loop' as const,
            target: 'pnpm test',
            sessions: 2,
            occurrences: 3,
            maxRepeats: 4,
            sessionIds: ['sess-aaaa'],
            hint: 'Document what it should check before retrying.',
          },
          {
            kind: 'reread' as const,
            target: 'docs/a.md',
            sessions: 1,
            occurrences: 1,
            maxRepeats: 3,
            sessionIds: ['sess-bbbb'],
            hint: 'A hint.',
          },
        ],
      },
      optimize: {
        ...snap.report.optimize,
        findings: [
          finding({ id: 'retry-loop:pnpm test', title: '`pnpm test` rerun 4 times' }),
          finding({
            id: 'model-heavy-turns',
            rule: 'model-heavy-turns',
            sessions: [
              {
                sessionId: 'sess-bbbb',
                turn: 1,
                harness: 'claude-code',
                startedAt: '',
                transcriptPath: null,
              },
            ] as Finding['sessions'],
          }),
        ],
      },
    }
    const boxes = buildDashboardBoxes(report)
    const thrash = boxes.find((b) => b.id === 'thrash')
    const [loop, reread] = thrash?.rows ?? []
    assert.equal(loop?.prompt, 'Read the evidence.')
    assert.equal(loop?.dismissKey, 'retry-loop:pnpm test')
    assert.ok(loop?.detail.includes('Finding: `pnpm test` rerun 4 times'))
    assert.ok(loop?.detail.includes('Fix: Document what to check before rerunning.'))
    assert.equal(loop?.sessionId, 'sess-aaaa', 'Enter still opens the session')
    // A row with no finding keeps its metrics and offers no keys.
    assert.equal(reread?.prompt, undefined)
    assert.equal(reread?.dismissKey, undefined)

    const long = boxes.find((b) => b.id === 'longTurns')?.rows ?? []
    assert.ok(long.length, 'the recorded 190s turns are long')
    assert.equal(long.find((r) => r.key === 'sess-bbbb#1')?.dismissKey, 'model-heavy-turns')
    assert.equal(long.find((r) => r.key === 'sess-aaaa#1')?.dismissKey, undefined)

    const st = createInitialTuiState({ ...snap, report })
    const opened = press(st, { input: '3' }, { input: '', return: true })
    const footer = stripAnsi(renderTuiFrame(opened, 200, colors(false)).footer.at(-1) ?? '')
    assert.match(footer, /p copy agent prompt .* f fixed .* x not a problem/)
    assert.deepEqual(press(opened, { input: 'f' }).pendingAct, {
      type: 'dismiss',
      key: 'retry-loop:pnpm test',
      reason: 'fixed',
    })
  })
})

describe('a opens the harness that recorded the finding', () => {
  const finding = (id: string, harness: 'claude-code' | 'cursor'): Finding =>
    ({
      id,
      rule: 'model-heavy-turns',
      area: 'time',
      group: 'habits',
      severity: 'medium',
      title: id,
      detail: '',
      cost: { tokens: null, usd: null, timeMs: null, basis: 'measured' },
      sessions: [{ sessionId: `${id}-s`, turn: 1, harness, startedAt: '', transcriptPath: null }],
      sessionCount: 1,
      files: [],
      commands: [],
      fixKind: 'judgment',
      fix: 'Do the thing.',
      agentPrompt: `prompt for ${id}`,
      evidence: [],
      actions: [],
    }) as unknown as Finding

  const state = (bins: TuiState['launchBins']): TuiState => {
    const snap = loadTuiSnapshot({ env: h.env, cwd: recordedRepo() })
    const report = {
      ...snap.report,
      optimize: {
        ...snap.report.optimize,
        findings: [finding('cursor-only', 'cursor'), finding('claude-only', 'claude-code')],
      },
    }
    const st = { ...createInitialTuiState({ ...snap, report }), launchBins: bins }
    return press(st, { input: 'o' }, { input: '', return: true })
  }
  const footer = (st: TuiState) =>
    stripAnsi(renderTuiFrame(st, 200, colors(false)).footer.at(-1) ?? '')

  test('a Cursor-only finding never starts claude, and hides a', () => {
    const st = state({ 'claude-code': 'claude' })
    assert.equal(st.dashboard.row, 'cursor-only')
    assert.doesNotMatch(footer(st), /a open in|ask claude/)
    assert.equal(press(st, { input: 'a' }).pendingAct, null)
    assert.deepEqual(press(st, { input: 'p' }).pendingAct, {
      type: 'copyPrompt',
      prompt: 'prompt for cursor-only',
      harness: null,
    })
  })

  test('a Claude Code finding starts claude when it is on PATH', () => {
    const st = press(state({ 'claude-code': 'claude' }), { input: '', downArrow: true })
    assert.equal(st.dashboard.row, 'claude-only')
    assert.match(footer(st), /a open in Claude Code/)
    assert.deepEqual(press(st, { input: 'a' }).pendingAct, {
      type: 'launchAgent',
      prompt: 'prompt for claude-only',
      harness: 'claude-code',
    })
    const off = press(state({}), { input: '', downArrow: true })
    assert.doesNotMatch(footer(off), /a open in/)
    assert.equal(press(off, { input: 'a' }).pendingAct, null)
  })

  test('Cursor has no launch command, so findLaunchBins never offers one', () => {
    assert.deepEqual(
      findLaunchBins(() => true),
      { 'claude-code': 'claude' },
    )
    assert.deepEqual(
      findLaunchBins(() => false),
      {},
    )
  })
})
