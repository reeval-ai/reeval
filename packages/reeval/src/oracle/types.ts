import type { Grader } from '../grade/types.ts'
import type { Case, Duration, EnvironmentHelpers, ExecResult, HostFile } from '../types.ts'

/** The helpers `defineOracle`'s callback form takes (`file` and `directory`). */
export type OracleHelpers = Pick<EnvironmentHelpers, 'file' | 'directory'>

/** Workspace-relative or `~/` file paths mapped to inline content or host files. */
export type OracleFiles = Record<string, string | Uint8Array | HostFile>

type OracleFailExpect = { readonly fail: readonly (Grader<never> | string)[] }

/**
 * What an oracle expects: `'pass'` for a reference solution, or `{ fail }` naming the graders
 * that must catch a canary.
 */
export type OracleExpect = 'pass' | OracleFailExpect

/** Serialized `expect` stored on plan metadata and run records. */
export type OracleExpectData = 'pass' | { fail: string[] }

/** Metadata about an oracle recorded on its cell (`cell.oracle`). */
export type OracleCellMeta = {
  /** The oracle's name from `defineOracle(name, ...)`. */
  name: string
  /** Content digest of the oracle's `files` / `respond` and its `expect`. */
  digest: string
  /** What the oracle expects: `'pass'` for a reference, `{ fail }` for a canary. */
  expect: OracleExpectData
}

/** Per-trial oracle verification outcome recorded on `trial.oracleCheck`. */
export type OracleCheckRecord = {
  /** What the oracle expected (`'pass'` or `{ fail }`). */
  expect: OracleExpectData
  /** Whether the trial matched its `expect`. */
  passed: boolean
  /** Named graders in `expect.fail` that failed (< 1 or errored) and caught the canary. */
  caughtBy?: string[]
  /** Named graders in `expect.fail` that scored 1 when expected to catch the canary. */
  missedBy?: string[]
  /** Non-fatal warnings, such as a judge grader scoring < 1 on a passing reference. */
  warnings?: string[]
}

/**
 * Context passed to an oracle's `respond(c)` on every `c.send()`.
 * Every file and command operation runs inside the trial's own sandbox as the agent would.
 */
export type OracleContext<T = never> = {
  /** This turn's prompt, as passed to `c.send(prompt)`. */
  prompt: string
  /** 1-based turn number: 1 for the first `c.send()`. */
  turn: number
  /** Run a shell command in the trial's sandbox as the agent would. */
  exec(command: string): Promise<ExecResult>
  /** Read a file from the trial's sandbox; returns null if the file does not exist. */
  readFile(path: string): Promise<string | null>
  /** Write a file into the trial's sandbox (workspace-relative or `~/`). */
  writeFile(path: string, contents: string | Uint8Array): Promise<void>
} & ([T] extends [never] ? object : { readonly case: Case<T> })

/** Function run on every `c.send()` turn; may be sync or async and optionally return the turn's reply. */
export type OracleRespondFn<T = never> = (
  c: OracleContext<T>,
) => string | undefined | void | Promise<string | undefined> | Promise<void>

type OracleSpecBase = {
  /** Per-turn timeout; defaults to the eval's `timeout`. */
  timeout?: Duration
}

/**
 * Spec accepted by `defineOracle(name, spec)`.
 * - Reference oracles (`expect?: 'pass'`) require at least one of `files` or `respond`.
 * - Canary oracles (`expect: { fail: [...] }`) may omit both for a no-op canary that leaves the
 *   workspace untouched and replies `'Done.'` on every turn.
 */
export type OracleSpec<T = never> =
  | (OracleSpecBase & {
      /** `'pass'` (default) or `{ fail: [grader, ...] }` for a canary. */
      expect?: OracleExpect
      /** Files to write into the trial's sandbox on turn 1 (workspace-relative or `~/`). */
      files: OracleFiles
      /** Runs on every `c.send()` (after turn 1's `files`); may return that turn's reply. */
      respond?: OracleRespondFn<T>
    })
  | (OracleSpecBase & {
      /** `'pass'` (default) or `{ fail: [grader, ...] }` for a canary. */
      expect?: OracleExpect
      /** Runs on every `c.send()` inside the trial's sandbox; may return that turn's reply. */
      respond: OracleRespondFn<T>
      /** Files to write into the trial's sandbox on turn 1 before `respond` runs (workspace-relative or `~/`). */
      files?: OracleFiles
    })
  | (OracleSpecBase & {
      /** Canary expectation; leaves the workspace untouched when neither `files` nor `respond` is set. */
      expect: OracleFailExpect
      /** Optional files to write on turn 1 before `respond` runs (workspace-relative or `~/`). */
      files?: OracleFiles
      /** Optional function run on every `c.send()` inside the trial's sandbox. */
      respond?: OracleRespondFn<T>
    })

declare const oracleCaseType: unique symbol

/** An oracle for an eval's `oracles` list, created by `defineOracle`. */
export type Oracle<T = unknown> = {
  readonly name: string
  readonly expect: OracleExpectData
  /** Only for type checking: the cases the oracle can read. */
  readonly [oracleCaseType]?: (item: Case<T>) => void
}
