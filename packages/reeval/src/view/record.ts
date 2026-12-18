// How a file reeval wrote reads in this reeval. Browser-safe. Every reader of a run record,
// trajectory line, explanation document, note and remarks file goes through here, and
// `pnpm schema:check` holds the types to it: a field added as required needs a read default below,
// or a schemaVersion bump with a migration.

import type { ArchiveManifest } from '../archive/types.ts'
import type { BundleManifest } from '../bundle/types.ts'
import { foldCases } from '../history/cases.ts'
import type { ExecLine, RegradeRecord, RunRecord, WorkspaceManifest } from '../history/types.ts'
import { SCHEMA_VERSION } from '../history/types.ts'
import type { CredentialsFile, KeysFile } from '../login/types.ts'
import type { CliInvocation } from '../report/types.ts'
import { DEFAULT_PASS_ESTIMATOR, DEFAULT_PASS_K } from '../stats.ts'
import type { CapturePageFile, DecisionRecord } from '../types.ts'
import type { Explanation } from './explain.ts'
import { scoresOf } from './gate.ts'
import type { TrajectoryLine } from './model.ts'
import type { RunRemarks } from './remarks.ts'
import { shareFigure } from './report/format.ts'

/** Each shape reeval persists and reads back; `schema/<name>.schema.json` is its snapshot. */
export type ShapeName =
  | 'run-record'
  | 'trajectory-line'
  | 'explain'
  | 'explain-note'
  | 'remarks'
  | 'debug-request'
  | 'live-progress'
  | 'cloud-origin'
  | 'cli-invocation'
  | 'capture-page'
  | 'run-events'
  | 'bundle-manifest'
  | 'archive-manifest'
  | 'credentials'
  | 'keys'
  | 'run-report'
  | 'run-span'
  | 'exec-line'
  | 'decision-line'
  | 'workspace-manifest'
  | 'regrade'

/**
 * A field added after files were written without it, and what it reads as there. The path is
 * dotted, `[]` walks an array's items, `{}` a record's values and `<type=tool>` picks one variant
 * of a union, e.g. `evals[].trials[].egress` or `<type=tool>.ok`.
 */
export type ReadDefault = { path: string; empty: () => unknown }

export const READ_DEFAULTS: Record<ShapeName, ReadDefault[]> = {
  'run-record': [],
  'trajectory-line': [],
  explain: [],
  'explain-note': [],
  remarks: [],
  'debug-request': [],
  'live-progress': [],
  'cloud-origin': [],
  'cli-invocation': [],
  'capture-page': [],
  'run-events': [],
  'bundle-manifest': [],
  'archive-manifest': [],
  credentials: [],
  keys: [],
  'run-report': [],
  'run-span': [],
  'exec-line': [],
  'decision-line': [],
  'workspace-manifest': [],
  regrade: [],
}

function migrateCellMetrics5(cell: Obj, trials: readonly Obj[]): void {
  delete cell.bestOf
  if (!isObject(cell.metrics)) return
  if (cell.metrics.meanScore === undefined) {
    const fromScores = isObject(cell.scores) ? cell.scores.meanScore : undefined
    cell.metrics.meanScore =
      fromScores !== undefined
        ? fromScores
        : scoresOf(trials as Parameters<typeof scoresOf>[0]).meanScore
  }
}

