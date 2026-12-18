// `reeval sessions export`: the allowlisted fields of a repository's sessions (see
// `src/contract/sessions-export.ts`), built field by field so nothing the store holds leaves by
// accident. Nothing sends them anywhere yet; `--dry-run` prints what would be sent.
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  SESSIONS_EXPORT_VERSION,
  type SessionsExport,
  type SessionsExportCall,
  type SessionsExportSession,
  type SessionsExportTurn,
} from '../contract/sessions-export.ts'
import { UsageError } from '../errors.ts'
import { configDir } from '../login/credentials.ts'
import { isToolEvent, parseCommand } from './calls.ts'
import { reevalConfigPath } from './retention.ts'
import type { NormalizedEvent, SessionRecord, SessionTurnRecord } from './types.ts'

/**
 * The key exports hash with, random per install and kept beside reeval's settings (mode 0600). It
 * is never exported, so a hash can't be reversed by hashing guessed names, nor matched across
 * installs.
 */
export function exportHashKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const path = join(configDir(env), 'sessions-export.key')
  if (existsSync(path)) {
    const key = readFileSync(path)
    if (key.length >= 32) return key
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const key = randomBytes(32)
  writeFileSync(path, key, { mode: 0o600 })
  return key
}

/** `h:` and the first 16 hex characters of the value's HMAC-SHA256 under `key`. */
export const hashValue = (value: string, key: Buffer): string =>
  `h:${createHmac('sha256', key).update(value).digest('hex').slice(0, 16)}`

/** An absolute or home path, a drive, a URI (`file:`, `vscode-remote:`) or a variable (`$HOME`). */
const NOT_RELATIVE_RE = /^(?:\/|~|\\\\|[A-Za-z][A-Za-z0-9+.-]*:)|[$%]/

/**
 * A path relative to the repository, or null for one that isn't: absolute, under the home
 * directory, a URI, built from a variable, or climbing out with `..`.
 */
export function repoRelative(path: string | undefined): string | null {
  if (!path) return null
  if (NOT_RELATIVE_RE.test(path)) return null
  if (path.split(/[\\/]/).includes('..')) return null
  return path
}

/** What a program or subcommand may be to leave the machine: a short plain name. */
const PROGRAM_NAME_RE = /^[a-z0-9][a-z0-9._+-]{0,23}$/
const SUBCOMMAND_RE = /^[a-z][a-z0-9:_-]{0,23}$/
/** Options that take the next word as their value, which is never a subcommand. */
const VALUE_OPTIONS = new Set([
  '-c',
  '-C',
  '-F',
  '-p',
  '-w',
  '--filter',
  '--prefix',
  '--dir',
  '--cwd',
  '--workspace',
  '--config',
  '--git-dir',
  '--work-tree',
  '--manifest-path',
  '--package',
])
/** Commands that set up for the one doing the work. */
const SETUP = new Set(['cd', 'pushd', 'export', 'set', 'source', '.', 'env', 'unset'])

/** Package managers: their script names are the repository's, so only known ones pass. */
const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const RUN_WORDS = new Set(['run', 'exec', 'run-script'])
/** Package-manager subcommands that are not scripts. */
const RUNNER_COMMANDS = new Set([
  'add',
  'audit',
  'ci',
  'dlx',
  'exec',
  'i',
  'install',
  'link',
  'list',
  'ls',
  'outdated',
  'publish',
  'remove',
  'rm',
  'run',
  'run-script',
  'uninstall',
  'up',
  'update',
  'why',
  'x',
])
/** Programs whose first plain word is a fixed subcommand (`git commit`), not an argument. */
const SUBCOMMAND_PROGRAMS = new Set([
  'brew',
  'cargo',
  'deno',
  'docker',
  'dotnet',
  'gh',
  'git',
  'go',
  'kubectl',
  'pip',
  'pip3',
  'podman',
  'poetry',
  'swift',
  'terraform',
  'uv',
])

/**
 * A shell call's program as an export carries it, rebuilt from its command line by a closed
 * rule: the first command's program (after any `cd` or `export`) by its base name, then a fixed subcommand of a known program
 * (`git commit`), or for a package manager a script the repository defines (`pnpm run lint`,
 * anything else `(script)`). Options and their values are skipped, and nothing else from the
 * command passes, so arguments (paths, emails, URLs, keys) never do. A program that isn't a short
 * plain name is `(other)`.
 */
export function exportProgram(
  command: string | undefined,
  program: string | undefined,
  scripts: ReadonlySet<string> = new Set(),
): string | null {
  const line = command ?? program
  if (!line) return null
  let words: string[]
  try {
    // The first command that does the work: not a `cd` or `export` before it, nor the `head` or
    // `tail` a pipe ends in.
    const main = parseCommand(line).find((seg) => seg.program && !SETUP.has(seg.program))
    if (!main?.program) return '(other)'
    words = [main.program, ...main.args]
  } catch {
    return '(other)'
  }
  const name = (words[0] ?? '').split(/[\\/]/).pop() ?? ''
  if (!PROGRAM_NAME_RE.test(name) || /\d{4,}/.test(name)) return '(other)'
  const runner = RUNNERS.has(name)
  if (!runner && !SUBCOMMAND_PROGRAMS.has(name)) return name
  const out = [name]
  for (let i = 1; i < words.length; i++) {
    const word = words[i] as string
    if (word.startsWith('-')) {
      if (VALUE_OPTIONS.has(word)) i++
      continue
    }
    // A toolchain (`cargo +nightly build`).
    if (word.startsWith('+')) continue
    if (!runner) {
      if (SUBCOMMAND_RE.test(word)) out.push(word)
      break
    }
    if (scripts.has(word)) out.push(word)
    else if (RUNNER_COMMANDS.has(word) && out.length === 1) out.push(word)
    else out.push('(script)')
    if (!RUN_WORDS.has(word) || out.length > 2) break
  }
  return out.join(' ')
}

