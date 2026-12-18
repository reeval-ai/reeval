// `defineSessionSpec`: what a repository expects of the coding sessions recorded in it, as checks
// over each session's rebuilt trajectory with reeval's grader functions (`reeval/graders/match`).
// `reeval sessions` finds the specs in `evals/**/*.session.ts` and runs them over stored sessions.
import { commandsRun, type RunMatch } from '../assert.ts'
import { closest } from '../contract/shared.ts'
import { UsageError } from '../errors.ts'
import type { GraderTurn } from '../grade/types.ts'
import type { ExecLine } from '../history/types.ts'
import { isObjectLike } from '../object.ts'
import type { FileChange } from '../types.ts'
import type { SessionHarness } from './types.ts'

/**
 * `required` is an omission check, scored only on sessions that edited the repository and then ran
 * a validation command or `git commit`; `forbidden` and `unnecessary` are commission checks, scored
 * on every session in their slices. `forbidden` checks are also named in the report's remarks.
 */
export type SessionCheckKind = 'required' | 'forbidden' | 'unnecessary'

export const SESSION_CHECK_KINDS: readonly SessionCheckKind[] = [
  'required',
  'forbidden',
  'unnecessary',
]

/** The slice of a session that edited nothing in the repository. */
export const READ_ONLY_SLICE = 'read-only'
/** The slice of a session whose edits match no declared slice. */
export const UNCLASSIFIED_SLICE = 'unclassified'

/** The session a check runs on, as the store keeps it. */
export type SessionInfo = {
  id: string
  harness: SessionHarness
  model: string | null
  /** The first declared slice any of its repository edits matches, `read-only` or `unclassified`. */
  slice: string
  gitBranch: string | null
  /** US dollars, recorded or estimated; null when unknown. */
  costUsd: number | null
}

/**
 * What a check reads of one recorded session: the parts of a grader's `c` a stored session has,
 * so the functions of `reeval/graders/match` take it. Built from metadata only, with no prompts,
 * replies or tool output.
 */
export type SessionCheckContext = {
  /**
   * The main agent's turns, each with its trajectory: shell calls as `bash` tool calls with their
   * command (heredoc bodies removed), edits as `file-edit` events (paths repo-relative, a worktree's
   * prefix removed), reads, skill loads and other tool calls as `tool` events. A subagent's calls
   * are in the turn that spawned it, with `subagent` set. Every turn's `unreported` holds
   * `web-search` and `web-fetch`, so `searched` and `fetched` make a check not checkable.
   */
  turns: readonly GraderTurn[]
  /** Always empty: a recorded session ran no `c.exec`. */
  execs: readonly ExecLine[]
  /**
   * The repository files the session's edit tools touched, each `modified`. Files a shell command
   * changed aren't in it, nor are files outside the repository.
   */
  changedFiles: readonly FileChange[]
  session: SessionInfo
}

/** One check of a session spec. */
export type SessionCheck<S extends string = string> = {
  kind: SessionCheckKind
  /** The slices whose sessions it checks; every session's when absent. */
  slice?: S | readonly S[]
  /**
   * True when the session passes. A `HarnessCapabilityError` (from `searched` or `fetched`) makes
   * the check not checkable on the session; any other error is reported as the check's error.
   */
  pass: (c: SessionCheckContext) => boolean
}

/** Sessions whose repository edits match any of `globs` (picomatch, repo-relative). */
export type SessionSpecSlice<S extends string = string> = {
  name: S
  globs: readonly string[]
}

/** When the report remarks on a spec's rates and reads. */
export type SessionSpecThresholds = {
  /** Remark when more than this percent of sessions fail a commission check. */
  commissionPct?: number
  /** Remark when more than this percent of omission-eligible sessions fail a required check. */
  omissionPct?: number
  /** Remark on any bundle or lazy doc read of more than this many tokens. Default 15,000. */
  oversizedReadTokens?: number
}

/** What `defineSessionSpec` takes. */
export type SessionSpecInput<S extends string = string> = {
  /** The spec's name, which `reeval sessions --spec <name>` selects it by. */
  name: string
  /**
   * Globs of lazily read docs (a knowledge bundle): the context snapshot lists them, and the
   * report counts the tokens each session read from them.
   */
  bundle?: readonly string[]
  /** Path slices, in precedence order: a session is in the first one any of its edits matches. */
  slices?: readonly SessionSpecSlice<S>[]
  /** The checks, by name; a spec without them declares a `bundle`. */
  checks?: Readonly<Record<string, SessionCheck<NoInfer<S>>>>
  thresholds?: SessionSpecThresholds
}

