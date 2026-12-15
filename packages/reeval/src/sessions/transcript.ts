// Stateless, idempotent JSONL transcript parser for Claude Code (and Cursor when available).
// Resilient to unknown/drift row types and duplicate streamed `requestId` chunks.
// Strictly metadata-only: never extracts or returns prompt text, assistant prose, or file contents.
import { existsSync, readFileSync } from 'node:fs'
import {
  classifyFailure,
  correctionRule,
  countFailedCalls,
  promptShape,
  relativeCwd,
} from './calls.ts'
import type { TurnText } from './evidence.ts'
import {
  normalizeSessionPath,
  sanitizeCommand,
  sanitizeSessionTitle,
  scrubErrorSignature,
  skillNameFromPath,
  summarizeShellProgram,
  summarizeToolDetail,
} from './paths.ts'
import { addModelUsage } from './pricing.ts'
import type { FailureKind, ModelUsage, NormalizedEvent, SessionTurnRecord } from './types.ts'

export type ParsedTranscript = {
  model: string | null
  /** Short single-line, secret-scrubbed title derived from the first user prompt. */
  title: string | null
  turns: number
  /**
   * Sum of per-turn active durations: the gaps between a turn's rows. It leaves out the gaps
   * between turns and the gaps the agent spent waiting: while `AskUserQuestion` or `ExitPlanMode`
   * waited for an answer, while a call the user rejected sat on its permission prompt, a Bash
   * call's gap past its stated run time (when it timed out or moved to the background) or else
   * past its timeout, an Agent/Task call's gap past its subagent's own active time, and any other
   * gap over 10 minutes. Each tool call's `durationMs` is measured the same way.
   */
  activeDurationMs: number | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turn1InputTokens: number | null
  /** The cost the transcript recorded; null when it recorded none. */
  costUsd: number | null
  /** The tokens by model and speed, to price the session when it recorded no cost. */
  usage: ModelUsage[]
  toolCalls: number
  toolErrors: number
  events: NormalizedEvent[]
  /** The first `cwd` a row recorded (Claude Code writes one on every message row). */
  cwd: string | null
  /** Timestamps of the first and last user or assistant rows. */
  firstTs: string | null
  lastTs: string | null
  /** Agent/Task tool calls in this transcript, each with the turn it ran in. */
  spawns: Array<{ toolUseId: string; turn: number }>
  /** Per-turn start, active time and tokens, in turn order. */
  turnStats: SessionTurnRecord[]
  /** Instruction files Claude Code loaded (its `instructions` attachment rows), in load order. */
  instructions: Array<{ path: string; type: string | null; ts: string }>
  /** Times the conversation was compacted (`compact_boundary` rows). */
  compactions: number
  /** The latest title the user gave the session (`custom-title` rows). */
  customTitle: string | null
  /** The first and last `gitBranch` a row recorded. */
  firstGitBranch: string | null
  lastGitBranch: string | null
  /** Each turn's raw prompt and last reply, for evidence slices; never stored as is. */
  turnText: Map<number, TurnText>
  /** Each failed call's raw error by its `tool_use` id, for evidence slices; never stored as is. */
  rawErrors: Map<string, string>
}

export type ParseTranscriptOptions = {
  /**
   * The root to normalize paths against for a transcript whose rows ran in `cwd`, when that can
   * differ from the caller's root (a subagent working in another worktree).
   */
  rootForCwd?: (cwd: string) => string
  /**
   * Each subagent's own active time, by the tool_use id of the Agent/Task call that spawned it.
   * The spawning call counts up to it, so a subagent waiting on the user isn't the parent's work.
   */
  subagentActiveMs?: ReadonlyMap<string, number>
  /**
   * Skips rows whose `sessionId` this returns true for. A session forked or resumed into a new
   * transcript copies the earlier session's rows under that session's id, so they're counted there.
   */
  skipRowsOf?: (sessionId: string) => boolean
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const asString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v : undefined

const asNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

type UsageBucket = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
  model: string | null
  fast: boolean
}

const parseBlockInput = (raw: unknown): Record<string, unknown> => {
  if (isObj(raw)) return raw
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isObj(parsed)) return parsed
    } catch {}
  }
  return {}
}

