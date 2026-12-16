// Read-time insights over recorded sessions: friction (the same failure recurring across
// sessions), thrash (retry loops, edit/fail cycles, unchanged re-reads), long turns, and token
// usage. Pure functions over stored metadata, so heuristics can change without re-recording.
import { isFailed, isToolEvent, parseCommand } from './calls.ts'
import type { FrictionEvidence } from './friction.ts'
import { computeOneShot, isReadOnlyShell, type OneShotInsights } from './one-shot.ts'
import { type CostTotalSource, totalCostSource } from './pricing.ts'
import { memoBySession } from './session-data.ts'
import {
  FAILURE_KINDS,
  type FailureKind,
  type NormalizedEvent,
  type SessionAgentRecord,
  type SessionCostSource,
  type SessionRecord,
  type SessionTurnRecord,
} from './types.ts'

/** A long turn needs at least this many recorded turns to use the repo's own baseline. */
export const MIN_TURNS_FOR_RELATIVE = 20
/** Long-turn threshold when the repo has too few turns for a baseline. */
export const FALLBACK_LONG_TURN_MS = 120_000
/** A relative long-turn threshold is never below this. */
export const MIN_LONG_TURN_MS = 30_000
/** Percentile of the repo's turn durations that marks a turn as long. */
export const LONG_TURN_PERCENTILE = 0.9
/** Same command run this many times in one turn, with a failure among them, is a retry loop. */
export const RETRY_LOOP_MIN_RUNS = 3
/** A file edited this many times in one turn, with failures in between, is an edit/fail cycle. */
export const EDIT_CYCLE_MIN_EDITS = 3
/** An unchanged file read this many times in one session is a re-read. */
export const REREAD_MIN_READS = 3
/** A failure seen in this many sessions, or this many times overall, counts as friction. */
export const FRICTION_MIN_SESSIONS = 2
export const FRICTION_MIN_FAILURES = 3

const LIST_CAP = 25

export type FrictionItem = {
  kind: 'shell' | 'tool'
  /** Normalized command (`gh issue view <arg> --repo <arg>`) or tool name. */
  fingerprint: string
  /** Scrubbed error template shared by the failures; null when none was captured. */
  errorSig: string | null
  /**
   * The kind most of the failures were; null when none was classified (sessions recorded before
   * kinds were).
   */
  failureKind: FailureKind | null
  failures: number
  sessions: number
  /** Distinct calendar days (UTC) the failure was seen on. */
  days: number
  lastSeen: string
  /** One redacted command line that failed this way, for context. */
  sampleCommand: string | null
  /** Most recent first, capped. */
  sessionIds: string[]
  /**
   * Where the newest failures are, most recent first, capped at {@link FRICTION_REF_CAP}: pointers
   * only, for finding their evidence slices.
   */
  refs: FrictionRef[]
  hint: string
  /**
   * The newest kept evidence for one of the failures: raw text, masked and clipped. Read from the
   * local evidence database when a report is built; never stored in `sessions.db` or exported.
   */
  evidence?: FrictionEvidence | null
}

/** One failing call behind a friction item. */
export type FrictionRef = {
  sessionId: string
  /** The user turn (1-based) it ran in; null when unknown. */
  turn: number | null
  /** The call's pointer into its transcript; null with `sessions.evidence: off`. */
  entryRef: string | null
}

/** A friction item keeps pointers to this many of its newest failures. */
export const FRICTION_REF_CAP = 5

export type FailureKindItem = {
  /** Null for failures in sessions recorded before kinds were classified. */
  kind: FailureKind | null
  failures: number
  sessions: number
}

/** How each failure kind reads in a sentence ("12 of these were permission denials"). */
export const FAILURE_KIND_LABELS: Record<FailureKind, string> = {
  denied: 'permission denials',
  policy: 'refusals by harness policy',
  not_found: 'not found (file, command or directory)',
  shell_syntax: 'shell syntax errors',
  check_failed: 'failed checks (tests, types, lint, build)',
  timeout: 'timeouts',
  tool_error: 'tool errors',
  other: 'other failures',
}

export type ThrashKind = 'retry_loop' | 'edit_fail_cycle' | 'reread'

