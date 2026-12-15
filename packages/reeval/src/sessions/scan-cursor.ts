// Cursor sessions from what Cursor keeps on disk. The IDE stores each conversation (a "composer")
// in its global `state.vscdb`: a `composerHeaders` row, a `composerData:<id>` entry, and one
// `bubbleId:<id>:<bubble>` entry per message, tool calls included. Cursor's CLI agent, and the IDE
// too, also write `~/.cursor/projects/<slug>/agent-transcripts/<id>/<id>.jsonl`; a transcript whose
// conversation isn't in the store is read on its own, with no times or results.
//
// Cursor keeps no token counts on disk, so a session's tokens and cost come from the rows of
// Cursor's usage export (`reeval sessions cursor-usage`) made during it, and are unknown without.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { attributeReadTokens, simulateCursorRuleLoads } from './build.ts'
import { classifyFailure, countFailedCalls, relativeCwd } from './calls.ts'
import { cursorStateDbPath } from './cursor-usage.ts'
import { loadSqlite, readSnapshotFiles, saveScanSource, upsertSessionWithEvents } from './db.ts'
import type { TurnText } from './evidence.ts'
import {
  resolveCheckout,
  safeRealpath,
  sanitizeCommand,
  sanitizeSessionTitle,
  scrubErrorSignature,
  summarizeShellProgram,
} from './paths.ts'
import { addModelUsage } from './pricing.ts'
import {
  commitAt,
  expiredFiles,
  fingerprint,
  isUnchanged,
  rebaseNestedCheckoutPaths,
  replaceStoredSession,
  type ScanContext,
  type ScanResult,
  snapshotAt,
  storeEvidence,
} from './scan-context.ts'
import { snapshotLazyTokensForHarness } from './snapshot.ts'
import {
  normalizeToolCall,
  parseTranscriptJsonl,
  TURN_IDLE_GAP_MS,
  turnSignals,
} from './transcript.ts'
import type {
  ModelUsage,
  NormalizedEvent,
  SessionAgentRecord,
  SessionRecord,
  SessionTurnRecord,
} from './types.ts'

/** A usage-export row counts toward the conversation whose response started this close to it. */
const USAGE_MATCH_MS = 2 * 60_000

/** Cursor's tool names, as the tools reeval reads. */
const CURSOR_TOOLS: Record<string, string> = {
  read_file_v2: 'Read',
  read_file: 'Read',
  edit_file_v2: 'Edit',
  edit_file: 'Edit',
  search_replace: 'Edit',
  write: 'Write',
  delete_file: 'Delete',
  run_terminal_command_v2: 'Shell',
  run_terminal_cmd: 'Shell',
  ripgrep_raw_search: 'Grep',
  grep: 'Grep',
  glob_file_search: 'Glob',
  task_v2: 'Task',
  ask_question: 'AskQuestion',
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
  update_current_step: 'TodoWrite',
  todo_write: 'TodoWrite',
}

/** Calls that wait on the user: none of their time is the agent's. */
const USER_INPUT_TOOLS = new Set(['AskQuestion', 'CreatePlan', 'SwitchMode'])

export type CursorPaths = {
  /** The IDE's global `state.vscdb`. */
  stateDb: string
  /** The IDE's `workspaceStorage` folder, whose `workspace.json` files name each workspace's folder. */
  workspaceStorage: string
  /** `~/.cursor/projects`. */
  projects: string
}

export function cursorPaths(env: NodeJS.ProcessEnv, home: string): CursorPaths {
  const stateDb = cursorStateDbPath(process.platform, home, env)
  return {
    stateDb,
    workspaceStorage: join(stateDb, '..', '..', 'workspaceStorage'),
    projects: join(home, '.cursor', 'projects'),
  }
}

/** Cursor's folder name for a path: runs of non-alphanumeric characters as one `-`, trimmed. */
export function cursorProjectSlug(path: string): string {
  return path.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')
}

type Header = {
  id: string
  workspaceId: string | null
  createdAt: number
  lastUpdatedAt: number
  isSubagent: boolean
  subagentType: string | null
}

type ComposerData = {
  name: string | null
  model: string | null
  parentId: string | null
  subagentIds: string[]
  folder: string | null
  branch: string | null
}

type Bubble = {
  id: string
  type: number
  createdMs: number
  /** When its response finished, or its call returned. */
  completedMs: number | null
  turnDurationMs: number | null
  model: string | null
  /**
   * A message's text: a user's, read for its shape and whether it corrects the turn before; an
   * agent's, for a flagged turn's evidence slice. Never stored in the sessions database.
   */
  text: string | null
  tool: {
    name: string
    callId: string | null
    params: Record<string, unknown>
    status: string | null
    error: string | null
    exitCode: number | null
    rejected: boolean
    /** The user stopped the call (its `status` says so, or `notInterrupted: false` on its result). */
    interrupted: boolean
    /** The start of a terminal call's output, read for its failure kind; never stored. */
    output: string | null
    startedMs: number | null
    subagentId: string | null
    background: boolean
  } | null
}