function migrateRunRecord5(value: unknown): unknown {
  if (!isObject(value) || value.schemaVersion !== 5) return value
  value.schemaVersion = 6
  if (isObject(value.config)) {
    delete value.config.bestOf
    if (value.config.passK === undefined) value.config.passK = DEFAULT_PASS_K
    if (value.config.estimator === undefined) value.config.estimator = DEFAULT_PASS_ESTIMATOR
  }
  if (Array.isArray(value.evals)) {
    for (const e of value.evals) {
      if (!isObject(e)) continue
      const trials = Array.isArray(e.trials) ? e.trials.filter(isObject) : []
      for (const t of trials) delete t.bestOf
      if (Array.isArray(e.cells)) {
        for (const c of e.cells) {
          if (!isObject(c)) continue
          const mine = trials.filter((t) => t.cell === c.key)
          migrateCellMetrics5(c, mine)
        }
        if (Array.isArray(e.gates) && e.gates.length > 0) {
          const cells = e.cells.filter(isObject)
          const hasVariants = cells.some((c) => c.role === 'variant')
          const targets = hasVariants ? cells.filter((c) => c.role === 'variant') : cells
          const anyTargetCrashed = targets.some(
            (c) =>
              (typeof c.pass === 'number' ? c.pass : 0) +
                (typeof c.fail === 'number' ? c.fail : 0) ===
                0 &&
              typeof c.infraError === 'number' &&
              c.infraError > 0,
          )
          if (anyTargetCrashed) {
            for (const g of e.gates) {
              if (isObject(g) && (g.outcome === 'skipped' || g.outcome === 'pass')) {
                g.outcome = 'fail'
              }
            }
          }
        }
      }
      if (Array.isArray(e.cases)) {
        for (const k of e.cases) {
          if (!isObject(k) || !Array.isArray(k.cells)) continue
          for (const c of k.cells) {
            if (!isObject(c)) continue
            const mine = trials.filter((t) => t.cell === c.key && t.case === k.key)
            migrateCellMetrics5(c, mine)
          }
        }
      }
    }
  }
  return value
}

function migrateEventTrial5(trial: unknown): void {
  if (!isObject(trial)) return
  delete trial.bestOf
  if (isObject(trial.plan)) {
    delete trial.plan.bestOf
    if (trial.plan.passK === undefined) trial.plan.passK = DEFAULT_PASS_K
    if (trial.plan.estimator === undefined) trial.plan.estimator = DEFAULT_PASS_ESTIMATOR
  }
}

function migrateEventLine5(value: unknown): unknown {
  if (!isObject(value)) return value
  if (value.type === 'header' && value.schemaVersion === 5) {
    value.schemaVersion = 6
  }
  if (isObject(value.header)) {
    delete value.header.fewest
  }
  migrateEventTrial5(value.trial)
  if (isObject(value.result)) migrateEventTrial5(value.result.trial)
  if (Array.isArray(value.results)) {
    for (const r of value.results) if (isObject(r)) migrateEventTrial5(r.trial)
  }
  if (Array.isArray(value.evals)) {
    for (const e of value.evals) if (isObject(e)) migrateEventTrial5(e.trial)
  }
  if (value.type === 'run-end' && isObject(value.record)) {
    migrateRunRecord5(value.record)
  }
  return value
}

function parseTrialKey(key: string): { cell: string; n: number } | null {
  const sep = key.lastIndexOf(' # ')
  const tail = sep >= 0 ? key.slice(sep + 3) : key
  const m = /^(.+)#(\d+)$/.exec(tail)
  if (!m) return null
  const n = Number(m[2])
  return Number.isInteger(n) && n >= 1 ? { cell: m[1]!, n } : null
}

