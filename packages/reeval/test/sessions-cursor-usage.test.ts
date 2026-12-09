// Tests for checking recorded Cursor usage against Cursor's billed usage export
// (`reeval sessions cursor-usage`). Every download runs on a fake `fetch`; nothing calls cursor.com.
import assert from 'node:assert/strict'
import { createCipheriv, pbkdf2Sync } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, test } from 'node:test'
import { sessionsCommand } from '../src/sessions/command.ts'
import {
  type CursorUsageDownloadDeps,
  cursorSessionCookie,
  cursorStateDbPath,
  decryptCursorSafeStorage,
  downloadCursorUsage,
  importCoverage,
  parseCursorUsageBoundary,
  parseCursorUsageCsv,
  readCursorAccessToken,
  storeCursorUsage,
  summarizeCursorUsage,
} from '../src/sessions/cursor-usage.ts'
import { openSessionsDb, upsertSessionWithEvents } from '../src/sessions/db.ts'
import { buildSessionsReport, formatSessionsReport } from '../src/sessions/report.ts'
import { buildDashboardBoxes } from '../src/sessions/tui-dashboard.ts'
import {
  createInitialTuiState,
  loadTuiSnapshot,
  renderTuiFrame,
} from '../src/sessions/tui-model.ts'
import type { SessionRecord } from '../src/sessions/types.ts'
import { colors } from '../src/ui/colors.ts'

const FIXTURES = join(import.meta.dirname, 'fixtures', 'sessions')
const EXPORT = join(FIXTURES, 'cursor-usage-export.csv')
const NOW = Date.parse('2026-11-06T12:00:00Z')

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-cursor-usage-')))
  dirs.push(dir)
  return dir
}

const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A JWT-shaped token with Cursor's subject; never a real one. */
function fakeToken(exp = NOW / 1000 + 3600): string {
  return `${b64url({ alg: 'HS256' })}.${b64url({ sub: 'auth0|user_01TEST', exp })}.c2lnbmF0dXJl`
}

/** A `cursor-safe-storage:v1:` blob, sealed as Chromium's v10 safe storage does. */
function seal(token: string, password: string): string {
  const key = pbkdf2Sync(Buffer.from(password, 'utf8'), 'saltysalt', 1003, 16, 'sha1')
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  const blob = Buffer.concat([Buffer.from('v10'), cipher.update(token, 'utf8'), cipher.final()])
  return `cursor-safe-storage:v1:${blob.toString('base64')}`
}

type Call = { url: string; headers: Record<string, string> }

function deps(
  overrides: Partial<CursorUsageDownloadDeps> & { respond?: () => Response | Promise<Response> },
): CursorUsageDownloadDeps & { calls: Call[]; keychainReads: number } {
  const calls: Call[] = []
  const out = {
    calls,
    keychainReads: 0,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> })
      return overrides.respond
        ? overrides.respond()
        : new Response(readFileSync(EXPORT, 'utf8'), { status: 200 })
    }) as typeof fetch,
    readToken: () => fakeToken(),
    readKeychain: async () => {
      out.keychainReads++
      return null
    },
    now: () => NOW,
    platform: 'darwin' as NodeJS.Platform,
    ...overrides,
  }
  return out
}

function cursorSession(id: string, startedAt: string, extra: Partial<SessionRecord> = {}) {
  return {
    sessionId: id,
    repoRoot: '/repo/a',
    harness: 'cursor',
    model: 'composer-2.5',
    startedAt,
    endedAt: startedAt,
    durationMs: 1000,
    gitSha: null,
    gitBranch: null,
    turns: 1,
    inputTokens: 2000,
    outputTokens: 500,
    cacheReadTokens: 10_000,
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
    updatedAt: startedAt,
    ...extra,
  } satisfies SessionRecord
}