/** A tool, skill or model name as an export carries it: a short plain name, else `(other)`. */
export function plainName(value: string | null | undefined): string | null {
  if (!value) return null
  return /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,63}$/.test(value) && !/^arn:/i.test(value)
    ? value
    : '(other)'
}

export type SessionsExportInput = {
  sessions: readonly SessionRecord[]
  eventsBySession: ReadonlyMap<string, readonly NormalizedEvent[]>
  turnsBySession: ReadonlyMap<string, readonly SessionTurnRecord[]>
  /** Hash paths, directories and skill names; branch names are always hashed. */
  hashPaths: boolean
  /** The key hashes are made with (see {@link exportHashKey}). */
  hashKey: Buffer
  /** Script names the repository's package.json files define, the only ones exported as such. */
  scripts?: ReadonlySet<string>
  now?: Date
}

/** The export of `sessions`: each allowlisted field copied by name. */
export function buildSessionsExport(input: SessionsExportInput): SessionsExport {
  const hash = (value: string | null): string | null =>
    value === null ? null : hashValue(value, input.hashKey)
  const hide = (value: string | null): string | null =>
    value === null || value === '.' || !input.hashPaths ? value : hash(value)
  const exportTurn = (t: SessionTurnRecord): SessionsExportTurn => ({
    turn: t.turn,
    activeMs: t.activeMs,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    cacheReadTokens: t.cacheReadTokens,
    cacheWriteTokens: t.cacheWriteTokens,
    interrupted: t.interrupted ?? null,
    rejectedCalls: t.rejectedCalls ?? null,
    corrected: t.corrected ?? null,
    correctedRule: t.correctedRule ?? null,
    promptLength: t.promptLength ?? null,
    promptNamesPath: t.promptNamesPath ?? null,
    promptLinksIssue: t.promptLinksIssue ?? null,
  })
  const exportCall = (e: NormalizedEvent): SessionsExportCall => ({
    type: e.type,
    turn: e.turn ?? null,
    tool: plainName(e.tool),
    program: e.type === 'shell_exec' ? exportProgram(e.command, e.program, input.scripts) : null,
    ok: e.ok ?? null,
    exitCode: e.exitCode ?? null,
    failureKind: e.failureKind ?? null,
    durationMs: e.durationMs ?? null,
    path: hide(repoRelative(e.path)),
    cwd: hide(repoRelative(e.cwd)),
    skillName: hide(plainName(e.skillName)),
    subagent: e.agentId !== undefined,
  })
  const exportSession = (s: SessionRecord): SessionsExportSession => ({
    sessionId: s.sessionId,
    harness: s.harness,
    model: plainName(s.model),
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    durationMs: s.durationMs,
    // Branch names often carry a username (`russell/fix-x`), so they are always hashed.
    branch: hash(s.gitBranch),
    turns: s.turns,
    inputTokens: s.inputTokens,
    outputTokens: s.outputTokens,
    cacheReadTokens: s.cacheReadTokens,
    cacheWriteTokens: s.cacheWriteTokens,
    costUsd: s.costUsd,
    costSource: s.costSource ?? null,
    toolCalls: s.toolCalls,
    toolErrors: s.toolErrors,
    subagentCount: s.subagentCount ?? 0,
    compactions: s.preCompacts,
    turnDetails: (input.turnsBySession.get(s.sessionId) ?? []).map(exportTurn),
    calls: (input.eventsBySession.get(s.sessionId) ?? []).filter(isToolEvent).map(exportCall),
  })
  return {
    schemaVersion: SESSIONS_EXPORT_VERSION,
    generatedAt: (input.now ?? new Date()).toISOString(),
    hashed: input.hashPaths,
    sessions: input.sessions.map(exportSession),
  }
}

/**
 * `sessions.exportHashPaths` in reeval's settings file: whether an export hashes paths,
 * directories and branch names. False when unset; a usage error when it isn't a boolean.
 */
export function readExportHashPaths(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = reevalConfigPath(env)
  if (!existsSync(path)) return false
  let raw: unknown
  try {
    raw = parseYaml(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new UsageError(`${path} isn't valid YAML: ${(error as Error).message}`)
  }
  const sessions = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).sessions : null
  const value =
    sessions && typeof sessions === 'object'
      ? (sessions as Record<string, unknown>).exportHashPaths
      : undefined
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') {
    throw new UsageError(
      `sessions.exportHashPaths in ${path} must be true or false (got ${JSON.stringify(value)})`,
    )
  }
  return value
}