export type ThrashItem = {
  kind: ThrashKind
  /** Command fingerprint for `retry_loop`, repo-relative path otherwise. */
  target: string
  sessions: number
  /** Number of loops, cycles or re-read runs found across sessions. */
  occurrences: number
  /** Most runs, edits or reads in one occurrence. */
  maxRepeats: number
  sessionIds: string[]
  hint: string
}

export type LongTurnItem = {
  sessionId: string
  title: string | null
  turn: number
  startedAt: string | null
  activeMs: number
  /**
   * Time the main agent spent in tool calls, from each call's active `durationMs`, overlapping
   * calls counted once. A subagent's time counts as its spawning call's.
   */
  toolMs: number
  /** `activeMs - toolMs`: time the model spent generating between tool calls. */
  modelMs: number
  toolCalls: number
  toolErrors: number
  /** The single slowest call in the turn. */
  slowest: { label: string; durationMs: number } | null
  /** Null when the harness kept no token counts for the session (Cursor without its usage export). */
  tokens: number | null
}

export type TokenSessionItem = {
  sessionId: string
  title: string | null
  model: string | null
  costUsd: number | null
  /** Where `costUsd` comes from; null with no cost. */
  costSource: SessionCostSource | null
  tokens: number
  turns: number
  subagentCount: number
}

export type TokenTurnItem = {
  sessionId: string
  title: string | null
  turn: number
  tokens: number
  outputTokens: number
  cacheReadTokens: number
}

export type TokenInsights = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  costUsd: number | null
  /** Where `costUsd` comes from; `mixed` when it adds recorded costs to estimated ones. */
  costSource: CostTotalSource | null
  /** Share of input-side tokens served from the prompt cache. */
  cacheHitPct: number
  /** Median tokens of the first model call: the fixed context every session starts with. */
  medianTurn1InputTokens: number | null
  /** Sessions that hit at least one context compaction. */
  sessionsWithCompaction: number
  byModel: Array<{
    model: string
    sessions: number
    tokens: number
    costUsd: number | null
    costSource: CostTotalSource | null
  }>
  topSessions: TokenSessionItem[]
  topTurns: TokenTurnItem[]
}

export type SessionsInsights = {
  thresholds: {
    longTurnMs: number
    /**
     * `relative` when derived from the turns of the sessions in the report (so a `--since`
     * window moves it), `fixed` when there were too few.
     */
    longTurnBasis: 'relative' | 'fixed'
    turnsSampled: number
  }
  friction: FrictionItem[]
  /**
   * Friction items left out because they were dismissed (marked fixed or not a problem) and have
   * not failed again since.
   */
  frictionDismissed: number
  /** Every failed call, recurring or not, by its kind; most failures first. */
  failureKinds: FailureKindItem[]
  thrash: ThrashItem[]
  longTurns: LongTurnItem[]
  tokens: TokenInsights
  /** One-shot rate of edit turns, overall, by model and by task type (see `one-shot.ts`). */
  oneShot: OneShotInsights
}

export type InsightsInput = {
  sessions: readonly SessionRecord[]
  eventsBySession: ReadonlyMap<string, readonly NormalizedEvent[]>
  turnsBySession: ReadonlyMap<string, readonly SessionTurnRecord[]>
  /** Subagents per session, for the model of each subagent's edits. */
  agentsBySession?: ReadonlyMap<string, readonly SessionAgentRecord[]>
}

const NO_SUBCOMMAND = new Set([
  'awk',
  'cat',
  'cd',
  'cp',
  'cut',
  'echo',
  'find',
  'grep',
  'head',
  'jq',
  'ls',
  'mkdir',
  'mv',
  'nm',
  'rg',
  'rm',
  'sed',
  'sleep',
  'sort',
  'tail',
  'test',
  'touch',
  'tr',
  'uniq',
  'wc',
  'xargs',
])
const SUBCOMMAND_RE = /^[a-z][a-z0-9:_-]*$/
const MAX_SUBCOMMANDS = 2
/** Programs whose first word is the only subcommand (`pnpm test`, `git log`, `cargo build`). */
const ONE_SUBCOMMAND = new Set(['bun', 'cargo', 'git', 'go', 'make', 'npm', 'pnpm', 'yarn'])
/** Words that take the next word as a second subcommand (`pnpm run lint`). */
const RUN_WORDS = new Set(['run', 'exec', 'dlx', 'workspace'])

