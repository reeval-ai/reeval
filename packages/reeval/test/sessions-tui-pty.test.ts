// End-to-end checks of `reeval sessions` in a real pseudo-terminal: keys sent as a terminal sends
// them, the screen read back as a person sees it, and the TUI's numbers checked against `--json`
// and `--plain` for the same store. Runs the built CLI (`pnpm build` first).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { DASHBOARD_BOXES, DASHBOARD_TWO_COLUMN_WIDTH } from '../src/sessions/tui-dashboard.ts'
import { pkgRoot } from './helpers.ts'
import { scan, writeCursorStore } from './support/sessions.ts'
import {
  hugeSession,
  largeStore,
  makeRepo,
  type QaHome,
  qaHome,
  richSessions,
  writeSession,
} from './support/sessions-qa.ts'
import { KEYS, type PtyRun, runInPty, type Screen, treeCpuMs } from './support/tui-pty.ts'

const cli = join(pkgRoot, 'dist/cli.js')
const hasPython = spawnSync('python3', ['-c', 'import pty'], { stdio: 'ignore' }).status === 0
const skip =
  process.platform === 'win32'
    ? 'needs a POSIX pseudo-terminal'
    : !hasPython
      ? 'needs python3'
      : !existsSync(cli)
        ? 'needs dist/cli.js: run pnpm build'
        : false

const BOX_TITLES = [
  'Session log',
  'Friction',
  'Thrash',
  'One-shot rate',
  'Long turns',
  'Token usage',
  'Context',
  'By branch',
  'Yield',
  'Optimize',
  'Session specs',
] as const

const dirs: string[] = []
const runs: PtyRun[] = []

