// `reeval sessions optimize`: ranked findings over recorded session metadata. Each finding says
// what happened, which sessions show it, what it cost (tokens, USD, active time; measured or
// estimated) and how to fix it. Fixes that need judgment carry a ready prompt for an agent, with
// the evidence to read: the command that prints each turn's evidence slice, and its transcript. Pure functions
// over stored metadata, like `insights.ts`; `loadOptimizeEnvironment` reads the few things on disk
// the rules compare against (package scripts, MCP config, transcript paths).
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Price } from '../prices.ts'
import { formatDuration, plural } from '../text.ts'
import { isFailed, isToolEvent, parseCommand } from './calls.ts'
import type { FindingDismissal } from './dismissals.ts'
import { listSliceTurns, openEvidenceDb } from './evidence.ts'
import { findingPrompt } from './finding-prompt.ts'
import { frictionGuidance } from './guidance.ts'
import {
  commandPrefixFor,
  perHarness,
  permissionAdvice,
  profilesOf,
  readsSkill,
} from './harness-profile.ts'
import {
  type FrictionItem,
  fingerprintCommand,
  frictionKey,
  normalizeCommand,
  type SessionsInsights,
  sessionThrash,
  type ThrashHit,
} from './insights.ts'
import { pricingModelId, type SessionPricer } from './pricing.ts'
import {
  type ContextFileSnapshot,
  type NormalizedEvent,
  SESSION_HARNESSES,
  type SessionHarness,
  type SessionRecord,
  type SessionTurnRecord,
} from './types.ts'

/** A finding costing at least this much USD over the period is high severity. */
export const HIGH_USD = 5
/** A finding costing at least this much USD over the period is medium severity. */
export const MEDIUM_USD = 0.5
/** A finding losing at least this much active time over the period is high severity. */
export const HIGH_TIME_MS = 30 * 60_000
/** A finding losing at least this much active time over the period is medium severity. */
export const MEDIUM_TIME_MS = 5 * 60_000
/** A rules file loading more tokens than this every turn is oversized. */
export const OVERSIZED_RULES_TOKENS = 3_000
/** A skill or doc counts as unread only once this many sessions could have read it. */
export const UNREAD_MIN_SESSIONS = 5
/** An MCP server counts as unused only once this many sessions of its harness ran. */
export const UNUSED_MCP_MIN_SESSIONS = 3
/** A shell command running this long is slow. */
export const SLOW_COMMAND_MS = 30_000
/** A command slow this many times in the period is a finding. */
export const SLOW_COMMAND_MIN_RUNS = 3
/** A long turn where the model, not tools, took this share of the active time is model-heavy. */
export const MODEL_HEAVY_SHARE = 0.7
/** A session needs this many input-side tokens before its cache hit rate is judged. */
export const LOW_CACHE_MIN_INPUT_TOKENS = 200_000
/** A cache hit rate under this percentage is low. */
export const LOW_CACHE_HIT_PCT = 60
/** The cache hit rate a low-hit session's saving is estimated against. */
export const TARGET_CACHE_HIT_PCT = 90

const EVIDENCE_CAP = 10
const PER_RULE_CAP = 10

/** `fix-now`: a change to a file fixes it. `habits`: how agents are driven. `fyi`: may be fine. */
export type FindingGroup = 'fix-now' | 'habits' | 'fyi'
export type FindingSeverity = 'high' | 'medium' | 'low'
/** Which dashboard area a finding belongs to; `context` findings fill the Context box. */
export type FindingArea = 'context' | 'friction' | 'thrash' | 'time' | 'tokens'

export type FindingRule =
  | 'eager-context'
  | 'oversized-rules'
  | 'unread-skills'
  | 'unloaded-skills'
  | 'unread-docs'
  | 'reread'
  | 'unused-mcp'
  | 'wrong-script'
  | 'command-not-found'
  | 'permission-denied'
  | 'harness-policy'
  | 'wrong-cwd'
  | 'recurring-failure'
  | 'retry-loop'
  | 'edit-fail-cycle'
  | 'slow-command'
  | 'model-heavy-turns'
  | 'compaction'
  | 'low-cache-hit'

export type FindingCost = {
  /** Tokens the finding accounts for over the period; null when unknown. */
  tokens: number | null
  /** Those tokens priced at the session models' list prices; null with no price or no tokens. */
  usd: number | null
  /** Active time lost or at stake; null when the finding isn't about time. */
  timeMs: number | null
  /** `measured` when summed from recorded usage or call durations, `estimated` when modeled. */
  basis: 'measured' | 'estimated'
}

/** A session behind a finding, with the transcript an agent can read for the cause. */
export type FindingSession = {
  sessionId: string
  harness: SessionHarness
  startedAt: string
  /** The user turn (1-based) it happened in; null when it spans the session. */
  turn: number | null
  /** The transcript or store file reeval read the session from; null when unknown. */
  transcriptPath: string | null
}

/** A file behind a finding, with its own share of the cost. */
export type FindingFile = {
  path: string
  tokens: number | null
  usd: number | null
  note?: string
}

/** Where an agent reads the evidence behind one of a finding's sessions. */
export type FindingEvidence = {
  sessionId: string
  /** The turn; null when the finding spans the session. */
  turn: number | null
  /**
   * The command that prints it: `reeval sessions evidence <session>#<turn>`, or with no turn, the
   * session's flagged turns.
   */
  command: string
  /**
   * A slice of the turn (for a whole-session finding, of any of its flagged turns) was copied when
   * it was read, so it outlives the transcript.
   */
  stored: boolean
  /** The turn's prompt's place in the transcript (`sessions.evidence`); null when not kept. */
  entryRef: string | null
  transcriptPath: string | null
}

export type Finding = {
  /** Stable across runs for the same rule and target, e.g. `oversized-rules:CLAUDE.md`. */
  id: string
  rule: FindingRule
  area: FindingArea
  group: FindingGroup
  severity: FindingSeverity
  /** One line: what happened. */
  title: string
  /** What the numbers are, in a sentence or two. */
  detail: string
  cost: FindingCost
  sessions: FindingSession[]
  /** Sessions behind the finding, which `sessions` may cap. */
  sessionCount: number
  files: FindingFile[]
  /** Commands behind the finding (redacted, clipped). */
  commands: string[]
  /** `mechanical`: the fix is stated in full. `judgment`: an agent should read the transcripts. */
  fixKind: 'mechanical' | 'judgment'
  fix: string
  /** For a judgment fix, a prompt to hand an agent, with the evidence attached. */
  agentPrompt: string | null
  /** The evidence behind each of `sessions`, for an agent to read before acting on it. */
  evidence: FindingEvidence[]
  /** For a friction finding, the `frictionKey` of each friction item it merges. */
  frictionKeys?: string[]
  /**
   * A mechanical fix as changes to files: one per harness when the file differs by harness
   * (`harness` set), or one for every harness (`harness` null). Empty for a judgment fix.
   */
  actions: FindingAction[]
}

export type FindingAction = {
  /** The harness the change is for; null when it applies to every harness. */
  harness: SessionHarness | null
  /** The file or setting it changes. */
  target: string
  change: string
}

export type OptimizeSummary = {
  findings: number
  byGroup: Record<FindingGroup, number>
  measured: number
  estimated: number
  /**
   * USD the findings account for, leaving out `eager-context` (the whole eager bill, which the
   * other context findings are parts of). Null when none is priced.
   */
  usd: number | null
  timeMs: number
  /**
   * 100 less 15, 7 or 3 points per high, medium or low finding, the penalty capped at 80. Null
   * with no sessions in the window, which leave nothing to grade.
   */
  score: number | null
  grade: 'A' | 'B' | 'C' | 'D' | 'F' | null
}

export type OptimizeReport = {
  findings: Finding[]
  summary: OptimizeSummary
  /** Findings left out because the user dismissed them and they haven't happened since. */
  dismissed: DismissedFinding[]
}

export type DismissedFinding = FindingDismissal & {
  id: string
  /** For a friction finding, the `frictionKey` of each friction item it merges. */
  frictionKeys?: string[]
}

export type McpServer = { name: string; configPath: string; harness: SessionHarness }

/** What the rules compare sessions against, read from disk and the sessions database. */
export type OptimizeEnvironment = {
  /** Session id to the transcript or store file it was read from. */
  transcriptPaths: ReadonlyMap<string, string>
  /** Script name to the package directories (repo-relative, `.` for the root) that define it. */
  packageScripts: ReadonlyMap<string, readonly string[]>
  /** Executables in the `node_modules/.bin` of the root and of each workspace package. */
  binNames: ReadonlySet<string>
  packageManager: 'pnpm' | 'npm' | 'yarn' | 'bun' | null
  mcpServers: readonly McpServer[]
  /** Turns with a stored evidence slice, as `<sessionId>#<turn>`. */
  evidenceTurns: ReadonlySet<string>
}