/** A session spec, as `defineSessionSpec` returns it. */
export type SessionSpec = {
  readonly kind: 'session-spec'
  readonly name: string
  readonly bundle: readonly string[]
  readonly slices: readonly SessionSpecSlice[]
  readonly checks: Readonly<Record<string, SessionCheck>>
  readonly thresholds: SessionSpecThresholds
}

const SPEC_KEYS = ['name', 'bundle', 'slices', 'checks', 'thresholds'] as const
const SLICE_KEYS = ['name', 'globs'] as const
const CHECK_KEYS = ['kind', 'slice', 'pass'] as const
const THRESHOLD_KEYS = ['commissionPct', 'omissionPct', 'oversizedReadTokens'] as const

const json = (v: unknown) => (typeof v === 'function' ? 'a function' : JSON.stringify(v))

function checkKeys(value: Record<string, unknown>, keys: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (keys.includes(key)) continue
    const near = closest(key, keys)
    throw new UsageError(
      `${where} has no "${key}"; it takes ${keys.join(', ')}.${near ? ` Did you mean "${near}"?` : ''}`,
    )
  }
}

const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim() !== '')

/**
 * Checks `input` is a session spec, as `defineSessionSpec` and the spec loader do; returns it
 * frozen. Throws a `UsageError` naming the first problem.
 */
export function sessionSpecOf(input: unknown): SessionSpec {
  const where = 'defineSessionSpec()'
  if (!isObjectLike(input) || Array.isArray(input)) {
    throw new UsageError(`${where} takes a spec object (got ${json(input)})`)
  }
  const rest: Record<string, unknown> = { ...input }
  // A spec already defined, by this reeval or the copy a spec file imported, is checked again.
  if (rest.kind === 'session-spec') delete rest.kind
  checkKeys(rest, SPEC_KEYS, where)
  const { name, bundle = [], slices = [], checks = {}, thresholds = {} } = rest
  if (typeof name !== 'string' || !name.trim()) {
    throw new UsageError(`${where} needs a name (got ${json(name)})`)
  }
  const of = `defineSessionSpec(${JSON.stringify(name)})`
  if (!isStringList(bundle)) {
    throw new UsageError(`${of}'s bundle is a list of globs (got ${json(bundle)})`)
  }
  if (!Array.isArray(slices)) {
    throw new UsageError(`${of}'s slices is a list of { name, globs } (got ${json(slices)})`)
  }
  const sliceNames: string[] = []
  for (const [i, slice] of slices.entries()) {
    const at = `${of}'s slices[${i}]`
    if (!isObjectLike(slice))
      throw new UsageError(`${at} is a { name, globs } (got ${json(slice)})`)
    checkKeys(slice, SLICE_KEYS, at)
    if (typeof slice.name !== 'string' || !slice.name.trim()) {
      throw new UsageError(`${at} needs a name (got ${json(slice.name)})`)
    }
    if (slice.name === READ_ONLY_SLICE || slice.name === UNCLASSIFIED_SLICE) {
      throw new UsageError(
        `${at} can't be named "${slice.name}": reeval gives that name to sessions no slice takes`,
      )
    }
    if (sliceNames.includes(slice.name)) {
      throw new UsageError(`${of} has two slices named "${slice.name}"`)
    }
    if (!isStringList(slice.globs) || !slice.globs.length) {
      throw new UsageError(`${at}'s globs is a list of one glob or more (got ${json(slice.globs)})`)
    }
    sliceNames.push(slice.name)
  }
  if (
    !isObjectLike(checks) ||
    Array.isArray(checks) ||
    (!Object.keys(checks).length && !bundle.length)
  ) {
    throw new UsageError(
      `${of} needs checks, by name, or a bundle, e.g. checks: { typecheck: { kind: 'required', pass: (c) => ran(c, script('typecheck')) > 0 } }`,
    )
  }
  for (const [checkName, check] of Object.entries(checks)) {
    const at = `${of}'s check "${checkName}"`
    if (!isObjectLike(check)) throw new UsageError(`${at} is a { kind, pass } (got ${json(check)})`)
    checkKeys(check, CHECK_KEYS, at)
    if (!SESSION_CHECK_KINDS.includes(check.kind as SessionCheckKind)) {
      throw new UsageError(
        `${at}'s kind is ${SESSION_CHECK_KINDS.map((k) => `'${k}'`).join(', ')} (got ${json(check.kind)})`,
      )
    }
    if (typeof check.pass !== 'function') {
      throw new UsageError(`${at}'s pass is a function of the session (got ${json(check.pass)})`)
    }
    if (check.slice !== undefined) {
      const named = typeof check.slice === 'string' ? [check.slice] : check.slice
      if (!isStringList(named) || !named.length) {
        throw new UsageError(
          `${at}'s slice is a slice name or a list of them (got ${json(check.slice)})`,
        )
      }
      for (const s of named) {
        if (sliceNames.includes(s)) continue
        const near = closest(s, sliceNames)
        throw new UsageError(
          `${at} names slice "${s}", which ${of} doesn't declare${near ? `. Did you mean "${near}"?` : sliceNames.length ? ` (it has ${sliceNames.join(', ')})` : ''}`,
        )
      }
    }
  }
  if (!isObjectLike(thresholds) || Array.isArray(thresholds)) {
    throw new UsageError(`${of}'s thresholds is an object (got ${json(thresholds)})`)
  }
  checkKeys(thresholds, THRESHOLD_KEYS, `${of}'s thresholds`)
  for (const key of ['commissionPct', 'omissionPct'] as const) {
    const v = thresholds[key]
    if (v !== undefined && !(typeof v === 'number' && v >= 0 && v <= 100)) {
      throw new UsageError(`${of}'s thresholds.${key} is a percent from 0 to 100 (got ${json(v)})`)
    }
  }
  const reads = thresholds.oversizedReadTokens
  if (reads !== undefined && !(typeof reads === 'number' && Number.isInteger(reads) && reads > 0)) {
    throw new UsageError(
      `${of}'s thresholds.oversizedReadTokens is a whole number above 0 (got ${json(reads)})`,
    )
  }
  return Object.freeze({
    kind: 'session-spec' as const,
    name,
    bundle: Object.freeze([...bundle]),
    slices: Object.freeze(
      (slices as SessionSpecSlice[]).map((s) =>
        Object.freeze({ name: s.name, globs: Object.freeze([...s.globs]) }),
      ),
    ),
    checks: Object.freeze({ ...(checks as Record<string, SessionCheck>) }),
    thresholds: Object.freeze({ ...(thresholds as SessionSpecThresholds) }),
  })
}

