// Metadata-only types for `reeval sessions`: interactive Claude Code and Cursor telemetry.
// No prompt text, assistant prose, tool output, or source file contents are represented here.

export type SessionHarness = 'claude-code' | 'cursor'

export const SESSION_HARNESSES: readonly SessionHarness[] = ['claude-code', 'cursor']

export const isSessionHarness = (value: string): value is SessionHarness =>
  value === 'claude-code' || value === 'cursor'

export type SessionEventType =
  | 'session_start'
  | 'turn_start'
  | 'file_read'
  | 'file_edit'
  | 'shell_exec'
  | 'skill_load'
  | 'tool_call'
  | 'session_end'

export type ContextFileKind = 'rules' | 'skill' | 'mcp' | 'spec_doc' | 'doc'

/** Metadata for one scanned context file; never holds file contents. */
export type ContextFileSnapshot = {
  path: string
  kind: ContextFileKind
  sha256: string
  bytes: number
  lines: number
  eagerTokensClaude: number
  eagerTokensCursor: number
  lazyTokens: number
  /** Cursor `.mdc` frontmatter `alwaysApply` boolean, when present. */
  alwaysApply?: boolean
  /** Cursor `.mdc` frontmatter `globs`, when present. */
  globs?: string[]
  /** Skill directory name when `kind === 'skill'`. */
  skillName?: string
}

/** Content-addressed metadata snapshot of a repo's context assets at session start or end. */
export type ContextSnapshot = {
  hash: string
  repoRoot: string
  gitSha: string | null
  gitBranch: string | null
  eagerTokensClaude: number
  eagerTokensCursor: number
  lazyTokens: number
  fileCount: number
  files: ContextFileSnapshot[]
}

/** One normalized metadata-only session event stored in SQLite. */
export type NormalizedEvent = {
  type: SessionEventType
  ts: string
  turn?: number
  path?: string
  tool?: string
  /** Redacted, clipped shell command line (for `shell_exec` only). */
  command?: string
  /** Normalized primary program/script (e.g. `pnpm lint`, `yarn test:e2e`). */
  program?: string
  /** Redacted, clipped short argument summary for non-file/shell tools (e.g. Grep pattern/path). */
  detail?: string
  exitCode?: number | null
  ok?: boolean | null
  /**
   * For a failed call, a scrubbed one-line error template with every literal value replaced by a
   * placeholder (see `scrubErrorSignature`); never raw tool output.
   */
  errorSig?: string
  skillName?: string
  loadReason?: string
  lineOffset?: number
  lineLimit?: number
  estTokens?: number
  isLazyDoc?: boolean
  durationMs?: number
  /** The subagent that produced the event; absent for the session's main agent. */
  agentId?: string
  /**
   * For a failed call, what kind of failure it was, classified at scan time from the raw error
   * (see `classifyFailure`); absent for calls that didn't fail and for hook-recorded sessions.
   */
  failureKind?: FailureKind
  /**
   * For `shell_exec`, the directory the command ran in, relative to the session's checkout (`.`
   * for its root); absent when the harness didn't say or it ran outside the checkout.
   */
  cwd?: string
  /**
   * Where the call is in its transcript: Claude Code's `tool_use` id, Cursor's bubble id. Absent
   * with `sessions.evidence: off`.
   */
  entryRef?: string
}

/**
 * What a failed call ran into: `denied`, a permission rule, a sandbox or the user refused it;
 * `policy`, the harness's own policy refused it (a hook, the auto mode classifier, a blocked
 * pattern), which no allowlist entry changes;
 * `not_found`, a missing file, command or directory; `shell_syntax`, the shell couldn't run the
 * line (a glob with no match, a parse error); `check_failed`, a test, typecheck, lint or build ran
 * and failed; `timeout`, it ran out of time; `tool_error`, the tool itself errored (bad input, an
 * MCP server's error); `other`, none of these.
 */
export type FailureKind =
  | 'denied'
  | 'policy'
  | 'not_found'
  | 'shell_syntax'
  | 'check_failed'
  | 'timeout'
  | 'tool_error'
  | 'other'

export const FAILURE_KINDS: readonly FailureKind[] = [
  'denied',
  'policy',
  'not_found',
  'shell_syntax',
  'check_failed',
  'timeout',
  'tool_error',
  'other',
]

/** A user prompt's length in characters: `xs` < 40, `s` < 200, `m` < 1,000, `l` < 4,000, `xl` beyond. */
export type PromptLength = 'xs' | 's' | 'm' | 'l' | 'xl'

/**
 * The rule that read a prompt as a correction of the turn before it: `negation`, it opens with
 * "no", "nope", "don't", "stop" or "wrong"; `revert`, it asks to revert or undo; `repeat`, it
 * repeats the previous prompt nearly word for word.
 */
export type CorrectionRule = 'negation' | 'revert' | 'repeat'

/**
 * One subagent a session's agent spawned (Claude Code's Agent/Task tool, a nested subagent, or a
 * workflow agent). Its tokens, tool calls and events also count toward the session's totals.
 */
