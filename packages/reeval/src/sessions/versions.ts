// `reeval sessions --versions`: groups a repository's sessions by the context bundle (rules,
// skills, docs) they started on, and compares each version with the one before it. Verdicts follow
// codeburn's `act report`: worked, under its estimate, or did not help, with the sample behind each.
import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { type Colors, colors, stripAnsi } from '../ui/colors.ts'
import {
  listAgentsForSessions,
  listEventsForSessions,
  listSessions,
  listTurnsForSessions,
  openSessionsDb,
  readSnapshotFiles,
} from './db.ts'
import { computeSessionsInsights } from './insights.ts'
import { resolveRepoRoot, sessionsDbPath } from './paths.ts'
import type { SessionPeriod } from './period.ts'
import { type CostTotalSource, formatCostUsd, totalCostSource } from './pricing.ts'
import { scanSessions } from './scan.ts'
import type {
  ContextFileKind,
  ContextFileSnapshot,
  NormalizedEvent,
  SessionAgentRecord,
  SessionHarness,
  SessionRecord,
  SessionTurnRecord,
} from './types.ts'

/** Fewer compared sessions than this on either side, and a comparison gets no verdict. */
export const MIN_VERSION_SESSIONS = 5
/** Below this many sessions on either side a verdict is low confidence (codeburn's floor). */
export const CONFIDENT_VERSION_SESSIONS = 20
/** A context cut worked once the first call shrank by this share of the tokens it removed. */
export const VERDICT_WORKED_RATIO = 0.7
/** A relative change below this percentage counts as noise. */
const NOISE_PCT = 10
/** A change of a percentage metric below this many points counts as noise. */
const NOISE_PP = 2

export type VersionMetricKey =
  | 'medianTurns'
  | 'turnActiveMs'
  | 'toolErrorRatePct'
  | 'frictionPerSession'
  | 'thrashPerSession'
  | 'tokensPerTurn'
  | 'costPerSession'
  | 'cacheHitPct'

type MetricUnit = 'count' | 'rate' | 'ms' | 'pct' | 'usd'

const METRICS: ReadonlyArray<{
  key: VersionMetricKey
  label: string
  unit: MetricUnit
  better: 'up' | 'down' | null
  /** A change smaller than this, in the metric's own unit, counts as noise (even from 0). */
  floor: number
}> = [
  { key: 'medianTurns', label: 'Median turns', unit: 'count', better: null, floor: 1 },
  { key: 'turnActiveMs', label: 'Active time / turn', unit: 'ms', better: 'down', floor: 1000 },
  {
    key: 'toolErrorRatePct',
    label: 'Tool error rate',
    unit: 'pct',
    better: 'down',
    floor: NOISE_PP,
  },
  {
    key: 'frictionPerSession',
    label: 'Friction / session',
    unit: 'rate',
    better: 'down',
    floor: 0.1,
  },
  { key: 'thrashPerSession', label: 'Thrash / session', unit: 'rate', better: 'down', floor: 0.1 },
  { key: 'tokensPerTurn', label: 'Tokens / turn', unit: 'count', better: 'down', floor: 100 },
  { key: 'costPerSession', label: 'Cost / session', unit: 'usd', better: 'down', floor: 0.01 },
  { key: 'cacheHitPct', label: 'Cache hit', unit: 'pct', better: 'up', floor: NOISE_PP },
]

/** A version's metrics; null where there is nothing to measure. */
export type VersionValues = Record<VersionMetricKey, number | null> & {
  /** Where `costPerSession` comes from; `mixed` when it adds recorded costs to estimated ones. */
  costSource: CostTotalSource | null
  /** Median tokens of the sessions' first model call, which the context bundle is part of. */
  medianFirstCallTokens: number | null
}

/** The sessions that started on one context bundle. */
export type BundleVersion = {
  /** The bundle's content hash (`bundleHashStart`). */
  hash: string
  /** The commit whose context files make the bundle; null when its snapshot isn't stored. */
  gitSha: string | null
  /** Start of the earliest session on this version, compared or not. */
  firstSeen: string
  lastSeen: string
  /** Sessions compared: those whose bundle didn't change mid-session. */
  sessions: number
  /** Sessions left out because their bundle changed mid-session (`bundleModified`). */
  bundleModified: number
  /** Turns with a measured active time. */
  timedTurns: number
  toolCalls: number
  /** Recurring failure patterns across the version's sessions (see `insights.ts`). */
  friction: number
  /** Retry loops, edit-fail cycles and re-reads across the version's sessions. */
  thrash: number
  values: VersionValues
  /** The newest compared session, to scaffold a controlled eval from. */
  latestSessionId: string | null
}

