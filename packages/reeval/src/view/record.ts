// How a file reeval wrote reads in this reeval. Browser-safe. Every reader of a run record,
// trajectory line, explanation document, note and remarks file goes through here, and
// `pnpm schema:check` holds the types to it: a field added as required needs a read default below,
// or a schemaVersion bump with a migration.

import type { ArchiveManifest } from '../archive/types.ts'
import type { BundleManifest } from '../bundle/types.ts'
import { foldCases } from '../history/cases.ts'
import type { ExecLine, RegradeRecord, RunRecord, WorkspaceManifest } from '../history/types.ts'
import { SCHEMA_VERSION } from '../history/types.ts'
import type { CredentialsFile } from '../login/types.ts'
import type { CliInvocation } from '../report/types.ts'
import { DEFAULT_PASS_ESTIMATOR, DEFAULT_PASS_K } from '../stats.ts'
import type { CapturePageFile, DecisionRecord } from '../types.ts'
import type { Explanation } from './explain.ts'
import { scoresOf } from './gate.ts'
import type { TrajectoryLine } from './model.ts'
import type { RunRemarks } from './remarks.ts'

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

function migrateRunReport7(value: unknown): unknown {
  if (!isObject(value) || value.reportVersion !== 7) return value
  value.reportVersion = 8
  if (Array.isArray(value.evals)) {
    for (const section of value.evals) {
      if (!isObject(section)) continue
      if (section.passK === undefined) section.passK = DEFAULT_PASS_K
      if (section.estimator === undefined) section.estimator = DEFAULT_PASS_ESTIMATOR
      if (section.checks === undefined) section.checks = []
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
            cell.metrics.avgScore = { value: null, text: 'n/a' }
          }
        }
      }
    }
  }
  if (Array.isArray(value.trials)) {
    for (const t of value.trials) {
      if (!isObject(t)) continue
      if (t.cell === undefined) t.cell = typeof t.harness === 'string' ? t.harness : ''
      if (t.n === undefined) t.n = 1
      if (Array.isArray(t.grades)) {
        for (const g of t.grades) {
          if (!isObject(g)) continue
          if (g.passed === undefined) {
            g.passed = g.error ? false : typeof g.score === 'number' ? g.score >= 1 : null
          }
          if (g.summary === undefined) {
            g.summary = typeof g.error === 'string' ? g.error : null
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