type Store = {
  db: DatabaseSync
  /** The store's file, where evidence pointers point. */
  path: string
  headers: Map<string, Header>
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

function parseJsonObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(v)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function openStore(path: string): Store | null {
  if (!existsSync(path)) return null
  let db: DatabaseSync
  try {
    const { DatabaseSync } = loadSqlite()
    db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 2000')
  } catch {
    return null
  }
  const headers = new Map<string, Header>()
  try {
    const rows = db
      .prepare(
        `SELECT composerId, workspaceId, createdAt, lastUpdatedAt, isSubagent, subagentTypeName
         FROM composerHeaders`,
      )
      .all() as Array<Record<string, unknown>>
    for (const r of rows) {
      const id = str(r.composerId)
      const createdAt = num(r.createdAt)
      if (!id || createdAt === null) continue
      headers.set(id, {
        id,
        workspaceId: str(r.workspaceId),
        createdAt,
        lastUpdatedAt: num(r.lastUpdatedAt) ?? createdAt,
        isSubagent: Number(r.isSubagent ?? 0) === 1,
        subagentType: str(r.subagentTypeName),
      })
    }
  } catch {
    db.close()
    return null
  }
  return { db, path, headers }
}

function readComposerData(store: Store, id: string): ComposerData {
  const row = store.db
    .prepare(
      `SELECT json_extract(value, '$.name') AS name,
              json_extract(value, '$.modelConfig.modelName') AS model,
              json_extract(value, '$.subagentInfo.parentComposerId') AS parentId,
              json_extract(value, '$.subagentComposerIds') AS subagentIds,
              json_extract(value, '$.workspaceIdentifier.uri.fsPath') AS folder,
              COALESCE(
                json_extract(value, '$.trackedGitRepos[0].branches[0].name'),
                CASE json_type(value, '$.trackedGitRepos[0].branches[0]')
                  WHEN 'text' THEN json_extract(value, '$.trackedGitRepos[0].branches[0]') END
              ) AS branch
       FROM cursorDiskKV WHERE key = ? AND json_valid(value)`,
    )
    .get(`composerData:${id}`) as Record<string, unknown> | undefined
  let subagentIds: string[] = []
  if (typeof row?.subagentIds === 'string') {
    try {
      const parsed: unknown = JSON.parse(row.subagentIds)
      if (Array.isArray(parsed))
        subagentIds = parsed.filter((v): v is string => typeof v === 'string')
    } catch {}
  }
  const model = str(row?.model)
  return {
    name: str(row?.name),
    model: model && model !== 'default' ? model : null,
    parentId: str(row?.parentId),
    subagentIds,
    folder: str(row?.folder),
    branch: str(row?.branch),
  }
}

/** A conversation's messages, oldest first. Never reads message text or tool output. */
function readBubbles(store: Store, id: string): Bubble[] {
  const rows = store.db
    .prepare(
      `SELECT key,
         json_extract(value, '$.type') AS type,
         json_extract(value, '$.createdAt') AS createdAt,
         json_extract(value, '$.completedAtMs') AS completedAtMs,
         json_extract(value, '$.turnDurationMs') AS turnDurationMs,
         json_extract(value, '$.modelInfo.modelName') AS model,
         substr(json_extract(value, '$.text'), 1, 12000) AS text,
         json_extract(value, '$.toolFormerData.name') AS toolName,
         json_extract(value, '$.toolFormerData.toolCallId') AS toolCallId,
         json_extract(value, '$.toolFormerData.params') AS params,
         json_extract(value, '$.toolFormerData.status') AS status,
         json_extract(value, '$.toolFormerData.error') AS error,
         CASE WHEN json_valid(json_extract(value, '$.toolFormerData.result'))
           THEN json_extract(json_extract(value, '$.toolFormerData.result'), '$.exitCode') END AS exitCode,
         CASE WHEN json_valid(json_extract(value, '$.toolFormerData.result'))
           THEN json_extract(json_extract(value, '$.toolFormerData.result'), '$.rejected') END AS rejected,
         CASE WHEN json_valid(json_extract(value, '$.toolFormerData.result'))
           THEN json_extract(json_extract(value, '$.toolFormerData.result'), '$.notInterrupted') END AS notInterrupted,
         CASE WHEN json_valid(json_extract(value, '$.toolFormerData.result'))
           THEN substr(json_extract(json_extract(value, '$.toolFormerData.result'), '$.output'), 1, 12000) END AS output,
         CASE WHEN json_valid(json_extract(value, '$.toolFormerData.result'))
           THEN json_extract(json_extract(value, '$.toolFormerData.result'), '$.isBackground') END AS background,
         json_extract(value, '$.toolFormerData.additionalData.startedAtMs') AS toolStartedAtMs,
         json_extract(value, '$.toolFormerData.additionalData.subagentComposerId') AS subagentId
       FROM cursorDiskKV
       WHERE key >= ? AND key < ? AND json_valid(value)`,
    )
    .all(`bubbleId:${id}:`, `bubbleId:${id};`) as Array<Record<string, unknown>>
  const bubbles: Bubble[] = []
  for (const r of rows) {
    const createdMs = typeof r.createdAt === 'string' ? Date.parse(r.createdAt) : Number.NaN
    if (!Number.isFinite(createdMs)) continue
    const toolName = str(r.toolName)
    bubbles.push({
      id: String(r.key).slice(`bubbleId:${id}:`.length),
      type: Number(r.type ?? 0),
      createdMs,
      completedMs: num(r.completedAtMs),
      turnDurationMs: num(r.turnDurationMs),
      model: str(r.model),
      text: typeof r.text === 'string' ? r.text : null,
      tool: toolName
        ? {
            name: toolName,
            callId: str(r.toolCallId),
            params: parseJsonObject(r.params),
            status: str(r.status),
            error: str(r.error),
            exitCode: num(r.exitCode),
            rejected: r.rejected === 1 || r.rejected === true,
            interrupted:
              str(r.status) === 'cancelled' || r.notInterrupted === 0 || r.notInterrupted === false,
            output: typeof r.output === 'string' ? r.output : null,
            startedMs: num(r.toolStartedAtMs),
            subagentId: str(r.subagentId),
            background: r.background === 1 || r.background === true,
          }
        : null,
    })
  }
  return bubbles.sort((a, b) => a.createdMs - b.createdMs || (a.id < b.id ? -1 : 1))
}

/** The workspace folders of the IDE's workspaces, by workspace id. */
function readWorkspaceFolders(workspaceStorage: string): Map<string, string> {
  const out = new Map<string, string>()
  let names: string[]
  try {
    names = readdirSync(workspaceStorage)
  } catch {
    return out
  }
  for (const name of names) {
    try {
      const raw: unknown = JSON.parse(
        readFileSync(join(workspaceStorage, name, 'workspace.json'), 'utf8'),
      )
      const folder = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).folder : null
      if (typeof folder === 'string' && folder.startsWith('file://')) {
        out.set(name, fileURLToPath(folder))
      }
    } catch {}
  }
  return out
}