function migrateRunReport7(value: unknown): unknown {
  if (!isObject(value) || value.reportVersion !== 7) return value
  value.reportVersion = 8
  const evals = Array.isArray(value.evals) ? value.evals.filter(isObject) : []
  const trials = Array.isArray(value.trials) ? value.trials.filter(isObject) : []
  const minScoreByEval = new Map<string, number>()
  const cellsByEval = new Map<string, Obj[]>()
  for (const section of evals) {
    if (typeof section.id === 'string') {
      minScoreByEval.set(section.id, typeof section.minScore === 'number' ? section.minScore : 1)
      cellsByEval.set(
        section.id,
        Array.isArray(section.cells) ? section.cells.filter(isObject) : [],
      )
    }
  }
  const seqByGroup = new Map<string, number>()
  for (const t of trials) {
    const parsed = typeof t.key === 'string' ? parseTrialKey(t.key) : null
    if (t.cell === undefined) {
      const evalCells = typeof t.evalId === 'string' ? (cellsByEval.get(t.evalId) ?? []) : []
      const byKey = parsed
        ? evalCells.find(
            (c) =>
              typeof c.key === 'string' &&
              (parsed.cell === c.key || parsed.cell.endsWith(`/${c.key}`)),
          )
        : undefined
      if (typeof byKey?.key === 'string') {
        t.cell = byKey.key
      } else if (parsed) {
        const prefix = typeof t.evalId === 'string' ? `${t.evalId}/` : ''
        t.cell =
          prefix && parsed.cell.startsWith(prefix) ? parsed.cell.slice(prefix.length) : parsed.cell
      } else {
        const matched = evalCells.find(
          (c) =>
            c.environment === (t.environment ?? '-') &&
            isObject(c.agent) &&
            c.agent.harness === t.harness,
        )
        t.cell =
          typeof matched?.key === 'string'
            ? matched.key
            : typeof t.harness === 'string'
              ? t.harness
              : ''
      }
    }
    if (t.n === undefined) {
      const groupKey = `${String(t.evalId ?? '')}\0${String(t.cell ?? '')}\0${String(t.case ?? '')}`
      const next = (seqByGroup.get(groupKey) ?? 0) + 1
      seqByGroup.set(groupKey, next)
      t.n = parsed ? parsed.n : next
    }
    const minScore = typeof t.evalId === 'string' ? (minScoreByEval.get(t.evalId) ?? 1) : 1
    if (Array.isArray(t.grades)) {
      for (const g of t.grades) {
        if (!isObject(g)) continue
        if (g.passed === undefined) {
          const threshold = g.required === true ? 1 : minScore
          g.passed = g.error ? false : typeof g.score === 'number' ? g.score >= threshold : null
        }
        if (g.summary === undefined) {
          g.summary = typeof g.error === 'string' ? g.error : null
        }
      }
    }
  }
  for (const section of evals) {
    if (section.passK === undefined) section.passK = DEFAULT_PASS_K
    if (section.estimator === undefined) section.estimator = DEFAULT_PASS_ESTIMATOR
    const evalTrials =
      typeof section.id === 'string' ? trials.filter((t) => t.evalId === section.id) : []
    if (section.checks === undefined) {
      const stats = new Map<string, { passed: number; total: number }>()
      for (const t of evalTrials) {
        if (t.outcome !== 'pass' && t.outcome !== 'fail') continue
        if (!Array.isArray(t.grades)) continue
        for (const g of t.grades) {
          if (!isObject(g) || typeof g.grader !== 'string' || typeof g.passed !== 'boolean') {
            continue
          }
          const row = stats.get(g.grader) ?? { passed: 0, total: 0 }
          row.total++
          if (g.passed) row.passed++
          stats.set(g.grader, row)
        }
      }
      section.checks = [...stats].map(([label, { passed, total }]) => ({
        label,
        passed,
        total,
        passRate: shareFigure(total > 0 ? passed / total : null),
      }))
    }
    if (Array.isArray(section.cells)) {
      for (const cell of section.cells) {
        if (!isObject(cell)) continue
        if (cell.planned === undefined)
          cell.planned = typeof cell.trials === 'number' ? cell.trials : 0
        if (cell.sampleN === undefined) {
          const passed = typeof cell.passed === 'number' ? cell.passed : 0
          const failed = typeof cell.failed === 'number' ? cell.failed : 0
          cell.sampleN = passed + failed
        }
        if (isObject(cell.metrics) && cell.metrics.avgScore === undefined) {
          const counted = evalTrials.filter(
            (t) => t.cell === cell.key && (t.outcome === 'pass' || t.outcome === 'fail'),
          )
          if (counted.length > 0) {
            const sum = counted.reduce(
              (acc, t) =>
                acc + (typeof t.score === 'number' ? t.score : t.outcome === 'pass' ? 1 : 0),
              0,
            )
            cell.metrics.avgScore = shareFigure(sum / counted.length)
          } else if (
            isObject(cell.metrics.passRate) &&
            typeof cell.metrics.passRate.value === 'number'
          ) {
            cell.metrics.avgScore = shareFigure(cell.metrics.passRate.value)
          } else {
            cell.metrics.avgScore = { value: null, text: 'n/a' }
          }
        }
      }
    }
  }
  return value
}