describe('parseCursorUsageCsv', () => {
  test('maps the export columns, keeping Included and Free rows unpriced', () => {
    const rows = parseCursorUsageCsv(readFileSync(EXPORT, 'utf8'))
    assert.equal(rows.length, 4)
    assert.deepEqual(rows[0], {
      ts: '2026-11-03T10:00:00.000Z',
      kind: 'Usage-based',
      model: 'claude-sonnet-5-5-thinking',
      maxMode: 'No',
      inputTokens: 2000,
      cacheWriteTokens: 1000,
      cacheReadTokens: 30_000,
      outputTokens: 500,
      costUsd: 0.42,
      costLabel: null,
    })
    assert.deepEqual(
      rows.map((r) => [r.costUsd, r.costLabel]),
      [
        [0.42, null],
        [null, 'Included'],
        [0.08, null],
        [null, 'Free'],
      ],
    )
    assert.equal(rows[3]?.cacheReadTokens, 0)
  })

  test('maps columns by name, whatever their order, and reads a BOM', () => {
    const text = `﻿${readFileSync(join(FIXTURES, 'cursor-usage-reordered.csv'), 'utf8')}`
    const [row] = parseCursorUsageCsv(text)
    assert.equal(row?.model, 'claude-opus-5')
    assert.equal(row?.inputTokens, 90)
    assert.equal(row?.costUsd, 1)
    assert.equal(row?.kind, '')
  })

  test('refuses a file that is not the export, and a row whose total does not add up', () => {
    assert.throws(
      () => parseCursorUsageCsv('Date,Model,Cost\n2026-11-01T00:00:00Z,auto,1\n'),
      /Not a Cursor usage export: no Input \(w\/ Cache Write\)/,
    )
    const bad = readFileSync(EXPORT, 'utf8').replace('"33500"', '"33501"')
    assert.throws(
      () => parseCursorUsageCsv(bad),
      /line 2: Total Tokens is 33501 but the token columns add up to 33500/,
    )
    const [header, first] = readFileSync(EXPORT, 'utf8').split('\n')
    const cut = `${header}\n${first?.slice(0, first.indexOf(',"$0.42"'))}\n`
    assert.throws(() => parseCursorUsageCsv(cut), /line 2: has 11 fields; the header has 12/)
    assert.throws(
      () => parseCursorUsageCsv(`${header}\n"2026-11-03T10:00:00.000Z,"","",\n`),
      /line 2: a field has a stray or unclosed quote/,
    )
  })

  test('reads a quoted line break and a dollar amount with a thousands separator', () => {
    const [header, first] = readFileSync(EXPORT, 'utf8').split('\n')
    const text = `${header}\n${first?.replace('"Usage-based"', '"Usage-\nbased"').replace('"$0.42"', '"$1,204.10"')}\n`
    const [row] = parseCursorUsageCsv(text)
    assert.equal(row?.kind, 'Usage-\nbased')
    assert.equal(row?.costUsd, 1204.1)
  })
})

describe('import coverage', () => {
  test('a bare date is a whole local day', () => {
    const from = parseCursorUsageBoundary('2026-11-03', 'from')
    const to = parseCursorUsageBoundary('2026-11-03', 'to')
    assert.equal(to - from, 86_400_000 - 1)
    assert.equal(parseCursorUsageBoundary('1793750400000', 'from'), 1793750400000)
    assert.throws(() => parseCursorUsageBoundary('soon', 'to'), /--to should be a calendar day/)
  })

  test('infers exactly the first row to the last, and a --to ends when the file was saved', () => {
    const rows = parseCursorUsageCsv(readFileSync(EXPORT, 'utf8'))
    const savedAt = Date.parse('2026-11-05T13:00:00Z')
    assert.deepEqual(importCoverage(rows, { savedAt }), {
      start: Date.parse('2026-11-03T10:00:00.000Z'),
      end: Date.parse('2026-11-05T12:00:00.000Z'),
    })
    const declared = importCoverage(rows, { to: Date.parse('2026-11-30T00:00:00Z'), savedAt })
    assert.equal(declared.end, savedAt)
  })

  test('refuses rows outside --from and --to, and an empty export without them', () => {
    const rows = parseCursorUsageCsv(readFileSync(EXPORT, 'utf8'))
    assert.throws(
      () =>
        importCoverage(rows, {
          from: Date.parse('2026-11-04T00:00:00Z'),
          to: Date.parse('2026-11-10T00:00:00Z'),
        }),
      /outside/,
    )
    assert.throws(() => importCoverage([], {}), /Pass --from and --to/)
    const empty = importCoverage([], { from: 1, to: 2 })
    assert.deepEqual(empty, { start: 1, end: 2 })
  })
})