/** The checkout `folder` belongs to when it's one of this repository's; null otherwise. */
function checkoutOf(ctx: ScanContext, folder: string | null): string | null {
  if (!folder) return null
  if (ctx.checkouts.includes(folder)) return folder
  const real = safeRealpath(folder)
  if (ctx.checkouts.includes(real)) return real
  if (existsSync(real)) {
    const checkout = resolveCheckout(real)
    if (checkout.repoRoot === ctx.repoRoot) return checkout.worktreeRoot
  }
  return null
}

type CursorUsage = {
  rows: Array<{
    ms: number
    model: string
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    costUsd: number | null
  }>
}

function readUsageRows(db: DatabaseSync): CursorUsage['rows'] {
  try {
    const rows = db
      .prepare(
        `SELECT ts, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd
         FROM cursor_usage_rows ORDER BY ts`,
      )
      .all() as Array<Record<string, unknown>>
    return rows.flatMap((r) => {
      const ms = Date.parse(String(r.ts))
      if (!Number.isFinite(ms)) return []
      return [
        {
          ms,
          model: String(r.model),
          input: Number(r.input_tokens ?? 0),
          output: Number(r.output_tokens ?? 0),
          cacheRead: Number(r.cache_read_tokens ?? 0),
          cacheWrite: Number(r.cache_write_tokens ?? 0),
          costUsd: num(r.cost_usd),
        },
      ]
    })
  } catch {
    return []
  }
}

/**
 * Each usage-export row's conversation: the root conversation (subagents roll up to theirs) whose
 * response started nearest the row, within {@link USAGE_MATCH_MS}. Every conversation in the
 * store is a candidate, this repository's or not, so a row is never counted twice.
 */