export type OptimizeInput = {
  repoRoot: string
  sessions: readonly SessionRecord[]
  eventsBySession: ReadonlyMap<string, readonly NormalizedEvent[]>
  turnsBySession: ReadonlyMap<string, readonly SessionTurnRecord[]>
  insights: SessionsInsights
  snapshotFiles: readonly ContextFileSnapshot[]
  pricer: SessionPricer
  env: OptimizeEnvironment
  /** The repository's dismissed findings, by id. */
  dismissals?: ReadonlyMap<string, FindingDismissal>
}

export const emptyOptimizeEnvironment = (): OptimizeEnvironment => ({
  transcriptPaths: new Map(),
  packageScripts: new Map(),
  binNames: new Set(),
  packageManager: null,
  mcpServers: [],
  evidenceTurns: new Set(),
})

// --- Loading -----------------------------------------------------------------------------------

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function workspacePatterns(repoRoot: string, pkg: Record<string, unknown>): string[] {
  const ws = pkg.workspaces
  const fromPkg = Array.isArray(ws)
    ? ws
    : isRecord(ws) && Array.isArray(ws.packages)
      ? ws.packages
      : []
  const patterns = fromPkg.filter((p): p is string => typeof p === 'string')
  try {
    const yaml = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8')
    for (const m of yaml.matchAll(/^\s*-\s*['"]?([^'"#\s]+)['"]?\s*$/gm)) {
      if (m[1]) patterns.push(m[1])
    }
  } catch {}
  return patterns.filter((p) => !p.startsWith('!'))
}