describe('billed against recorded', () => {
  test('sums both sides over the covered window, across projects, with the gap', () => {
    const db = openSessionsDb(join(tempDir(), 'sessions.db'))
    try {
      upsertSessionWithEvents(
        db,
        cursorSession('c1', '2026-11-03T09:59:00.000Z', { subagentUsage: 'missing' }),
        [],
      )
      upsertSessionWithEvents(
        db,
        cursorSession('c2', '2026-11-04T08:00:00.000Z', { repoRoot: '/repo/b', costUsd: 0.1 }),
        [],
      )
      // Outside the export's window and another harness: neither counts.
      upsertSessionWithEvents(db, cursorSession('c3', '2026-10-01T00:00:00.000Z'), [])
      upsertSessionWithEvents(
        db,
        cursorSession('cc', '2026-11-03T11:00:00.000Z', { harness: 'claude-code' }),
        [],
      )
      const rows = parseCursorUsageCsv(readFileSync(EXPORT, 'utf8'))
      storeCursorUsage(db, rows, {
        start: Date.parse('2026-11-01T00:00:00Z'),
        end: Date.parse('2026-11-06T00:00:00Z'),
      })

      const summary = summarizeCursorUsage(db)
      const cmp = summary?.comparison
      assert.ok(cmp)
      assert.equal(cmp.billed.requests, 4)
      assert.equal(cmp.billed.totalTokens, 33_500 + 24_800 + 2000 + 150)
      assert.equal(cmp.billed.costUsd?.toFixed(2), '0.50')
      assert.deepEqual(cmp.billed.unpriced, { requests: 2, totalTokens: 24_800 + 150 })
      assert.equal(cmp.recorded.sessions, 2)
      assert.equal(cmp.recorded.missingSubagentUsage, 1)
      assert.equal(cmp.recorded.totalTokens, 2 * 12_500)
      assert.equal(cmp.recorded.costUsd, 0.1)
      assert.equal(cmp.gap.totalTokens, cmp.billed.totalTokens - 25_000)
      assert.equal(cmp.gap.costUsd?.toFixed(2), '0.40')
      assert.equal(summary?.sync, null)

      // `--since` clips the window from its start.
      const since = summarizeCursorUsage(db, { sinceIso: '2026-11-04T00:00:00.000Z' })
      assert.equal(since?.comparison?.billed.requests, 2)
      assert.equal(since?.comparison?.recorded.sessions, 1)
      assert.equal(since?.comparison?.ranges[0]?.start, '2026-11-04T00:00:00.000Z')
    } finally {
      db.close()
    }
  })

  test('a newer export replaces stored rows inside its window and merges coverage', () => {
    const db = openSessionsDb(join(tempDir(), 'sessions.db'))
    try {
      const rows = parseCursorUsageCsv(readFileSync(EXPORT, 'utf8'))
      storeCursorUsage(db, rows, {
        start: Date.parse('2026-11-01T00:00:00Z'),
        end: Date.parse('2026-11-06T00:00:00Z'),
      })
      // A re-export of Nov 4-10 in which Cursor revised the Nov 4 row.
      const revised = rows
        .filter((r) => r.ts.startsWith('2026-11-04'))
        .map((r) => ({ ...r, outputTokens: r.outputTokens + 100 }))
      const stored = storeCursorUsage(db, revised, {
        start: Date.parse('2026-11-04T00:00:00Z'),
        end: Date.parse('2026-11-10T00:00:00Z'),
      })
      assert.equal(stored.rows, 1)
      assert.deepEqual(stored.ranges, [
        { start: '2026-11-01T00:00:00.000Z', end: '2026-11-10T00:00:00.000Z' },
      ])
      const cmp = summarizeCursorUsage(db)?.comparison
      // The Nov 5 Free row fell inside the new window and wasn't in it, so it's gone.
      assert.equal(cmp?.billed.requests, 3)
      assert.equal(cmp?.billed.outputTokens, 500 + 800 + 400)
    } finally {
      db.close()
    }
  })

  test('a database with no stored export reads nothing and creates no tables', () => {
    const db = openSessionsDb(join(tempDir(), 'sessions.db'))
    try {
      assert.equal(summarizeCursorUsage(db), null)
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'cursor_usage%'")
        .all()
      assert.deepEqual(tables, [])
    } finally {
      db.close()
    }
  })
})