function attributeUsage(
  store: Store,
  rows: CursorUsage['rows'],
): Map<string, Array<CursorUsage['rows'][number]>> {
  const out = new Map<string, Array<CursorUsage['rows'][number]>>()
  if (!rows.length) return out
  const parentOf = new Map<string, string>()
  const subRows = store.db
    .prepare(
      `SELECT substr(key, 14) AS id, json_extract(value, '$.subagentInfo.parentComposerId') AS parent
       FROM cursorDiskKV
       WHERE key >= 'composerData:' AND key < 'composerData;' AND json_valid(value)
         AND json_extract(value, '$.subagentInfo.parentComposerId') IS NOT NULL`,
    )
    .all() as Array<{ id: string; parent: string }>
  for (const r of subRows) parentOf.set(r.id, r.parent)
  const rootOf = (id: string) => {
    let cur = id
    for (let i = 0; i < 16; i++) {
      const parent = parentOf.get(cur)
      if (!parent) break
      cur = parent
    }
    return cur
  }
  const starts = (
    store.db
      .prepare(
        `SELECT substr(key, 10, instr(substr(key, 10), ':') - 1) AS id,
                json_extract(value, '$.createdAt') AS createdAt
         FROM cursorDiskKV
         WHERE key >= 'bubbleId:' AND key < 'bubbleId;' AND json_valid(value)
           AND json_extract(value, '$.type') = 2`,
      )
      .all() as Array<{ id: string; createdAt: unknown }>
  )
    .flatMap((r) => {
      const ms = typeof r.createdAt === 'string' ? Date.parse(r.createdAt) : Number.NaN
      return Number.isFinite(ms) ? [{ id: r.id, ms }] : []
    })
    .sort((a, b) => a.ms - b.ms)
  if (!starts.length) return out
  let j = 0
  for (const row of rows) {
    while (j + 1 < starts.length && (starts[j + 1] as { ms: number }).ms <= row.ms) j++
    let best: { id: string; ms: number } | null = null
    for (const k of [j, j + 1]) {
      const cand = starts[k]
      if (!cand || Math.abs(cand.ms - row.ms) > USAGE_MATCH_MS) continue
      if (!best || Math.abs(cand.ms - row.ms) < Math.abs(best.ms - row.ms)) best = cand
    }
    if (!best) continue
    const root = rootOf(best.id)
    const list = out.get(root) ?? []
    list.push(row)
    out.set(root, list)
  }
  return out
}

export function scanCursor(ctx: ScanContext, paths: CursorPaths, result: ScanResult): void {
  const seen = new Set<string>()
  const store = openStore(paths.stateDb)
  if (store) {
    try {
      const folders = readWorkspaceFolders(paths.workspaceStorage)
      const rows = readUsageRows(ctx.db)
      // Every export row, so importing one rereads the conversations it may belong to.
      const usageStamp = `${rows.length}:${simpleHash(rows.map((r) => `${r.ms}:${r.input + r.output}`).join(','))}`
      // Matching rows to conversations reads every response's time, so only when one is reread.
      let usage: Map<string, CursorUsage['rows']> | null = null
      const usageOf = (id: string) => {
        usage ??= attributeUsage(store, rows)
        return usage.get(id) ?? []
      }
      for (const header of store.headers.values()) {
        if (header.isSubagent) continue
        try {
          if (
            scanComposer(ctx, store, folders, header, { stamp: usageStamp, of: usageOf }, result)
          ) {
            seen.add(header.id)
          }
        } catch {}
      }
    } finally {
      store.db.close()
    }
  }
  scanCursorTranscripts(ctx, paths.projects, store?.headers ?? new Map(), seen, result)
}

/** Reads one root conversation; true when it belongs to this repository. */
function scanComposer(
  ctx: ScanContext,
  store: Store,
  folders: ReadonlyMap<string, string>,
  header: Header,
  usage: { stamp: string; of: (id: string) => CursorUsage['rows'] },
  result: ScanResult,
): boolean {
  // Its workspace's folder, else (a window with no folder open) the one the conversation names.
  const workspaceFolder = header.workspaceId ? (folders.get(header.workspaceId) ?? null) : null
  let worktree = checkoutOf(ctx, workspaceFolder)
  if (!worktree && workspaceFolder !== null) return false
  const data = readComposerData(store, header.id)
  worktree ??= checkoutOf(ctx, data.folder)
  if (!worktree) return false

  // Its subagents, and theirs, with the subagent that spawned each.
  const family: Array<{
    header: Header
    data: ComposerData
    parent: string | null
    depth: number
  }> = []
  const queue = data.subagentIds.map((id) => ({ id, parent: null as string | null, depth: 1 }))
  const queued = new Set(queue.map((q) => q.id))
  while (queue.length) {
    const next = queue.shift() as { id: string; parent: string | null; depth: number }
    const subHeader = store.headers.get(next.id)
    if (!subHeader) continue
    const subData = readComposerData(store, next.id)
    family.push({ header: subHeader, data: subData, parent: next.parent, depth: next.depth })
    for (const child of subData.subagentIds) {
      if (queued.has(child)) continue
      queued.add(child)
      queue.push({ id: child, parent: next.id, depth: next.depth + 1 })
    }
  }

  if (
    ctx.cutoffMs !== null &&
    Math.max(header.lastUpdatedAt, ...family.map((f) => f.header.lastUpdatedAt)) < ctx.cutoffMs
  ) {
    result.expired++
    return true
  }
  const path = `cursor:${header.id}`
  const print = `${fingerprint([], ctx.evidence.mode)}|${header.lastUpdatedAt}|${family
    .map((f) => f.header.lastUpdatedAt)
    .join(',')}|${usage.stamp}`
  if (isUnchanged(ctx, path, header.id, print)) {
    result.unchanged++
    return true
  }
  const remember = () =>
    saveScanSource(ctx.db, {
      path,
      harness: 'cursor',
      sessionId: header.id,
      repoRoot: ctx.repoRoot,
      fingerprint: print,
      scannedAt: new Date().toISOString(),
    })
  const bubbles = readBubbles(store, header.id)
  if (!bubbles.some((b) => b.type === 1) || !bubbles.some((b) => b.type === 2)) {
    // A draft, or a chat nothing answered (such as an archived one whose conversation moved to
    // another workspace): not a session.
    replaceStoredSession(ctx, header.id, result)
    remember()
    return true
  }
  const subBubbles = new Map(family.map((f) => [f.header.id, readBubbles(store, f.header.id)]))
  const built = buildCursorSession(ctx, {
    id: header.id,
    worktree,
    header,
    data,
    bubbles,
    family,
    subBubbles,
    usageRows: usage.of(header.id),
  })
  const { text, errors } = cursorTurnText(bubbles)
  const { events, turns, saved } = storeEvidence(ctx, {
    sessionId: header.id,
    transcriptPath: store.path,
    endedAt: built.session.endedAt ?? built.session.startedAt,
    events: built.events,
    turns: built.turns,
    text,
    errors,
  })
  replaceStoredSession(ctx, header.id, result)
  upsertSessionWithEvents(ctx.db, built.session, events, built.agents, undefined, turns)
  if (saved) remember()
  result.read++
  return true
}