/** Package directories a workspace pattern names: `dir`, `dir/*` and `dir/**` only. */
function expandWorkspace(repoRoot: string, pattern: string): string[] {
  const clean = pattern.replace(/^\.\//, '').replace(/\/$/, '')
  const star = /^(.*?)\/\*\*?$/.exec(clean)
  if (!star) return existsSync(join(repoRoot, clean, 'package.json')) ? [clean] : []
  const base = star[1] ?? ''
  try {
    return readdirSync(join(repoRoot, base), { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(repoRoot, base, d.name, 'package.json')))
      .map((d) => `${base}/${d.name}`)
  } catch {
    return []
  }
}

/** The repo root (`.`) and its workspace package directories; empty with no root package.json. */
function packageDirs(repoRoot: string): { root: Record<string, unknown> | null; dirs: string[] } {
  const root = readJson(join(repoRoot, 'package.json'))
  if (!isRecord(root)) return { root: null, dirs: [] }
  const dirs = [
    '.',
    ...new Set(workspacePatterns(repoRoot, root).flatMap((p) => expandWorkspace(repoRoot, p))),
  ]
  return { root, dirs }
}

/** Package scripts of the repo root and its workspace packages. */
export function readPackageScripts(repoRoot: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const { root, dirs } = packageDirs(repoRoot)
  for (const dir of dirs) {
    const pkg = dir === '.' ? root : readJson(join(repoRoot, dir, 'package.json'))
    if (!isRecord(pkg) || !isRecord(pkg.scripts)) continue
    for (const name of Object.keys(pkg.scripts)) out.set(name, [...(out.get(name) ?? []), dir])
  }
  return out
}

/** Executables in the `node_modules/.bin` of the repo root and of each workspace package. */
export function readBinNames(repoRoot: string): Set<string> {
  const out = new Set<string>()
  const { dirs } = packageDirs(repoRoot)
  for (const dir of dirs.length ? dirs : ['.']) {
    try {
      for (const name of readdirSync(join(repoRoot, dir, 'node_modules', '.bin'))) out.add(name)
    } catch {}
  }
  return out
}

function detectPackageManager(repoRoot: string): OptimizeEnvironment['packageManager'] {
  if (existsSync(join(repoRoot, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(repoRoot, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(repoRoot, 'bun.lock')) || existsSync(join(repoRoot, 'bun.lockb')))
    return 'bun'
  if (existsSync(join(repoRoot, 'package-lock.json'))) return 'npm'
  return existsSync(join(repoRoot, 'package.json')) ? 'npm' : null
}

/** MCP servers configured in each harness's repo MCP config (`.mcp.json`, `.cursor/mcp.json`). */
export function readMcpServers(repoRoot: string): McpServer[] {
  const out: McpServer[] = []
  const configs = profilesOf(SESSION_HARNESSES).flatMap((p) =>
    p.mcpConfig.map((path) => [path, p.harness] as const),
  )
  for (const [configPath, harness] of configs) {
    const json = readJson(join(repoRoot, configPath))
    if (!isRecord(json) || !isRecord(json.mcpServers)) continue
    for (const name of Object.keys(json.mcpServers)) out.push({ name, configPath, harness })
  }
  return out
}

/** The transcript or store file each session was read from. */
export function readTranscriptPaths(
  db: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>()
  const batch = 500
  for (let i = 0; i < sessionIds.length; i += batch) {
    const ids = sessionIds.slice(i, i + batch)
    const rows = db
      .prepare(
        `SELECT session_id, path FROM scan_sources WHERE session_id IN (${ids.map(() => '?').join(', ')})`,
      )
      .all(...ids) as Array<{ session_id: string; path: string }>
    for (const r of rows) if (!out.has(r.session_id)) out.set(r.session_id, r.path)
  }
  return out
}

export function loadOptimizeEnvironment(
  db: DatabaseSync,
  repoRoot: string,
  sessionIds: readonly string[],
  evidencePath?: string,
): OptimizeEnvironment {
  return {
    transcriptPaths: readTranscriptPaths(db, sessionIds),
    packageScripts: readPackageScripts(repoRoot),
    binNames: readBinNames(repoRoot),
    packageManager: detectPackageManager(repoRoot),
    mcpServers: readMcpServers(repoRoot),
    evidenceTurns: evidencePath ? readEvidenceTurns(evidencePath, repoRoot) : new Set(),
  }
}

/** The repository's turns with a stored evidence slice, as `<sessionId>#<turn>`. */
function readEvidenceTurns(path: string, repoRoot: string): Set<string> {
  if (!existsSync(path)) return new Set()
  try {
    const db = openEvidenceDb(path)
    try {
      return new Set(listSliceTurns(db, repoRoot).map((t) => `${t.sessionId}#${t.turn}`))
    } finally {
      db.close()
    }
  } catch {
    return new Set()
  }
}

// --- Helpers -----------------------------------------------------------------------------------

function priceOf(model: string | null, pricer: SessionPricer): Price | null {
  if (!model) return null
  return pricer(pricingModelId(model))
}

/** Adds USD to a running total that stays null until something is priced. */
const addUsd = (total: number | null, usd: number | null): number | null =>
  usd === null ? total : (total ?? 0) + usd

const roundUsd = (usd: number | null): number | null =>
  usd === null ? null : Math.round(usd * 1e4) / 1e4

const formatNum = (n: number) => Math.round(n).toLocaleString('en-US')

/** A short stable id part for text too long to put in an id (an error signature). */
const shortHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 8)

function severityOf(cost: FindingCost): FindingSeverity {
  const usd = cost.usd ?? 0
  const time = cost.timeMs ?? 0
  if (usd >= HIGH_USD || time >= HIGH_TIME_MS) return 'high'
  if (usd >= MEDIUM_USD || time >= MEDIUM_TIME_MS) return 'medium'
  return 'low'
}

/** The target `ln -s` takes for a link at `link` to `target`, both repo-relative. */
const relativeLink = (link: string, target: string): string =>
  posix.relative(posix.dirname(link), target)

/** Whether a context file loads for a harness, by the directory it lives in. */
function loadsFor(f: ContextFileSnapshot, harness: SessionHarness): boolean {
  if (f.kind === 'skill') return readsSkill(harness, f.path)
  const lower = f.path.toLowerCase()
  if (lower.startsWith('.cursor/') || lower === '.cursorrules') return harness === 'cursor'
  if (lower.startsWith('.claude/') || lower === 'claude.md') return harness === 'claude-code'
  return true
}

const eagerFor = (f: ContextFileSnapshot, harness: SessionHarness): number =>
  f.kind === 'mcp' || !loadsFor(f, harness)
    ? 0
    : harness === 'cursor'
      ? f.eagerTokensCursor
      : f.eagerTokensClaude

/**
 * Whether a dismissed finding happened again since it was dismissed: a friction finding failed
 * again, a session behind it started later, or, for a finding with no sessions marked fixed, any
 * session started later and it is still found. One marked not a problem with no sessions stays
 * hidden.
 */
function recurred(
  input: OptimizeInput,
  d: FindingDismissal,
  refs: ReadonlyArray<{ sessionId: string }>,
  frictionKeys: readonly string[] | undefined,
  startedAt: ReadonlyMap<string, number>,
): boolean {
  const at = Date.parse(d.at)
  if (frictionKeys?.length) {
    return input.insights.friction.some(
      (i) =>
        frictionKeys.includes(frictionKey(i.kind, i.fingerprint, i.errorSig)) &&
        Date.parse(i.lastSeen) > at,
    )
  }
  if (refs.length) return refs.some((r) => (startedAt.get(r.sessionId) ?? 0) > at)
  return d.reason === 'fixed' && [...startedAt.values()].some((t) => t > at)
}

/** The harnesses of the sessions behind `refs`; with none, every harness with sessions here. */
function harnessesOf(
  input: OptimizeInput,
  refs: ReadonlyArray<{ sessionId: string }>,
): SessionHarness[] {
  const byId = new Map(input.sessions.map((s) => [s.sessionId, s.harness]))
  const found = new Set<SessionHarness>()
  for (const r of refs) {
    const h = byId.get(r.sessionId)
    if (h) found.add(h)
  }
  return [...(found.size ? found : new Set(input.sessions.map((s) => s.harness)))]
}

class SessionRefs {
  private readonly byId: Map<string, SessionRecord>
  private readonly paths: ReadonlyMap<string, string>
  constructor(sessions: readonly SessionRecord[], paths: ReadonlyMap<string, string>) {
    this.byId = new Map(sessions.map((s) => [s.sessionId, s]))
    this.paths = paths
  }
  /** Distinct sessions, most recent first, capped; and the uncapped count. */
  list(refs: ReadonlyArray<{ sessionId: string; turn: number | null }>): {
    sessions: FindingSession[]
    count: number
  } {
    const seen = new Map<string, FindingSession>()
    for (const r of refs) {
      const s = this.byId.get(r.sessionId)
      if (!s) continue
      const key = `${r.sessionId}:${r.turn ?? ''}`
      if (seen.has(key)) continue
      seen.set(key, {
        sessionId: s.sessionId,
        harness: s.harness,
        startedAt: s.startedAt,
        turn: r.turn,
        transcriptPath: this.paths.get(s.sessionId) ?? null,
      })
    }
    const all = [...seen.values()].sort(
      (a, b) => b.startedAt.localeCompare(a.startedAt) || (a.turn ?? 0) - (b.turn ?? 0),
    )
    return {
      sessions: all.slice(0, EVIDENCE_CAP),
      count: new Set(all.map((s) => s.sessionId)).size,
    }
  }
}

/** The command that prints a session's (or one turn's) evidence. */
export const evidenceCommand = (sessionId: string, turn: number | null): string =>
  `reeval sessions evidence ${sessionId}${turn !== null ? `#${turn}` : ''}`

/** Per-session data more than one rule needs, computed once. */
type Shared = {
  /** Each session's thrash hits. */
  thrash: ReadonlyMap<string, readonly ThrashHit[]>
}

type Draft = Omit<Finding, 'severity' | 'sessions' | 'sessionCount' | 'evidence' | 'actions'> & {
  actions?: FindingAction[]
  refs: Array<{ sessionId: string; turn: number | null }>
  /** For a judgment finding, what an agent should look for in the evidence. */
  ask?: string
}

// --- Context rules -----------------------------------------------------------------------------

function contextRules(input: OptimizeInput, shared: Shared): Draft[] {
  const drafts: Draft[] = []
  const { sessions, snapshotFiles, pricer } = input
  if (!sessions.length) return drafts

  // Eager tokens of each file, loaded on every turn, priced as cache reads.
  type Acc = { tokens: number; usd: number | null; sessions: Set<string> }
  const eager = new Map<string, Acc>()
  for (const s of sessions) {
    const price = priceOf(s.model, pricer)
    for (const f of snapshotFiles) {
      const perTurn = eagerFor(f, s.harness)
      if (perTurn <= 0 || s.turns <= 0) continue
      const tokens = perTurn * s.turns
      const acc = eager.get(f.path) ?? { tokens: 0, usd: null, sessions: new Set<string>() }
      acc.tokens += tokens
      acc.usd = addUsd(acc.usd, price ? (tokens * price[1]) / 1e6 : null)
      acc.sessions.add(s.sessionId)
      eager.set(f.path, acc)
    }
  }
  const byPath = new Map(snapshotFiles.map((f) => [f.path, f]))
  const eagerFiles = [...eager.entries()]
    .map(([path, a]) => ({ path, ...a, file: byPath.get(path) as ContextFileSnapshot }))
    .sort(
      (a, b) => (b.usd ?? 0) - (a.usd ?? 0) || b.tokens - a.tokens || a.path.localeCompare(b.path),
    )
  if (eagerFiles.length) {
    const tokens = eagerFiles.reduce((n, f) => n + f.tokens, 0)
    const usd = eagerFiles.reduce<number | null>((n, f) => addUsd(n, f.usd), null)
    const perTurn = Math.max(
      ...(['claude-code', 'cursor'] as const).map((h) =>
        snapshotFiles.reduce((n, f) => n + eagerFor(f, h), 0),
      ),
    )
    const top = eagerFiles[0] as (typeof eagerFiles)[number]
    drafts.push({
      id: 'eager-context',
      rule: 'eager-context',
      area: 'context',
      group: 'fyi',
      title: `${plural(eagerFiles.length, 'context file')} load on every turn (~${formatNum(perTurn)} tokens)`,
      detail: `Rules, always-apply rules and skill descriptions are sent with every turn. Over the period that is ~${formatNum(tokens)} tokens, priced as cache reads (at least once per turn).`,
      cost: { tokens, usd: roundUsd(usd), timeMs: null, basis: 'estimated' },
      refs: [],
      files: eagerFiles.map((f) => ({
        path: f.path,
        tokens: f.tokens,
        usd: roundUsd(f.usd),
        note: `${f.file.kind}, ~${formatNum(Math.max(f.file.eagerTokensClaude, f.file.eagerTokensCursor))} per turn`,
      })),
      commands: [],
      fixKind: 'mechanical',
      fix: `Keep always-loaded files to what every task needs. Move task-specific sections into skills or docs the agent reads on demand, starting with ${top.path}.`,
      agentPrompt: null,
    })
  }

  // Oversized rules files.
  for (const f of eagerFiles) {
    if (f.file.kind !== 'rules') continue
    const perTurn = Math.max(f.file.eagerTokensClaude, f.file.eagerTokensCursor)
    if (perTurn <= OVERSIZED_RULES_TOKENS) continue
    const share = (perTurn - OVERSIZED_RULES_TOKENS) / perTurn
    drafts.push({
      id: `oversized-rules:${f.path}`,
      rule: 'oversized-rules',
      area: 'context',
      group: 'fix-now',
      title: `${f.path} loads ~${formatNum(perTurn)} tokens every turn`,
      detail: `Rules files over ${formatNum(OVERSIZED_RULES_TOKENS)} tokens cost on every turn of every session. The part above that cost ~${formatNum(f.tokens * share)} tokens over the period.`,
      cost: {
        tokens: Math.round(f.tokens * share),
        usd: roundUsd(f.usd === null ? null : f.usd * share),
        timeMs: null,
        basis: 'estimated',
      },
      refs: [],
      files: [
        { path: f.path, tokens: f.tokens, usd: roundUsd(f.usd), note: `${f.file.lines} lines` },
      ],
      commands: [],
      fixKind: 'mechanical',
      fix: `Split ${f.path}: keep the rules every task needs (under ~${formatNum(OVERSIZED_RULES_TOKENS)} tokens) and move the rest into docs or skills it links to, so they load only when read.`,
      agentPrompt: null,
    })
  }

  // Read paths and loaded skills over the period.
  const readPaths = new Set<string>()
  const loadedSkills = new Set<string>()
  for (const s of sessions) {
    for (const e of input.eventsBySession.get(s.sessionId) ?? []) {
      if ((e.type === 'file_read' || e.type === 'skill_load') && e.path) readPaths.add(e.path)
      if (e.skillName) loadedSkills.add(e.skillName)
    }
  }
  const unread = (f: ContextFileSnapshot) =>
    !readPaths.has(f.path) && !(f.skillName && loadedSkills.has(f.skillName))

  // Unread skills: their descriptions load every turn for nothing.
  const skills = snapshotFiles.filter((f) => f.kind === 'skill' && unread(f))
  const skillFiles: FindingFile[] = []
  let skillTokens = 0
  let skillUsd: number | null = null
  let skillSessions = 0
  for (const f of skills) {
    const able = sessions.filter((s) => loadsFor(f, s.harness))
    skillSessions = Math.max(skillSessions, able.length)
    if (able.length < UNREAD_MIN_SESSIONS) continue
    let tokens = 0
    let usd: number | null = null
    for (const s of able) {
      const t = eagerFor(f, s.harness) * s.turns
      const price = priceOf(s.model, pricer)
      tokens += t
      usd = addUsd(usd, price ? (t * price[1]) / 1e6 : null)
    }
    skillTokens += tokens
    skillUsd = addUsd(skillUsd, usd)
    skillFiles.push({
      path: f.path,
      tokens,
      usd: roundUsd(usd),
      note: `skill ${f.skillName ?? ''}, unread in ${plural(able.length, 'session')}`.replace(
        '  ',
        ' ',
      ),
    })
  }
  if (skillFiles.length) {
    skillFiles.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0) || (b.tokens ?? 0) - (a.tokens ?? 0))
    drafts.push({
      id: 'unread-skills',
      rule: 'unread-skills',
      area: 'context',
      group: 'fix-now',
      title: `${plural(skillFiles.length, 'skill')} never used in ${plural(skillSessions, 'session')}`,
      detail: `Each skill's description loads on every turn so the agent can pick it. These were never loaded in the period: ~${formatNum(skillTokens)} tokens of descriptions.`,
      cost: { tokens: skillTokens, usd: roundUsd(skillUsd), timeMs: null, basis: 'estimated' },
      refs: [],
      files: skillFiles,
      commands: [],
      fixKind: 'mechanical',
      fix: 'Delete or archive skills nobody uses. If one should have been used, make its description say when (the task words an agent would see).',
      agentPrompt: null,
    })
  }

  // Skills in a directory a harness with sessions here never reads: the agent can't use them.
  const skillDir = (path: string) => /^(.*?\/skills)\//i.exec(path)?.[1] ?? null
  const byDir = new Map<string, ContextFileSnapshot[]>()
  for (const f of snapshotFiles) {
    const dir = f.kind === 'skill' ? skillDir(f.path) : null
    if (dir) byDir.set(dir, [...(byDir.get(dir) ?? []), f])
  }
  for (const [dir, files] of byDir) {
    const blind = profilesOf(new Set(sessions.map((s) => s.harness))).filter(
      (p) =>
        !files.some((f) => readsSkill(p.harness, f.path)) &&
        sessions.filter((s) => s.harness === p.harness).length >= UNREAD_MIN_SESSIONS,
    )
    if (!blind.length) continue
    const missed = sessions.filter((s) => blind.some((p) => p.harness === s.harness))
    drafts.push({
      id: `unloaded-skills:${dir}`,
      rule: 'unloaded-skills',
      area: 'context',
      group: 'fix-now',
      title: `${plural(files.length, 'skill')} in ${dir} that ${blind.map((p) => p.label).join(' and ')} never ${blind.length > 1 ? 'load' : 'loads'}`,
      detail: `${blind.map((p) => `${p.label} reads skills from ${p.skillDirs.join(', ')}`).join('. ')}, so ${plural(missed.length, 'session')} here could not use these.`,
      cost: { tokens: null, usd: null, timeMs: null, basis: 'measured' },
      refs: [],
      files: files.map((f) => ({
        path: f.path,
        tokens: null,
        usd: null,
        ...(f.skillName ? { note: `skill ${f.skillName}` } : {}),
      })),
      commands: [],
      fixKind: 'mechanical',
      fix: perHarness(
        blind,
        (p) =>
          `Link ${p.skillDirs[0]} to ${dir} (\`ln -s ${relativeLink(p.skillDirs[0] as string, dir)} ${p.skillDirs[0]}\`), or move the skills into ${p.skillDirs[0]}.`,
      ),
      agentPrompt: null,
    })
  }

  // Unread docs: no per-turn cost, but dead weight for whoever maintains them.
  const docs = snapshotFiles.filter(
    (f) => (f.kind === 'doc' || f.kind === 'spec_doc') && f.lazyTokens > 0 && unread(f),
  )
  if (docs.length && sessions.length >= UNREAD_MIN_SESSIONS) {
    const tokens = docs.reduce((n, f) => n + f.lazyTokens, 0)
    drafts.push({
      id: 'unread-docs',
      rule: 'unread-docs',
      area: 'context',
      group: 'fyi',
      title: `${plural(docs.length, 'doc')} never read in ${plural(sessions.length, 'session')}`,
      detail: `~${formatNum(tokens)} tokens of agent docs no session opened. They cost nothing per turn, but an agent never finding them may mean nothing points at them.`,
      cost: { tokens, usd: null, timeMs: null, basis: 'measured' },
      refs: [],
      files: docs
        .sort((a, b) => b.lazyTokens - a.lazyTokens || a.path.localeCompare(b.path))
        .map((f) => ({ path: f.path, tokens: f.lazyTokens, usd: null, note: f.kind })),
      commands: [],
      fixKind: 'mechanical',
      fix: 'Link each doc from AGENTS.md or a rule with when to read it, or delete it if it is stale.',
      agentPrompt: null,
    })
  }

  // Re-reads of an unchanged file. Each adds the file to the context again, priced once at the
  // cache-write rate; the copy riding along as cache reads on later calls is left out.
  type Reread = { extra: number; tokens: number; usd: number | null; refs: Map<string, number> }
  const rereads = new Map<string, Reread>()
  for (const s of sessions) {
    const hits = (shared.thrash.get(s.sessionId) ?? []).filter((h) => h.kind === 'reread')
    if (!hits.length) continue
    // The largest tool read of each file, per agent.
    const largest = new Map<string, number>()
    for (const e of input.eventsBySession.get(s.sessionId) ?? []) {
      if (e.type !== 'file_read' || !e.path) continue
      if (e.loadReason !== undefined && e.loadReason !== 'tool_read') continue
      const key = `${e.agentId ?? ''}\u0000${e.path}`
      largest.set(key, Math.max(largest.get(key) ?? 0, e.estTokens ?? 0))
    }
    const price = priceOf(s.model, pricer)
    for (const hit of hits) {
      const perRead = largest.get(`${hit.agentId ?? ''}\u0000${hit.target}`) ?? 0
      const extra = hit.repeats - 1
      const tokens = perRead * extra
      const acc = rereads.get(hit.target) ?? { extra: 0, tokens: 0, usd: null, refs: new Map() }
      acc.extra += extra
      acc.tokens += tokens
      acc.usd = addUsd(acc.usd, price && tokens ? (tokens * price[2]) / 1e6 : null)
      acc.refs.set(s.sessionId, (acc.refs.get(s.sessionId) ?? 0) + extra)
      rereads.set(hit.target, acc)
    }
  }
  const rereadDrafts = [...rereads.entries()]
    .sort((a, b) => (b[1].usd ?? 0) - (a[1].usd ?? 0) || b[1].extra - a[1].extra)
    .slice(0, PER_RULE_CAP)
  for (const [path, r] of rereadDrafts) {
    const what = `${path} re-read ${plural(r.extra, 'extra time')} unchanged in ${plural(r.refs.size, 'session')}`
    drafts.push({
      id: `reread:${path}`,
      rule: 'reread',
      area: 'context',
      group: 'habits',
      title: what,
      detail: `The same part of the file was read again with no edit in between, adding ~${formatNum(r.tokens)} tokens to the context, priced once at the cache-write rate. Later calls also re-send them as cache reads, which this leaves out.`,
      cost: {
        tokens: r.tokens || null,
        usd: roundUsd(r.usd),
        timeMs: null,
        basis: 'estimated',
      },
      refs: [...r.refs.keys()].map((sessionId) => ({ sessionId, turn: null })),
      files: [{ path, tokens: r.tokens || null, usd: roundUsd(r.usd) }],
      commands: [],
      fixKind: 'judgment',
      fix: `If ${path} is long, split it or put the fact agents keep looking up in a rule. If it is short, the agent lost it to compaction or a subagent re-read it.`,
      agentPrompt: null,
      ask: `Find what the agent looked for each time it re-read ${path}.`,
    })
  }

  // MCP servers no session called.
  const calledTools = new Set<string>()
  for (const s of sessions) {
    for (const e of input.eventsBySession.get(s.sessionId) ?? []) {
      if (e.tool) calledTools.add(e.tool.toLowerCase())
    }
  }
  const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_')
  const used = (server: string) => {
    const n = normalize(server)
    return [...calledTools].some(
      (t) =>
        normalize(t).startsWith(`mcp_${n}_`) ||
        t.startsWith(`mcp:${server.toLowerCase()}`) ||
        normalize(t) === `mcp_${n}`,
    )
  }
  const byConfig = new Map<string, McpServer[]>()
  for (const server of input.env.mcpServers) {
    const ran = sessions.filter((s) => s.harness === server.harness).length
    if (ran < UNUSED_MCP_MIN_SESSIONS || used(server.name)) continue
    byConfig.set(server.configPath, [...(byConfig.get(server.configPath) ?? []), server])
  }
  for (const [configPath, servers] of byConfig) {
    const ran = sessions.filter((s) => s.harness === servers[0]?.harness).length
    const names = servers.map((s) => s.name)
    drafts.push({
      id: `unused-mcp:${configPath}`,
      rule: 'unused-mcp',
      area: 'context',
      group: 'fix-now',
      title: `${plural(names.length, 'MCP server')} in ${configPath} never called in ${plural(ran, 'session')}`,
      detail: `${names.join(', ')}: configured but no session called a tool from ${names.length === 1 ? 'it' : 'them'}. Each server starts with every session and its tool list can load into context.`,
      cost: { tokens: null, usd: null, timeMs: null, basis: 'measured' },
      refs: [],
      files: [{ path: configPath, tokens: null, usd: null, note: names.join(', ') }],
      commands: [],
      fixKind: 'mechanical',
      fix: `Remove ${names.map((n) => `"${n}"`).join(', ')} from mcpServers in ${configPath}, or move ${names.length === 1 ? 'it' : 'them'} to user config for whoever needs ${names.length === 1 ? 'it' : 'them'}.`,
      agentPrompt: null,
    })
  }
  return drafts
}