export type VersionMetric = {
  key: VersionMetricKey
  label: string
  unit: MetricUnit
  /** The earlier version's value. */
  from: number | null
  /** The later version's value. */
  to: number | null
  /** `to - from`; percentage points for a `pct` metric. Null when either side is null. */
  delta: number | null
  /** Relative change in percent; null for `pct` metrics and when `from` is 0 or null. */
  deltaPct: number | null
  better: 'up' | 'down' | null
  /** Whether the change beats the noise threshold and in which direction; null when neither. */
  trend: 'good' | 'bad' | null
  /** For the cost, where each side's comes from. */
  source?: { from: CostTotalSource | null; to: CostTotalSource | null }
}

/** One context file that differs between two versions: its path and token change, never contents. */
export type VersionFileChange = {
  path: string
  kind: ContextFileKind
  change: 'added' | 'removed' | 'modified'
  eagerTokensClaude: number
  eagerTokensCursor: number
  lazyTokens: number
}

/**
 * `worked`: more metrics improved than regressed (and a context cut showed up in the first call);
 * `under-estimate`: they did, but the first call shrank by less than 70% of the tokens cut;
 * `did-not-help`: no more improved than regressed; `too-few`: too few sessions to judge.
 */
export type VersionVerdict = 'worked' | 'under-estimate' | 'did-not-help' | 'too-few'

export type VersionComparison = {
  /** The earlier version's hash. */
  from: string
  /** The later version's hash. */
  to: string
  /** Compared sessions on each side. */
  sample: { from: number; to: number }
  /** `low` below {@link CONFIDENT_VERSION_SESSIONS} sessions on either side. */
  confidence: 'low' | 'normal'
  verdict: VersionVerdict
  improved: VersionMetricKey[]
  regressed: VersionMetricKey[]
  /**
   * The eager (always loaded) context tokens the change added or removed, for the harness most
   * sessions ran on. `expectedSaving` is set for a cut; `realizedSaving` is how much the median
   * first call shrank. Null when either snapshot isn't stored.
   */
  estimate: {
    harness: SessionHarness
    eagerTokensDelta: number
    expectedSaving: number | null
    realizedSaving: number | null
  } | null
  /** Context files that differ, largest token change first; null when a snapshot isn't stored. */
  files: VersionFileChange[] | null
  metrics: VersionMetric[]
  /** A command that scaffolds a controlled eval of the two versions; null with no session. */
  toEval: string | null
}

export type VersionsReport = {
  repoRoot: string
  since: string | null
  period: SessionPeriod | null
  harnessFilter: SessionHarness | null
  /** Oldest first, by when a session first started on each. */
  versions: BundleVersion[]
  /** Each version against the one before it, oldest pair first. */
  comparisons: VersionComparison[]
  leftOut: {
    /** Sessions whose bundle changed mid-session, left out of every version's metrics. */
    bundleModified: number
    /** Sessions with no bundle recorded (their commit couldn't be read). */
    noBundle: number
  }
}

export type VersionsInput = {
  sessions: readonly SessionRecord[]
  eventsBySession: ReadonlyMap<string, readonly NormalizedEvent[]>
  turnsBySession: ReadonlyMap<string, readonly SessionTurnRecord[]>
  agentsBySession?: ReadonlyMap<string, readonly SessionAgentRecord[]>
  /** Each stored bundle's commit and files; a missing entry means the snapshot isn't stored. */
  snapshots: ReadonlyMap<string, { gitSha: string | null; files: readonly ContextFileSnapshot[] }>
}

const round1 = (n: number) => Math.round(n * 10) / 10
const round2 = (n: number) => Math.round(n * 100) / 100
const round4 = (n: number) => Math.round(n * 1e4) / 1e4