describe('the Cursor app session', () => {
  test('builds the session cookie from the token subject', () => {
    const token = fakeToken()
    assert.equal(
      cursorSessionCookie(token, NOW),
      `WorkosCursorSessionToken=user_01TEST%3A%3A${token}`,
    )
    assert.equal(cursorSessionCookie(fakeToken(NOW / 1000 + 30), NOW), null)
    assert.equal(cursorSessionCookie('not-a-jwt', NOW), null)
  })

  test("reads the token from Cursor's state database, read-only", () => {
    const path = join(tempDir(), 'state.vscdb')
    assert.equal(readCursorAccessToken(path), null)
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
      'cursorAuth/accessToken',
      Buffer.from(` ${fakeToken()}\n`),
    )
    db.close()
    assert.equal(readCursorAccessToken(path), fakeToken())
    assert.equal(
      cursorStateDbPath('darwin', '/Users/me'),
      '/Users/me/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
    )
  })

  test('opens a cursor-safe-storage token with the keychain password', () => {
    const token = fakeToken()
    const sealed = seal(token, 'keychain-secret')
    assert.equal(decryptCursorSafeStorage(sealed, 'keychain-secret\n'), token)
    assert.equal(decryptCursorSafeStorage(sealed, 'wrong'), null)
    assert.equal(decryptCursorSafeStorage('cursor-safe-storage:v2:abc', 'x'), null)
  })
})

describe('downloadCursorUsage', () => {
  const window = { from: Date.parse('2026-11-01T00:00:00Z'), to: NOW }

  test('asks for the window with the session cookie and returns the CSV', async () => {
    const d = deps({})
    const result = await downloadCursorUsage(window, d)
    assert.ok(result.ok)
    assert.equal(
      d.calls[0]?.url,
      `https://cursor.com/api/dashboard/export-usage-events-csv?startDate=${window.from}&endDate=${NOW}&strategy=tokens`,
    )
    assert.match(d.calls[0]?.headers.Cookie ?? '', /^WorkosCursorSessionToken=user_01TEST%3A%3A/)
    assert.equal(d.keychainReads, 0)
  })

  test('unlocks an encrypted session only through the keychain, on macOS', async () => {
    const sealed = seal(fakeToken(), 'pw')
    const unlocked = deps({ readToken: () => sealed, readKeychain: async () => 'pw' })
    assert.ok((await downloadCursorUsage(window, unlocked)).ok)

    const refused = deps({ readToken: () => sealed })
    const locked = await downloadCursorUsage(window, refused)
    assert.equal(!locked.ok && locked.error.code, 'locked')
    assert.equal(refused.keychainReads, 1)
    assert.equal(refused.calls.length, 0)

    const linux = deps({ readToken: () => sealed, platform: 'linux' })
    const onLinux = await downloadCursorUsage(window, linux)
    assert.match(!onLinux.ok ? onLinux.error.message : '', /decrypt it only on macOS/)
    assert.equal(linux.keychainReads, 0)
  })

  const failures: Array<[string, Partial<Parameters<typeof deps>[0]>, string, RegExp]> = [
    ['no login', { readToken: () => null }, 'no-login', /No signed-in Cursor app/],
    [
      'an unreadable state database',
      {
        readToken: () => {
          throw new Error('database is locked')
        },
      },
      'unreadable',
      /state database couldn't be read/,
    ],
    ['an expired session', { readToken: () => fakeToken(NOW / 1000 - 10) }, 'expired', /expired/],
    ['HTTP 401', { respond: () => new Response('', { status: 401 }) }, 'rejected', /HTTP 401/],
    ['HTTP 403', { respond: () => new Response('', { status: 403 }) }, 'rejected', /HTTP 403/],
    [
      'a redirect to sign in',
      {
        respond: () =>
          new Response('', { status: 302, headers: { Location: 'https://cursor.com/login' } }),
      },
      'rejected',
      /HTTP 302/,
    ],
    ['HTTP 503', { respond: () => new Response('', { status: 503 }) }, 'network', /HTTP 503/],
    ['HTTP 404', { respond: () => new Response('', { status: 404 }) }, 'export', /HTTP 404/],
    [
      'a network failure',
      {
        respond: () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
        },
      },
      'network',
      /The request to cursor.com failed \(ENOTFOUND\)/,
    ],
  ]
  for (const [name, overrides, code, message] of failures) {
    test(`reports ${name} as ${code}, without the token`, async () => {
      const result = await downloadCursorUsage(window, deps(overrides))
      assert.ok(!result.ok)
      assert.equal(result.error.code, code)
      assert.match(result.error.message, message)
      assert.ok(!result.error.message.includes(fakeToken()))
    })
  }

  test('a 429 honors Retry-After, waiting at least a minute', async () => {
    const result = await downloadCursorUsage(
      window,
      deps({ respond: () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }) }),
    )
    assert.ok(!result.ok)
    assert.equal(result.error.code, 'rate-limited')
    assert.equal(result.retryAfter, NOW + 120_000)
    const short = await downloadCursorUsage(
      window,
      deps({ respond: () => new Response('', { status: 429, headers: { 'Retry-After': '5' } }) }),
    )
    assert.equal(!short.ok && short.retryAfter, NOW + 60_000)
  })
})