// --- Friction rules ----------------------------------------------------------------------------

const PM_BUILTINS = new Set(
  `add approve-builds audit bin cache ci config create dedupe dlx env exec fetch help i import info
  init install link list ls outdated pack patch prune publish rebuild remove rm root run setup start
  store test un uninstall unlink up update upgrade version view why x workspace workspaces node
  licenses login logout whoami completion`
    .split(/\s+/)
    .filter(Boolean),
)

/** The package script a command runs (`pnpm lint`, `npm run build`, `yarn --cwd x test`). */
export function scriptOf(command: string): { pm: string; script: string } | null {
  for (const seg of parseCommand(command)) {
    const pm = seg.program?.split('/').pop()
    if (pm !== 'pnpm' && pm !== 'npm' && pm !== 'yarn' && pm !== 'bun') continue
    const words: string[] = []
    let skip = false
    for (const arg of seg.args) {
      if (skip) {
        skip = false
        continue
      }
      if (arg.startsWith('-')) {
        // Flags that take a value: `--filter x`, `-C dir`, `--cwd dir`, `-w x`, `--workspace x`.
        skip =
          !arg.includes('=') && /^(?:--filter|-F|-C|--dir|--cwd|--prefix|-w|--workspace)$/.test(arg)
        continue
      }
      words.push(arg)
    }
    const [first, second] = words
    if (!first) continue
    if (first === 'run' || first === 'run-script') return second ? { pm, script: second } : null
    if (pm === 'yarn' && first === 'workspace') {
      // `yarn workspace <pkg> <script>` or `yarn workspace <pkg> run <script>`.
      const script = words[2] === 'run' ? words[3] : words[2]
      return script ? { pm, script } : null
    }
    if (first === 'test' || first === 'start') return { pm, script: first }
    if (pm === 'npm' || PM_BUILTINS.has(first)) continue
    return { pm, script: first }
  }
  return null
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0] as number
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j] as number
      dp[j] = Math.min(
        (dp[j] as number) + 1,
        (dp[j - 1] as number) + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
      prev = tmp
    }
  }
  return dp[b.length] as number
}