/**
 * The main conversation's turns' prompts and last replies, and its failed calls' raw errors by
 * bubble id, numbered as `readTurns` numbers turns; held in memory for evidence slices.
 */
function cursorTurnText(bubbles: readonly Bubble[]): {
  text: Map<number, TurnText>
  errors: Map<string, string>
} {
  const text = new Map<number, TurnText>()
  const errors = new Map<string, string>()
  let turn = 0
  for (const b of bubbles) {
    if (b.type === 1) {
      turn++
      text.set(turn, { prompt: b.text, entryRef: b.id, reply: null })
      continue
    }
    const current = text.get(Math.max(turn, 1))
    if (current && b.text) current.reply = b.text
    const failed =
      !!b.tool && (b.tool.status === 'error' || b.tool.rejected || (b.tool.exitCode ?? 0) !== 0)
    const raw = failed ? (b.tool?.error ?? b.tool?.output) : null
    if (raw) errors.set(b.id, raw)
  }
  return { text, errors }
}

function simpleHash(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

type Turned = {
  events: NormalizedEvent[]
  turns: SessionTurnRecord[]
  toolCalls: number
  toolErrors: number
  firstMs: number
  lastMs: number
  /** Each spawning call's turn, by the subagent it started. */
  spawnTurn: Map<string, number>
  spawns: Map<
    string,
    { callId: string | null; description: string | null; background: boolean; model: string | null }
  >
}

/**
 * A conversation's turns and tool events. A turn starts at each user message; its active time is
 * Cursor's own `turnDurationMs` when it recorded one, else the gaps between its messages, leaving
 * out a gap past {@link TURN_IDLE_GAP_MS} and the time a question waited on the user.
 */
function readTurns(
  bubbles: readonly Bubble[],
  worktree: string,
  agentId: string | null,
  turnOffset: number | null,
): Turned {
  const events: NormalizedEvent[] = []
  const turns: SessionTurnRecord[] = []
  const spawnTurn = new Map<string, number>()
  const spawns: Turned['spawns'] = new Map()
  let toolCalls = 0
  let turn = 0
  let lastMs: number | null = null
  let waiting = false
  let current: SessionTurnRecord | null = null
  const prompts = new Map<number, string>()
  const firstMs = bubbles[0]?.createdMs ?? 0
  let endMs = firstMs
  for (const b of bubbles) {
    if (b.type === 1 && agentId === null) {
      turn++
      current = {
        turn,
        startedAt: new Date(b.createdMs).toISOString(),
        activeMs: b.turnDurationMs,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        interrupted: false,
        rejectedCalls: 0,
        entryRef: b.id,
      }
      if (b.text !== null) prompts.set(turn, b.text)
      turns.push(current)
      events.push({ type: 'turn_start', ts: current.startedAt as string, turn })
      lastMs = b.createdMs
      waiting = false
      continue
    }
    const at = Math.max(b.createdMs, b.completedMs ?? b.createdMs)
    const tool = b.tool ? (CURSOR_TOOLS[b.tool.name] ?? cursorMcpName(b.tool.name)) : null
    const asksUser = tool !== null && USER_INPUT_TOOLS.has(tool)
    if (current && lastMs !== null && b.createdMs > lastMs) {
      const gap = b.createdMs - lastMs
      if (!waiting && gap <= TURN_IDLE_GAP_MS && b.turnDurationMs === null) {
        current.activeMs = (current.activeMs ?? 0) + gap
      }
    }
    // A call's own run, to its completion, is the agent's time however long it took; a question's
    // is the user's.
    const runFrom = Math.max(b.createdMs, lastMs ?? b.createdMs)
    if (current && !asksUser && b.turnDurationMs === null && at > runFrom) {
      current.activeMs = (current.activeMs ?? 0) + (at - runFrom)
    }
    if (current && b.turnDurationMs !== null) current.activeMs = b.turnDurationMs
    lastMs = Math.max(lastMs ?? at, at)
    endMs = Math.max(endMs, at)
    // A question answered at its completion stops waiting there; one with no completion waits on.
    waiting = asksUser && b.completedMs === null
    if (!b.tool || tool === null) continue
    const ts = new Date(b.createdMs).toISOString()
    const ok =
      b.tool.status === 'error' || b.tool.rejected
        ? false
        : b.tool.status === 'completed'
          ? true
          : null
    toolCalls++
    const callStart = b.tool.startedMs ?? b.createdMs
    const durationMs =
      b.completedMs !== null && b.completedMs >= callStart && !USER_INPUT_TOOLS.has(tool)
        ? b.completedMs - callStart
        : undefined
    const turnNo = turnOffset ?? Math.max(turn, 1)
    if (current && agentId === null) {
      if (b.tool.rejected) current.rejectedCalls = (current.rejectedCalls ?? 0) + 1
      if (b.tool.interrupted) current.interrupted = true
    }
    const failed = ok === false || (b.tool.exitCode !== null && b.tool.exitCode !== 0)
    const params = cursorToolInput(tool, b.tool.params)
    const normalized = normalizeToolCall({
      tool,
      input: params,
      repoRoot: worktree,
      ts,
      turn: turnNo,
      ok,
      ...(b.tool.exitCode !== null ? { exitCode: b.tool.exitCode } : {}),
      ...(ok === false && b.tool.error
        ? { errorSig: scrubErrorSignature(b.tool.error) ?? undefined }
        : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(failed
        ? {
            failureKind: classifyFailure({
              harness: 'cursor',
              text: b.tool.error,
              output: b.tool.output,
              rejected: b.tool.rejected,
              interrupted: b.tool.interrupted && !b.tool.rejected,
              ...(tool === 'Shell'
                ? {
                    program: summarizeShellProgram(sanitizeCommand(str(params.command) ?? '')),
                    shell: true,
                  }
                : {}),
            }),
          }
        : {}),
      ...(tool === 'Shell' ? { cwd: relativeCwd(worktree, str(b.tool.params.cwd)) } : {}),
      entryRef: b.id,
    })
    for (const e of normalized) events.push(agentId ? { ...e, agentId } : e)
    if (tool === 'Task' && b.tool.subagentId) {
      spawnTurn.set(b.tool.subagentId, turnNo)
      const desc = str(b.tool.params.description)
      spawns.set(b.tool.subagentId, {
        callId: b.tool.callId,
        description: desc ? sanitizeSessionTitle(desc) : null,
        background: b.tool.background,
        model: str(b.tool.params.model),
      })
    }
  }
  const toolErrors = countFailedCalls(events)
  for (const t of turns) Object.assign(t, turnSignals(prompts, t.turn))
  return { events, turns, toolCalls, toolErrors, firstMs, lastMs: endMs, spawnTurn, spawns }
}

function cursorMcpName(name: string): string {
  return name.startsWith('mcp-') ? `mcp:${name.slice(4)}` : name
}

/** The parts of a call's arguments reeval reads, under the names `normalizeToolCall` expects. */
function cursorToolInput(tool: string, params: Record<string, unknown>): Record<string, unknown> {
  switch (tool) {
    case 'Read':
      return {
        path: params.targetFile ?? params.target_file ?? params.path,
        ...(num(params.offset) !== null ? { offset: params.offset } : {}),
        ...(num(params.limit) !== null ? { limit: params.limit } : {}),
      }
    case 'Edit':
    case 'Write':
    case 'Delete':
      return { path: params.relativeWorkspacePath ?? params.targetFile ?? params.path }
    case 'Shell':
      return { command: params.command }
    case 'Task':
      return { description: params.description, subagent_type: params.subagentType }
    case 'AskQuestion':
    case 'TodoWrite':
      return {}
    default:
      return params
  }
}

function buildCursorSession(
  ctx: ScanContext,
  c: {
    id: string
    worktree: string
    header: Header
    data: ComposerData
    bubbles: Bubble[]
    family: Array<{ header: Header; data: ComposerData; parent: string | null; depth: number }>
    subBubbles: Map<string, Bubble[]>
    usageRows: CursorUsage['rows']
  },
): {
  session: SessionRecord
  events: NormalizedEvent[]
  agents: SessionAgentRecord[]
  turns: SessionTurnRecord[]
} {
  const main = readTurns(c.bubbles, c.worktree, null, null)
  const spawnTurn = new Map(main.spawnTurn)
  const spawns = new Map(main.spawns)
  const agents: SessionAgentRecord[] = []
  const subEvents: NormalizedEvent[] = []
  let lastMs = main.lastMs
  for (const f of c.family) {
    const bubbles = c.subBubbles.get(f.header.id) ?? []
    const turn = spawnTurn.get(f.header.id) ?? (f.parent ? spawnTurn.get(f.parent) : undefined) ?? 1
    const sub = readTurns(bubbles, c.worktree, f.header.id, turn)
    for (const [child, t] of sub.spawnTurn) spawnTurn.set(child, t)
    for (const [child, s] of sub.spawns) spawns.set(child, s)
    subEvents.push(...sub.events)
    const spawn = spawns.get(f.header.id)
    const startMs = bubbles[0]?.createdMs ?? f.header.createdAt
    const endMs = bubbles.length ? sub.lastMs : f.header.lastUpdatedAt
    lastMs = Math.max(lastMs, endMs)
    agents.push({
      sessionId: c.id,
      agentId: f.header.id,
      parentAgentId: f.parent,
      spawnToolUseId: spawn?.callId ?? null,
      agentType: f.header.subagentType,
      description: spawn?.description ?? (f.data.name ? sanitizeSessionTitle(f.data.name) : null),
      model: f.data.model ?? spawn?.model ?? null,
      depth: f.depth,
      background: spawn?.background ?? false,
      finished: true,
      startedAt: new Date(startMs).toISOString(),
      endedAt: new Date(endMs).toISOString(),
      durationMs: endMs >= startMs ? endMs - startMs : null,
      // Cursor keeps no subagent tokens; the usage export's rows are counted on the session.
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      toolCalls: sub.toolCalls,
      toolErrors: sub.toolErrors,
      lazyTokensRead: 0,
    })
  }

  const startedAt = new Date(c.header.createdAt).toISOString()
  const endedAt = new Date(Math.max(lastMs, c.header.createdAt)).toISOString()
  const where = { worktree: c.worktree, branch: c.data.branch }
  const startSnap = snapshotAt(ctx, commitAt(ctx, where, startedAt), c.data.branch, startedAt)
  const endSnap = snapshotAt(ctx, commitAt(ctx, where, endedAt), c.data.branch, endedAt)
  const snapshotFiles = startSnap ? readSnapshotFiles(ctx.db, ctx.repoRoot, startSnap.hash) : []

  const body = rebaseNestedCheckoutPaths(ctx, c.worktree, [...main.events, ...subEvents])
    .map((ev, idx) => ({ ev, idx, ms: Date.parse(ev.ts) }))
    .sort((a, b) => a.ms - b.ms || a.idx - b.idx)
    .map((x) => x.ev)
  const touched = body.flatMap((e) =>
    (e.type === 'file_read' || e.type === 'file_edit') && e.path ? [e.path] : [],
  )
  const combined: NormalizedEvent[] = [
    { type: 'session_start', ts: startedAt },
    ...simulateCursorRuleLoads(snapshotFiles, touched, startedAt),
    ...body,
  ]
  const { events, lazyTokensRead, lazyTokensReadByAgent } = attributeReadTokens(
    combined,
    snapshotFiles,
    'cursor',
  )
  for (const a of agents) a.lazyTokensRead = lazyTokensReadByAgent.get(a.agentId) ?? 0

  // Tokens and cost from the usage export, split by turn the way the rows fall.
  const usage: ModelUsage[] = []
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let cost = 0
  let hasCost = false
  const turnStartsMs = main.turns.map((t) => Date.parse(t.startedAt ?? ''))
  for (const row of c.usageRows) {
    input += row.input
    output += row.output
    cacheRead += row.cacheRead
    cacheWrite += row.cacheWrite
    if (row.costUsd !== null) {
      cost += row.costUsd
      hasCost = true
    }
    addModelUsage(usage, {
      model: row.model,
      fast: false,
      input: row.input,
      output: row.output,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      cacheWrite1h: 0,
    })
    let idx = 0
    for (let i = 0; i < turnStartsMs.length; i++) {
      if ((turnStartsMs[i] ?? Number.POSITIVE_INFINITY) <= row.ms + USAGE_MATCH_MS) idx = i
    }
    const t = main.turns[idx]
    if (t) {
      t.inputTokens += row.input
      t.outputTokens += row.output
      t.cacheReadTokens += row.cacheRead
      t.cacheWriteTokens += row.cacheWrite
    }
  }
  const hasUsage = c.usageRows.length > 0
  const firstRow = c.usageRows[0]
  const costUsd = hasCost ? Math.round(cost * 1e6) / 1e6 : null
  const activeMs = main.turns.reduce<number | null>(
    (acc, t) => (t.activeMs === null ? acc : (acc ?? 0) + t.activeMs),
    null,
  )

  const session: SessionRecord = {
    sessionId: c.id,
    repoRoot: ctx.repoRoot,
    worktreePath: c.worktree,
    harness: 'cursor',
    model: c.data.model ?? c.bubbles.find((b) => b.model && b.model !== 'default')?.model ?? null,
    title: c.data.name ? sanitizeSessionTitle(c.data.name) : null,
    startedAt,
    endedAt,
    durationMs: activeMs,
    gitSha: startSnap?.gitSha ?? null,
    gitBranch: c.data.branch,
    turns: main.turns.length,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    turn1InputTokens: firstRow ? firstRow.input + firstRow.cacheRead + firstRow.cacheWrite : null,
    costUsd,
    costSource: costUsd === null ? null : 'recorded',
    modelUsage: usage,
    bundleHashStart: startSnap?.hash ?? null,
    bundleHashEnd: endSnap?.hash ?? null,
    bundleModified: !!startSnap && !!endSnap && startSnap.hash !== endSnap.hash,
    eagerTokens: startSnap?.eagerTokensCursor ?? 0,
    lazyTokensAvailable: startSnap ? snapshotLazyTokensForHarness(startSnap.files, 'cursor') : 0,
    lazyTokensRead,
    toolCalls: main.toolCalls + agents.reduce((acc, a) => acc + a.toolCalls, 0),
    toolErrors: main.toolErrors + agents.reduce((acc, a) => acc + a.toolErrors, 0),
    preCompacts: 0,
    subagentCount: agents.length,
    // The usage export's rows already count the subagents' requests; without them, the session's
    // own usage is unknown too.
    subagentUsage: agents.length ? (hasUsage ? 'counted' : 'unknown') : null,
    source: 'transcript',
    usageSource: hasUsage ? 'usage_export' : 'none',
    updatedAt: endedAt,
  }
  return { session, events, agents, turns: main.turns }
}

/**
 * Agent transcripts whose conversation isn't in the IDE's store (Cursor's CLI agent): their
 * calls' paths and commands, with no times, results or tokens. The file's own times stand in for
 * the session's.
 */
function scanCursorTranscripts(
  ctx: ScanContext,
  projectsDir: string,
  headers: ReadonlyMap<string, Header>,
  seen: ReadonlySet<string>,
  result: ScanResult,
): void {
  const bySlug = new Map<string, string>()
  for (const path of ctx.checkouts) {
    bySlug.set(cursorProjectSlug(path), path)
    bySlug.set(cursorProjectSlug(safeRealpath(path)), path)
  }
  for (const [slug, worktree] of bySlug) {
    const dir = join(projectsDir, slug, 'agent-transcripts')
    let ids: string[]
    try {
      ids = readdirSync(dir)
    } catch {
      continue
    }
    for (const id of ids) {
      if (seen.has(id) || headers.has(id)) continue
      const file = join(dir, id, `${id}.jsonl`)
      if (!existsSync(file)) continue
      try {
        scanCursorTranscript(ctx, id, file, worktree, result)
      } catch {}
    }
  }
}

function scanCursorTranscript(
  ctx: ScanContext,
  id: string,
  file: string,
  worktree: string,
  result: ScanResult,
): void {
  if (expiredFiles(ctx, [file])) {
    result.expired++
    return
  }
  const print = fingerprint([file], ctx.evidence.mode)
  if (isUnchanged(ctx, file, id, print)) {
    result.unchanged++
    return
  }
  const remember = () =>
    saveScanSource(ctx.db, {
      path: file,
      harness: 'cursor',
      sessionId: id,
      repoRoot: ctx.repoRoot,
      fingerprint: print,
      scannedAt: new Date().toISOString(),
    })
  const st = statSync(file)
  const startedAt = new Date(st.birthtimeMs || st.mtimeMs).toISOString()
  const endedAt = new Date(st.mtimeMs).toISOString()
  const parsed = parseTranscriptJsonl(file, worktree)
  if (!parsed.turns && !parsed.toolCalls) {
    remember()
    return
  }
  // The transcript's rows carry no times or branch, so every event takes the session's start and
  // there's no commit to snapshot the context at.
  const events: NormalizedEvent[] = [
    { type: 'session_start', ts: startedAt },
    ...rebaseNestedCheckoutPaths(ctx, worktree, parsed.events).map((e) => ({
      ...e,
      ts: startedAt,
    })),
  ]
  const session: SessionRecord = {
    sessionId: id,
    repoRoot: ctx.repoRoot,
    worktreePath: worktree,
    harness: 'cursor',
    model: parsed.model,
    title: parsed.title,
    startedAt,
    endedAt,
    durationMs: null,
    gitSha: null,
    gitBranch: null,
    turns: parsed.turns,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: null,
    costSource: null,
    modelUsage: [],
    bundleHashStart: null,
    bundleHashEnd: null,
    bundleModified: false,
    eagerTokens: 0,
    lazyTokensAvailable: 0,
    lazyTokensRead: 0,
    toolCalls: parsed.toolCalls,
    toolErrors: parsed.toolErrors,
    preCompacts: 0,
    subagentCount: 0,
    subagentUsage: null,
    source: 'transcript',
    usageSource: 'none',
    updatedAt: endedAt,
  }
  const kept = storeEvidence(ctx, {
    sessionId: id,
    transcriptPath: file,
    endedAt,
    events,
    turns: parsed.turnStats,
    text: parsed.turnText,
    errors: parsed.rawErrors,
  })
  replaceStoredSession(ctx, id, result)
  upsertSessionWithEvents(ctx.db, session, kept.events, [], undefined, [])
  if (kept.saved) remember()
  result.read++
}