function median(values: readonly number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

function versionValues(input: VersionsInput, sessions: readonly SessionRecord[]) {
  const insights = computeSessionsInsights({
    sessions,
    eventsBySession: input.eventsBySession,
    turnsBySession: input.turnsBySession,
    ...(input.agentsBySession ? { agentsBySession: input.agentsBySession } : {}),
  })
  const n = sessions.length
  const turnTimes = sessions.flatMap((s) =>
    (input.turnsBySession.get(s.sessionId) ?? [])
      .map((t) => t.activeMs)
      .filter((ms): ms is number => ms !== null && ms >= 0),
  )
  const toolCalls = sessions.reduce((acc, s) => acc + s.toolCalls, 0)
  const toolErrors = sessions.reduce((acc, s) => acc + s.toolErrors, 0)
  // Cursor keeps no token counts on disk; its sessions without a usage export measure nothing.
  const metered = sessions.filter((s) => s.usageSource !== 'none')
  const tokens = metered.reduce(
    (acc, s) => acc + s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens,
    0,
  )
  const meteredTurns = metered.reduce((acc, s) => acc + s.turns, 0)
  const priced = sessions.filter((s) => s.costUsd !== null)
  const frictionFailures = insights.friction.reduce((acc, f) => acc + f.failures, 0)
  const thrash = insights.thrash.reduce((acc, t) => acc + t.occurrences, 0)
  const firstCalls = sessions
    .map((s) => s.turn1InputTokens)
    .filter((t): t is number => t !== null && t > 0)
  const turnActiveMs = median(turnTimes)
  const values: VersionValues = {
    medianTurns: n ? median(sessions.map((s) => s.turns)) : null,
    turnActiveMs: turnActiveMs === null ? null : Math.round(turnActiveMs),
    toolErrorRatePct: toolCalls > 0 ? round1((toolErrors / toolCalls) * 100) : null,
    frictionPerSession: n ? round2(frictionFailures / n) : null,
    thrashPerSession: n ? round2(thrash / n) : null,
    tokensPerTurn: meteredTurns > 0 && tokens > 0 ? Math.round(tokens / meteredTurns) : null,
    costPerSession: priced.length
      ? round4(priced.reduce((acc, s) => acc + (s.costUsd ?? 0), 0) / priced.length)
      : null,
    costSource: totalCostSource(priced.map((s) => s.costSource)),
    cacheHitPct: insights.tokens.totalTokens > 0 ? round1(insights.tokens.cacheHitPct) : null,
    medianFirstCallTokens: median(firstCalls),
  }
  return {
    values,
    timedTurns: turnTimes.length,
    toolCalls,
    friction: insights.friction.length,
    thrash,
  }
}

/**
 * A change is noise under the metric's absolute floor, and for a metric that isn't a percentage,
 * also under {@link NOISE_PCT} of the earlier value. The floor alone judges a change from 0.
 */
function trendOf(
  unit: MetricUnit,
  better: 'up' | 'down' | null,
  floor: number,
  from: number | null,
  to: number | null,
): VersionMetric['trend'] {
  if (better === null || from === null || to === null || from === to) return null
  if (Math.abs(to - from) < floor) return null
  if (unit !== 'pct' && from !== 0 && (Math.abs(to - from) / Math.abs(from)) * 100 < NOISE_PCT) {
    return null
  }
  return to > from === (better === 'up') ? 'good' : 'bad'
}

function compareValues(a: VersionValues, b: VersionValues): VersionMetric[] {
  return METRICS.map(({ key, label, unit, better, floor }) => {
    const from = a[key]
    const to = b[key]
    const raw = from === null || to === null ? null : to - from
    const delta = raw === null ? null : unit === 'usd' ? round4(raw) : round2(raw)
    const deltaPct =
      unit === 'pct' || from === null || to === null || from === 0
        ? null
        : round1(((to - from) / from) * 100)
    return {
      key,
      label,
      unit,
      from,
      to,
      delta,
      deltaPct,
      better,
      trend: trendOf(unit, better, floor, from, to),
      ...(key === 'costPerSession' ? { source: { from: a.costSource, to: b.costSource } } : {}),
    }
  })
}

/** The context files that differ between two snapshots, largest token change first. */
export function diffBundleFiles(
  before: readonly ContextFileSnapshot[],
  after: readonly ContextFileSnapshot[],
): VersionFileChange[] {
  const old = new Map(before.map((f) => [f.path, f]))
  const changes: VersionFileChange[] = []
  const zero = { eagerTokensClaude: 0, eagerTokensCursor: 0, lazyTokens: 0 }
  for (const f of after) {
    const prev = old.get(f.path)
    old.delete(f.path)
    if (prev && prev.sha256 === f.sha256) continue
    const base = prev ?? zero
    changes.push({
      path: f.path,
      kind: f.kind,
      change: prev ? 'modified' : 'added',
      eagerTokensClaude: f.eagerTokensClaude - base.eagerTokensClaude,
      eagerTokensCursor: f.eagerTokensCursor - base.eagerTokensCursor,
      lazyTokens: f.lazyTokens - base.lazyTokens,
    })
  }
  for (const f of old.values()) {
    changes.push({
      path: f.path,
      kind: f.kind,
      change: 'removed',
      eagerTokensClaude: 0 - f.eagerTokensClaude || 0,
      eagerTokensCursor: 0 - f.eagerTokensCursor || 0,
      lazyTokens: 0 - f.lazyTokens || 0,
    })
  }
  const size = (c: VersionFileChange) =>
    Math.abs(c.eagerTokensClaude) + Math.abs(c.eagerTokensCursor) + Math.abs(c.lazyTokens)
  return changes.sort((a, b) => size(b) - size(a) || a.path.localeCompare(b.path))
}

/** The verdict codeburn's `act report` would give, from the metrics and the context estimate. */
export function versionVerdict(
  sample: VersionComparison['sample'],
  improved: number,
  regressed: number,
  estimate: VersionComparison['estimate'],
): VersionVerdict {
  if (Math.min(sample.from, sample.to) < MIN_VERSION_SESSIONS) return 'too-few'
  if (improved <= regressed) return 'did-not-help'
  const expected = estimate?.expectedSaving ?? null
  const realized = estimate?.realizedSaving ?? null
  if (expected !== null && realized !== null && realized < expected * VERDICT_WORKED_RATIO) {
    return 'under-estimate'
  }
  return 'worked'
}

const shortHash = (hash: string) => hash.slice(0, 12)

/** Groups `input.sessions` by the bundle they started on and compares consecutive versions. */
export function compareBundleVersions(
  input: VersionsInput,
): Pick<VersionsReport, 'versions' | 'comparisons' | 'leftOut'> {
  const groups = new Map<string, { all: SessionRecord[]; compared: SessionRecord[] }>()
  let noBundle = 0
  let bundleModified = 0
  for (const s of input.sessions) {
    if (!s.bundleHashStart) {
      noBundle++
      continue
    }
    let group = groups.get(s.bundleHashStart)
    if (!group) {
      group = { all: [], compared: [] }
      groups.set(s.bundleHashStart, group)
    }
    group.all.push(s)
    if (s.bundleModified) bundleModified++
    else group.compared.push(s)
  }

  const harnessBySession = new Map(input.sessions.map((s) => [s.sessionId, s.harness]))
  const versions: Array<BundleVersion & { compared: SessionRecord[] }> = [...groups.entries()]
    .map(([hash, group]) => {
      const starts = group.all.map((s) => s.startedAt).sort()
      const newest = [...group.compared].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]
      const measured = versionValues(input, group.compared)
      return {
        hash,
        gitSha: input.snapshots.get(hash)?.gitSha ?? null,
        firstSeen: starts[0] as string,
        lastSeen: starts.at(-1) as string,
        sessions: group.compared.length,
        bundleModified: group.all.length - group.compared.length,
        ...measured,
        latestSessionId: newest?.sessionId ?? null,
        compared: group.compared,
      }
    })
    .sort((a, b) => a.firstSeen.localeCompare(b.firstSeen) || a.hash.localeCompare(b.hash))

  const comparisons: VersionComparison[] = []
  for (let i = 1; i < versions.length; i++) {
    const a = versions[i - 1] as (typeof versions)[number]
    const b = versions[i] as (typeof versions)[number]
    const metrics = compareValues(a.values, b.values)
    const improved = metrics.filter((m) => m.trend === 'good').map((m) => m.key)
    const regressed = metrics.filter((m) => m.trend === 'bad').map((m) => m.key)
    const sample = { from: a.sessions, to: b.sessions }
    const snapA = input.snapshots.get(a.hash)
    const snapB = input.snapshots.get(b.hash)
    const files = snapA && snapB ? diffBundleFiles(snapA.files, snapB.files) : null
    const pair = [...a.compared, ...b.compared]
    const cursorOnly =
      pair.length > 0 && pair.every((s) => harnessBySession.get(s.sessionId) === 'cursor')
    const harness: SessionHarness = cursorOnly ? 'cursor' : 'claude-code'
    let estimate: VersionComparison['estimate'] = null
    if (files) {
      const eagerTokensDelta = files.reduce(
        (acc, f) => acc + (cursorOnly ? f.eagerTokensCursor : f.eagerTokensClaude),
        0,
      )
      const firstA = a.values.medianFirstCallTokens
      const firstB = b.values.medianFirstCallTokens
      estimate = {
        harness,
        eagerTokensDelta,
        expectedSaving: eagerTokensDelta < 0 ? -eagerTokensDelta : null,
        realizedSaving: firstA !== null && firstB !== null ? Math.round(firstA - firstB) : null,
      }
    }
    comparisons.push({
      from: a.hash,
      to: b.hash,
      sample,
      confidence: Math.min(sample.from, sample.to) < CONFIDENT_VERSION_SESSIONS ? 'low' : 'normal',
      verdict: versionVerdict(sample, improved.length, regressed.length, estimate),
      improved,
      regressed,
      estimate,
      files,
      metrics,
      toEval: b.latestSessionId
        ? `reeval sessions to-eval ${b.latestSessionId.slice(0, 8)} --against ${shortHash(a.hash)}`
        : null,
    })
  }

  return {
    versions: versions.map(({ compared: _, ...v }) => v),
    comparisons,
    leftOut: { bundleModified, noBundle },
  }
}

