// What a recorded call is: a tool call the agent made, whether it failed, and the programs a shell
// command ran. One definition, so the session totals, the tool and program tables, long turns,
// friction and thrash all count the same calls and the same failures.
import { type ParsedCommand, parseCommandLine } from '../shell-commands.ts'
import type {
  CorrectionRule,
  FailureKind,
  NormalizedEvent,
  PromptLength,
  SessionHarness,
  SessionTurnRecord,
} from './types.ts'

const PARSE_CACHE_MAX = 20_000
const parsed = new Map<string, readonly ParsedCommand[] | Error>()

/**
 * The programs a command line runs, parsed once per command string: the same commands recur
 * across sessions and every insight reads them. Throws as {@link parseCommandLine} does.
 */
export function parseCommand(line: string): readonly ParsedCommand[] {
  let hit = parsed.get(line)
  if (hit === undefined) {
    try {
      hit = parseCommandLine(line)
    } catch (error) {
      hit = error instanceof Error ? error : new Error(String(error))
    }
    if (parsed.size >= PARSE_CACHE_MAX) parsed.clear()
    parsed.set(line, hit)
  }
  if (hit instanceof Error) throw hit
  return hit
}

const SYNTHETIC_TOOLS = new Set(['afterFileEdit'])

/** A call the agent made (no lifecycle, hook-only or harness-attached events). */
export const isToolEvent = (e: NormalizedEvent): boolean =>
  !!e.tool &&
  !SYNTHETIC_TOOLS.has(e.tool) &&
  e.type !== 'session_start' &&
  e.type !== 'session_end' &&
  e.type !== 'turn_start' &&
  !(e.type === 'skill_load' && e.loadReason === 'skill_file_read') &&
  !(e.type === 'file_read' && e.loadReason !== undefined && e.loadReason !== 'tool_read')

/** Programs whose exit code 1 means "no match" or "differs", not an error. */
const EXIT_ONE_IS_ANSWER = new Set(['cmp', 'diff', 'egrep', 'fgrep', 'grep', 'rg', 'test', '['])

function lastProgram(command: string): string | undefined {
  try {
    const segs = parseCommand(command)
    return segs[segs.length - 1]?.program?.split('/').pop()
  } catch {
    return undefined
  }
}

/**
 * A failed call: the tool reported an error, or its exit code (read only from the harness's
 * structured result or a leading `Exit code N`) isn't 0. A search that found nothing or a diff that
 * differed is not one.
 */
export function isFailed(e: NormalizedEvent): boolean {
  if (e.type === 'shell_exec' && e.exitCode === 1 && e.command) {
    const program = lastProgram(e.command)
    if (program && EXIT_ONE_IS_ANSWER.has(program)) return false
  }
  return e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0)
}

/** The failed calls among `events`. */
export const countFailedCalls = (events: readonly NormalizedEvent[]): number =>
  events.reduce((n, e) => (isToolEvent(e) && isFailed(e) ? n + 1 : n), 0)

/**
 * One harness's own wordings for a call it refused or that errored before running, tried in order.
 * Each is anchored to the start of the error, since the harness writes them there; matched
 * anywhere, they would also match whatever a command printed ("405 Method Not Allowed").
 */
type FailurePatterns = ReadonlyArray<readonly [FailureKind, RegExp]>