/**
 * Turns a file at schemaVersion `n` into one at `n + 1`, keyed by `n`. A change that can't be a new
 * optional field or a read default bumps the shape's schemaVersion and adds one here.
 */
export const MIGRATIONS: Partial<Record<ShapeName, Record<number, (value: never) => unknown>>> = {
  'run-record': { 5: migrateRunRecord5 },
  'run-events': { 5: migrateEventLine5 },
  'run-report': { 7: migrateRunReport7 },
}

/** The newest schemaVersion of each versioned shape this reeval reads. */
export const SCHEMA_VERSIONS = {
  'run-record': SCHEMA_VERSION,
  explain: 3,
  'explain-note': 3,
  remarks: 2,
  'live-progress': 3,
  'capture-page': 1,
  'run-events': 6,
  'bundle-manifest': 3,
  'archive-manifest': 1,
  credentials: 1,
  keys: 1,
  'cloud-origin': 1,
  'workspace-manifest': 1,
  regrade: 3,
} as const

/** A file from a newer reeval, whose version (`field`, `schemaVersion` by default) this reeval doesn't know. */
export class NewerSchemaError extends Error {
  override name = 'NewerSchemaError'
  /** The message without its subject: `written by a newer reeval (…). Upgrade reeval to read it.` */
  readonly reason: string
  constructor(what: string, version: number, newest: number, field = 'schemaVersion') {
    const reason = `written by a newer reeval (${field} ${version}; this reeval reads up to ${newest}). Upgrade reeval to read it.`
    super(`${what} was ${reason}`)
    this.reason = reason
  }
}

type Obj = Record<string, unknown>
const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Calls `leaf` with each object the path's last segment is a key of, and that key. */
function visit(value: unknown, segments: string[], leaf: (parent: Obj, key: string) => void): void {
  if (!isObject(value)) return
  const [head = '', ...rest] = segments
  const branch = /^<(\w+)=(.+)>$/.exec(head)
  if (branch) {
    if (String(value[branch[1] as string]) === branch[2]) visit(value, rest, leaf)
    return
  }
  const [, key = head, walk] = /^(.+?)(\[\]|\{\})?$/.exec(head) ?? []
  if (!rest.length && !walk) {
    leaf(value, key)
    return
  }
  const child = value[key]
  const children =
    walk === '[]'
      ? Array.isArray(child)
        ? child
        : []
      : walk === '{}'
        ? isObject(child)
          ? Object.values(child)
          : []
        : [child]
  for (const c of children) visit(c, rest, leaf)
}

/** Fills in each read default of `shape` that `value` is missing, in place. */
export function fillDefaults<T>(shape: ShapeName, value: T): T {
  for (const d of READ_DEFAULTS[shape]) {
    visit(value, d.path.split('.'), (parent, key) => {
      if (parent[key] === undefined) parent[key] = d.empty()
    })
  }
  return value
}

function upgrade<T>(shape: keyof typeof SCHEMA_VERSIONS, value: T, what: string): T {
  const newest = SCHEMA_VERSIONS[shape]
  let version = (value as Obj).schemaVersion
  if (typeof version !== 'number') return value
  if (version > newest) throw new NewerSchemaError(what, version, newest)
  let v: unknown = value
  for (; version < newest; version++) {
    const migrate = MIGRATIONS[shape]?.[version]
    if (!migrate) break
    v = migrate(v as never)
  }
  return v as T
}

/**
 * A record as every reader sees it: migrated to this reeval's schemaVersion, with each read
 * default filled in. A record from a newer reeval throws a `NewerSchemaError`.
 */
