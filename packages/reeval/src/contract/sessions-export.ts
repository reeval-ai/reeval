// What `reeval sessions` may send off the machine: an allowlist of fields, each copied one by one
// from the local store by `buildSessionsExport`, never by spreading a stored row. Prompts, replies,
// raw errors, error signatures, full commands, call details, titles, absolute paths and usernames
// stay local. The snapshot in schema/plan/sessions-export.schema.json fails `schema:check` when a
// field is added here, so every new field is a deliberate change.
import type {
  CorrectionRule,
  FailureKind,
  PromptLength,
  SessionCostSource,
  SessionEventType,
  SessionHarness,
} from '../sessions/types.ts'

export const SESSIONS_EXPORT_VERSION = 1

/** Everything one export sends: the sessions of one repository. */
export type SessionsExport = {
  schemaVersion: typeof SESSIONS_EXPORT_VERSION
  generatedAt: string
  /**
   * Paths, directories and skill names are hashed (`sessions.exportHashPaths`). A hash is `h:` and
   * 16 hex characters of an HMAC-SHA256 under a key that stays on the machine.
   */
  hashed: boolean
  sessions: SessionsExportSession[]
}

export type SessionsExportSession = {
  /** The harness's own session id, an opaque UUID. */
  sessionId: string
  harness: SessionHarness
  /** The model's name, `(other)` when it isn't a short plain name (an ARN). */
  model: string | null
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  /** The branch the session started on, always hashed: branch names often carry a username. */
  branch: string | null
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number | null
  costSource: SessionCostSource | null
  toolCalls: number
  toolErrors: number
  subagentCount: number
  compactions: number
  turnDetails: SessionsExportTurn[]
  calls: SessionsExportCall[]
}

/** One user turn's numbers, reactions and prompt-shape buckets; never its prompt. */
export type SessionsExportTurn = {
  turn: number
  activeMs: number | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Null when the harness didn't say or the session was recorded before these were read. */
  interrupted: boolean | null
  rejectedCalls: number | null
  corrected: boolean | null
  correctedRule: CorrectionRule | null
  promptLength: PromptLength | null
  promptNamesPath: boolean | null
  promptLinksIssue: boolean | null
}

/** One tool call: what ran and how it went, never its arguments, output or error text. */
export type SessionsExportCall = {
  type: SessionEventType
  turn: number | null
  /** The tool's name, `(other)` when it isn't a short plain name. */
  tool: string | null
  /**
   * A shell call's program and subcommand (`git commit`, `pnpm run lint`), rebuilt by a closed
   * rule that keeps short plain names only; `(other)` when the program isn't one.
   */
  program: string | null
  ok: boolean | null
  exitCode: number | null
  failureKind: FailureKind | null
  durationMs: number | null
  /** The file read or edited, relative to the repository; hashed when `hashed`. */
  path: string | null
  /** A shell call's directory relative to the repository; hashed when `hashed`. */
  cwd: string | null
  /** Hashed when `hashed`. */
  skillName: string | null
  /** A subagent made the call. */
  subagent: boolean
}
