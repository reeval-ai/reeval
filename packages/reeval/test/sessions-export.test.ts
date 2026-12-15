// Tests for `reeval sessions export`: only the allowlisted fields leave the machine. A canary
// session carries a unique marker in every place that must stay local; none may reach the export.
// The field-name list here is the allowlist: a new field fails until it is added on purpose.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import type { SessionsExport } from '../src/contract/sessions-export.ts'
import { sessionsCommand } from '../src/sessions/command.ts'
import { listSessions, openSessionsDb, upsertSessionWithEvents } from '../src/sessions/db.ts'
import {
  buildSessionsExport,
  exportProgram,
  hashValue,
  plainName,
  readExportHashPaths,
  repoRelative,
} from '../src/sessions/export.ts'
import { loadSessionData } from '../src/sessions/session-data.ts'

const key = Buffer.alloc(32, 7)

import type { NormalizedEvent, SessionRecord, SessionTurnRecord } from '../src/sessions/types.ts'
import { type SessionsHome, scan, sessionsHome, writeClaudeSession } from './support/sessions.ts'

const dirs: string[] = []
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'reeval-sessions-cache-'))
process.env.REEVAL_SESSIONS_NO_PRICE_FETCH = '1'
delete process.env.REEVAL_PRICES
let saved: NodeJS.ProcessEnv
let h: SessionsHome

beforeEach(() => {
  saved = { ...process.env }
  const dbDir = mkdtempSync(join(tmpdir(), 'reeval-export-db-'))
  dirs.push(dbDir)
  process.env.REEVAL_SESSIONS_DB = join(dbDir, 'sessions.db')
  h = sessionsHome()
  dirs.push(h.home)
  h.env.REEVAL_SESSIONS_DB = process.env.REEVAL_SESSIONS_DB
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-export-repo-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  return dir
}

/** Every key path in a value, arrays walked as `[]`, sorted. */
function keyPaths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => keyPaths(v, `${prefix}[]`))
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => {
      const path = prefix ? `${prefix}.${k}` : k
      return [path, ...keyPaths(v, path)]
    })
  }
  return []
}

/** The allowlist, as key paths: change it only when a field is meant to leave the machine. */
const EXPORTED_FIELDS = [
  'generatedAt',
  'hashed',
  'schemaVersion',
  'sessions',
  ...[
    'branch',
    'cacheReadTokens',
    'cacheWriteTokens',
    'calls',
    'compactions',
    'costSource',
    'costUsd',
    'durationMs',
    'endedAt',
    'harness',
    'inputTokens',
    'model',
    'outputTokens',
    'sessionId',
    'startedAt',
    'subagentCount',
    'toolCalls',
    'toolErrors',
    'turnDetails',
    'turns',
  ].map((k) => `sessions[].${k}`),
  ...[
    'cwd',
    'durationMs',
    'exitCode',
    'failureKind',
    'ok',
    'path',
    'program',
    'skillName',
    'subagent',
    'tool',
    'turn',
    'type',
  ].map((k) => `sessions[].calls[].${k}`),
  ...[
    'activeMs',
    'cacheReadTokens',
    'cacheWriteTokens',
    'corrected',
    'correctedRule',
    'inputTokens',
    'interrupted',
    'outputTokens',
    'promptLength',
    'promptLinksIssue',
    'promptNamesPath',
    'rejectedCalls',
    'turn',
  ].map((k) => `sessions[].turnDetails[].${k}`),
].sort()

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

const turn: SessionTurnRecord = {
  turn: 1,
  startedAt: '2026-12-01T10:00:00Z',
  activeMs: 1000,
  inputTokens: 1,
  outputTokens: 2,
  cacheReadTokens: 3,
  cacheWriteTokens: 4,
  interrupted: false,
  rejectedCalls: 0,
}