describe('reeval sessions cursor-usage', () => {
  function io(dbPath: string, cwd: string, d?: CursorUsageDownloadDeps) {
    const out: string[] = []
    return {
      out,
      io: { out: (s: string) => out.push(s), cwd, dbPath, ...(d ? { cursorUsageDeps: d } : {}) },
    }
  }

  test('downloads the export and shows billed beside recorded in the report and the TUI', async () => {
    const dir = tempDir()
    const dbPath = join(dir, 'sessions.db')
    const db = openSessionsDb(dbPath)
    upsertSessionWithEvents(db, cursorSession('c1', '2026-11-03T09:00:00.000Z'), [])
    db.close()

    const d = deps({})
    const { out, io: sessionIo } = io(dbPath, dir, d)
    const code = await sessionsCommand(
      { download: true, from: '2026-11-01' },
      ['cursor-usage'],
      sessionIo,
    )
    assert.equal(code, 0)
    const text = out.join('\n')
    assert.match(text, /Stored 4 Cursor requests/)
    assert.match(text, /Billed {4}\$0\.50 {2}· {2}60,450 tok {2}\(4 requests\)/)
    assert.match(text, /Recorded {2}no \$ {2}· {2}12,500 tok {2}\(1 session\)/)
    assert.match(text, /Gap {7}no \$ {2}· {2}\+47,950 tok/)
    assert.match(text, /2 Included or Free requests \(24,950 tok\) have no dollar amount/)
    assert.match(text, /not a per-session match/)
    assert.ok(!text.includes(fakeToken()))

    const report = buildSessionsReport({ cwd: dir, dbPath })
    assert.equal(report.cursorUsage?.comparison?.gap.totalTokens, 47_950)
    assert.equal(report.cursorUsage?.sync?.error, null)
    assert.match(formatSessionsReport(report), /Cursor billed vs recorded/)
    const tokens = buildDashboardBoxes(report).find((b) => b.id === 'tokens')
    assert.match(tokens?.summary ?? '', /cursor\.com billed \+48\.0K tok vs recorded/)
    assert.equal(
      buildSessionsReport({ cwd: dir, dbPath, harness: 'claude-code' }).cursorUsage,
      null,
    )

    const state = createInitialTuiState(loadTuiSnapshot({ cwd: dir, dbPath }), 'overview')
    const frame = renderTuiFrame(state, 120, colors(false), 0, 200)
    const overview = frame.body.map((l) => l.text).join('\n')
    assert.match(overview, /Cursor billed vs recorded/)
    assert.match(overview, /Gap {7}no \$ {2}· {2}\+47,950 tok/)
  })

  test('a download with --to in the future covers up to now', async () => {
    const dir = tempDir()
    const d = deps({})
    const { out, io: sessionIo } = io(join(dir, 'sessions.db'), dir, d)
    const code = await sessionsCommand(
      { download: true, json: true, from: '2026-11-01', to: '2026-11-30' },
      ['cursor-usage'],
      sessionIo,
    )
    assert.equal(code, 0)
    assert.match(d.calls[0]?.url ?? '', new RegExp(`&endDate=${NOW}&`))
    const json = JSON.parse(out.join('\n'))
    assert.equal(json.stored.window.end, new Date(NOW).toISOString())
    assert.equal(json.cursorUsage.comparison.ranges[0].end, new Date(NOW).toISOString())
  })

  test('a failed download exits 3 with one status line that the report repeats', async () => {
    const dir = tempDir()
    const dbPath = join(dir, 'sessions.db')
    const { out, io: sessionIo } = io(
      dbPath,
      dir,
      deps({ respond: () => new Response('', { status: 429, headers: { 'Retry-After': '600' } }) }),
    )
    assert.equal(await sessionsCommand({ download: true }, ['cursor-usage'], sessionIo), 3)
    assert.deepEqual(out.length, 1)
    assert.match(out[0] ?? '', /^Last cursor.com download failed: cursor.com is rate-limiting/)

    // Still inside Retry-After: no request is made.
    const again = deps({})
    const second = io(dbPath, dir, again)
    assert.equal(await sessionsCommand({ download: true }, ['cursor-usage'], second.io), 3)
    assert.equal(again.calls.length, 0)

    const report = buildSessionsReport({ cwd: dir, dbPath })
    assert.equal(report.cursorUsage?.comparison, null)
    assert.equal(report.cursorUsage?.sync?.error?.code, 'rate-limited')
    assert.match(formatSessionsReport(report), /Last cursor.com download failed/)
  })

  test('an empty download keeps the stored rows in its window and exits 3', async () => {
    const dir = tempDir()
    const dbPath = join(dir, 'sessions.db')
    const first = io(dbPath, dir, deps({}))
    assert.equal(
      await sessionsCommand({ download: true, from: '2026-11-01' }, ['cursor-usage'], first.io),
      0,
    )
    const [header] = readFileSync(EXPORT, 'utf8').split('\n')
    const empty = io(dbPath, dir, deps({ respond: () => new Response(`${header}\n`) }))
    assert.equal(
      await sessionsCommand({ download: true, from: '2026-11-01' }, ['cursor-usage'], empty.io),
      3,
    )
    assert.match(empty.out[0] ?? '', /no rows for a window that has 4 stored requests/)
    const report = buildSessionsReport({ cwd: dir, dbPath })
    assert.equal(report.cursorUsage?.comparison?.billed.requests, 4)
    assert.equal(report.cursorUsage?.sync?.error?.code, 'export')

    // With nothing stored in the window, an empty download records a window with no usage.
    const fresh = tempDir()
    const quiet = io(
      join(fresh, 'sessions.db'),
      fresh,
      deps({ respond: () => new Response(`${header}\n`) }),
    )
    assert.equal(
      await sessionsCommand({ download: true, json: true }, ['cursor-usage'], quiet.io),
      0,
    )
    assert.equal(JSON.parse(quiet.out.join('\n')).stored.rows, 0)
  })

  test('imports a CSV file, and --remove deletes it', async () => {
    const dir = tempDir()
    const dbPath = join(dir, 'sessions.db')
    const file = join(dir, 'usage.csv')
    copyFileSync(EXPORT, file)
    utimesSync(file, new Date(NOW), new Date(NOW))
    const imported = io(dbPath, dir)
    assert.equal(
      await sessionsCommand({ json: true }, ['cursor-usage', 'usage.csv'], imported.io),
      0,
    )
    const json = JSON.parse(imported.out.join('\n'))
    assert.equal(json.stored.rows, 4)
    assert.equal(json.cursorUsage.comparison.billed.requests, 4)

    const removed = io(dbPath, dir)
    assert.equal(await sessionsCommand({ remove: true }, ['cursor-usage'], removed.io), 0)
    assert.match(removed.out[0] ?? '', /Removed 4 stored Cursor usage rows/)
    assert.equal(buildSessionsReport({ cwd: dir, dbPath }).cursorUsage, null)
  })

  test('refuses conflicting arguments', async () => {
    const dir = tempDir()
    const { io: sessionIo } = io(join(dir, 'sessions.db'), dir)
    await assert.rejects(
      sessionsCommand({ download: true }, ['cursor-usage', EXPORT], sessionIo),
      /not both/,
    )
    await assert.rejects(
      sessionsCommand({ from: '2026-11-01' }, ['cursor-usage'], sessionIo),
      /need a CSV file or --download/,
    )
  })
})