export type SessionAgentRecord = {
  sessionId: string
  agentId: string
  /** The subagent that spawned this one; null when the session's main agent did. */
  parentAgentId: string | null
  /** The spawning tool call's id (Claude Code `toolUseId`); null for workflow agents. */
  spawnToolUseId: string | null
  /** e.g. `general-purpose`, `Explore`, a custom agent's name, or `workflow-subagent`. */
  agentType: string | null
  /** The spawn's short task label, secret-scrubbed and clipped like a session title. */
  description: string | null
  model: string | null
  /** 1 for a subagent the main agent spawned, 2 for one a subagent spawned, and so on. */
  depth: number
  /** Started in the background, so it can outlive the turn that spawned it. */
  background: boolean
  /** The harness marked it finished; false while it is still running or after it was stopped. */
  finished: boolean
  startedAt: string | null
  endedAt: string | null
  durationMs: number | null
  /**
   * The subagent's tokens, null when its harness didn't report them (a Cursor subagent whose
   * `subagentStop` sent none), never 0 in their place.
   */
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  toolCalls: number
  toolErrors: number
  lazyTokensRead: number
}

/**
 * Whether a session's tokens and cost count its subagents: `counted`, every one's;
 * `missing`, some subagent's usage wasn't reported (Cursor reports it nowhere today), so the
 * totals are a lower bound and the session used more than they say; `unknown`, the harness
 * doesn't say.
 */
export type SessionSubagentUsage = 'counted' | 'missing' | 'unknown'

/**
 * Where a session's cost comes from: `recorded`, the harness reported it; `estimated`, reeval
 * priced the session's tokens at list prices when it read the session, because the harness
 * reported none.
 */
export type SessionCostSource = 'recorded' | 'estimated'

/**
 * How a session was recorded: `transcript`, read from the files its harness keeps on disk;
 * `hook`, by the hooks an older reeval installed.
 */
export type SessionSource = 'transcript' | 'hook'

/**
 * Where a session's tokens come from: `harness`, what the harness recorded with the session;
 * `usage_export`, the rows of Cursor's usage export made during the session (Cursor keeps none on
 * disk); `none`, nowhere, so the tokens and cost are unknown rather than zero.
 */
export type SessionUsageSource = 'harness' | 'usage_export' | 'none'

/** One model's tokens in a session, split the way they're billed. */
export type ModelUsage = {
  /** Null when the harness named no model for these calls. */
  model: string | null
  /** Run at the model's fast speed (Claude Code's `usage.speed: "fast"`). */
  fast: boolean
  input: number
  output: number
  cacheRead: number
  /** Every cache write, the 1-hour ones included. */
  cacheWrite: number
  /** The part of `cacheWrite` cached for an hour, billed at twice the input rate. */
  cacheWrite1h: number
}

/** One row in the `sessions` table. */
export type SessionRecord = {
  sessionId: string
  repoRoot: string
  /** Actual worktree/checkout root where the session ran (differs from `repoRoot` in linked worktrees). */
  worktreePath?: string | null
  harness: SessionHarness
  model: string | null
  /** Short single-line, secret-scrubbed thread title from first user prompt (or null). */
  title?: string | null
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  gitSha: string | null
  gitBranch: string | null
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turn1InputTokens: number | null
  costUsd: number | null
  /** Where `costUsd` comes from; null when it's null. */
  costSource?: SessionCostSource | null
  /**
   * The tokens by model and speed, where the harness says which model served each call; a session
   * without them is priced from its totals at `model`.
   */
  modelUsage?: ModelUsage[] | null
  bundleHashStart: string | null
  bundleHashEnd: string | null
  bundleModified: boolean
  eagerTokens: number
  lazyTokensAvailable: number
  lazyTokensRead: number
  toolCalls: number
  toolErrors: number
  preCompacts: number
  /** Subagents the session spawned (see {@link SessionAgentRecord}); 0 when it spawned none. */
  subagentCount?: number
  /** Whether `inputTokens` … `costUsd` count those subagents; null when it spawned none. */
  subagentUsage?: SessionSubagentUsage | null
  /** How it was recorded; `hook` when absent. */
  source?: SessionSource
  /** Where its tokens come from; `harness` when absent. */
  usageSource?: SessionUsageSource
  updatedAt: string
}

/**
 * One user turn of a session's main agent: when it started, how long the agent was active, and
 * the tokens it used. Tokens of subagents the turn spawned are folded into it.
 */
export type SessionTurnRecord = {
  turn: number
  startedAt: string | null
  /** Prompt to the turn's last response or tool result, excluding human idle time. */
  activeMs: number | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** The user stopped the turn before the agent finished; absent when the harness doesn't say. */
  interrupted?: boolean
  /** Calls in the turn the user rejected at their permission prompt. */
  rejectedCalls?: number
  /**
   * The next prompt reads as a correction of this turn, by the rule in `correctedRule`; absent
   * for the last turn and when the prompt text wasn't read.
   */
  corrected?: boolean
  correctedRule?: CorrectionRule
  /** The shape of the turn's prompt, as buckets only; absent when the prompt text wasn't read. */
  promptLength?: PromptLength
  /** The prompt names a file or path. */
  promptNamesPath?: boolean
  /** The prompt links an issue or pull request (a URL, `#123` or `ABC-123`). */
  promptLinksIssue?: boolean
  /**
   * Where the turn's prompt is in its transcript: Claude Code's row `uuid` (or `line:N`), Cursor's
   * bubble id. Absent with `sessions.evidence: off`.
   */
  entryRef?: string
}