/**
 * Declares what a repository expects of the coding sessions recorded in it. Export it as the
 * default of an `evals/**\/*.session.ts` file: `reeval sessions` runs its checks over every stored
 * session of the repository and reports them per check, slice and harness.
 */
export function defineSessionSpec<const S extends string = never>(
  spec: SessionSpecInput<S>,
): SessionSpec {
  return sessionSpecOf(spec)
}

/** Whether `value` came from `defineSessionSpec` (any copy of reeval's). */
export const isSessionSpec = (value: unknown): value is SessionSpec =>
  isObjectLike(value) && value.kind === 'session-spec'

const PACKAGE_MANAGERS = /^(?:npm|pnpm|yarn|bun)$/

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * `ran()`'s match for the package script `name`, however a package manager runs it: `pnpm
 * typecheck`, `pnpm run typecheck`, `npm run typecheck --workspace x`, `pnpm --filter reeval
 * typecheck`, `pnpm -r typecheck` or `yarn workspace x typecheck`. Not `pnpm typecheck2`, and
 * `script('test')` isn't `pnpm test:features`.
 */
export function script(name: string): RunMatch {
  if (typeof name !== 'string' || !name.trim() || /\s/.test(name)) {
    throw new UsageError(
      `script() takes a package script's name, e.g. 'typecheck' (got ${json(name)})`,
    )
  }
  const flags = String.raw`(?:-\S+\s+(?:[^-\s]\S*\s+)??)*?`
  return {
    program: PACKAGE_MANAGERS,
    args: new RegExp(
      String.raw`^${flags}(?:workspace\s+\S+\s+${flags})?(?:run(?:-script)?\s+${flags})?${escapeRegExp(name)}(?:\s|$)`,
    ),
  }
}

/**
 * How many shell commands matching `command` ran after the session's last edit (all of them when
 * it edited nothing): a check that the agent validated what it changed, not what came before.
 */
export function ranAfterLastEdit(
  c: Pick<SessionCheckContext, 'turns'>,
  command?: string | RegExp | RunMatch,
): number {
  const trajectory = c.turns.flatMap((t) => t.trajectory)
  let last = -1
  for (const [i, e] of trajectory.entries()) if (e.type === 'file-edit') last = i
  return commandsRun(trajectory.slice(last + 1), command).hits.length
}