function readSnapshotSha(db: DatabaseSync, repoRoot: string, hash: string) {
  const row = db
    .prepare('SELECT git_sha FROM context_snapshots WHERE repo_root = ? AND hash = ?')
    .get(repoRoot, hash) as { git_sha?: string | null } | undefined
  return row ? { gitSha: row.git_sha ?? null } : null
}

/** Reads the repository's sessions in the window and compares their bundle versions. */
export function buildVersionsReport(options: {
  cwd: string
  dbPath?: string
  env?: NodeJS.ProcessEnv
  sinceIso?: string
  untilIso?: string
  sinceLabel?: string
  period?: SessionPeriod
  harness?: SessionHarness
  /** Read sessions new or changed on disk first (default true). */
  scan?: boolean
  /** The session specs' bundle globs, for the context snapshots that scan takes. */
  bundle?: readonly string[]
}): VersionsReport {
  const repoRoot = resolveRepoRoot(options.cwd)
  const dbPath = options.dbPath ?? sessionsDbPath(options.env)
  const base: VersionsReport = {
    repoRoot,
    since: options.sinceLabel ?? null,
    period: options.period ?? null,
    harnessFilter: options.harness ?? null,
    versions: [],
    comparisons: [],
    leftOut: { bundleModified: 0, noBundle: 0 },
  }
  if (options.scan !== false) {
    scanSessions(repoRoot, {
      dbPath,
      ...(options.env ? { env: options.env } : {}),
      ...(options.bundle ? { bundle: options.bundle } : {}),
    })
  }
  if (!existsSync(dbPath)) return base
  const db = openSessionsDb(dbPath)
  try {
    const sessions = listSessions(db, repoRoot, {
      ...(options.sinceIso ? { sinceIso: options.sinceIso } : {}),
      ...(options.untilIso ? { untilIso: options.untilIso } : {}),
      ...(options.harness ? { harness: options.harness } : {}),
    })
    const ids = sessions.map((s) => s.sessionId)
    const snapshots = new Map<string, { gitSha: string | null; files: ContextFileSnapshot[] }>()
    for (const hash of new Set(sessions.map((s) => s.bundleHashStart))) {
      if (!hash) continue
      const row = readSnapshotSha(db, repoRoot, hash)
      if (row) snapshots.set(hash, { ...row, files: readSnapshotFiles(db, repoRoot, hash) })
    }
    return {
      ...base,
      ...compareBundleVersions({
        sessions,
        eventsBySession: listEventsForSessions(db, ids),
        turnsBySession: listTurnsForSessions(db, ids),
        agentsBySession: listAgentsForSessions(db, ids),
        snapshots,
      }),
    }
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------------------------
// Rendering

export const VERDICT_LABELS: Record<VersionVerdict, string> = {
  worked: '✓ worked',
  'under-estimate': '~ under its estimate',
  'did-not-help': '✗ did not help',
  'too-few': '… too few sessions to judge',
}

/** What every rendering of the versions view says about how to read it. */
export const VERSIONS_NOTES = [
  "A version is the context files (rules, skills, docs) at the commit a session started on, so an edit shows up as a new version only once it's committed.",
  "Sessions aren't controlled: the tasks differ between versions. Prove a difference with the to-eval command, which runs one task on both versions.",
  `A verdict needs ${MIN_VERSION_SESSIONS} sessions on each side; under ${CONFIDENT_VERSION_SESSIONS} it's low confidence. Changes under ${NOISE_PCT}% (${NOISE_PP}pp for rates), or too small to matter (such as under $0.01 a session), count as noise.`,
  'Versions are ordered by their first session, and each compares with the one before it. A session on a version seen before (after a revert, or on another branch) joins that version rather than starting a new one.',
]

const fmtInt = (n: number) => Math.round(n).toLocaleString('en-US')

function formatMs(ms: number): string {
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`
  const m = Math.floor(s / 60)
  return `${m}m ${String(Math.round(s % 60)).padStart(2, '0')}s`
}

function formatValue(m: VersionMetric, side: 'from' | 'to'): string {
  const v = m[side]
  if (v === null) return '—'
  if (m.unit === 'ms') return formatMs(v)
  if (m.unit === 'pct') return `${v.toFixed(1)}%`
  if (m.unit === 'usd') return formatCostUsd(v, m.source?.[side], 2)
  if (m.unit === 'rate') return v.toFixed(2)
  return fmtInt(v)
}

function formatDelta(m: VersionMetric): string {
  if (m.delta === null) return '—'
  const sign = m.delta > 0 ? '+' : m.delta < 0 ? '-' : '±'
  const abs = Math.abs(m.delta)
  const amount =
    m.unit === 'pct'
      ? `${abs.toFixed(1)}pp`
      : m.unit === 'ms'
        ? formatMs(abs)
        : m.unit === 'usd'
          ? `$${abs.toFixed(2)}`
          : m.unit === 'rate'
            ? abs.toFixed(2)
            : fmtInt(abs)
  if (m.unit === 'pct' || m.delta === 0) return `${sign}${amount}`
  return `${sign}${amount} (${m.deltaPct === null ? 'new' : `${m.deltaPct > 0 ? '+' : ''}${m.deltaPct}%`})`
}

const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : '±'}${fmtInt(Math.abs(n))}`

function formatWhen(iso: string): string {
  const d = new Date(iso)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const plural = (n: number, word: string) =>
  `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`

function versionTag(r: VersionsReport, hash: string): string {
  return `v${r.versions.findIndex((v) => v.hash === hash) + 1}`
}

/** `n=6 vs 8 · low confidence`, or why there's no verdict. */
export function sampleNote(cmp: VersionComparison): string {
  const n = `n=${cmp.sample.from} vs ${cmp.sample.to}`
  if (cmp.verdict === 'too-few') {
    return `${n} · too few to trust (need ${MIN_VERSION_SESSIONS} sessions on each side)`
  }
  return cmp.confidence === 'low'
    ? `${n} · low confidence (under ${CONFIDENT_VERSION_SESSIONS} sessions on a side)`
    : n
}

function estimateLine(cmp: VersionComparison): string | null {
  const e = cmp.estimate
  if (!e) return null
  const eager = `${signed(e.eagerTokensDelta)} eager tok`
  if (e.realizedSaving === null) return `Context ${eager}; first-call tokens not measured`
  const first = `first call ${signed(-e.realizedSaving)} tok (median)`
  if (e.expectedSaving === null) return `Context ${eager}; ${first}`
  const share = Math.round((e.realizedSaving / e.expectedSaving) * 100)
  return `Context ${eager}; ${first}, ${share}% of the cut`
}

function fileLine(f: VersionFileChange, harness: SessionHarness | undefined): string {
  const mark = f.change === 'added' ? 'A' : f.change === 'removed' ? 'D' : 'M'
  const eager = harness === 'cursor' ? f.eagerTokensCursor : f.eagerTokensClaude
  const parts = [
    eager !== 0 ? `${signed(eager)} eager` : null,
    f.lazyTokens !== 0 ? `${signed(f.lazyTokens)} lazy` : null,
  ].filter(Boolean)
  return `${mark} ${f.path}${parts.length ? `  ${parts.join(' / ')}` : ''}`
}

type Line = { text: string; itemId?: string }

function metricRows(r: VersionsReport, cmp: VersionComparison, c: Colors, indent: string): Line[] {
  const head = ['', versionTag(r, cmp.from), versionTag(r, cmp.to), 'Change']
  const rows = [
    {
      cells: ['Sessions', String(cmp.sample.from), String(cmp.sample.to), ''],
      trend: null as VersionMetric['trend'],
    },
    ...cmp.metrics.map((m) => ({
      cells: [m.label, formatValue(m, 'from'), formatValue(m, 'to'), formatDelta(m)],
      trend: m.trend,
    })),
  ]
  const widths = head.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row.cells[i]?.length ?? 0)),
  )
  const cell = (text: string, i: number) =>
    i === 0 ? text.padEnd(widths[i] ?? 0) : text.padStart(widths[i] ?? 0)
  const out: Line[] = [{ text: `${indent}${c.dim(head.map(cell).join('   '))}` }]
  for (const row of rows) {
    const [label, a, b, change] = row.cells.map(cell) as [string, string, string, string]
    const tint = row.trend === 'good' ? c.green : row.trend === 'bad' ? c.red : (s: string) => s
    out.push({ text: `${indent}${label}   ${c.muted(a)}   ${c.bold(b)}   ${tint(change)}` })
  }
  return out
}

function verdictTint(c: Colors, v: VersionVerdict): (s: string) => string {
  return v === 'worked' ? c.green : v === 'did-not-help' ? c.red : c.yellow
}

/** One comparison: heading, verdict and sample, metrics, context estimate, files, and to-eval. */
function comparisonLines(
  r: VersionsReport,
  cmp: VersionComparison,
  width: number,
  c: Colors,
  maxFiles: number,
): Line[] {
  const indent = '  '
  const lines: Line[] = [
    {
      text: `${indent}${c.bold(c.brand(`${versionTag(r, cmp.to)} ${shortHash(cmp.to)} vs ${versionTag(r, cmp.from)} ${shortHash(cmp.from)}`))}`,
    },
    {
      text: `${indent}${verdictTint(c, cmp.verdict)(VERDICT_LABELS[cmp.verdict])}  ${c.dim(`${cmp.improved.length} better · ${cmp.regressed.length} worse`)}`,
    },
    {
      text: `${indent}${(cmp.verdict === 'too-few' || cmp.confidence === 'low' ? c.yellow : c.dim)(sampleNote(cmp))}`,
    },
    { text: '' },
    ...metricRows(r, cmp, c, indent),
    { text: '' },
  ]
  const estimate = estimateLine(cmp)
  if (estimate) lines.push({ text: `${indent}${c.dim(estimate)}` })
  if (cmp.files === null) {
    lines.push({ text: `${indent}${c.muted('Changed files unknown: a snapshot is not stored.')}` })
  } else if (cmp.files.length === 0) {
    lines.push({ text: `${indent}${c.muted('No context file differs (same files, new hash).')}` })
  } else {
    lines.push({ text: `${indent}${c.bold(`Changed files (${cmp.files.length})`)}` })
    for (const f of cmp.files.slice(0, maxFiles)) {
      lines.push({ text: `${indent}  ${clip(fileLine(f, cmp.estimate?.harness), width - 4)}` })
    }
    if (cmp.files.length > maxFiles) {
      lines.push({ text: `${indent}  ${c.dim(`… ${cmp.files.length - maxFiles} more`)}` })
    }
  }
  if (cmp.toEval) {
    lines.push({ text: `${indent}${c.dim('Prove it:')} ${c.teal(cmp.toEval)}` })
  }
  return lines
}

const clip = (text: string, max: number): string =>
  max <= 1 ? '' : text.length > max ? `${text.slice(0, max - 1)}…` : text

function wrap(text: string, width: number): string[] {
  const limit = Math.max(20, width)
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let split = rest.lastIndexOf(' ', limit)
    if (split < limit * 0.4) split = limit
    out.push(rest.slice(0, split).trimEnd())
    rest = rest.slice(split).trimStart()
  }
  if (rest) out.push(rest)
  return out
}