after(() => {
  for (const r of runs) r.kill()
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

type Report = {
  totalSessions: number
  totalToolCalls: number
  totalToolErrors: number
  totalCostUsd: number | null
  totalCostSource: string | null
  medianDurationMs: number | null
  toolBreakdown: Array<{ tool: string; calls: number; errors: number }>
  topShellPrograms: Array<{ program: string; calls: number; errors: number }>
  thrashFiles: Array<{ path: string }>
  warnings: string[]
  sessions: Array<{
    sessionId: string
    startedAt: string
    turns: number
    toolCalls: number
    toolErrors: number
    costUsd: number | null
  }>
  insights: {
    thresholds: { longTurnMs: number; longTurnBasis: string; turnsSampled: number }
    friction: unknown[]
    thrash: unknown[]
    longTurns: Array<{ sessionId: string; turn: number; toolErrors: number; activeMs: number }>
    tokens: { totalTokens: number; cacheHitPct: number }
    oneShot: { editTurns: number; uncheckedTurns: number; ratePct: number | null }
  }
}

function sessionsJson(h: QaHome, cwd: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const out = execFileSync(process.execPath, [cli, 'sessions', '--json', ...args], {
    cwd,
    env: { ...h.env, ...env },
  })
  return JSON.parse(out.toString()) as Report
}

function sessionsPlain(h: QaHome, cwd: string, args: string[] = []): string {
  return execFileSync(process.execPath, [cli, 'sessions', '--plain', ...args], {
    cwd,
    env: h.env,
  }).toString()
}

async function startTui(
  h: QaHome,
  cwd: string,
  size: { cols: number; rows: number },
  env: NodeJS.ProcessEnv = {},
  timeoutMs = 30_000,
): Promise<PtyRun> {
  const run = runInPty(process.execPath, [cli, 'sessions'], {
    ...size,
    cwd,
    env: { ...h.env, ...env },
  })
  runs.push(run)
  // The footer can be cut short on a narrow terminal, so wait for the tab line instead.
  await run.waitFor(/Threads \(\d+\)/, timeoutMs)
  await run.settle(300)
  return run
}

/**
 * Sends each key and waits for the TUI to draw again before the next. A busy TUI draws nothing
 * until it gets to the key, so a quiet screen alone doesn't mean the key was handled. A key that
 * changes nothing draws nothing either, so the wait gives up after a few seconds.
 */
async function press(run: PtyRun, ...keys: string[]): Promise<string> {
  for (const k of keys) {
    const before = run.raw().length
    run.send(k)
    await run.waitFor(() => run.raw().length > before, 3_000).catch(() => {})
    await run.settle(200)
  }
  return run.screen.text()
}

async function quit(run: PtyRun): Promise<void> {
  run.send('q')
  assert.equal(await run.exited, 0)
}

/** The number of the box drawn in the brand color, which marks the focused one. */
function focusedBox(screen: Screen): number | null {
  const focused: number[] = []
  for (const [i, title] of BOX_TITLES.entries()) {
    // Boxes 1-9 are labeled by their key, the tenth `0`, and later ones by title alone.
    const label = i < 9 ? `${i + 1} ${title}` : i === 9 ? `0 ${title}` : `╭─ ${title}`
    const at = screen.find(label)
    const col = at && label.startsWith('╭') ? at.col + 3 : at?.col
    if (at && col !== undefined && /(^|;)38;/.test(screen.attrAt(at.row, col))) {
      focused.push(i + 1)
    }
  }
  assert.ok(focused.length <= 1, `more than one box looks focused: ${focused}`)
  return focused[0] ?? null
}

/** The line holding `text`, or the empty string. */
const lineWith = (screen: string, text: string | RegExp) =>
  screen.split('\n').find((l) => (typeof text === 'string' ? l.includes(text) : text.test(l))) ?? ''

const compactNum = (n: number): string =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e4
        ? `${(n / 1e3).toFixed(1)}K`
        : n.toLocaleString('en-US')

const money = (n: number) => `$${n.toFixed(n >= 10 ? 2 : 3)}`

/** Lines between the header's rule and the footer's: the dashboard body. */
function bodyLines(screen: string): string[] {
  const lines = screen.split('\n')
  const rules = lines.flatMap((l, i) => (/^─{20,}$/.test(l) ? [i] : []))
  return lines.slice((rules[0] ?? -1) + 1, rules[1] ?? lines.length)
}

describe('reeval sessions in a terminal', { skip, concurrency: false }, () => {
  let h: QaHome
  let repo: string
  let other: string
  let json: Report

  before(() => {
    h = qaHome(dirs)
    repo = makeRepo(dirs, 'main')
    other = makeRepo(dirs, 'other')
    const gone = makeRepo(dirs, 'gone')
    const now = Date.now()
    for (const s of richSessions(repo, now)) writeSession(h, s)
    writeSession(h, {
      id: 'qa-other-project',
      cwd: other,
      startMs: now - 2 * 3_600_000,
      turns: [{ prompt: 'other project work', steps: [{ tool: 'Bash', command: 'ls' }] }],
    })
    writeSession(h, {
      id: 'qa-gone-project',
      cwd: gone,
      startMs: now - 3_600_000,
      turns: [{ prompt: 'work in a repo since deleted', steps: [] }],
    })
    scan(other, h, h.dbPath)
    scan(gone, h, h.dbPath)
    rmSync(gone, { recursive: true, force: true })
    json = sessionsJson(h, repo)
  })

  test('the fixture store has what the checks below expect', () => {
    assert.equal(
      BOX_TITLES.length,
      DASHBOARD_BOXES.length,
      'a box was added: name it in BOX_TITLES',
    )
    assert.equal(json.totalSessions, 4)
    assert.ok(json.insights.friction.length >= 1)
    assert.ok(json.insights.thrash.length >= 1)
    assert.ok(json.insights.longTurns.length >= 1, 'the turn with a 9h idle gap is still long')
    assert.equal(json.insights.thresholds.longTurnBasis, 'fixed')
    assert.equal(json.sessions.find((s) => s.sessionId === 'qa-20d-unpriced')?.costUsd, null)
  })

  test('a on a Claude Code finding starts claude in the repo with its prompt', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'reeval-fake-claude-'))
    dirs.push(bin)
    const log = join(bin, 'log.json')
    writeFileSync(
      join(bin, 'claude'),
      `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }))\n`,
    )
    chmodSync(join(bin, 'claude'), 0o755)
    const run = await startTui(
      h,
      repo,
      { cols: 160, rows: 60 },
      {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
      },
    )
    const opened = await press(run, '2', KEYS.enter)
    assert.match(opened, /a open in Claude Code/)
    run.send('a')
    assert.equal(await run.exited, 0)
    const called = JSON.parse(readFileSync(log, 'utf8'))
    assert.equal(called.cwd, repo)
    assert.equal(called.argv.length, 1)
    assert.match(called.argv[0], /reeval sessions found/)
    assert.match(run.screen.text() + run.raw(), /Claude Code exited/)
  })

  for (const cols of [DASHBOARD_TWO_COLUMN_WIDTH - 1, DASHBOARD_TWO_COLUMN_WIDTH, 160]) {
    test(`the grid fits a ${cols}-column terminal`, async () => {
      const run = await startTui(h, repo, { cols, rows: 60 })
      const screen = run.screen.text()
      const twoColumns = lineWith(screen, '1 Session log').includes('2 Friction')
      assert.equal(twoColumns, cols >= DASHBOARD_TWO_COLUMN_WIDTH, screen)
      // A line wider than the terminal wraps onto the next, which then starts mid-box.
      for (const line of bodyLines(screen)) {
        assert.match(line, /^( [╭│╰].*[╮│╯])?$/, `line wrapped or broke the box:\n${screen}`)
      }
      await quit(run)
    })
  }

  test('a resize moves the grid between one and two columns', async () => {
    const run = await startTui(h, repo, { cols: 140, rows: 60 })
    assert.ok(lineWith(run.screen.text(), '1 Session log').includes('2 Friction'))
    run.resize(100, 60)
    await run.waitFor((t) => !lineWith(t, '1 Session log').includes('2 Friction'))
    run.resize(140, 60)
    await run.waitFor((t) => lineWith(t, '1 Session log').includes('2 Friction'))
    await quit(run)
  })

  test('digits 1-9 focus their box, and 0 and o focus Optimize', async () => {
    const run = await startTui(h, repo, { cols: 140, rows: 60 })
    assert.equal(focusedBox(run.screen), 1)
    for (const n of [7, 3, 9, 6, 2, 8, 5, 4, 1]) {
      await press(run, String(n))
      assert.equal(focusedBox(run.screen), n, `after ${n}:\n${run.screen.text()}`)
    }
    await press(run, '0')
    assert.equal(focusedBox(run.screen), 10, '0 focuses Optimize')
    await press(run, '1', 'o')
    assert.equal(focusedBox(run.screen), 10, 'o focuses Optimize')
    await quit(run)
  })

  test('arrows move around the two-column grid and stop at its edges', async () => {
    const run = await startTui(h, repo, { cols: 140, rows: 60 })
    const steps: Array<[string, number]> = [
      [KEYS.right, 2],
      [KEYS.right, 2],
      [KEYS.down, 4],
      [KEYS.left, 3],
      [KEYS.left, 3],
      [KEYS.down, 5],
      [KEYS.down, 7],
      [KEYS.down, 9],
      [KEYS.down, 11],
      [KEYS.down, 11],
      [KEYS.right, 11],
      [KEYS.up, 9],
      [KEYS.right, 10],
      [KEYS.up, 8],
      [KEYS.left, 7],
      [KEYS.up, 5],
      [KEYS.up, 3],
      [KEYS.up, 1],
      [KEYS.up, 1],
    ]
    for (const [key, box] of steps) {
      await press(run, key)
      assert.equal(focusedBox(run.screen), box, run.screen.text())
    }
    await quit(run)
  })

  test('in one column, arrows move down the boxes and → opens one', async () => {
    const run = await startTui(h, repo, { cols: 100, rows: 60 })
    await press(run, KEYS.down)
    assert.equal(focusedBox(run.screen), 2)
    const opened = await press(run, KEYS.right)
    assert.match(lineWith(opened, /^\s+Friction/), /recurring/)
    assert.match(opened, /← back/)
    const closed = await press(run, KEYS.left)
    assert.match(closed, /2 Friction/)
    assert.equal(focusedBox(run.screen), 2)
    await quit(run)
  })

  test('Enter opens a box, Enter on a row opens its session, Esc comes back', async () => {
    const run = await startTui(h, repo, { cols: 140, rows: 60 })
    const list = await press(run, '6', KEYS.enter)
    assert.match(list, /Token usage/)
    const selected = lineWith(list, '❯')
    assert.ok(selected, list)
    const expanded = await press(run, KEYS.right)
    assert.ok(expanded.split('\n').length >= list.split('\n').length)
    await press(run, KEYS.left)
    const detail = await press(run, KEYS.enter)
    assert.match(detail, /▸ Threads/, 'Enter on a row opens the session in Threads')
    assert.match(detail, /ID qa-/)
    const back = await press(run, KEYS.escape)
    assert.match(back, /▸ Dashboard/, `Esc goes back to the dashboard:\n${back}`)
    await quit(run)
  })

  test('Tab cycles Dashboard, Threads and Overview', async () => {
    const run = await startTui(h, repo, { cols: 140, rows: 60 })
    assert.match(run.screen.text(), /▸ Dashboard/)
    assert.match(await press(run, KEYS.tab), /▸ Threads \(4\)/)
    assert.match(await press(run, KEYS.tab), /▸ Overview/)
    assert.match(await press(run, KEYS.tab), /▸ Dashboard/)
    await quit(run)
  })

  test('t and T step through the periods, matching --json --period', async () => {
    const run = await startTui(h, repo, { cols: 140, rows: 60 })
    const expected: Array<[string, string, string]> = [
      ['t', 'Today', 'today'],
      ['t', 'Last 7 days', '7d'],
      ['t', 'Last 30 days', '30d'],
      ['t', 'This month', 'month'],
      ['t', 'All time', 'all'],
      ['T', 'This month', 'month'],
    ]
    for (const [key, label, period] of expected) {
      run.send(key)
      const screen = await run.waitFor(`(${label})`)
      const count = sessionsJson(h, repo, ['--period', period]).totalSessions
      await run.waitFor(`Threads (${count})`).catch(() => {
        assert.fail(`${label}: TUI shows ${lineWith(screen, 'Threads')}, --json has ${count}`)
      })
    }
    await quit(run)
  })

  test('c opens the compare view and Esc closes it', async () => {
    const run = await startTui(h, repo, { cols: 140, rows: 60 })
    await press(run, 't', 't')
    await press(run, 'c')
    // The view says "Loading the comparison…" until its build lands.
    const compare = await run.waitFor(/Last 7 days vs/)
    const fromJson = JSON.parse(
      execFileSync(process.execPath, [cli, 'sessions', '--json', '--compare', '--period', '7d'], {
        cwd: repo,
        env: h.env,
      }).toString(),
    ) as Record<string, unknown>
    assert.ok(fromJson, 'the compare JSON parses')
    const sessionsRow = lineWith(compare, /^\s+Sessions\s/)
    assert.match(sessionsRow, /\d/)
    const closed = await press(run, KEYS.escape)
    assert.match(closed, /1 Session log/)
    await quit(run)
  })

  test('p lists projects that still exist and Enter switches to one', async () => {
    const run = await startTui(h, repo, { cols: 160, rows: 40 })
    const picker = await press(run, 'p')
    assert.match(picker, /Projects/)
    assert.ok(picker.includes(repo), picker)
    assert.ok(picker.includes(other), picker)
    assert.doesNotMatch(picker, /reeval-qa-gone-/, 'a deleted repo is left out')
    const otherLine = picker.split('\n').findIndex((l) => l.includes(other))
    const repoLine = picker.split('\n').findIndex((l) => l.includes(repo) && l.includes('current'))
    await press(
      run,
      ...Array(Math.max(0, otherLine - repoLine)).fill(KEYS.down),
      ...(otherLine < repoLine ? Array(repoLine - otherLine).fill(KEYS.up) : []),
      KEYS.enter,
    )
    // The header keeps the old project until the new one's build lands.
    const switched = await run
      .waitFor((text) => lineWith(text, 'reeval sessions').includes(other))
      .catch(() => run.screen.text())
    assert.ok(lineWith(switched, 'reeval sessions').includes(other), switched)
    assert.match(switched, /Threads \(1\)/)
    await quit(run)
  })

  test('the header and boxes agree with --json', async () => {
    const run = await startTui(h, repo, { cols: 220, rows: 60 })
    const screen = run.screen.text()
    const header = lineWith(screen, /Sessions \d/)
    assert.match(header, new RegExp(`Sessions ${json.totalSessions}\\b`))
    assert.match(
      header,
      new RegExp(`Tools ${json.totalToolCalls} \\(${json.totalToolErrors} err\\)`),
      header,
    )
    assert.ok(lineWith(screen, `${json.totalSessions} sessions`), screen)
    if (json.totalCostUsd !== null) {
      assert.ok(screen.includes(money(json.totalCostUsd)), `no ${money(json.totalCostUsd)}`)
    }
    const tokens = json.insights.tokens
    assert.ok(
      screen.includes(`${compactNum(tokens.totalTokens)} tok`),
      `token box total should be ${compactNum(tokens.totalTokens)}:\n${lineWith(screen, 'cache hit')}`,
    )
    assert.ok(screen.includes(`cache hit ${tokens.cacheHitPct}%`))
    const oneShot = json.insights.oneShot
    if (oneShot.ratePct !== null) {
      const checked = oneShot.editTurns - oneShot.uncheckedTurns
      assert.ok(screen.includes(`${oneShot.ratePct}% of ${checked} checked edit turn`), screen)
    }
    assert.ok(
      screen.includes(`${json.insights.friction.length} failure`),
      lineWith(screen, 'recurring'),
    )
    await quit(run)
  })

  test('--plain prints the same overview numbers as --json', () => {
    const plain = sessionsPlain(h, repo)
    assert.match(plain, new RegExp(`Sessions:\\s+${json.totalSessions}\\b`))
    assert.match(
      plain,
      new RegExp(`Tool calls:\\s+${json.totalToolCalls}\\s+\\(${json.totalToolErrors} errors`),
    )
    assert.ok(plain.includes(json.insights.tokens.totalTokens.toLocaleString('en-US')))
  })

  test('tool error counts agree between the totals, the tool and program tables, and long turns', () => {
    const byTool = json.toolBreakdown.reduce((n, t) => n + t.errors, 0)
    assert.equal(byTool, json.totalToolErrors, 'tool breakdown errors vs total')
    const gh = json.topShellPrograms.find((p) => p.program === 'gh')
    assert.equal(gh?.errors, 2, 'gh failed twice; `gh run view --log` only printed "exit code"')
    for (const t of json.insights.longTurns) {
      const s = json.sessions.find((x) => x.sessionId === t.sessionId)
      assert.ok((s?.toolErrors ?? 0) >= t.toolErrors, `turn ${t.turn} of ${t.sessionId}`)
    }
  })

  test('the Session log groups sessions by local day, like the periods', async () => {
    // A zone whose date differs from the UTC date right now: UTC+14 after 10:00 UTC, else UTC-11.
    const tz = new Date().getUTCHours() >= 10 ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago'
    const run = await startTui(h, repo, { cols: 140, rows: 60 }, { TZ: tz })
    await press(run, 't')
    const screen = await run.waitFor('(Today)')
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date())
    const dayRows = bodyLines(screen).filter((l) => /\d{4}-\d{2}-\d{2}/.test(l.slice(0, 60)))
    assert.ok(dayRows.length > 0, screen)
    for (const row of dayRows) assert.ok(row.includes(local), `${row} is not ${local}`)
    await quit(run)
  })

  test('the footer keeps q quit at 80 columns', async () => {
    const run = await startTui(h, repo, { cols: 80, rows: 40 })
    const footer =
      run.screen
        .lines()
        .filter((l) => l.trim())
        .at(-1) ?? ''
    assert.match(footer, /q quit$/, footer)
    await quit(run)
  })

  test('r picks up a new session and an open list keeps its selection', async () => {
    const run = await startTui(h, repo, { cols: 160, rows: 60 })
    await press(run, '6', KEYS.enter, KEYS.down)
    const before = lineWith(run.screen.text(), '❯').replace(/^.*?❯/, '')
    writeSession(h, {
      id: 'qa-new-heavy',
      cwd: repo,
      startMs: Date.now() - 120_000,
      turns: [
        {
          prompt: 'a new heavy session',
          usage: { input: 50_000, output: 5_000, cacheRead: 900_000 },
          steps: [{ tool: 'Bash', command: 'ls' }],
        },
      ],
    })
    run.send('r')
    const after = await run.waitFor('a new heavy session')
    assert.equal(lineWith(after, '❯').replace(/^.*?❯/, ''), before, 'the selected row moved')
    await quit(run)
  })
})