const READ_TOOLS = new Set(['read', 'read_file', 'readfile', 'notebookread', 'view_file'])
const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'edit_file',
  'write_file',
  'strreplace',
  'search_replace',
  'apply_patch',
])
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_terminal_cmd', 'terminal', 'exec'])
const SKILL_TOOLS = new Set(['skill', 'load_skill'])
const SPAWN_TOOLS = new Set(['agent', 'task'])
/** Tools whose call lasts until the user answers, so their time is the user's, not the agent's. */
const USER_INPUT_TOOLS = new Set(['askuserquestion', 'exitplanmode'])

/**
 * A gap this long between two rows of one turn is a wait on the user (a permission prompt, a
 * machine asleep) rather than work: a model call ends well inside it. A Bash call or a subagent
 * that shows it ran longer still counts (see `callGapActiveMs`).
 */
export const TURN_IDLE_GAP_MS = 10 * 60_000

/** Claude Code's Bash timeout when the call names none, and the most a call can ask for. */
const BASH_DEFAULT_TIMEOUT_MS = 120_000
const BASH_MAX_TIMEOUT_MS = 600_000

/** Hooks and process start-up between a call's row and its command starting. */
const CALL_START_SLACK_MS = 10_000

/** The result Claude Code writes for a call the user rejected at its permission prompt. */
const REJECTED_RESULT = /^The user doesn['’]t want to proceed with this tool use/

/**
 * The lines Claude Code adds to a Bash result when the command ran into its timeout: killed, or
 * moved to the background. Each states how long the command ran.
 */
const BASH_RAN_FOR = [
  /^Command timed out after (?:(\d+)m )?(\d+(?:\.\d+)?)s\b/gm,
  /^Command did not complete within its ()(\d+)s timeout and was moved to the background/gm,
  /^Command was moved to the background \(ID: [^)]*\) after running for ()(\d+)s\b/gm,
]

/** How long a Bash command ran when its result says, from the last such line. */
function bashRanForMs(text: string): number | null {
  let last: { index: number; ms: number } | null = null
  for (const pattern of BASH_RAN_FOR) {
    for (const match of text.matchAll(pattern)) {
      const ms = (Number(match[1] || 0) * 60 + Number(match[2])) * 1000
      if (Number.isFinite(ms) && (!last || match.index > last.index))
        last = { index: match.index, ms }
    }
  }
  return last?.ms ?? null
}

/** A tool call still waiting on its result. */
type OpenCall = {
  kind: 'user' | 'spawn' | 'other'
  /** `activeClockMs` when the call was made. */
  startActiveMs: number
  /** How long it ran, when known before its result: a subagent's own active time. */
  ranMs: number | null
  /** The longest it could run, when bounded: a Bash call's timeout. */
  timeoutMs: number | null
}

/** What a call's result says about the time before it. */
type CallOutcome = { rejected: boolean; ranMs: number | null }

function bashTimeoutMs(input: Record<string, unknown>): number {
  if (input.run_in_background === true) return 0
  const asked = asNumber(input.timeout)
  return Math.min(
    asked !== undefined && asked > 0 ? asked : BASH_DEFAULT_TIMEOUT_MS,
    BASH_MAX_TIMEOUT_MS,
  )
}

/** The marker row Claude Code writes when the user stops a turn; it ends that turn, not starts one. */
const INTERRUPT_MARKER = '[Request interrupted by user'

function extractPathFromInput(input: Record<string, unknown>): string | undefined {
  return (
    asString(input.file_path) ??
    asString(input.filePath) ??
    asString(input.path) ??
    asString(input.target_file) ??
    asString(input.notebook_path)
  )
}

function extractCommandFromInput(input: Record<string, unknown>): string | undefined {
  return asString(input.command) ?? asString(input.cmd)
}