/** The script name closest to `name`, when one is close enough to be the intended one. */
export function closestScript(name: string, scripts: Iterable<string>): string | null {
  let best: { script: string; d: number } | null = null
  const squash = (s: string) => s.toLowerCase().replace(/[-_:.]/g, '')
  for (const script of scripts) {
    const d = squash(script) === squash(name) ? 0 : editDistance(name, script)
    if (!best || d < best.d || (d === best.d && script.length < best.script.length)) {
      best = { script, d }
    }
  }
  if (!best) return null
  return best.d <= Math.max(2, Math.floor(name.length / 3)) ? best.script : null
}

const NOT_FOUND_RE = /command not found|not recognized|\benoent\b|no such file or directory/i
/**
 * An error saying the package manager found no such script or command (pnpm, npm, yarn and bun
 * wordings, raw or as `scrubErrorSignature` leaves them), not a script that ran and failed.
 */
const MISSING_SCRIPT_RE =
  /ERR_PNPM_NO_SCRIPT|\bmissing (?:script|<value>)(?::|\s*$)|\bcommand (?:<str>|"[^"]*"|'[^']*') not found|couldn'?t find a (?:script|<value>)|(?:\bscript|<value>) not found:? (?:<str>|"|')|command not found|is not recognized as/i
const HARNESS_DENIED_RE = /permission to use|requires approval|not allowed|was blocked|denied by/i

export { commandPrefixFor }

/** The Claude Code permission rule for a fingerprint, `Bash(gh pr view *)`; null when none is narrow. */
export function permissionRuleFor(
  fingerprint: string,
  errorSig: string | null = null,
): string | null {
  const prefix = commandPrefixFor(fingerprint, errorSig)
  return prefix ? `Bash(${prefix} *)` : null
}

type Ref = { sessionId: string; turn: number | null }

/** One friction finding's target, merged over the friction items that map to it. */
type FrictionGroup = {
  id: string
  rule:
    | 'wrong-script'
    | 'command-not-found'
    | 'permission-denied'
    | 'harness-policy'
    | 'recurring-failure'
  first: FrictionItem
  run: { pm: string; script: string } | null
  failures: number
  ms: number
  refs: Ref[]
  fingerprints: Set<string>
  sigs: Set<string>
  commands: Set<string>
  keys: Set<string>
}

