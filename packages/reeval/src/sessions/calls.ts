// What a recorded call is: a tool call the agent made, whether it failed, and the programs a shell
// command ran. One definition, so the session totals, the tool and program tables, long turns,
// friction and thrash all count the same calls and the same failures.
import { type ParsedCommand, parseCommandLine } from '../shell-commands.ts'
import type { NormalizedEvent } from './types.ts'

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