function resultText(result: Record<string, unknown>): string {
  const content = result.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (isObj(part) && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * A result's exit code: from its structured field, else a leading `Exit code N` (as Claude Code
 * starts a failed command's output). An exit code the command's own output mentions is not one.
 */
function extractExitCodeFromResult(result: Record<string, unknown>): number | null {
  const direct = asNumber(result.exit_code) ?? asNumber(result.exitCode)
  if (direct !== undefined) return direct
  const match = /^exit code (\d+)\b/i.exec(resultText(result).trimStart())
  return match?.[1] ? Number(match[1]) : null
}

/**
 * Parses a Claude Code or Cursor JSONL transcript from byte 0 into strictly metadata-only totals
 * and normalized events. Safe to call repeatedly on `Stop` and `SessionEnd` with identical output.
 */
export function parseTranscriptJsonl(
  transcriptPath: string,
  repoRoot: string,
  options: ParseTranscriptOptions = {},
): ParsedTranscript {
  const empty: ParsedTranscript = {
    model: null,
    title: null,
    turns: 0,
    activeDurationMs: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: null,
    usage: [],
    toolCalls: 0,
    toolErrors: 0,
    events: [],
    cwd: null,
    firstTs: null,
    lastTs: null,
    spawns: [],
    turnStats: [],
    instructions: [],
    compactions: 0,
    customTitle: null,
    firstGitBranch: null,
    lastGitBranch: null,
    turnText: new Map(),
    rawErrors: new Map(),
  }
  if (!transcriptPath || !existsSync(transcriptPath)) return empty

  let raw: string
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return empty
  }

  const usageByRequest = new Map<string, UsageBucket>()
  const turnByRequest = new Map<string, number>()
  const turnStarts = new Map<number, string>()
  const turnActiveMs = new Map<number, number>()
  let anonymousSeq = 0
  let firstCallTotalInput: number | null = null
  let model: string | null = null
  let title: string | null = null
  let turns = 0
  let costSum = 0
  let hasCost = false
  let costStateUsd: number | null = null
  let toolCalls = 0
  let activeDurationTotal = 0
  let hasActiveDuration = false
  // The current turn's latest row time and the active time summed so far.
  let currentTurnLastMs: number | null = null
  let currentTurnActiveMs = 0
  // Active time summed over the whole transcript; a tool call's duration is how far it moved.
  let activeClockMs = 0
  // The current turn's tool calls still waiting on a result, by tool_use id.
  const openTools = new Map<string, OpenCall>()
  let cwd: string | null = null
  let firstTs: string | null = null
  let lastTs: string | null = null
  const spawns: Array<{ toolUseId: string; turn: number }> = []
  const instructions: ParsedTranscript['instructions'] = []
  let compactions = 0
  let customTitle: string | null = null
  let firstGitBranch: string | null = null
  let lastGitBranch: string | null = null

  const flushTurnDuration = () => {
    if (currentTurnLastMs !== null) {
      activeDurationTotal += currentTurnActiveMs
      hasActiveDuration = true
      const turn = Math.max(turns, 1)
      turnActiveMs.set(turn, (turnActiveMs.get(turn) ?? 0) + currentTurnActiveMs)
    }
    currentTurnLastMs = null
    currentTurnActiveMs = 0
    openTools.clear()
  }

  // The part of a gap one open call accounts for. The transcript has no row for a permission
  // prompt being answered, so a gap a call could have run through counts whole, even when part of
  // it was a short prompt. A gap a Bash call couldn't have run through (past its timeout) shows it
  // waited, but not for how long, so none of it counts: that understates the run, never the wait.
  const callGapActiveMs = (call: OpenCall, gap: number, outcome: CallOutcome | undefined) => {
    if (outcome?.rejected) return 0
    const counted = activeClockMs - call.startActiveMs
    const ran = outcome?.ranMs ?? call.ranMs
    if (ran !== null) return Math.min(gap, Math.max(0, ran - counted))
    if (call.timeoutMs !== null) {
      return counted + gap <= call.timeoutMs + CALL_START_SLACK_MS ? gap : 0
    }
    if (call.kind === 'spawn') return gap
    return gap <= TURN_IDLE_GAP_MS ? gap : 0
  }

  // Adds the active part of the gap since the turn's previous row: none while a question waits on
  // the user, the most any open call accounts for, or the whole gap up to 10 minutes when no call
  // is open. `closing` is what the results on this row say about their calls.
  const noteTurnActivity = (ms: number, closing?: ReadonlyMap<string, CallOutcome>) => {
    if (!Number.isFinite(ms)) return
    if (currentTurnLastMs === null) {
      currentTurnLastMs = ms
      return
    }
    const gap = ms - currentTurnLastMs
    if (gap > 0) {
      const calls = [...openTools]
      let active = 0
      if (!calls.length) active = gap <= TURN_IDLE_GAP_MS ? gap : 0
      else if (!calls.some(([, call]) => call.kind === 'user')) {
        for (const [id, call] of calls) {
          active = Math.max(active, callGapActiveMs(call, gap, closing?.get(id)))
        }
      }
      currentTurnActiveMs += active
      activeClockMs += active
      currentTurnLastMs = ms
    }
  }

  type PendingTool = {
    id: string
    tool: string
    ts: string
    /** `activeClockMs` when the call was made, or null when its row had no timestamp. */
    startActiveMs: number | null
    durationMs: number | null
    turn: number
    input: Record<string, unknown>
    ok: boolean | null
    exitCode: number | null
    errorSig: string | null
    /** The raw result text of a failed call, read for its failure kind and then dropped. */
    errorText: string | null
    rejected: boolean
    /** The user stopped the call (Esc), which isn't a rejection. */
    interrupted: boolean
    /** The `cwd` of the row that made the call. */
    cwd: string | null
  }
  type TimelineItem =
    | { kind: 'turn_start'; ts: string; turn: number }
    | { kind: 'tool'; tool: PendingTool }
  const timelineItems: TimelineItem[] = []
  // Per turn: whether the user interrupted it, the calls they rejected, and its prompt (read for
  // its shape and whether the next one corrects it, never stored).
  const turnInterrupted = new Set<number>()
  const turnRejected = new Map<number, number>()
  const turnPrompts = new Map<number, string>()
  // Each turn's prompt, its pointer and the agent's last reply, and each failed call's raw error,
  // held in memory for evidence slices; never stored here.
  const turnText = new Map<number, TurnText>()
  const rawErrors = new Map<string, string>()
  const toolById = new Map<string, PendingTool>()

  let lineNo = 0
  for (const line of raw.split('\n')) {
    lineNo++
    const trimmed = line.trim()
    if (!trimmed) continue
    let row: unknown
    try {
      row = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isObj(row)) continue
    const rowSession = asString(row.sessionId)
    if (rowSession && options.skipRowsOf?.(rowSession)) continue

    const rowType = asString(row.type)
    const rawTs = asString(row.timestamp) ?? asString(row.ts)
    const ts = rawTs ?? new Date().toISOString()
    const rowMs = rawTs ? Date.parse(rawTs) : Number.NaN
    const rowCwd = asString(row.cwd) ?? null
    if (cwd === null) cwd = rowCwd
    const branch = asString(row.gitBranch)
    if (branch) {
      firstGitBranch ??= branch
      lastGitBranch = branch
    }

    if (rowType === 'custom-title') {
      const custom = asString(row.customTitle)
      if (custom) customTitle = sanitizeSessionTitle(custom)
      continue
    }
    if (rowType === 'system' && row.subtype === 'compact_boundary') {
      compactions++
      continue
    }
    if (rowType === 'attachment') {
      const attachment = isObj(row.attachment) ? row.attachment : undefined
      if (attachment?.type === 'instructions' && Array.isArray(attachment.files)) {
        for (const file of attachment.files) {
          const path = isObj(file) ? asString(file.path) : undefined
          if (path) instructions.push({ path, type: asString(file.type) ?? null, ts })
        }
      }
      continue
    }

    // Claude Code 2.1+ writes cumulative `cost-state` records with `totalCostUSD`.
    if (rowType === 'cost-state') {
      const totalCost = asNumber(row.totalCostUSD) ?? asNumber(row.total_cost_usd)
      if (totalCost !== undefined && totalCost >= 0 && row.hasUnknownModelCost !== true) {
        costStateUsd = totalCost
      }
      continue
    }

    // Track per-row cost if reported directly on a message row.
    const rowCost = asNumber(row.costUSD) ?? asNumber(row.total_cost_usd) ?? asNumber(row.cost_usd)
    if (rowCost !== undefined && rowCost > 0) {
      costSum += rowCost
      hasCost = true
    }

    // Ignore non-message drift / internal rows even when they carry a nested `message` object
    // (e.g. Claude Code's `api-request-blob`, which replays the full prompt with `message.role === 'user'`
    // and no timestamp). Cursor transcripts omit `type` and use top-level `role`.
    if (rowType && rowType !== 'user' && rowType !== 'assistant') {
      continue
    }

    if (rawTs && (rowType === 'user' || rowType === 'assistant')) {
      firstTs ??= rawTs
      lastTs = rawTs
    }

    const message = isObj(row.message) ? row.message : undefined
    const role =
      rowType === 'user' || rowType === 'assistant'
        ? rowType
        : (asString(row.role) ?? asString(message?.role))

    // Count real user turns (exclude tool_result-only user messages and synthetic meta rows).
    if (role === 'user') {
      // A compaction summary replays the conversation so far under an earlier row's timestamp;
      // it is neither a prompt nor activity.
      if (row.isMeta === true || row.isCompactSummary === true) continue
      const content = message?.content ?? row.content
      let hasToolResult = false
      let hasNonToolContent = false
      let firstPromptText: string | null = null
      // Every text block, for the prompt's signals: the first can be a block the harness injected.
      const promptTexts: string[] = []
      const closing = new Map<string, CallOutcome>()
      const finished: PendingTool[] = []
      // A call the user stopped gets the same "doesn't want to proceed" result as one they
      // rejected; the interrupt marker in the same row tells them apart.
      const rowInterrupted =
        Array.isArray(content) &&
        content.some(
          (b) =>
            isObj(b) &&
            b.type === 'text' &&
            typeof b.text === 'string' &&
            b.text.trimStart().startsWith(INTERRUPT_MARKER),
        )
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObj(block)) continue
          if (block.type === 'tool_result') {
            hasToolResult = true
            const useId = asString(block.tool_use_id)
            const target = useId ? toolById.get(useId) : undefined
            const isError = block.is_error === true
            const text = resultText(block)
            if (useId) {
              closing.set(useId, {
                rejected: isError && REJECTED_RESULT.test(text.trimStart()),
                ranMs: target?.tool.toLowerCase() === 'bash' ? bashRanForMs(text) : null,
              })
            }
            if (target) {
              target.ok = !isError
              const code = extractExitCodeFromResult(block)
              if (code !== null) target.exitCode = code
              if (isError || (code !== null && code !== 0)) {
                target.errorSig = scrubErrorSignature(text)
                target.errorText = text.slice(0, 4_000)
                // Kept past the slice's clip, so a token at the edge is whole when it is masked.
                rawErrors.set(target.id, text.slice(0, 12_000))
                const refused = isError && REJECTED_RESULT.test(text.trimStart())
                target.interrupted = refused && rowInterrupted
                target.rejected = refused && !rowInterrupted
                if (target.rejected) {
                  turnRejected.set(target.turn, (turnRejected.get(target.turn) ?? 0) + 1)
                }
              }
              if (
                target.durationMs === null &&
                target.startActiveMs !== null &&
                !USER_INPUT_TOOLS.has(target.tool.toLowerCase()) &&
                Number.isFinite(rowMs)
              ) {
                finished.push(target)
              }
            }
          } else {
            hasNonToolContent = true
            if (block.type === 'text' && typeof block.text === 'string')
              promptTexts.push(block.text)
            if (
              firstPromptText === null &&
              block.type === 'text' &&
              typeof block.text === 'string'
            ) {
              firstPromptText = block.text
            }
          }
        }
      } else if (typeof content === 'string' && content.trim().length > 0) {
        hasNonToolContent = true
        firstPromptText = content
        promptTexts.push(content)
      }
      const interrupted = firstPromptText?.trimStart().startsWith(INTERRUPT_MARKER) === true
      if (interrupted && turns > 0) turnInterrupted.add(turns)
      if (hasNonToolContent && !hasToolResult && !interrupted) {
        flushTurnDuration()
        turns++
        if (promptTexts.length) turnPrompts.set(turns, promptTexts.join('\n'))
        turnText.set(turns, {
          prompt: promptTexts.length ? promptTexts.join('\n') : null,
          entryRef: asString(row.uuid) ?? `line:${lineNo}`,
          reply: null,
        })
        timelineItems.push({ kind: 'turn_start', ts, turn: turns })
        if (rawTs) turnStarts.set(turns, rawTs)
        if (title === null && firstPromptText !== null) {
          title = sanitizeSessionTitle(firstPromptText)
        }
        noteTurnActivity(rowMs)
      } else if (hasToolResult || interrupted) {
        // Counted while the calls are still open, so the gap is measured against what they ran.
        noteTurnActivity(rowMs, closing)
        for (const id of closing.keys()) openTools.delete(id)
      }
      // A call's duration is the active time between its call and its result, so an idle gap
      // the turn leaves out (a permission prompt nobody answered) isn't tool time either.
      for (const target of finished) {
        target.durationMs = activeClockMs - (target.startActiveMs ?? activeClockMs)
      }
      continue
    }

    if (role === 'assistant') {
      noteTurnActivity(rowMs)
      const rowModel = asString(message?.model) ?? asString(row.model)
      const realModel = rowModel && !rowModel.startsWith('<synthetic') ? rowModel : undefined
      if (realModel) model = realModel

      const usage = isObj(message?.usage) ? message.usage : isObj(row.usage) ? row.usage : undefined
      if (usage) {
        const key =
          asString(row.requestId) ??
          asString(message?.id) ??
          asString(row.uuid) ??
          `anon_${anonymousSeq++}`
        const input = asNumber(usage.input_tokens) ?? asNumber(usage.inputTokens) ?? 0
        const output = asNumber(usage.output_tokens) ?? asNumber(usage.outputTokens) ?? 0
        const cacheRead =
          asNumber(usage.cache_read_input_tokens) ?? asNumber(usage.cache_read_tokens) ?? 0
        const cacheWrite =
          asNumber(usage.cache_creation_input_tokens) ?? asNumber(usage.cache_write_tokens) ?? 0
        const cacheCreation = isObj(usage.cache_creation) ? usage.cache_creation : undefined
        const cacheWrite1h = asNumber(cacheCreation?.ephemeral_1h_input_tokens) ?? 0
        const fast = usage.speed === 'fast'
        const prev = usageByRequest.get(key)
        const next: UsageBucket = prev
          ? {
              input: Math.max(prev.input, input),
              output: Math.max(prev.output, output),
              cacheRead: Math.max(prev.cacheRead, cacheRead),
              cacheWrite: Math.max(prev.cacheWrite, cacheWrite),
              cacheWrite1h: Math.max(prev.cacheWrite1h, cacheWrite1h),
              model: prev.model ?? realModel ?? null,
              fast: prev.fast || fast,
            }
          : { input, output, cacheRead, cacheWrite, cacheWrite1h, model: realModel ?? null, fast }
        usageByRequest.set(key, next)
        if (!turnByRequest.has(key)) turnByRequest.set(key, Math.max(turns, 1))
        if (firstCallTotalInput === null && input + cacheRead + cacheWrite > 0) {
          firstCallTotalInput = input + cacheRead + cacheWrite
        }
      }

      const content = message?.content ?? row.content
      if (Array.isArray(content)) {
        // The turn's latest reply text, kept in memory for its evidence slice.
        const current = turnText.get(turns)
        for (const block of content) {
          if (current && isObj(block) && block.type === 'text' && typeof block.text === 'string') {
            current.reply = block.text
          }
        }
        for (const block of content) {
          if (!isObj(block) || block.type !== 'tool_use') continue
          const name = asString(block.name)
          if (!name) continue
          const id = asString(block.id) ?? `tool_${timelineItems.length}`
          // Deduplicate tool_use blocks emitted across streamed assistant chunks for the same id.
          if (toolById.has(id)) continue
          const lowerName = name.toLowerCase()
          const input = parseBlockInput(block.input)
          const kind = USER_INPUT_TOOLS.has(lowerName)
            ? 'user'
            : SPAWN_TOOLS.has(lowerName)
              ? 'spawn'
              : 'other'
          openTools.set(id, {
            kind,
            startActiveMs: activeClockMs,
            ranMs: kind === 'spawn' ? (options.subagentActiveMs?.get(id) ?? null) : null,
            timeoutMs: lowerName === 'bash' ? bashTimeoutMs(input) : null,
          })
          toolCalls++
          const entry: PendingTool = {
            id,
            tool: name,
            ts,
            startActiveMs: Number.isFinite(rowMs) ? activeClockMs : null,
            durationMs: null,
            turn: Math.max(turns, 1),
            input,
            ok: true,
            exitCode: null,
            errorSig: null,
            errorText: null,
            rejected: false,
            interrupted: false,
            cwd: rowCwd,
          }
          timelineItems.push({ kind: 'tool', tool: entry })
          toolById.set(id, entry)
          if (SPAWN_TOOLS.has(lowerName)) spawns.push({ toolUseId: id, turn: entry.turn })
        }
      }
    }
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  const usage: ModelUsage[] = []
  for (const u of usageByRequest.values()) {
    inputTokens += u.input
    outputTokens += u.output
    cacheReadTokens += u.cacheRead
    cacheWriteTokens += u.cacheWrite
    // A call that named no model ran on the session's.
    addModelUsage(usage, {
      model: u.model ?? model,
      fast: u.fast,
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      cacheWrite1h: u.cacheWrite1h,
    })
  }

  const root = cwd !== null && options.rootForCwd ? options.rootForCwd(cwd) : repoRoot
  const events: NormalizedEvent[] = []
  for (const item of timelineItems) {
    if (item.kind === 'turn_start') {
      events.push({ type: 'turn_start', ts: item.ts, turn: item.turn })
      continue
    }
    const t = item.tool
    const failed = t.ok === false || (t.exitCode !== null && t.exitCode !== 0)
    const program = SHELL_TOOLS.has(t.tool.toLowerCase())
      ? summarizeShellProgram(sanitizeCommand(extractCommandFromInput(t.input) ?? ''))
      : undefined
    const normalized = normalizeToolCall({
      tool: t.tool,
      input: t.input,
      repoRoot: root,
      ts: t.ts,
      turn: t.turn,
      ok: t.ok,
      exitCode: t.exitCode,
      ...(t.errorSig ? { errorSig: t.errorSig } : {}),
      ...(t.durationMs !== null ? { durationMs: t.durationMs } : {}),
      ...(failed
        ? {
            failureKind: classifyFailure({
              harness: 'claude-code',
              text: t.errorText,
              rejected: t.rejected,
              interrupted: t.interrupted,
              ...(program !== undefined ? { program, shell: true } : {}),
            }),
          }
        : {}),
      ...(t.cwd !== null ? { cwd: relativeCwd(root, t.cwd) } : {}),
      entryRef: t.id,
    })
    events.push(...normalized)
  }

  flushTurnDuration()

  const turnStats: SessionTurnRecord[] = []
  for (let turn = 1; turn <= Math.max(turns, turnByRequest.size > 0 ? 1 : 0); turn++) {
    turnStats.push({
      turn,
      startedAt: turnStarts.get(turn) ?? null,
      activeMs: turnActiveMs.get(turn) ?? null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      interrupted: turnInterrupted.has(turn),
      rejectedCalls: turnRejected.get(turn) ?? 0,
      ...turnSignals(turnPrompts, turn),
      ...(turnText.get(turn)?.entryRef ? { entryRef: turnText.get(turn)?.entryRef as string } : {}),
    })
  }
  for (const [key, u] of usageByRequest) {
    const stat = turnStats[(turnByRequest.get(key) ?? 1) - 1]
    if (!stat) continue
    stat.inputTokens += u.input
    stat.outputTokens += u.output
    stat.cacheReadTokens += u.cacheRead
    stat.cacheWriteTokens += u.cacheWrite
  }

  const finalCost =
    costStateUsd !== null
      ? Math.round(costStateUsd * 1e6) / 1e6
      : hasCost
        ? Math.round(costSum * 1e6) / 1e6
        : null

  return {
    model,
    title,
    turns,
    activeDurationMs: hasActiveDuration ? activeDurationTotal : null,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    turn1InputTokens: firstCallTotalInput,
    costUsd: finalCost,
    usage,
    toolCalls,
    toolErrors: countFailedCalls(events),
    events,
    cwd,
    firstTs,
    lastTs,
    spawns,
    turnStats,
    instructions,
    compactions,
    customTitle,
    firstGitBranch,
    lastGitBranch,
    turnText,
    rawErrors,
  }
}

