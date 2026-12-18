// Runs a session spec's checks over stored sessions: each session's slice, each check's result on
// it, and rollups by check, slice and harness, with commission and omission counted apart.
import picomatch from 'picomatch'
import { HarnessCapabilityError } from '../assert.ts'
import { plural } from '../text.ts'
import {
  READ_ONLY_SLICE,
  type SessionCheckContext,
  type SessionCheckKind,
  type SessionSpec,
  type SessionSpecSlice,
  UNCLASSIFIED_SLICE,
} from './define.ts'
import { isGitCommitCommand, isValidationCommand } from './paths.ts'
import { memoBySession } from './session-data.ts'
import { repoPath, type SessionTrajectory, sessionTrajectory } from './trajectory.ts'
import type { NormalizedEvent, SessionRecord, SessionTurnRecord } from './types.ts'

/**
 * `not-eligible`: a required check on a session that didn't edit the repository and then run a
 * validation command or `git commit`. `not-checkable`: the check reads what stored sessions don't
 * have (web searches). `error`: the check threw.
 */
export type SessionCheckStatus = 'pass' | 'fail' | 'not-eligible' | 'not-checkable' | 'error'

export type SessionCheckResult = {
  check: string
  kind: SessionCheckKind
  status: SessionCheckStatus
  /** Why it wasn't checkable, or what it threw. */
  message?: string
}

export type SessionSpecVerdict = {
  sessionId: string
  harness: SessionRecord['harness']
  slice: string
  /** Whether required checks were scored: it edited the repository, then validated or committed. */
  omissionEligible: boolean
  /** The checks whose slices it's in, in the spec's order. */
  checks: SessionCheckResult[]
  /** The commission (`forbidden`, `unnecessary`) checks it failed. */
  commission: string[]
  /** The required checks it failed. */
  omission: string[]
  /** Edits outside the repository, which slices and checks leave out. */
  outsideRepoEdits: number
  bundleFilesRead: number
  bundleTokensRead: number
  maxSingleReadTokens: number
}

/** `failing` of `of` sessions, as a percent of `of`. */
export type SpecRate = { failing: number; of: number; pct: number }

export type SpecRollup = {
  sessions: number
  /** Sessions failing a commission check, of all its sessions. */
  commission: SpecRate
  /** Sessions failing a required check, of its omission-eligible sessions. */
  omission: SpecRate
}

export type SpecCheckRollup = {
  kind: SessionCheckKind
  /** The slices it checks; null for every session. */
  slices: string[] | null
  /** Sessions in its slices. */
  sessions: number
  passed: number
  failed: number
  notEligible: number
  notCheckable: number
  errors: number
  /** The sessions that failed it, in the order they were evaluated. */
  failingSessions: string[]
  /** The first not-checkable reason or error. */
  message?: string
}

export type SpecEvaluation = {
  specName: string
  /** The spec's file, relative to the repository root. */
  file: string
  sessionsEvaluated: number
  commission: SpecRate
  omission: SpecRate
  byHarness: Record<string, SpecRollup & { medianBundleTokensRead: number }>
  bySlice: Record<string, SpecRollup>
  byCheck: Record<string, SpecCheckRollup>
  verdicts: SessionSpecVerdict[]
  remarks: string[]
}

const DEFAULT_OVERSIZED_READ_TOKENS = 15_000