function frictionRules(input: OptimizeInput): Draft[] {
  const { env } = input
  const scripts = env.packageScripts

  // Active time and calls of each failing fingerprint and error signature, in one pass. Keys
  // match `computeFriction`'s grouping.
  const failed = new Map<string, { ms: number; refs: Ref[] }>()
  for (const s of input.sessions) {
    for (const e of input.eventsBySession.get(s.sessionId) ?? []) {
      if (!isToolEvent(e) || !isFailed(e)) continue
      const kind = e.type === 'shell_exec' ? 'shell' : 'tool'
      const fp =
        kind === 'shell' && e.command ? fingerprintCommand(e.command) : (e.tool ?? 'unknown')
      const key = frictionKey(kind, fp, e.errorSig ?? null)
      const acc = failed.get(key) ?? { ms: 0, refs: [] }
      acc.ms += e.durationMs ?? 0
      acc.refs.push({ sessionId: s.sessionId, turn: e.turn ?? null })
      failed.set(key, acc)
    }
  }

  const groups = new Map<string, FrictionGroup>()
  for (const f of input.insights.friction) {
    const run = f.kind === 'shell' && f.sampleCommand ? scriptOf(f.sampleCommand) : null
    let id: string
    let rule: FrictionGroup['rule']
    if (
      run &&
      scripts.size &&
      f.errorSig &&
      MISSING_SCRIPT_RE.test(f.errorSig) &&
      !scripts.has(run.script) &&
      !env.binNames.has(run.script)
    ) {
      rule = 'wrong-script'
      id = `wrong-script:${run.script}`
    } else if (
      f.errorSig &&
      NOT_FOUND_RE.test(f.errorSig) &&
      f.kind === 'shell' &&
      (f.failureKind === null || f.failureKind === 'not_found')
    ) {
      rule = 'command-not-found'
      id = `command-not-found:${f.fingerprint.split(' ')[0] ?? f.fingerprint}`
    } else if (f.failureKind === 'policy') {
      rule = 'harness-policy'
      id = `harness-policy:${f.fingerprint}`
    } else if (
      f.failureKind === 'denied' ||
      (f.failureKind === null && f.errorSig && HARNESS_DENIED_RE.test(f.errorSig))
    ) {
      rule = 'permission-denied'
      id = `permission-denied:${f.fingerprint}`
    } else {
      rule = 'recurring-failure'
      id = `recurring-failure:${f.fingerprint}${f.errorSig ? `#${shortHash(f.errorSig)}` : ''}`
    }
    const calls = failed.get(frictionKey(f.kind, f.fingerprint, f.errorSig))
    const g = groups.get(id) ?? {
      id,
      rule,
      first: f,
      run,
      failures: 0,
      ms: 0,
      refs: [],
      fingerprints: new Set<string>(),
      sigs: new Set<string>(),
      commands: new Set<string>(),
      keys: new Set<string>(),
    }
    g.keys.add(frictionKey(f.kind, f.fingerprint, f.errorSig))
    g.failures += f.failures
    g.ms += calls?.ms ?? 0
    g.refs.push(...(calls?.refs ?? []))
    g.fingerprints.add(f.fingerprint)
    if (f.errorSig) g.sigs.add(f.errorSig)
    if (f.sampleCommand && g.commands.size < 3) g.commands.add(f.sampleCommand)
    groups.set(id, g)
  }

  return [...groups.values()].map((g): Draft => {
    const f = g.first
    const sessionCount = new Set(g.refs.map((r) => r.sessionId)).size || f.sessions
    const times = `failed ${plural(g.failures, 'time')} in ${plural(sessionCount, 'session')}`
    const base = {
      id: g.id,
      rule: g.rule,
      area: 'friction' as const,
      cost: {
        tokens: null,
        usd: null,
        timeMs: g.ms || null,
        basis: 'measured' as const,
      },
      refs: g.refs,
      commands: [...g.commands],
      files: [],
      frictionKeys: [...g.keys],
    }

    if (g.rule === 'wrong-script' && g.run) {
      const run = g.run
      const closest = closestScript(run.script, scripts.keys())
      const pm = env.packageManager ?? run.pm
      const where = closest ? (scripts.get(closest) ?? []) : []
      const inPkg = where.length && !where.includes('.') ? ` (in ${where.join(', ')})` : ''
      return {
        ...base,
        group: 'fix-now',
        title: `\`${run.pm} ${run.script}\` is not a script here: ${times}`,
        detail: `No package.json in the repo defines a "${run.script}" script${closest ? `; the closest is "${closest}"${inPkg}` : ''}.`,
        fixKind: 'mechanical',
        fix: closest
          ? `Add to AGENTS.md: "Use \`${pm} ${closest}\`${inPkg}, not \`${run.pm} ${run.script}\`." Or add a "${run.script}" script that runs it.`
          : `List the scripts agents should run in AGENTS.md (${[...scripts.keys()].slice(0, 6).join(', ')}…), or add a "${run.script}" script.`,
        agentPrompt: null,
      }
    }

    if (g.rule === 'command-not-found') {
      const program = f.fingerprint.split(' ')[0] ?? f.fingerprint
      const local = env.binNames.has(program)
      const pm = env.packageManager ?? 'npx'
      const exec = pm === 'npm' ? 'npx' : `${pm} exec`
      const fps = [...g.fingerprints].map((x) => `\`${x}\``).join(', ')
      return {
        ...base,
        group: 'fix-now',
        title: `\`${program}\` not found in agent shells: ${times}`,
        detail: `${fps}.${local ? ` It is in node_modules/.bin, so it needs \`${exec}\`.` : ''}`,
        fixKind: 'mechanical',
        fix: local
          ? `Add to AGENTS.md: "Run ${program} through \`${exec} ${program}\`", or add a package script for it.`
          : `Install ${program} in the dev setup and document it in AGENTS.md, or tell agents which command to use instead.`,
        agentPrompt: null,
      }
    }

    if (g.rule === 'harness-policy') {
      return {
        ...base,
        group: 'fyi',
        title: `\`${f.fingerprint}\` refused by harness policy: ${times}`,
        detail: `The harness itself refused the call: a hook, the auto mode classifier or a blocked pattern. No allowlist entry changes that.`,
        fixKind: 'mechanical',
        fix: 'Nothing to allowlist. If agents keep trying it, say in AGENTS.md what to do instead; otherwise dismiss it.',
        agentPrompt: null,
      }
    }

    if (g.rule === 'permission-denied') {
      const profiles = profilesOf(harnessesOf(input, g.refs))
      const advice = profiles.map((p) => ({ p, ...permissionAdvice(p, f) }))
      return {
        ...base,
        group: 'fix-now',
        title: `\`${f.fingerprint}\` blocked by permissions: ${times}`,
        detail: `A permission rule, a sandbox or the user refused the call, and agents kept trying it.`,
        fixKind: 'mechanical',
        fix: perHarness(profiles, (p) => {
          const a = advice.find((x) => x.p === p)
          return `${a?.allow} ${a?.deny}`
        }),
        actions: advice.map((a) => ({ harness: a.p.harness, target: a.target, change: a.allow })),
        agentPrompt: null,
      }
    }

    return {
      ...base,
      group: 'habits',
      title: `\`${f.fingerprint}\` ${times}`,
      detail: `Seen on ${plural(f.days, 'day')}, last ${f.lastSeen.slice(0, 16).replace('T', ' ')}.${f.kind === 'tool' ? ' A tool call, not a shell command.' : ''}`,
      fixKind: 'judgment',
      fix: f.hint,
      agentPrompt: null,
      ask: 'Find what made the call fail each time, and whether a rule, doc or skill sent the agent down this path.',
    }
  })
}

/** A command failing as not found this many times in a directory it works from elsewhere. */
export const WRONG_CWD_MIN_FAILURES = 2

/**
 * Commands that fail as not found from one directory and succeed from another: the agent ran them
 * from the wrong place (a package script run at the root, a path relative to a package).
 */