function subcommandLimit(program: string, first: string | undefined): number {
  if (NO_SUBCOMMAND.has(program)) return 0
  if (ONE_SUBCOMMAND.has(program)) return first && RUN_WORDS.has(first) ? 2 : 1
  return MAX_SUBCOMMANDS
}

/** Interpreters whose first positional argument is the script, kept by its file name. */
const INTERPRETERS = new Set(['bash', 'deno', 'node', 'python', 'python3', 'ruby', 'sh', 'tsx'])

/**
 * Reduces a shell command line to a stable fingerprint: each segment's program, its subcommands
 * (`gh issue view`, `pnpm --filter <arg> build`), an interpreter's script name, and its flags,
 * with every other argument as `<arg>`. The word after a flag is taken as the flag's value.
 * `cd` segments are dropped. Two runs of the same command with different paths, ids or patterns
 * share a fingerprint.
 */
export function fingerprintCommand(command: string): string {
  const parts: string[] = []
  for (const seg of parseCommand(command)) {
    if (!seg.program || seg.program === 'cd') continue
    const program = seg.program.split('/').pop() ?? seg.program
    const words = [program]
    const interpreter = INTERPRETERS.has(program)
    const firstWord = seg.args.find((a) => !a.startsWith('-'))
    const limit = subcommandLimit(program, firstWord)
    let subcommands = 0
    let script = false
    let flagValue = false
    const pushArg = () => {
      if (words[words.length - 1] !== '<arg>') words.push('<arg>')
    }
    for (const arg of seg.args) {
      if (arg.startsWith('-')) {
        const flag = arg.split('=')[0] as string
        words.push(/^-\d+$/.test(flag) ? '-<n>' : flag)
        flagValue = !arg.includes('=') && !interpreter
      } else if (interpreter && !script) {
        words.push(arg.split('/').pop() ?? arg)
        script = true
      } else if (flagValue) {
        pushArg()
        flagValue = false
      } else if (subcommands < limit && SUBCOMMAND_RE.test(arg)) {
        words.push(arg)
        subcommands++
      } else {
        subcommands = limit
        pushArg()
      }
    }
    parts.push(words.join(' '))
  }
  const out = parts.join(' ; ')
  return out.length > 160 ? `${out.slice(0, 159)}…` : out || command.trim().slice(0, 160)
}

const isMainAgent = (e: NormalizedEvent): boolean => e.agentId === undefined

const turnTokens = (t: SessionTurnRecord): number =>
  t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens

const sessionTokens = (s: SessionRecord): number =>
  s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx] as number
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2
    ? (sorted[mid] as number)
    : Math.round(((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2)
}

const dayOf = (ts: string): string => ts.slice(0, 10)

function frictionHint(
  kind: FrictionItem['kind'],
  fingerprint: string,
  sig: string | null,
  failureKind: FailureKind | null,
): string {
  if (failureKind === 'denied') {
    return 'Refused by a permission rule, a sandbox or the user. Allowlist it if it is safe, or tell the agent what to run instead.'
  }
  if (failureKind === 'policy') {
    return 'Refused by the harness itself (a hook, the auto mode classifier or a blocked pattern). No allowlist entry changes that: tell the agent what to do instead, or dismiss it.'
  }
  if (failureKind === 'check_failed') {
    return `\`${fingerprint}\` ran and failed. If agents keep breaking the same check, document what it checks and how to run it locally before editing.`
  }
  if (failureKind === 'timeout') {
    return `\`${fingerprint}\` keeps timing out. Give agents a faster or narrower variant, or a longer timeout.`
  }
  const s = sig?.toLowerCase() ?? ''
  if (/command not found|not recognized|no such file or directory.*(bin|exec)|enoent/.test(s)) {
    return 'The tool is missing or not on PATH in agent shells. Document the setup, or point the agent at the right binary.'
  }
  if (/permission denied|eacces|operation not permitted|not allowed/.test(s)) {
    return 'Blocked by permissions or a sandbox. Allowlist it, or tell the agent which command to use instead.'
  }
  if (/unknown (option|flag|command)|unrecognized|invalid (option|argument)|usage:/.test(s)) {
    return 'The agent keeps guessing the wrong flags. Add the working invocation to AGENTS.md or a skill.'
  }
  if (/auth|login|credential|unauthori[sz]ed|forbidden|token/.test(s)) {
    return 'Fails on auth. Document how agents should authenticate, or avoid the call.'
  }
  if (kind === 'tool') {
    return `\`${fingerprint}\` keeps failing the same way. Check whether a rule or skill sends the agent down this path.`
  }
  return `\`${fingerprint}\` keeps failing the same way. Document the working invocation or add a script the agent can call.`
}

function thrashHint(kind: ThrashKind, target: string): string {
  if (kind === 'retry_loop') {
    return `The agent reruns \`${target}\` hoping for a different result. Document what it should check before retrying.`
  }
  if (kind === 'edit_fail_cycle') {
    return `Edit, fail, edit loops on ${target}. A doc on how this file is validated, or a faster check, might break the loop.`
  }
  return `${target} is read repeatedly without changing. It may be too long to keep in context; consider splitting it or summarizing it in a rule.`
}

/** A session's failed calls, each with the fingerprint friction groups it by. */
function sessionFailures(
  sessionId: string,
  events: readonly NormalizedEvent[],
): Array<{ e: NormalizedEvent; kind: FrictionItem['kind']; fingerprint: string }> {
  return memoBySession('failures', sessionId, events, () =>
    events.flatMap((e) => {
      if (!isToolEvent(e) || !isFailed(e)) return []
      const kind: FrictionItem['kind'] = e.type === 'shell_exec' ? 'shell' : 'tool'
      const fingerprint =
        kind === 'shell' && e.command ? fingerprintCommand(e.command) : (e.tool ?? 'unknown')
      return [{ e, kind, fingerprint }]
    }),
  )
}

/**
 * How friction groups failures, shared with optimize so their counts line up. Not by failure kind:
 * sessions recorded before kinds were classified have none, and would split a group in two.
 */
export const frictionKey = (
  kind: FrictionItem['kind'],
  fingerprint: string,
  errorSig: string | null,
): string => `${kind}\u0000${fingerprint}\u0000${errorSig ?? ''}`

/** The kind most of a group's classified failures had; ties go to the first in `FAILURE_KINDS`. */
function mostCommonKind(kinds: ReadonlyMap<FailureKind, number>): FailureKind | null {
  let best: FailureKind | null = null
  for (const k of FAILURE_KINDS) {
    const n = kinds.get(k) ?? 0
    if (n > 0 && (best === null || n > (kinds.get(best) ?? 0))) best = k
  }
  return best
}

function computeFailureKinds(input: InsightsInput): FailureKindItem[] {
  const acc = new Map<FailureKind | null, { failures: number; sessions: Set<string> }>()
  for (const s of input.sessions) {
    for (const { e } of sessionFailures(
      s.sessionId,
      input.eventsBySession.get(s.sessionId) ?? [],
    )) {
      const kind = e.failureKind ?? null
      const a = acc.get(kind) ?? { failures: 0, sessions: new Set<string>() }
      a.failures++
      a.sessions.add(s.sessionId)
      acc.set(kind, a)
    }
  }
  return [...acc.entries()]
    .map(([kind, a]) => ({ kind, failures: a.failures, sessions: a.sessions.size }))
    .sort((a, b) => b.failures - a.failures || String(a.kind).localeCompare(String(b.kind)))
}

function computeFriction(input: InsightsInput): FrictionItem[] {
  type Acc = {
    kind: FrictionItem['kind']
    fingerprint: string
    errorSig: string | null
    kinds: Map<FailureKind, number>
    failures: number
    sessions: Map<string, string>
    days: Set<string>
    lastSeen: string
    sampleCommand: string | null
    refs: Array<FrictionRef & { ts: string }>
  }
  const groups = new Map<string, Acc>()
  for (const s of input.sessions) {
    for (const { e, kind, fingerprint } of sessionFailures(
      s.sessionId,
      input.eventsBySession.get(s.sessionId) ?? [],
    )) {
      const errorSig = e.errorSig ?? null
      const key = frictionKey(kind, fingerprint, errorSig)
      const acc = groups.get(key) ?? {
        kind,
        fingerprint,
        errorSig,
        kinds: new Map<FailureKind, number>(),
        failures: 0,
        sessions: new Map<string, string>(),
        days: new Set<string>(),
        lastSeen: e.ts,
        sampleCommand: null,
        refs: [],
      }
      acc.failures++
      acc.refs.push({
        sessionId: s.sessionId,
        turn: e.turn ?? null,
        entryRef: e.entryRef ?? null,
        ts: e.ts,
      })
      if (e.failureKind) acc.kinds.set(e.failureKind, (acc.kinds.get(e.failureKind) ?? 0) + 1)
      const prev = acc.sessions.get(s.sessionId)
      if (!prev || e.ts > prev) acc.sessions.set(s.sessionId, e.ts)
      acc.days.add(dayOf(e.ts))
      if (e.ts >= acc.lastSeen) {
        acc.lastSeen = e.ts
        if (e.command) acc.sampleCommand = e.command
      }
      if (acc.sampleCommand === null && e.command) acc.sampleCommand = e.command
      groups.set(key, acc)
    }
  }
  return [...groups.values()]
    .filter((g) => g.sessions.size >= FRICTION_MIN_SESSIONS || g.failures >= FRICTION_MIN_FAILURES)
    .map((g) => ({ ...g, failureKind: mostCommonKind(g.kinds) }))
    .map((g) => ({
      kind: g.kind,
      fingerprint: g.fingerprint,
      errorSig: g.errorSig,
      failureKind: g.failureKind,
      failures: g.failures,
      sessions: g.sessions.size,
      days: g.days.size,
      lastSeen: g.lastSeen,
      sampleCommand: g.sampleCommand,
      sessionIds: [...g.sessions.entries()]
        .sort((a, b) => b[1].localeCompare(a[1]))
        .slice(0, 10)
        .map(([id]) => id),
      refs: g.refs
        .sort((a, b) => b.ts.localeCompare(a.ts))
        .slice(0, FRICTION_REF_CAP)
        .map(({ ts: _, ...r }) => r),
      hint: frictionHint(g.kind, g.fingerprint, g.errorSig, g.failureKind),
    }))
    .sort(
      (a, b) =>
        b.sessions - a.sessions ||
        b.failures - a.failures ||
        b.lastSeen.localeCompare(a.lastSeen) ||
        a.fingerprint.localeCompare(b.fingerprint),
    )
    .slice(0, LIST_CAP)
}

export type ThrashHit = {
  kind: ThrashKind
  target: string
  repeats: number
  /** The turn a retry loop or edit/fail cycle ran in; null for a re-read, which spans turns. */
  turn: number | null
  /** The subagent it ran in; absent for the main agent. */
  agentId?: string
  /** For a retry loop, the exact command rerun (whitespace-normalized); `target` is its fingerprint. */
  command?: string
}

/** A command line with runs of whitespace collapsed, as retry loops compare commands. */
export const normalizeCommand = (command: string): string => command.replace(/\s+/g, ' ').trim()

/**
 * A failure between edits that says the edits didn't work: a check that ran and failed. A refused
 * call, a missing file or a shell typo says nothing about the edits. A failure recorded before
 * kinds were classified still counts, unless it was a read-only command.
 */
function failsEditCycle(e: NormalizedEvent): boolean {
  if (!isFailed(e)) return false
  if (e.failureKind !== undefined) return e.failureKind === 'check_failed'
  return e.type === 'shell_exec' && !isReadOnlyShell(e)
}

/** Thrash in one agent's events (the main agent or one subagent). */
function findAgentThrash(events: readonly NormalizedEvent[], hits: ThrashHit[]): void {
  const calls = events.filter(isToolEvent)
  const byTurn = new Map<number, NormalizedEvent[]>()
  for (const e of calls) {
    const turn = e.turn ?? 0
    const list = byTurn.get(turn) ?? []
    list.push(e)
    byTurn.set(turn, list)
  }

  const agentId = events.find((e) => e.agentId !== undefined)?.agentId
  const where = (turn: number | null) => ({ turn, ...(agentId ? { agentId } : {}) })
  for (const [turn, turnEvents] of byTurn) {
    // Retry loops: the exact same command run repeatedly in a turn, failing at least once.
    const runs = new Map<string, { count: number; failed: boolean; fingerprint: string }>()
    for (const e of turnEvents) {
      if (e.type !== 'shell_exec' || !e.command) continue
      const key = normalizeCommand(e.command)
      const r = runs.get(key) ?? { count: 0, failed: false, fingerprint: fingerprintCommand(key) }
      r.count++
      r.failed ||= isFailed(e)
      runs.set(key, r)
    }
    for (const [command, r] of runs) {
      if (r.count >= RETRY_LOOP_MIN_RUNS && r.failed) {
        hits.push({
          kind: 'retry_loop',
          target: r.fingerprint,
          repeats: r.count,
          ...where(turn),
          command,
        })
      }
    }

    // Edit/fail cycles: a file edited repeatedly with failures (its own failed edits included)
    // between its edits.
    const edits = new Map<string, { count: number; failsBetween: number; pending: boolean }>()
    for (const e of turnEvents) {
      if (e.type === 'file_edit' && e.path) {
        const st = edits.get(e.path) ?? { count: 0, failsBetween: 0, pending: false }
        if (st.pending) st.failsBetween++
        st.count++
        st.pending = isFailed(e) && e.failureKind !== 'denied' && e.failureKind !== 'policy'
        edits.set(e.path, st)
      } else if (failsEditCycle(e)) {
        for (const st of edits.values()) st.pending = true
      }
    }
    for (const [path, st] of edits) {
      if (st.count >= EDIT_CYCLE_MIN_EDITS && st.failsBetween >= EDIT_CYCLE_MIN_EDITS - 1) {
        hits.push({ kind: 'edit_fail_cycle', target: path, repeats: st.count, ...where(turn) })
      }
    }
  }

  // Unchanged re-reads across the session: the same part of a file (path, offset and limit) read
  // again with no edit to the file in between. Any edit counts, including ones only recorded by
  // an edit hook, so `isToolEvent` doesn't filter them here.
  const reads = new Map<string, Map<string, number>>()
  const flagged = new Map<string, number>()
  for (const e of events) {
    if (!e.path) continue
    if (e.type === 'file_edit') {
      reads.delete(e.path)
    } else if (e.type === 'file_read' && isToolEvent(e)) {
      const parts = reads.get(e.path) ?? new Map<string, number>()
      const range = `${e.lineOffset ?? ''}:${e.lineLimit ?? ''}`
      const n = (parts.get(range) ?? 0) + 1
      parts.set(range, n)
      reads.set(e.path, parts)
      if (n >= REREAD_MIN_READS) flagged.set(e.path, Math.max(flagged.get(e.path) ?? 0, n))
    }
  }
  for (const [path, n] of flagged) {
    hits.push({ kind: 'reread', target: path, repeats: n, ...where(null) })
  }
}

/** Thrash found in one session's events: the main agent's, then each subagent's. */
/** {@link findSessionThrash}, once per session's events (see `session-data.ts`). */
export const sessionThrash = (
  sessionId: string,
  events: readonly NormalizedEvent[],
): readonly ThrashHit[] =>
  memoBySession('thrash', sessionId, events, () => findSessionThrash(events))

export function findSessionThrash(events: readonly NormalizedEvent[]): ThrashHit[] {
  const byAgent = new Map<string, NormalizedEvent[]>()
  for (const e of events) {
    const key = e.agentId ?? ''
    const list = byAgent.get(key) ?? []
    list.push(e)
    byAgent.set(key, list)
  }
  const hits: ThrashHit[] = []
  for (const agentEvents of byAgent.values()) findAgentThrash(agentEvents, hits)
  return hits
}

function computeThrash(input: InsightsInput): ThrashItem[] {
  type Acc = {
    kind: ThrashKind
    target: string
    sessions: Map<string, string>
    occurrences: number
    maxRepeats: number
  }
  const groups = new Map<string, Acc>()
  for (const s of input.sessions) {
    for (const hit of sessionThrash(s.sessionId, input.eventsBySession.get(s.sessionId) ?? [])) {
      const key = `${hit.kind}\u0000${hit.target}`
      const acc = groups.get(key) ?? {
        kind: hit.kind,
        target: hit.target,
        sessions: new Map<string, string>(),
        occurrences: 0,
        maxRepeats: 0,
      }
      acc.occurrences++
      acc.maxRepeats = Math.max(acc.maxRepeats, hit.repeats)
      acc.sessions.set(s.sessionId, s.startedAt)
      groups.set(key, acc)
    }
  }
  const kindOrder: Record<ThrashKind, number> = { retry_loop: 0, edit_fail_cycle: 1, reread: 2 }
  return [...groups.values()]
    .map((g) => ({
      kind: g.kind,
      target: g.target,
      sessions: g.sessions.size,
      occurrences: g.occurrences,
      maxRepeats: g.maxRepeats,
      sessionIds: [...g.sessions.entries()]
        .sort((a, b) => b[1].localeCompare(a[1]))
        .slice(0, 10)
        .map(([id]) => id),
      hint: thrashHint(g.kind, g.target),
    }))
    .sort(
      (a, b) =>
        b.sessions - a.sessions ||
        b.occurrences - a.occurrences ||
        kindOrder[a.kind] - kindOrder[b.kind] ||
        a.target.localeCompare(b.target),
    )
    .slice(0, LIST_CAP)
}

function callLabel(e: NormalizedEvent): string {
  if (e.type === 'shell_exec') return e.program ?? e.command ?? e.tool ?? 'shell'
  if (e.path) return `${e.tool ?? e.type} ${e.path}`
  if (e.detail) return `${e.tool ?? e.type} ${e.detail}`
  return e.tool ?? e.type
}

/** Wall time covered by calls that may overlap (parallel calls count once). */
function coveredMs(intervals: Array<[number, number]>): number {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  let total = 0
  let curStart = Number.NEGATIVE_INFINITY
  let curEnd = Number.NEGATIVE_INFINITY
  for (const [a, b] of sorted) {
    if (a > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart
      curStart = a
      curEnd = b
    } else {
      curEnd = Math.max(curEnd, b)
    }
  }
  if (curEnd > curStart) total += curEnd - curStart
  return total
}

/**
 * Every timed turn of a session as a long turn would show it, once per session's events (see
 * `session-data.ts`); the report keeps the ones past its threshold.
 */
function sessionTurnSummaries(
  s: SessionRecord,
  events: readonly NormalizedEvent[],
  turns: readonly SessionTurnRecord[],
): readonly LongTurnItem[] {
  return memoBySession('turnSummaries', s.sessionId, events, () => {
    const calls = new Map<number, NormalizedEvent[]>()
    for (const e of events) {
      if (e.turn === undefined || !isToolEvent(e) || !isMainAgent(e)) continue
      const list = calls.get(e.turn) ?? []
      list.push(e)
      calls.set(e.turn, list)
    }
    const out: LongTurnItem[] = []
    for (const t of turns) {
      if (t.activeMs === null || t.activeMs <= 0) continue
      const intervals: Array<[number, number]> = []
      let toolErrors = 0
      let slowest: LongTurnItem['slowest'] = null
      const turnCalls = calls.get(t.turn) ?? []
      for (const e of turnCalls) {
        if (isFailed(e)) toolErrors++
        const d = e.durationMs ?? 0
        // Claude Code times a call from its call row; Cursor's hooks fire as it finishes.
        const ts = Date.parse(e.ts)
        const start = s.harness === 'cursor' ? ts - d : ts
        if (d > 0 && Number.isFinite(start)) intervals.push([start, start + d])
        if (d > 0 && (!slowest || d > slowest.durationMs)) {
          // Capped like the turn's tool time: a call can't outlast the turn's active time.
          slowest = { label: callLabel(e), durationMs: Math.min(d, t.activeMs) }
        }
      }
      const toolMs = Math.min(coveredMs(intervals), t.activeMs)
      out.push({
        sessionId: s.sessionId,
        title: s.title ?? null,
        turn: t.turn,
        startedAt: t.startedAt,
        activeMs: t.activeMs,
        toolMs,
        modelMs: t.activeMs - toolMs,
        toolCalls: turnCalls.length,
        toolErrors,
        slowest,
        tokens: s.usageSource === 'none' ? null : turnTokens(t),
      })
    }
    return out
  })
}

function computeLongTurns(input: InsightsInput): {
  thresholds: SessionsInsights['thresholds']
  longTurns: LongTurnItem[]
} {
  const allActive: number[] = []
  for (const s of input.sessions) {
    for (const t of input.turnsBySession.get(s.sessionId) ?? []) {
      if (t.activeMs !== null && t.activeMs > 0) allActive.push(t.activeMs)
    }
  }
  const relative = allActive.length >= MIN_TURNS_FOR_RELATIVE
  const longTurnMs = relative
    ? Math.max(MIN_LONG_TURN_MS, percentile(allActive, LONG_TURN_PERCENTILE))
    : FALLBACK_LONG_TURN_MS

  const items: LongTurnItem[] = []
  for (const s of input.sessions) {
    for (const t of sessionTurnSummaries(
      s,
      input.eventsBySession.get(s.sessionId) ?? [],
      input.turnsBySession.get(s.sessionId) ?? [],
    )) {
      if (t.activeMs >= longTurnMs) items.push(t)
    }
  }
  items.sort((a, b) => b.activeMs - a.activeMs || a.sessionId.localeCompare(b.sessionId))
  return {
    thresholds: {
      longTurnMs,
      longTurnBasis: relative ? 'relative' : 'fixed',
      turnsSampled: allActive.length,
    },
    longTurns: items.slice(0, LIST_CAP),
  }
}

/** Where a session's cost comes from; a cost stored with no source was recorded. */
const costSourceOf = (s: SessionRecord): SessionCostSource | null =>
  s.costUsd === null ? null : (s.costSource ?? 'recorded')

function computeTokens(input: InsightsInput): TokenInsights {
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let cost = 0
  let priced = false
  const sources: Array<SessionCostSource | null> = []
  const byModel = new Map<
    string,
    {
      sessions: number
      tokens: number
      cost: number
      priced: boolean
      sources: Array<SessionCostSource | null>
    }
  >()
  for (const s of input.sessions) {
    inputTokens += s.inputTokens
    outputTokens += s.outputTokens
    cacheReadTokens += s.cacheReadTokens
    cacheWriteTokens += s.cacheWriteTokens
    if (s.costUsd !== null) {
      cost += s.costUsd
      priced = true
      sources.push(costSourceOf(s))
    }
    const m = byModel.get(s.model ?? '(unknown)') ?? {
      sessions: 0,
      tokens: 0,
      cost: 0,
      priced: false,
      sources: [],
    }
    m.sessions++
    m.tokens += sessionTokens(s)
    if (s.costUsd !== null) {
      m.cost += s.costUsd
      m.priced = true
      m.sources.push(costSourceOf(s))
    }
    byModel.set(s.model ?? '(unknown)', m)
  }
  const inputSide = inputTokens + cacheReadTokens + cacheWriteTokens
  const round = (n: number) => Math.round(n * 1e4) / 1e4

  const topSessions: TokenSessionItem[] = input.sessions
    .map((s) => ({
      sessionId: s.sessionId,
      title: s.title ?? null,
      model: s.model,
      costUsd: s.costUsd,
      costSource: costSourceOf(s),
      tokens: sessionTokens(s),
      turns: s.turns,
      subagentCount: s.subagentCount ?? 0,
    }))
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
        b.tokens - a.tokens ||
        a.sessionId.localeCompare(b.sessionId),
    )
    .slice(0, LIST_CAP)

  const topTurns: TokenTurnItem[] = input.sessions
    .flatMap((s) =>
      (input.turnsBySession.get(s.sessionId) ?? []).map((t) => ({
        sessionId: s.sessionId,
        title: s.title ?? null,
        turn: t.turn,
        tokens: turnTokens(t),
        outputTokens: t.outputTokens,
        cacheReadTokens: t.cacheReadTokens,
      })),
    )
    .filter((t) => t.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || a.sessionId.localeCompare(b.sessionId))
    .slice(0, LIST_CAP)

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputSide + outputTokens,
    costUsd: priced ? round(cost) : null,
    costSource: totalCostSource(sources),
    cacheHitPct: inputSide > 0 ? Math.round((cacheReadTokens / inputSide) * 1000) / 10 : 0,
    medianTurn1InputTokens: median(
      input.sessions.map((s) => s.turn1InputTokens).filter((n): n is number => n !== null),
    ),
    sessionsWithCompaction: input.sessions.filter((s) => s.preCompacts > 0).length,
    byModel: [...byModel.entries()]
      .map(([model, m]) => ({
        model,
        sessions: m.sessions,
        tokens: m.tokens,
        costUsd: m.priced ? round(m.cost) : null,
        costSource: totalCostSource(m.sources),
      }))
      .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens - a.tokens),
    topSessions,
    topTurns,
  }
}

/** Computes every insight over the given sessions. */
export function computeSessionsInsights(input: InsightsInput): SessionsInsights {
  const { thresholds, longTurns } = computeLongTurns(input)
  return {
    thresholds,
    friction: computeFriction(input),
    frictionDismissed: 0,
    failureKinds: computeFailureKinds(input),
    thrash: computeThrash(input),
    longTurns,
    tokens: computeTokens(input),
    oneShot: computeOneShot(input),
  }
}