describe('sessions export', () => {
  test('sends exactly the allowlisted fields', () => {
    const exported = buildSessionsExport({
      sessions: [session({ sessionId: 's' })],
      eventsBySession: new Map([
        ['s', [{ type: 'shell_exec', ts: 'x', tool: 'Bash', command: 'ls', program: 'ls' }]],
      ]),
      turnsBySession: new Map([['s', [turn]]]),
      hashPaths: false,
      hashKey: key,
    })
    assert.deepEqual([...new Set(keyPaths(exported))].sort(), EXPORTED_FIELDS)
  })

  test('a canary session’s prompt, error, command, file content and paths never leave', () => {
    const repo = makeRepo()
    const marker = (what: string) => `CANARY_${what}_7f3a`
    writeClaudeSession(h, repo, 'canary', [
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:00Z',
        cwd: repo,
        gitBranch: `russell/${marker('BRANCH')}`,
        message: { role: 'user', content: `fix it ${marker('PROMPT')}` },
      },
      {
        type: 'assistant',
        requestId: 'r1',
        timestamp: '2026-12-01T10:00:05Z',
        cwd: join(repo, 'pkg'),
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [
            { type: 'text', text: `on it ${marker('REPLY')}` },
            {
              type: 'tool_use',
              id: 't1',
              name: 'Bash',
              input: { command: `curl -H "x: ${marker('COMMAND')}" https://example.test` },
            },
            // Arguments an older program summary kept: an option's value, a sibling directory,
            // a free word after a package manager, a URL with a password.
            ...[
              `git -c user.email=${marker('EMAIL')}@x.test commit -m x`,
              `git -C ../${marker('SIBLING')} status`,
              `pnpm ${marker('ARG').toLowerCase()}`,
              `pnpm https://user:${marker('PASSWORD')}@host.test/x.tgz`,
              `"/Users/Russell ${marker('SPACE')}/bin/tool" run`,
              'pnpm run lint',
            ].map((command, i) => ({
              type: 'tool_use',
              id: `s${i}`,
              name: 'Bash',
              input: { command },
            })),
            {
              type: 'tool_use',
              id: 't4',
              name: 'Read',
              input: { file_path: `file:///Users/${marker('URI')}/notes.md` },
            },
            {
              type: 'tool_use',
              id: 't2',
              name: 'Write',
              input: { file_path: join(repo, 'a.ts'), content: marker('FILE') },
            },
            {
              type: 'tool_use',
              id: 't3',
              name: 'Grep',
              input: { pattern: marker('DETAIL') },
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:10Z',
        cwd: repo,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              is_error: true,
              content: `Exit code 7\n${marker('ERROR')}`,
            },
            { type: 'tool_result', tool_use_id: 't2', content: 'ok' },
            { type: 'tool_result', tool_use_id: 't3', content: marker('OUTPUT') },
          ],
        },
      },
    ])
    scan(repo, h)
    const db = openSessionsDb()
    let exported: SessionsExport
    try {
      // Fields the store keeps locally (a title, an absolute path) must not leave either.
      upsertSessionWithEvents(
        db,
        session({
          sessionId: 'seeded',
          repoRoot: repo,
          worktreePath: `/Users/${marker('USER')}/wt`,
          title: marker('TITLE'),
        }),
        [
          {
            type: 'file_read',
            ts: 'x',
            tool: 'Read',
            path: `/Users/${marker('ABS')}/x.ts`,
            loadReason: 'tool_read',
          },
          {
            type: 'tool_call',
            ts: 'x',
            tool: 'Grep',
            detail: marker('STOREDDETAIL'),
            ok: false,
            errorSig: marker('SIG'),
          },
          {
            type: 'shell_exec',
            ts: 'x',
            tool: 'Bash',
            command: marker('STOREDCMD'),
            program: `/Users/${marker('HOME')}/bin/tool run`,
          },
        ],
      )
      const sessions = listSessions(db, repo)
      exported = buildSessionsExport({
        sessions,
        ...loadSessionData(db, sessions),
        hashPaths: false,
        hashKey: key,
        scripts: new Set(['lint']),
      })
    } finally {
      db.close()
    }
    assert.equal(exported.sessions.length, 2)
    const text = JSON.stringify(exported)
    const leaked = text.match(/canary_[a-z]+_7f3a/gi)
    assert.equal(leaked, null, `leaked: ${leaked?.join(', ')}`)
    assert.ok(!text.includes(repo), 'the repository’s absolute path')
    // What is allowed still arrives.
    const canary = exported.sessions.find((s) => s.sessionId === 'canary')
    assert.deepEqual(
      canary?.calls.map((c) => [c.tool, c.program, c.path, c.cwd, c.failureKind]),
      [
        ['Bash', 'curl', null, 'pkg', 'other'],
        ['Bash', 'git commit', null, 'pkg', null],
        ['Bash', 'git status', null, 'pkg', null],
        ['Bash', 'pnpm (script)', null, 'pkg', null],
        ['Bash', 'pnpm (script)', null, 'pkg', null],
        ['Bash', 'tool', null, 'pkg', null],
        ['Bash', 'pnpm run lint', null, 'pkg', null],
        ['Read', null, null, null, null],
        ['Write', null, 'a.ts', null, null],
        ['Grep', null, null, null, null],
      ],
    )
    assert.match(canary?.branch ?? '', /^h:[0-9a-f]{16}$/)
    const seeded = exported.sessions.find((s) => s.sessionId === 'seeded')
    assert.equal(seeded?.calls.find((c) => c.tool === 'Bash')?.program, '(other)')
  })

  test('hashes paths, directories and branches when asked, and keeps the root as `.`', () => {
    const events: NormalizedEvent[] = [
      { type: 'file_edit', ts: 'x', tool: 'Edit', path: 'src/a.ts' },
      { type: 'shell_exec', ts: 'x', tool: 'Bash', command: 'ls', program: 'ls', cwd: '.' },
      { type: 'shell_exec', ts: 'x', tool: 'Bash', command: 'ls', program: 'ls', cwd: 'pkg' },
    ]
    const exported = buildSessionsExport({
      sessions: [session({ sessionId: 's', gitBranch: 'russell/feature' })],
      eventsBySession: new Map([['s', events]]),
      turnsBySession: new Map(),
      hashPaths: true,
      hashKey: key,
    })
    const [s] = exported.sessions
    assert.equal(exported.hashed, true)
    assert.equal(s?.branch, hashValue('russell/feature', key))
    assert.match(s?.branch ?? '', /^h:[0-9a-f]{16}$/)
    assert.deepEqual(
      s?.calls.map((c) => [c.path, c.cwd]),
      [
        [hashValue('src/a.ts', key), null],
        [null, '.'],
        [null, hashValue('pkg', key)],
      ],
    )
  })

  test('drops absolute, home and climbing paths, and cuts paths out of programs', () => {
    assert.equal(repoRelative('src/a.ts'), 'src/a.ts')
    assert.equal(repoRelative('/etc/passwd'), null)
    assert.equal(repoRelative('~/notes.md'), null)
    assert.equal(repoRelative('../other/x'), null)
    assert.equal(repoRelative('C:\\Users\\x'), null)
    assert.equal(repoRelative('file:///Users/me/x.ts'), null)
    assert.equal(repoRelative('file:/Users/me/x.ts'), null)
    assert.equal(repoRelative('vscode-remote://ssh-remote+h/home/me/x'), null)
    assert.equal(repoRelative('$HOME/x'), null)
    assert.equal(repoRelative('%USERPROFILE%\\x'), null)
  })

  test('rebuilds a program from its command by a closed rule, keeping no argument', () => {
    const scripts = new Set(['lint', 'test', 'test:e2e'])
    const cases: Array<[string, string]> = [
      ['pnpm lint', 'pnpm lint'],
      ['pnpm run test:e2e', 'pnpm run test:e2e'],
      ['pnpm --filter reeval test', 'pnpm test'],
      ['npm --prefix ../acme-private install', 'npm install'],
      ['yarn sk_live_abcdef1234567890', 'yarn (script)'],
      ['pnpm ./scripts/acme-client.ts', 'pnpm (script)'],
      ['git -c user.email=me@example.com commit -m x', 'git commit'],
      ['git -c http.extraHeader="Authorization: Basic Zm9v" push', 'git push'],
      ['git -C ../acme-secret-client status', 'git status'],
      ['cargo +nightly-acme build', 'cargo build'],
      ['cd /Users/me/x && pnpm test', 'pnpm test'],
      ['pnpm test 2>&1 | tail -20', 'pnpm test'],
      ['node /Users/me/secret-thing.js', 'node'],
      ['/Users/me/.local/bin/tool sub', 'tool'],
      ['"C:\\Users\\Me Them\\bin\\tool.exe" run', 'tool.exe'],
      ['C:\\Users\\me\\bin\\tool.exe run', '(other)'],
      ['MY_TOKEN=abcd1234 ./deploy.sh', 'deploy.sh'],
      ['%USERPROFILE%\\bin\\tool.exe', '(other)'],
    ]
    for (const [command, want] of cases) {
      assert.equal(exportProgram(command, undefined, scripts), want, command)
    }
  })

  test('keeps tool, skill and model names only when they are short plain names', () => {
    assert.equal(plainName('mcp__linear__get_issue'), 'mcp__linear__get_issue')
    assert.equal(plainName('claude-opus-5-5[1m]'), 'claude-opus-5-5[1m]')
    assert.equal(
      plainName('arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/x'),
      '(other)',
    )
    assert.equal(plainName('a name with spaces'), '(other)')
    assert.equal(plainName(undefined), null)
  })

  test('reads sessions.exportHashPaths, rejecting a value that isn’t a boolean', () => {
    const dir = join(h.home, '.config', 'reeval')
    mkdirSync(dir, { recursive: true })
    assert.equal(readExportHashPaths(h.env), false)
    writeFileSync(join(dir, 'config.yaml'), 'sessions:\n  exportHashPaths: true\n')
    assert.equal(readExportHashPaths(h.env), true)
    writeFileSync(join(dir, 'config.yaml'), 'sessions:\n  exportHashPaths: yes please\n')
    assert.throws(() => readExportHashPaths(h.env), /must be true or false/)
  })

  test('the command prints the export with --dry-run and sends nothing without it', async () => {
    const repo = makeRepo()
    Object.assign(process.env, h.env)
    const out: string[] = []
    const io = { out: (t: string) => out.push(t), cwd: repo }
    await assert.rejects(sessionsCommand({}, ['export'], io), /--dry-run/)
    assert.equal(await sessionsCommand({ 'dry-run': true }, ['export'], io), 0)
    const printed = JSON.parse(out.join('')) as SessionsExport
    assert.equal(printed.schemaVersion, 1)
    assert.deepEqual(printed.sessions, [])
  })
})