/** Converts one tool invocation into metadata-only normalized event(s); never retains content. */
export function normalizeToolCall(args: {
  tool: string
  input: Record<string, unknown>
  repoRoot: string
  ts: string
  turn?: number
  ok?: boolean | null
  exitCode?: number | null
  errorSig?: string
  durationMs?: number
  failureKind?: FailureKind
  /** For a shell call, its directory relative to the checkout (see `relativeCwd`). */
  cwd?: string | undefined
  /** Where the call is in its transcript (Claude Code's `tool_use` id, Cursor's bubble id). */
  entryRef?: string
}): NormalizedEvent[] {
  const lower = args.tool.toLowerCase()
  const base = {
    ts: args.ts,
    tool: args.tool,
    ...(args.turn !== undefined ? { turn: args.turn } : {}),
    ...(args.ok !== undefined ? { ok: args.ok } : {}),
    ...(args.errorSig ? { errorSig: args.errorSig } : {}),
    ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
    ...(args.failureKind ? { failureKind: args.failureKind } : {}),
    ...(args.entryRef ? { entryRef: args.entryRef } : {}),
  }

  if (SKILL_TOOLS.has(lower)) {
    const skillName =
      asString(args.input.skill) ?? asString(args.input.name) ?? asString(args.input.skill_name)
    if (!skillName) return []
    return [
      {
        ...base,
        type: 'skill_load',
        skillName,
        loadReason: 'tool_invoke',
      },
    ]
  }

  if (READ_TOOLS.has(lower)) {
    const rawPath = extractPathFromInput(args.input)
    if (!rawPath) return []
    const path = normalizeSessionPath(args.repoRoot, rawPath)
    if (!path) return []
    const lineOffset = asNumber(args.input.offset) ?? asNumber(args.input.start_line)
    const endLine = asNumber(args.input.end_line)
    const lineLimit =
      asNumber(args.input.limit) ??
      asNumber(args.input.lines) ??
      (lineOffset !== undefined && endLine !== undefined && endLine >= lineOffset
        ? endLine - lineOffset + 1
        : undefined)
    const skillName = skillNameFromPath(path)
    const out: NormalizedEvent[] = [
      {
        ...base,
        type: 'file_read',
        path,
        loadReason: 'tool_read',
        ...(lineOffset !== undefined ? { lineOffset } : {}),
        ...(lineLimit !== undefined ? { lineLimit } : {}),
        ...(skillName ? { skillName } : {}),
      },
    ]
    if (skillName) {
      out.push({
        ...base,
        type: 'skill_load',
        path,
        skillName,
        loadReason: 'skill_file_read',
      })
    }
    return out
  }

  if (EDIT_TOOLS.has(lower)) {
    const rawPath = extractPathFromInput(args.input)
    if (!rawPath) return []
    const path = normalizeSessionPath(args.repoRoot, rawPath)
    if (!path) return []
    return [
      {
        ...base,
        type: 'file_edit',
        path,
      },
    ]
  }

  if (SHELL_TOOLS.has(lower)) {
    const rawCmd = extractCommandFromInput(args.input)
    if (!rawCmd) return []
    const command = sanitizeCommand(rawCmd)
    const program = summarizeShellProgram(command)
    return [
      {
        ...base,
        type: 'shell_exec',
        command,
        program,
        ...(args.exitCode !== undefined ? { exitCode: args.exitCode } : {}),
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      },
    ]
  }

  // Record metadata-only tool_call for other tools (Grep, Glob, WebSearch, MCP, Task, etc.)
  // with a short redacted summary string and never file contents or raw output.
  const detail = summarizeToolDetail(args.tool, args.input, args.repoRoot)
  return [{ ...base, type: 'tool_call', ...(detail ? { detail } : {}) }]
}

/**
 * A turn's prompt signals: its shape, and whether the next turn's prompt corrects it. Absent when
 * its prompt wasn't read.
 */
export function turnSignals(
  prompts: ReadonlyMap<number, string>,
  turn: number,
): Partial<SessionTurnRecord> {
  const prompt = prompts.get(turn)
  if (prompt === undefined) return {}
  const next = prompts.get(turn + 1)
  const rule = next === undefined ? null : correctionRule(prompt, next)
  return {
    ...promptShape(prompt),
    ...(next !== undefined ? { corrected: rule !== null } : {}),
    ...(rule ? { correctedRule: rule } : {}),
  }
}