describe('reeval sessions edge cases in a terminal', { skip, concurrency: false }, () => {
  test('an empty store shows empty boxes, and --json and --plain agree', async () => {
    const h = qaHome(dirs)
    const repo = makeRepo(dirs, 'empty')
    const run = await startTui(h, repo, { cols: 120, rows: 50 })
    const screen = run.screen.text()
    assert.match(screen, /No sessions recorded yet/)
    assert.match(screen, /Threads \(0\)/)
    for (const key of ['5', KEYS.enter, KEYS.down, KEYS.right, KEYS.escape, KEYS.tab, 'c']) {
      await press(run, key)
    }
    await quit(run)
    assert.equal(sessionsJson(h, repo).totalSessions, 0)
    assert.match(sessionsPlain(h, repo), /No sessions recorded yet/)
  })

  test('one session with wide characters keeps every line inside the terminal', async () => {
    const h = qaHome(dirs)
    const repo = makeRepo(dirs, 'wide')
    writeSession(h, {
      id: 'qa-wide-only',
      cwd: repo,
      startMs: Date.now() - 600_000,
      customTitle: '日本語のタイトル 🚀🚀🚀 그리고 한국어 제목이 아주 길게 계속됩니다 👨‍👩‍👧‍👦',
      turns: [{ prompt: 'x', steps: [{ tool: 'Bash', command: 'echo 你好' }] }],
    })
    for (const cols of [80, 110, 150]) {
      const run = await startTui(h, repo, { cols, rows: 50 })
      for (const line of bodyLines(run.screen.text())) {
        assert.match(line, /^( [╭│╰].*[╮│╯])?$/, `${cols} cols:\n${run.screen.text()}`)
      }
      const threads = await press(run, KEYS.tab)
      const row = lineWith(threads, '日本語')
      assert.ok(row, threads)
      const rowIndex = threads.split('\n').indexOf(row)
      const next = threads.split('\n')[rowIndex + 1] ?? ''
      assert.match(next, /^( |─|$)/, `the title row wrapped at ${cols} cols:\n${threads}`)
      await quit(run)
    }
  })

  test('a huge session loads and keys stay responsive', async () => {
    const h = qaHome(dirs)
    const repo = makeRepo(dirs, 'huge')
    writeSession(h, hugeSession(repo, Date.now(), 1500))
    const started = Date.now()
    const run = await startTui(h, repo, { cols: 140, rows: 50 })
    const firstFrameMs = Date.now() - started
    assert.ok(firstFrameMs < 20_000, `first frame took ${firstFrameMs}ms`)
    // Each poll rebuilds the report; a key must not wait behind several of them.
    const keyAt = Date.now()
    run.send('6')
    await run.waitFor(() => focusedBox(run.screen) === 6, 10_000)
    const keyMs = Date.now() - keyAt
    assert.ok(keyMs < 3_000, `a key took ${keyMs}ms to show`)
    await quit(run)
  })

  test('a large store answers keys while it builds, and idles quietly', async () => {
    const h = qaHome(dirs)
    const repo = makeRepo(dirs, 'large')
    for (const s of largeStore(repo, Date.now(), 150)) writeSession(h, s)
    const run = await startTui(h, repo, { cols: 140, rows: 50 }, {}, 120_000)
    // The builder's first build after startup is a full one; keys must not wait behind it.
    await run.settle(500)
    // Keys sent together arrive as one input, so each waits a moment after the last.
    const gap = () => new Promise((resolve) => setTimeout(resolve, 30))
    run.send('r')
    await gap()
    const keyAt = Date.now()
    run.send('6')
    await run.waitFor(() => focusedBox(run.screen) === 6, 10_000)
    const keyMs = Date.now() - keyAt
    assert.ok(keyMs < 1_000, `a key took ${keyMs}ms to show during a build`)

    // Idle, with nothing on disk changing: polls find nothing to rebuild.
    await run.settle(2_000, 20_000)
    const before = treeCpuMs(run.pid)
    const idleMs = 10_000
    await new Promise((resolve) => setTimeout(resolve, idleMs))
    const used = treeCpuMs(run.pid) - before
    assert.ok(used < idleMs * 0.2, `idle for ${idleMs}ms, it used ${used}ms of CPU`)

    run.send('r')
    await gap()
    const quitAt = Date.now()
    run.send('q')
    assert.equal(await run.exited, 0)
    const quitMs = Date.now() - quitAt
    assert.ok(quitMs < 2_000, `q took ${quitMs}ms to quit during a build`)
  })

  test('Cursor sessions with subagents warn that usage is unknown', async () => {
    const h = qaHome(dirs)
    const repo = makeRepo(dirs, 'cursor')
    const at = Date.now() - 3_600_000
    writeCursorStore(h, [
      {
        id: 'cur-parent',
        folder: repo,
        createdAt: at,
        name: 'Cursor task with a subagent',
        model: 'claude-opus-5-5',
        subagentIds: ['cur-child'],
        bubbles: [
          { id: 'b1', type: 1, createdAt: new Date(at).toISOString() },
          {
            id: 'b2',
            type: 2,
            createdAt: new Date(at + 5_000).toISOString(),
            tool: { name: 'run_terminal_cmd', params: { command: 'pnpm test' } },
          },
        ],
      },
      {
        id: 'cur-child',
        folder: repo,
        createdAt: at + 1_000,
        isSubagent: true,
        parentId: 'cur-parent',
        subagentType: 'explore',
        bubbles: [{ id: 'c1', type: 2, createdAt: new Date(at + 2_000).toISOString() }],
      },
    ])
    const report = sessionsJson(h, repo)
    assert.equal(report.totalSessions, 1, 'the subagent is not a session of its own')
    assert.ok(
      report.warnings.some((w) => /unknown/i.test(w)),
      `warnings: ${JSON.stringify(report.warnings)}`,
    )
    const run = await startTui(h, repo, { cols: 160, rows: 50 })
    const overview = await press(run, KEYS.tab, KEYS.tab)
    assert.match(overview, /Warning/)
    await quit(run)
  })

  test('a file inside a linked worktree is reported by its path in the repo', () => {
    const h = qaHome(dirs)
    const repo = makeRepo(dirs, 'wt')
    const wt = join(repo, '.claude', 'worktrees', 'feature')
    mkdirSync(join(repo, '.claude', 'worktrees'), { recursive: true })
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', wt], { cwd: repo })
    // Run from the main checkout, editing the worktree's copy by its absolute path (as a Cursor
    // agent does after cd-ing into a worktree), and once from inside the worktree.
    writeSession(h, {
      id: 'qa-from-main',
      cwd: repo,
      startMs: Date.now() - 900_000,
      turns: [
        {
          prompt: 'edit the worktree copy',
          steps: Array(3).fill({ tool: 'Edit', file: join(wt, 'src/login.ts') }),
        },
      ],
    })
    writeSession(h, {
      id: 'qa-in-worktree',
      cwd: wt,
      startMs: Date.now() - 600_000,
      turns: [
        {
          prompt: 'edit in a worktree',
          steps: Array(3).fill({ tool: 'Edit', file: 'src/login.ts' }),
        },
      ],
    })
    const report = sessionsJson(h, repo)
    assert.equal(report.totalSessions, 2, 'the worktree session rolls up to the repo')
    assert.deepEqual(
      report.thrashFiles.map((f) => f.path),
      ['src/login.ts'],
    )
  })
})