function versionRow(r: VersionsReport, v: BundleVersion, c: Colors): string {
  const left = v.bundleModified ? c.dim(` (+${v.bundleModified} left out)`) : ''
  return `${versionTag(r, v.hash).padEnd(4)} ${c.bold(shortHash(v.hash))}  ${c.muted((v.gitSha ?? '').slice(0, 7).padEnd(7))}  ${c.dim(formatWhen(v.firstSeen))}  ${plural(v.sessions, 'session')}${left}`
}

function leftOutLine(r: VersionsReport): string | null {
  const parts = [
    r.leftOut.bundleModified
      ? `${plural(r.leftOut.bundleModified, 'session')} whose bundle changed mid-session`
      : null,
    r.leftOut.noBundle ? `${plural(r.leftOut.noBundle, 'session')} with no bundle recorded` : null,
  ].filter(Boolean)
  return parts.length ? `Left out: ${parts.join(' · ')}` : null
}

/**
 * The TUI's versions view: the versions, then the selected comparison (`selected` indexes
 * `r.comparisons`; null for the newest). Its lines carry `versions:detail` so it stays in view.
 */
export function renderVersionsView(
  r: VersionsReport,
  selected: number | null,
  width: number,
  c: Colors,
): Line[] {
  const lines: Line[] = [{ text: '' }, { text: `  ${c.bold(c.brand('Context versions'))}` }]
  if (r.versions.length === 0) {
    lines.push({
      text: `  ${c.muted('No session in this period started on a recorded context bundle.')}`,
    })
    return lines
  }
  const idx = r.comparisons.length
    ? Math.max(0, Math.min(selected ?? r.comparisons.length - 1, r.comparisons.length - 1))
    : null
  const current = idx === null ? null : r.comparisons[idx]
  const left = leftOutLine(r)
  if (left) lines.push({ text: `  ${c.dim(left)}` })
  lines.push({ text: '' })
  // A window of versions around the selected one keeps the comparison on screen.
  const selectedRow = current ? r.versions.findIndex((v) => v.hash === current.to) : 0
  const start = Math.max(0, Math.min(selectedRow - 3, r.versions.length - 7))
  const end = Math.min(r.versions.length, start + 7)
  if (start > 0) lines.push({ text: `    ${c.dim(`… ${start} older`)}` })
  for (let i = start; i < end; i++) {
    const v = r.versions[i] as BundleVersion
    const mark = current && (v.hash === current.to || v.hash === current.from)
    const pointer = current && v.hash === current.to ? c.brand('▸ ') : '  '
    const row = versionRow(r, v, c)
    lines.push({ text: `  ${pointer}${mark ? row : c.muted(stripAnsi(row))}` })
  }
  if (end < r.versions.length) {
    lines.push({ text: `    ${c.dim(`… ${r.versions.length - end} newer`)}` })
  }
  lines.push({ text: '' })
  if (!current) {
    lines.push({ text: `  ${c.muted('Only one version so far: nothing to compare it with.')}` })
  } else {
    for (const line of comparisonLines(r, current, width, c, 8)) {
      lines.push({ ...line, itemId: 'versions:detail' })
    }
  }
  lines.push({ text: '' })
  for (const note of VERSIONS_NOTES) {
    for (const line of wrap(note, width - 2)) lines.push({ text: `  ${c.dim(line)}` })
  }
  return lines
}