export function readableRecord(record: RunRecord, what = `Run ${record.runId}`): RunRecord {
  return foldCases(fillDefaults('run-record', upgrade('run-record', record, what)))
}

/** A trajectory line as every reader sees it. */
export const readableTrajectoryLine = (line: TrajectoryLine): TrajectoryLine =>
  fillDefaults('trajectory-line', line)

/** An explanation document as every reader sees it; one from a newer reeval throws. */
export const readableExplanation = (doc: Explanation, what = 'This explanation'): Explanation =>
  fillDefaults('explain', upgrade('explain', doc, what))

/** A run's remarks as every reader sees them; a file from a newer reeval throws. */
export const readableRemarks = (doc: RunRemarks, what = 'These remarks'): RunRemarks =>
  fillDefaults('remarks', upgrade('remarks', doc, what))

/** A line of `.reeval/cli.jsonl` as `reeval report` sees it. */
export const readableCliInvocation = (entry: CliInvocation): CliInvocation =>
  fillDefaults('cli-invocation', entry)

/** A capture's `<name>.capture.json` as the studio sees it; one from a newer reeval throws. */
export const readableCapturePage = (
  page: CapturePageFile,
  what = 'This capture',
): CapturePageFile => fillDefaults('capture-page', upgrade('capture-page', page, what))

/** A bundle's `manifest.json` as `reeval run --bundle` sees it; one from a newer reeval throws. */
export const readableBundleManifest = (
  manifest: BundleManifest,
  what = 'This bundle',
): BundleManifest => fillDefaults('bundle-manifest', upgrade('bundle-manifest', manifest, what))

/** A history archive's `reeval-archive.json` as `openArchive` sees it; one from a newer reeval throws. */
export const readableArchiveManifest = (
  manifest: ArchiveManifest,
  what = 'This archive',
): ArchiveManifest => fillDefaults('archive-manifest', upgrade('archive-manifest', manifest, what))

/** `reeval login`'s `credentials.json` as reeval reads it; one from a newer reeval throws. */
export const readableCredentials = (
  doc: CredentialsFile,
  what = 'The credentials file',
): CredentialsFile => fillDefaults('credentials', upgrade('credentials', doc, what))

/** `reeval auth login`'s `keys.json` as reeval reads it; one from a newer reeval throws. */
export const readableKeys = (doc: KeysFile, what = 'The keys file'): KeysFile =>
  fillDefaults('keys', upgrade('keys', doc, what))

/** A download's `.reeval/cloud/<run>.json` as `reeval run --resume` sees it; one from a newer reeval throws. */
export const readableCloudOrigin = <T>(doc: T, what = 'This marker'): T =>
  fillDefaults('cloud-origin', upgrade('cloud-origin', doc, what))

/** A line of a trial's `execs.jsonl` as every reader sees it. */
export const readableExecLine = (line: ExecLine): ExecLine => fillDefaults('exec-line', line)

/** A line of a trial's `decisions.jsonl` as every reader sees it. */
export const readableDecisionLine = (line: DecisionRecord): DecisionRecord =>
  fillDefaults('decision-line', line)

/** A running `reeval run`'s `live.json` at this reeval's version; one from a newer reeval throws. */
export const upgradedLiveProgress = <T>(doc: T): T =>
  upgrade('live-progress', doc, 'This progress file')

/** A trial's `workspace.json` as every reader sees it; one from a newer reeval throws. */
export const readableWorkspaceManifest = (
  manifest: WorkspaceManifest,
  what = 'This workspace manifest',
): WorkspaceManifest =>
  fillDefaults('workspace-manifest', upgrade('workspace-manifest', manifest, what))

/** A run's `regrades/<id>.json` as every reader sees it; one from a newer reeval throws. */
export const readableRegrade = (doc: RegradeRecord, what = 'This regrade'): RegradeRecord =>
  fillDefaults('regrade', upgrade('regrade', doc, what))