function median(values: readonly number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? Math.round(((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2)
    : (sorted[mid] as number)
}

const rate = (failing: number, of: number): SpecRate => ({
  failing,
  of,
  pct: of ? Math.round((failing / of) * 1000) / 10 : 0,
})
const matchers = new WeakMap<SessionSpecSlice, (path: string) => boolean>()

function sliceMatcher(slice: SessionSpecSlice): (path: string) => boolean {
  let m = matchers.get(slice)
  if (!m) {
    m = picomatch([...slice.globs], { dot: true })
    matchers.set(slice, m)
  }
  return m
}

/**
 * The first of `slices` any of `editedPaths` (repository paths) matches; `read-only` with none,
 * `unclassified` when no slice takes them.
 */
export function classifySessionSlice(
  editedPaths: readonly string[],
  slices: readonly SessionSpecSlice[],
): string {
  if (!editedPaths.length) return READ_ONLY_SLICE
  for (const slice of slices) {
    const m = sliceMatcher(slice)
    if (editedPaths.some((p) => m(p))) return slice.name
  }
  return UNCLASSIFIED_SLICE
}

/** `session`'s rebuilt trajectory, once per stored copy of its events. */
export const trajectoryOf = (
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  turns: readonly SessionTurnRecord[] = [],
): SessionTrajectory =>
  memoBySession('trajectory', session.sessionId, events, () =>
    sessionTrajectory(session, events, turns),
  )

function runCheck(
  pass: (c: SessionCheckContext) => boolean,
  c: SessionCheckContext,
): Pick<SessionCheckResult, 'status' | 'message'> {
  try {
    const ok: unknown = pass(c)
    if (typeof ok !== 'boolean') {
      return {
        status: 'error',
        message: `pass returned ${ok instanceof Promise ? 'a promise' : JSON.stringify(ok)}, not true or false`,
      }
    }
    return { status: ok ? 'pass' : 'fail' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // By name: the spec file may import another copy of reeval than the one running it.
    const notCheckable = error instanceof Error && error.name === new HarnessCapabilityError().name
    return { status: notCheckable ? 'not-checkable' : 'error', message }
  }
}

/** Runs `spec`'s checks on one session. */
export function evaluateSessionAgainstSpec(
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  spec: SessionSpec,
  turns: readonly SessionTurnRecord[] = [],
): SessionSpecVerdict {
  const t = trajectoryOf(session, events, turns)
  const slice = classifySessionSlice(t.editedPaths, spec.slices)
  const omissionEligible =
    t.editedPaths.length > 0 &&
    t.commands.some((cmd) => isValidationCommand(cmd) || isGitCommitCommand(cmd))
  const c: SessionCheckContext = {
    turns: t.turns,
    execs: [],
    changedFiles: t.editedPaths.map((path) => ({ path, status: 'modified' })),
    session: {
      id: session.sessionId,
      harness: session.harness,
      model: session.model,
      slice,
      gitBranch: session.gitBranch,
      costUsd: session.costUsd,
    },
  }
  const checks: SessionCheckResult[] = []
  for (const [name, check] of Object.entries(spec.checks)) {
    const slices = check.slice === undefined ? null : [check.slice].flat()
    if (slices && !slices.includes(slice)) continue
    if (check.kind === 'required' && !omissionEligible) {
      checks.push({ check: name, kind: check.kind, status: 'not-eligible' })
      continue
    }
    checks.push({ check: name, kind: check.kind, ...runCheck(check.pass, c) })
  }
  const failed = (required: boolean) =>
    checks
      .filter((r) => r.status === 'fail' && (r.kind === 'required') === required)
      .map((r) => r.check)

  const bundle = spec.bundle.length ? picomatch([...spec.bundle], { dot: true }) : null
  const bundleReadFiles = new Set<string>()
  let bundleTokensRead = 0
  let maxSingleReadTokens = 0
  for (const e of events) {
    if (e.type !== 'file_read' || !e.path) continue
    const path = repoPath(session.repoRoot, e.path).path
    if (!e.isLazyDoc && !bundle?.(path)) continue
    bundleReadFiles.add(path)
    const tok = e.estTokens ?? 0
    bundleTokensRead += tok
    if (tok > maxSingleReadTokens) maxSingleReadTokens = tok
  }

  return {
    sessionId: session.sessionId,
    harness: session.harness,
    slice,
    omissionEligible,
    checks,
    commission: failed(false),
    omission: failed(true),
    outsideRepoEdits: t.outsideRepoPaths.length,
    bundleFilesRead: bundleReadFiles.size,
    bundleTokensRead,
    maxSingleReadTokens,
  }
}

function rollup(verdicts: readonly SessionSpecVerdict[]): SpecRollup {
  const eligible = verdicts.filter((v) => v.omissionEligible)
  return {
    sessions: verdicts.length,
    commission: rate(verdicts.filter((v) => v.commission.length > 0).length, verdicts.length),
    omission: rate(eligible.filter((v) => v.omission.length > 0).length, eligible.length),
  }
}

function groupBy<K extends string>(
  verdicts: readonly SessionSpecVerdict[],
  key: (v: SessionSpecVerdict) => K,
): Map<K, SessionSpecVerdict[]> {
  const out = new Map<K, SessionSpecVerdict[]>()
  for (const v of verdicts) {
    const k = key(v)
    const list = out.get(k)
    if (list) list.push(v)
    else out.set(k, [v])
  }
  return out
}

/** Runs `spec` over `sessions` and rolls the results up, with remarks on its thresholds. */
export function evaluateSpec(
  sessions: readonly SessionRecord[],
  eventsBySession: ReadonlyMap<string, readonly NormalizedEvent[]>,
  spec: SessionSpec,
  options: {
    file?: string
    turnsBySession?: ReadonlyMap<string, readonly SessionTurnRecord[]>
  } = {},
): SpecEvaluation {
  const verdicts = sessions.map((s) =>
    evaluateSessionAgainstSpec(
      s,
      eventsBySession.get(s.sessionId) ?? [],
      spec,
      options.turnsBySession?.get(s.sessionId) ?? [],
    ),
  )
  const all = rollup(verdicts)

  const byHarness: SpecEvaluation['byHarness'] = {}
  for (const [harness, mine] of groupBy(verdicts, (v) => v.harness)) {
    byHarness[harness] = {
      ...rollup(mine),
      medianBundleTokensRead: median(mine.map((v) => v.bundleTokensRead)),
    }
  }
  const bySlice: SpecEvaluation['bySlice'] = {}
  for (const [slice, mine] of groupBy(verdicts, (v) => v.slice)) bySlice[slice] = rollup(mine)

  const byCheck: SpecEvaluation['byCheck'] = {}
  for (const [name, check] of Object.entries(spec.checks)) {
    const results = verdicts.flatMap((v) =>
      v.checks.filter((r) => r.check === name).map((r) => ({ r, sessionId: v.sessionId })),
    )
    const count = (status: SessionCheckStatus) => results.filter((x) => x.r.status === status)
    const message = results.find((x) => x.r.message !== undefined)?.r.message
    byCheck[name] = {
      kind: check.kind,
      slices: check.slice === undefined ? null : [check.slice].flat(),
      sessions: results.length,
      passed: count('pass').length,
      failed: count('fail').length,
      notEligible: count('not-eligible').length,
      notCheckable: count('not-checkable').length,
      errors: count('error').length,
      failingSessions: count('fail').map((x) => x.sessionId),
      ...(message !== undefined ? { message } : {}),
    }
  }

  const remarks: string[] = []
  const { commissionPct, omissionPct } = spec.thresholds
  if (commissionPct !== undefined && all.commission.pct > commissionPct) {
    remarks.push(
      `commission failures in ${all.commission.pct}% of sessions (${all.commission.failing}/${all.commission.of}), over the ${commissionPct}% threshold`,
    )
  }
  if (omissionPct !== undefined && all.omission.pct > omissionPct) {
    remarks.push(
      `omission failures in ${all.omission.pct}% of eligible sessions (${all.omission.failing}/${all.omission.of}), over the ${omissionPct}% threshold`,
    )
  }
  const oversizedLimit = spec.thresholds.oversizedReadTokens ?? DEFAULT_OVERSIZED_READ_TOKENS
  const oversized = verdicts.filter((v) => v.maxSingleReadTokens > oversizedLimit)
  if (oversized.length > 0) {
    const worst = Math.max(...oversized.map((v) => v.maxSingleReadTokens))
    remarks.push(
      `${plural(oversized.length, 'session')} had an oversized lazy doc read (max ~${worst.toLocaleString('en-US')} tokens, limit ${oversizedLimit.toLocaleString('en-US')})`,
    )
  }
  const forbidden = Object.entries(byCheck).filter(([, r]) => r.kind === 'forbidden' && r.failed)
  if (forbidden.length > 0) {
    const sessionsHit = new Set(forbidden.flatMap(([, r]) => r.failingSessions)).size
    remarks.push(
      `forbidden checks failed in ${plural(sessionsHit, 'session')}: ${forbidden.map(([n]) => n).join(', ')}`,
    )
  }
  for (const [name, r] of Object.entries(byCheck)) {
    if (r.notCheckable) {
      remarks.push(`check "${name}" can't be checked on recorded sessions: ${r.message}`)
    } else if (r.errors) {
      remarks.push(`check "${name}" threw in ${plural(r.errors, 'session')}: ${r.message}`)
    }
  }
  const outside = verdicts.filter((v) => v.outsideRepoEdits > 0).length
  if (outside > 0) {
    remarks.push(
      `${plural(outside, 'session')} also edited files outside the repository, which slices and checks leave out`,
    )
  }

  return {
    specName: spec.name,
    file: options.file ?? '',
    sessionsEvaluated: verdicts.length,
    commission: all.commission,
    omission: all.omission,
    byHarness,
    bySlice,
    byCheck,
    verdicts,
    remarks,
  }
}