/** The plain-text versions report: every version, then every comparison, oldest first. */
export function formatVersionsReport(r: VersionsReport, c: Colors = colors(false)): string {
  const lines: string[] = [c.bold('Context versions')]
  if (r.versions.length === 0) {
    lines.push('No session in this period started on a recorded context bundle.')
    return lines.join('\n')
  }
  const left = leftOutLine(r)
  if (left) lines.push(left)
  lines.push('')
  for (const v of r.versions) lines.push(`  ${versionRow(r, v, c)}`)
  for (const cmp of r.comparisons) {
    lines.push('')
    for (const line of comparisonLines(r, cmp, 120, c, Number.POSITIVE_INFINITY)) {
      lines.push(line.text)
    }
  }
  lines.push('')
  lines.push(...VERSIONS_NOTES)
  return lines.join('\n')
}

const mdCell = (s: string) => s.replace(/\|/g, '\\|')

/** The Markdown versions report. */
export function formatVersionsMarkdown(r: VersionsReport): string {
  const lines: string[] = ['## Context versions', '']
  if (r.versions.length === 0) {
    lines.push('No session in this period started on a recorded context bundle.')
    return lines.join('\n')
  }
  const left = leftOutLine(r)
  if (left) lines.push(left, '')
  lines.push(
    '| Version | Hash | Commit | First seen | Sessions | Left out |',
    '| --- | --- | --- | --- | ---: | ---: |',
  )
  for (const v of r.versions) {
    lines.push(
      `| ${versionTag(r, v.hash)} | \`${shortHash(v.hash)}\` | ${v.gitSha ? `\`${v.gitSha.slice(0, 7)}\`` : '—'} | ${formatWhen(v.firstSeen)} | ${v.sessions} | ${v.bundleModified} |`,
    )
  }
  for (const cmp of r.comparisons) {
    const a = versionTag(r, cmp.from)
    const b = versionTag(r, cmp.to)
    lines.push(
      '',
      `### ${b} vs ${a}`,
      '',
      `**${VERDICT_LABELS[cmp.verdict]}** (${cmp.improved.length} better, ${cmp.regressed.length} worse). ${sampleNote(cmp)}.`,
      '',
    )
    lines.push(`| | ${a} | ${b} | Change |`, '| --- | ---: | ---: | ---: |')
    lines.push(`| Sessions | ${cmp.sample.from} | ${cmp.sample.to} | |`)
    for (const m of cmp.metrics) {
      lines.push(
        `| ${m.label} | ${formatValue(m, 'from')} | ${formatValue(m, 'to')} | ${mdCell(formatDelta(m))} |`,
      )
    }
    const estimate = estimateLine(cmp)
    if (estimate) lines.push('', estimate)
    if (cmp.files === null) {
      lines.push('', 'Changed files unknown: a snapshot is not stored.')
    } else if (cmp.files.length === 0) {
      lines.push('', 'No context file differs (same files, new hash).')
    } else {
      lines.push('', 'Changed files:', '')
      for (const f of cmp.files) lines.push(`- \`${fileLine(f, cmp.estimate?.harness)}\``)
    }
    if (cmp.toEval) lines.push('', `Prove it: \`${cmp.toEval}\``)
  }
  lines.push('', ...VERSIONS_NOTES.map((n) => `- ${n}`))
  return lines.join('\n')
}