function cwdRules(input: OptimizeInput): Draft[] {
  type Acc = {
    okCwds: Map<string, number>
    bad: Map<string, { failures: number; ms: number; refs: Ref[]; commands: Set<string> }>
  }
  const byFp = new Map<string, Acc>()
  for (const s of input.sessions) {
    for (const e of input.eventsBySession.get(s.sessionId) ?? []) {
      if (e.type !== 'shell_exec' || !e.command || e.cwd === undefined || !isToolEvent(e)) continue
      const fp = fingerprintCommand(e.command)
      const acc = byFp.get(fp) ?? { okCwds: new Map(), bad: new Map() }
      byFp.set(fp, acc)
      if (!isFailed(e)) {
        acc.okCwds.set(e.cwd, (acc.okCwds.get(e.cwd) ?? 0) + 1)
      } else if (e.failureKind === 'not_found') {
        const b = acc.bad.get(e.cwd) ?? { failures: 0, ms: 0, refs: [], commands: new Set() }
        b.failures++
        b.ms += e.durationMs ?? 0
        b.refs.push({ sessionId: s.sessionId, turn: e.turn ?? null })
        if (b.commands.size < 3) b.commands.add(e.command)
        acc.bad.set(e.cwd, b)
      }
    }
  }
  const drafts: Draft[] = []
  for (const [fp, acc] of byFp) {
    const good = [...acc.okCwds.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
    if (good === undefined) continue
    for (const [cwd, b] of acc.bad) {
      if (acc.okCwds.has(cwd) || b.failures < WRONG_CWD_MIN_FAILURES) continue
      const sessions = new Set(b.refs.map((r) => r.sessionId)).size
      drafts.push({
        id: `wrong-cwd:${fp}@${cwd}`,
        rule: 'wrong-cwd',
        area: 'friction',
        group: 'fix-now',
        title: `\`${fp}\` not found when run from \`${cwd}\`: failed ${plural(b.failures, 'time')} in ${plural(sessions, 'session')}`,
        detail: `It works from \`${good}\`, so agents ran it from the wrong directory.`,
        cost: { tokens: null, usd: null, timeMs: b.ms || null, basis: 'measured' },
        refs: b.refs,
        commands: [...b.commands],
        files: [],
        fixKind: 'mechanical',
        fix: `Add to AGENTS.md: "Run \`${fp}\` from \`${good}\`${good === '.' ? ' (the repo root)' : ''}."`,
        agentPrompt: null,
      })
    }
  }
  return drafts
}

// --- Thrash rules ------------------------------------------------------------------------------

function thrashRules(input: OptimizeInput, shared: Shared): Draft[] {
  type Acc = {
    kind: 'retry_loop' | 'edit_fail_cycle'
    target: string
    occurrences: number
    maxRepeats: number
    ms: number
    refs: Array<{ sessionId: string; turn: number | null }>
    commands: Set<string>
  }
  const groups = new Map<string, Acc>()
  for (const s of input.sessions) {
    const hits = (shared.thrash.get(s.sessionId) ?? []).filter((h) => h.kind !== 'reread')
    if (!hits.length) continue
    // The session's calls by agent and turn, as `findSessionThrash` groups them.
    const byTurn = new Map<string, NormalizedEvent[]>()
    for (const e of input.eventsBySession.get(s.sessionId) ?? []) {
      if (!isToolEvent(e)) continue
      const key = `${e.agentId ?? ''}\u0000${e.turn ?? 0}`
      const list = byTurn.get(key) ?? []
      list.push(e)
      byTurn.set(key, list)
    }
    for (const hit of hits) {
      if (hit.kind === 'reread') continue
      const inTurn = byTurn.get(`${hit.agentId ?? ''}\u0000${hit.turn ?? 0}`) ?? []
      let ms = 0
      const commands = new Set<string>()
      if (hit.kind === 'retry_loop') {
        // Only the exact command the loop reran; other commands can share its fingerprint.
        const runs = inTurn.filter(
          (e) =>
            e.type === 'shell_exec' && !!e.command && normalizeCommand(e.command) === hit.command,
        )
        // Every run after the first is a retry.
        for (const e of runs.slice(1)) ms += e.durationMs ?? 0
        for (const e of runs) if (e.command) commands.add(e.command)
      } else {
        const edits = inTurn.filter((e) => e.type === 'file_edit' && e.path === hit.target)
        const first = Date.parse(edits[0]?.ts ?? '')
        const last = Date.parse(edits[edits.length - 1]?.ts ?? '')
        if (Number.isFinite(first) && Number.isFinite(last)) ms = Math.max(0, last - first)
      }
      const key = `${hit.kind}\u0000${hit.target}`
      const acc = groups.get(key) ?? {
        kind: hit.kind,
        target: hit.target,
        occurrences: 0,
        maxRepeats: 0,
        ms: 0,
        refs: [],
        commands: new Set<string>(),
      }
      acc.occurrences++
      acc.maxRepeats = Math.max(acc.maxRepeats, hit.repeats)
      acc.ms += ms
      acc.refs.push({ sessionId: s.sessionId, turn: hit.turn })
      for (const c of commands) if (acc.commands.size < 3) acc.commands.add(c)
      groups.set(key, acc)
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.ms - a.ms || b.occurrences - a.occurrences)
    .slice(0, PER_RULE_CAP * 2)
    .map((g): Draft => {
      const loop = g.kind === 'retry_loop'
      const what = loop
        ? `\`${g.target}\` rerun after failing, up to ${g.maxRepeats}× in a turn, ${plural(g.occurrences, 'time')}`
        : `${g.target} edited between failures, up to ${g.maxRepeats}× in a turn, ${plural(g.occurrences, 'time')}`
      return {
        id: `${loop ? 'retry-loop' : 'edit-fail-cycle'}:${g.target}`,
        rule: loop ? 'retry-loop' : 'edit-fail-cycle',
        area: 'thrash',
        group: 'habits',
        title: what,
        detail: loop
          ? 'Time is the reruns after the first run, from their recorded durations.'
          : 'Time is from the first to the last edit of the file in each turn.',
        cost: {
          tokens: null,
          usd: null,
          timeMs: g.ms || null,
          basis: loop ? 'measured' : 'estimated',
        },
        refs: g.refs,
        files: loop ? [] : [{ path: g.target, tokens: null, usd: null }],
        commands: [...g.commands],
        fixKind: 'judgment',
        fix: loop
          ? `Document what to check before rerunning \`${g.target}\` (a log, a prerequisite, a faster narrower command).`
          : `Document how ${g.target} is validated, with the narrowest fast check for it.`,
        agentPrompt: null,
        ask: loop
          ? 'Find why the command failed and why the agent expected a rerun to pass.'
          : 'Find what check kept failing after each edit and what the agent misunderstood about it.',
      }
    })
}

// --- Time rules --------------------------------------------------------------------------------

const FULL_SUITE_RE =
  /^(?:(?:pnpm|npm|yarn|bun)(?: run)? test(?::[\w-]+)?|(?:npx |pnpm exec |pnpm )?(?:vitest(?: run)?|jest)|pytest|cargo test|go test|node --test|python -m pytest)(?: -[-\w]+)*$/

/** Whether a command fingerprint runs a whole test suite (no file or pattern argument). */
export function isFullTestSuite(fingerprint: string): boolean {
  return FULL_SUITE_RE.test(fingerprint.trim())
}

function timeRules(input: OptimizeInput): Draft[] {
  const drafts: Draft[] = []
  type Acc = {
    runs: number
    ms: number
    max: number
    refs: Array<{ sessionId: string; turn: number | null }>
    sample: string
  }
  const slow = new Map<string, Acc>()
  for (const s of input.sessions) {
    for (const e of input.eventsBySession.get(s.sessionId) ?? []) {
      if (e.type !== 'shell_exec' || !e.command || (e.durationMs ?? 0) < SLOW_COMMAND_MS) continue
      const fp = fingerprintCommand(e.command)
      const acc = slow.get(fp) ?? { runs: 0, ms: 0, max: 0, refs: [], sample: e.command }
      acc.runs++
      acc.ms += e.durationMs ?? 0
      acc.max = Math.max(acc.max, e.durationMs ?? 0)
      acc.refs.push({ sessionId: s.sessionId, turn: e.turn ?? null })
      slow.set(fp, acc)
    }
  }
  const slowList = [...slow.entries()]
    .filter(([, a]) => a.runs >= SLOW_COMMAND_MIN_RUNS)
    .sort((a, b) => b[1].ms - a[1].ms)
    .slice(0, PER_RULE_CAP)
  for (const [fp, a] of slowList) {
    const suite = isFullTestSuite(fp)
    drafts.push({
      id: `slow-command:${fp}`,
      rule: 'slow-command',
      area: 'time',
      group: 'habits',
      title: `\`${fp}\` took ${formatDuration(a.ms)} over ${plural(a.runs, 'slow run')}`,
      detail: `Runs over ${formatDuration(SLOW_COMMAND_MS)}; the slowest took ${formatDuration(a.max)}.${suite ? ' It runs the whole test suite.' : ''}`,
      cost: { tokens: null, usd: null, timeMs: a.ms, basis: 'measured' },
      refs: a.refs,
      files: [],
      commands: [a.sample],
      fixKind: 'mechanical',
      fix: suite
        ? 'Tell agents in AGENTS.md to run only the tests for the files they changed (a file path or a name pattern) while working, and the full suite once at the end.'
        : `Document a faster variant of \`${fp}\` for mid-task checks, or have agents run it in the background.`,
      agentPrompt: null,
    })
  }

  // Long turns where the model, not tools, took most of the time.
  const heavy = input.insights.longTurns.filter(
    (t) => t.activeMs > 0 && t.modelMs / t.activeMs >= MODEL_HEAVY_SHARE,
  )
  if (heavy.length) {
    const ms = heavy.reduce((n, t) => n + t.modelMs, 0)
    const what = `${plural(heavy.length, 'long turn')} spent ${Math.round(MODEL_HEAVY_SHARE * 100)}%+ of their time in the model, ${formatDuration(ms)} in all`
    drafts.push({
      id: 'model-heavy-turns',
      rule: 'model-heavy-turns',
      area: 'time',
      group: 'habits',
      title: what,
      detail: `Turns over ${formatDuration(input.insights.thresholds.longTurnMs)} where tools account for little of the time: large context, a vague task, or heavy reasoning.`,
      cost: { tokens: null, usd: null, timeMs: ms, basis: 'measured' },
      refs: heavy.map((t) => ({ sessionId: t.sessionId, turn: t.turn })),
      files: [],
      commands: [],
      fixKind: 'judgment',
      fix: 'Trim always-loaded context, split big asks into smaller turns, or use a lower reasoning effort for routine work.',
      agentPrompt: null,
      ask: 'For each turn, find what the model spent its time on (long reasoning, rewriting large files, re-planning) and what in the prompt or context invited it.',
    })
  }
  return drafts
}

// --- Token rules -------------------------------------------------------------------------------

function tokenRules(input: OptimizeInput): Draft[] {
  const drafts: Draft[] = []
  const compacted = input.sessions.filter((s) => s.preCompacts > 0)
  if (compacted.length) {
    const n = compacted.reduce((acc, s) => acc + s.preCompacts, 0)
    const what = `${plural(compacted.length, 'session')} ran out of context and compacted ${plural(n, 'time')}`
    drafts.push({
      id: 'compaction',
      rule: 'compaction',
      area: 'tokens',
      group: 'habits',
      title: what,
      detail:
        'Compaction drops detail the agent then re-reads or re-derives, and long sessions pay for their whole context on every call.',
      cost: { tokens: null, usd: null, timeMs: null, basis: 'measured' },
      refs: compacted.map((s) => ({ sessionId: s.sessionId, turn: null })),
      files: [],
      commands: [],
      fixKind: 'mechanical',
      fix: 'Start a fresh session for each new task, and hand long investigations to subagents so their reads stay out of the main context.',
      agentPrompt: null,
    })
  }

  let tokens = 0
  let usd: number | null = null
  const low: Array<{ sessionId: string; turn: number | null }> = []
  for (const s of input.sessions) {
    const inputSide = s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens
    if (inputSide < LOW_CACHE_MIN_INPUT_TOKENS) continue
    const hit = (s.cacheReadTokens / inputSide) * 100
    if (hit >= LOW_CACHE_HIT_PCT) continue
    const missed = Math.round(((TARGET_CACHE_HIT_PCT - hit) / 100) * inputSide)
    const price = priceOf(s.model, input.pricer)
    tokens += missed
    usd = addUsd(usd, price ? (missed * Math.max(0, price[0] - price[1])) / 1e6 : null)
    low.push({ sessionId: s.sessionId, turn: null })
  }
  if (low.length) {
    drafts.push({
      id: 'low-cache-hit',
      rule: 'low-cache-hit',
      area: 'tokens',
      group: 'fyi',
      title: `${plural(low.length, 'session')} served under ${LOW_CACHE_HIT_PCT}% of input from the prompt cache`,
      detail: `Reaching ${TARGET_CACHE_HIT_PCT}% would have billed ~${formatNum(tokens)} tokens at the cache-read rate instead of the input rate.`,
      cost: { tokens, usd: roundUsd(usd), timeMs: null, basis: 'estimated' },
      refs: low,
      files: [],
      commands: [],
      fixKind: 'mechanical',
      fix: 'The cache breaks when the start of the prompt changes: editing rules files mid-session, switching models, or pausing past the cache lifetime. Keep those stable within a session.',
      agentPrompt: null,
    })
  }
  return drafts
}

// --- Assembly ----------------------------------------------------------------------------------

const GROUP_ORDER: Record<FindingGroup, number> = { 'fix-now': 0, habits: 1, fyi: 2 }
const SEVERITY_ORDER: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 }
const SEVERITY_PENALTY: Record<FindingSeverity, number> = { high: 15, medium: 7, low: 3 }

function gradeOf(score: number): OptimizeSummary['grade'] {
  if (score >= 90) return 'A'
  if (score >= 75) return 'B'
  if (score >= 55) return 'C'
  if (score >= 30) return 'D'
  return 'F'
}

/**
 * Orders findings: severity, then group, then USD where priced, then time lost. Severity leads, so
 * a cheap fix-now finding never ranks above an expensive habit.
 */
export function compareFindings(a: Finding, b: Finding): number {
  return (
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    GROUP_ORDER[a.group] - GROUP_ORDER[b.group] ||
    (b.cost.usd ?? -1) - (a.cost.usd ?? -1) ||
    (b.cost.timeMs ?? -1) - (a.cost.timeMs ?? -1) ||
    (b.cost.tokens ?? -1) - (a.cost.tokens ?? -1) ||
    a.id.localeCompare(b.id)
  )
}

function findingEvidence(input: OptimizeInput, s: FindingSession): FindingEvidence {
  const turn =
    s.turn === null
      ? undefined
      : input.turnsBySession.get(s.sessionId)?.find((t) => t.turn === s.turn)
  return {
    sessionId: s.sessionId,
    turn: s.turn,
    command: evidenceCommand(s.sessionId, s.turn),
    stored:
      s.turn !== null
        ? input.env.evidenceTurns.has(`${s.sessionId}#${s.turn}`)
        : [...input.env.evidenceTurns].some((t) => t.startsWith(`${s.sessionId}#`)),
    entryRef: turn?.entryRef ?? null,
    transcriptPath: s.transcriptPath,
  }
}

/** Every finding over the sessions, ranked, with a summary. */
export function computeOptimize(input: OptimizeInput): OptimizeReport {
  const refs = new SessionRefs(input.sessions, input.env.transcriptPaths)
  const shared: Shared = {
    thrash: new Map(
      input.sessions.map((s) => [
        s.sessionId,
        sessionThrash(s.sessionId, input.eventsBySession.get(s.sessionId) ?? []),
      ]),
    ),
  }
  const drafts = [
    ...contextRules(input, shared),
    ...frictionRules(input),
    ...cwdRules(input),
    ...thrashRules(input, shared),
    ...timeRules(input),
    ...tokenRules(input),
  ]
  const seen = new Set<string>()
  const findings: Finding[] = []
  const asks = new Map<string, string | null>()
  const dismissed: DismissedFinding[] = []
  const startedAt = new Map(input.sessions.map((s) => [s.sessionId, Date.parse(s.startedAt)]))
  for (const { refs: r, ask, ...d } of drafts) {
    if (seen.has(d.id)) continue
    seen.add(d.id)
    const dismissal = input.dismissals?.get(d.id)
    if (dismissal && !recurred(input, dismissal, r, d.frictionKeys, startedAt)) {
      dismissed.push({
        id: d.id,
        ...dismissal,
        ...(d.frictionKeys ? { frictionKeys: d.frictionKeys } : {}),
      })
      continue
    }
    asks.set(d.id, ask ?? null)
    const { sessions, count } = refs.list(r)
    findings.push({
      ...d,
      severity: severityOf(d.cost),
      actions: d.actions ?? [],
      sessions,
      sessionCount: count,
      evidence: sessions.map((x) => findingEvidence(input, x)),
    })
  }
  // Every finding gets a prompt, built once every finding is known: a friction finding's
  // guidance reads the finding itself.
  for (const f of findings) {
    const item = input.insights.friction.find((i) =>
      f.frictionKeys?.includes(frictionKey(i.kind, i.fingerprint, i.errorSig)),
    )
    const harnesses = harnessesOf(input, f.sessions)
    f.agentPrompt = findingPrompt({
      repoRoot: input.repoRoot,
      id: f.id,
      title: f.title,
      detail: f.detail,
      fixKind: f.fixKind,
      fix: f.fix,
      evidence: f.evidence,
      profiles: profilesOf(harnesses),
      ask: asks.get(f.id) ?? null,
      guidance: item ? frictionGuidance(item, findings, harnesses) : null,
    })
  }
  findings.sort(compareFindings)
  const byGroup: Record<FindingGroup, number> = { 'fix-now': 0, habits: 0, fyi: 0 }
  let usd: number | null = null
  let timeMs = 0
  let penalty = 0
  for (const f of findings) {
    byGroup[f.group]++
    if (f.rule !== 'eager-context') usd = addUsd(usd, f.cost.usd)
    timeMs += f.cost.timeMs ?? 0
    // The eager bill sums the other context findings; harness policy is nothing the repo can fix.
    if (f.rule !== 'eager-context' && f.rule !== 'harness-policy') {
      penalty += SEVERITY_PENALTY[f.severity]
    }
  }
  const score = input.sessions.length ? 100 - Math.min(80, penalty) : null
  return {
    findings,
    summary: {
      findings: findings.length,
      byGroup,
      measured: findings.filter((f) => f.cost.basis === 'measured').length,
      estimated: findings.filter((f) => f.cost.basis === 'estimated').length,
      usd: roundUsd(usd),
      timeMs,
      score,
      grade: score === null ? null : gradeOf(score),
    },
    dismissed,
  }
}

// --- Output ------------------------------------------------------------------------------------

export const GROUP_TITLES: Record<FindingGroup, string> = {
  'fix-now': 'Fix now',
  habits: 'Habits',
  fyi: 'FYI',
}

/** `~$1.23 · ~45K tok · 12m 3s`, with `~` on estimates; empty when nothing is known. */
export function formatFindingCost(cost: FindingCost): string {
  const est = cost.basis === 'estimated' ? '~' : ''
  const parts: string[] = []
  if (cost.usd !== null) parts.push(`${est}$${cost.usd.toFixed(cost.usd >= 10 ? 2 : 3)}`)
  if (cost.tokens !== null) {
    const t = cost.tokens
    const short =
      t >= 1e6 ? `${(t / 1e6).toFixed(1)}M` : t >= 1e4 ? `${(t / 1e3).toFixed(1)}K` : formatNum(t)
    parts.push(`${est}${short} tok`)
  }
  if (cost.timeMs !== null) parts.push(`${est}${formatDuration(cost.timeMs)}`)
  return parts.join(' · ')
}