const HARNESS_PATTERNS: Record<SessionHarness, FailurePatterns> = {
  'claude-code': [
    [
      'policy',
      /^(?:pre ?tool ?use:\S+ hook error:|<tool_use_error>\s*blocked: sleep\b|the server-side auto mode classifier|permission for this action was denied by the claude code auto mode classifier)/i,
    ],
    [
      'denied',
      /^(?:the user doesn['’]t want to (?:proceed|take this action)|permission (?:for this (?:command|action|tool use)|to use \S+) (?:was|has been) denied|<tool_use_error>\s*blocked\b)/i,
    ],
    ['timeout', /^(?:exit code \d+\s*)?command timed out\b/i],
    [
      'tool_error',
      /^(?:<tool_use_error>|InputValidationError|error calling tool|MCP error|file has not been read yet)/i,
    ],
  ],
  // Cursor keeps its refusals in structured fields (`rejected`, `status`), and its `error` field
  // only holds errors the tool itself raised, so none of its text means denied.
  cursor: [['tool_error', /^\s*\{\s*"(?:clientVisibleErrorMessage|modelVisibleErrorMessage)"/]],
}

/** Wordings any command or tool can print, tried in order once no harness wording matched. */
const OUTPUT_PATTERNS: FailurePatterns = [
  // A sandbox refusing a write; a file's own permissions (`EACCES`) are `other`.
  ['denied', /\boperation not permitted\b/i],
  [
    'shell_syntax',
    /\bno matches found\b|syntax error near|parse error|unexpected (?:eof|token)|unterminated (?:quoted )?string|bad substitution/i,
  ],
  [
    'not_found',
    /command not found|is not recognized as|no such file or directory|\benoent\b|file does not exist|cannot find (?:module|path|the path)|not a directory|path does not exist|ERR_PNPM_NO_SCRIPT|missing script/i,
  ],
  ['timeout', /\b(?:timed out|etimedout|deadline exceeded)\b/i],
]

/** Programs that look like checks by name but only test or look up something. */
const NOT_CHECKS = new Set([
  'test',
  '[',
  '[[',
  'git',
  'gh',
  'grep',
  'rg',
  'ls',
  'cat',
  'find',
  'cd',
  'echo',
])

/** A test, typecheck, lint or build program, as a whole word (`check-ignore` is not `check`). */
const CHECK_PROGRAM_RE =
  /(?<![\w-])(?:test|tests|vitest|jest|pytest|mocha|playwright|ava|rspec|phpunit|tsc|typecheck|type-check|lint|eslint|biome|oxlint|ruff|mypy|clippy|build|compile|check|format|prettier|typos|knip)(?![\w-])/

/** A check program: one whose failing means it ran and found a problem. */
export function isCheckProgram(program: string): boolean {
  const first = program.trim().split(/\s+/, 1)[0] ?? ''
  return !NOT_CHECKS.has(first) && CHECK_PROGRAM_RE.test(program)
}

/** The shell, not the check, failed: no such program or script, a glob, or a `cd` before it. */
const SHELL_LEVEL_RE =
  /command not found|is not recognized as|ERR_PNPM_NO_SCRIPT|missing script|no matches found|(?:^|[\s:])cd:(?:\d+:)?\s/i

/**
 * What kind of failure a failed call ran into, from its raw error text before it is scrubbed.
 * The harness's own wordings come first, so a check the harness refused is `denied`; then a check
 * program (`pnpm test`, `tsc`) that ran is `check_failed`, whatever its output says, unless the
 * shell couldn't start it; then what the output says.
 */
export function classifyFailure(args: {
  harness: SessionHarness
  /** The error the harness or tool reported (Claude Code's whole tool result). */
  text: string | null
  /** What the command printed, when the harness keeps it apart from `text` (Cursor). */
  output?: string | null
  /** The user or the harness refused the call, whatever its text says. */
  rejected?: boolean
  /** The user stopped the call; it was neither refused nor failed on its own. */
  interrupted?: boolean
  /** For a shell call, its normalized program (`pnpm lint`). */
  program?: string
  shell?: boolean
}): FailureKind {
  if (args.interrupted) return 'other'
  if (args.rejected) return 'denied'
  const head = (args.text ?? '').trimStart().slice(0, 4_000)
  for (const [kind, re] of HARNESS_PATTERNS[args.harness]) if (re.test(head)) return kind
  const body = [head, (args.output ?? '').slice(0, 4_000)].join('\n').trim()
  if (args.shell && args.program && isCheckProgram(args.program)) {
    if (/^exit code 127\b/i.test(body)) return 'not_found'
    const firstLine = body.replace(/^exit code \d+\s*/i, '').split('\n', 1)[0] ?? ''
    if (!SHELL_LEVEL_RE.test(firstLine)) return 'check_failed'
  }
  for (const [kind, re] of OUTPUT_PATTERNS) if (re.test(body)) return kind
  return args.shell ? 'other' : 'tool_error'
}

const INJECTED_BLOCK_RE =
  /<(system-reminder|local-command-caveat|local-command-stdout)>[\s\S]*?<\/\1>/g

/**
 * The words the user typed in a prompt: the harness's injected blocks (`<system-reminder>`) taken
 * out, so they don't make two prompts look alike or a short prompt look long.
 */
export const promptBody = (text: string): string => text.replace(INJECTED_BLOCK_RE, '').trim()

/** Length buckets of a prompt, in characters. */
export function promptLengthBucket(text: string): PromptLength {
  const n = text.trim().length
  return n < 40 ? 'xs' : n < 200 ? 's' : n < 1_000 ? 'm' : n < 4_000 ? 'l' : 'xl'
}

const PATH_IN_PROMPT_RE =
  /(?:^|[\s`'"(])(?:\.{0,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+|(?:^|[\s`'"(])[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|py|rs|go|java|kt|swift|rb|php|c|h|cc|cpp|cs|yml|yaml|toml|sh|css|scss|html|sql|vue|svelte)\b/
const ISSUE_IN_PROMPT_RE =
  /https?:\/\/\S+\/(?:issues|pull|pulls|merge_requests)\/\d+|https?:\/\/linear\.app\/\S+\/issue\/|(?:^|[\s(])#\d{1,6}\b|\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/

/** A prompt's shape as buckets only: length, and whether it names a path or links an issue. */
export function promptShape(
  raw: string,
): Required<Pick<SessionTurnRecord, 'promptLength' | 'promptNamesPath' | 'promptLinksIssue'>> {
  const text = promptBody(raw)
  return {
    promptLength: promptLengthBucket(text),
    promptNamesPath: PATH_IN_PROMPT_RE.test(text),
    promptLinksIssue: ISSUE_IN_PROMPT_RE.test(text),
  }
}

// "No, …", "Stop." or "Wrong!" on their own, or a phrase that says the turn got it wrong. "No
// worries", "Don't forget to …" and "Stop the server and …" are not corrections.
const NEGATION_RE =
  /^(?:(?:no|nope|nah|stop|wrong)\s*(?:[,.!:;]|$)|don['’]?t\b(?!\s+(?:forget|worry))|do not\b(?!\s+(?:forget|worry))|that['’]?s (?:wrong|not (?:it|right|what))|this is wrong|not what i)/i
const REVERT_RE = /^(?:please\s+)?(?:revert|undo|roll ?back|put (?:it|that) back)\b/i

const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? []

/**
 * Whether `next` reads as a correction of the turn `previous` started, and the rule that said
 * so: it opens with a negation, asks to revert, or repeats `previous` (80% of its words, both at
 * least 4 words long). A cheap heuristic, recorded with its rule so it can be tuned.
 */
export function correctionRule(rawPrevious: string, rawNext: string): CorrectionRule | null {
  const previous = promptBody(rawPrevious)
  const next = promptBody(rawNext)
  const head = next
  if (NEGATION_RE.test(head)) return 'negation'
  if (REVERT_RE.test(head)) return 'revert'
  const a = words(previous)
  const b = words(next)
  if (a.length >= 4 && b.length >= 4) {
    const seen = new Set(a)
    const shared = b.filter((w) => seen.has(w)).length
    if (shared / Math.max(a.length, b.length) >= 0.8) return 'repeat'
  }
  return null
}

/**
 * A shell call's directory relative to `root`: `.` for the root itself, undefined outside it. Never
 * an absolute path.
 */
export function relativeCwd(root: string, cwd: string | null | undefined): string | undefined {
  if (!cwd) return undefined
  const r = root.replace(/\/+$/, '')
  const c = cwd.replace(/\/+$/, '')
  if (c === r) return '.'
  if (c.startsWith(`${r}/`)) return c.slice(r.length + 1)
  return undefined
}
