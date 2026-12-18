// A recorded session as the grader functions read a trial: its stored metadata-only events rebuilt
// into turns of trajectory events, so `reeval/graders/match` runs over sessions as over trials.
import { posix } from 'node:path'
import type { GraderTurn } from '../grade/types.ts'
import type { TrajectoryEvent, WebEventType } from '../types.ts'
import { isFailed, isToolEvent } from './calls.ts'
import type { NormalizedEvent, SessionRecord, SessionTurnRecord } from './types.ts'

/** Stored events carry no web searches or fetches the grader functions could tell apart. */
const UNREPORTED: WebEventType[] = ['web-search', 'web-fetch']

export type SessionTrajectory = {
  turns: GraderTurn[]
  /** Repository paths the session's edit tools touched, once each, a worktree's prefix removed. */
  editedPaths: string[]
  /** Edited paths outside the repository: the home directory, temp directories. */
  outsideRepoPaths: string[]
  /** The shell commands it ran, in order, heredoc bodies removed. */
  commands: string[]
}

const CLAUDE_WORKTREE = /^\.claude\/worktrees\/[^/]+\//
const CURSOR_WORKTREE = /^~\/\.cursor\/worktrees\/([^/]+)\/[^/]+\//

/**
 * A stored path as a path in the repository at `repoRoot`: a linked worktree's prefix
 * (`.claude/worktrees/<name>/`, `~/.cursor/worktrees/<repo>/<name>/`) removed. `inRepo` is false
 * for a path outside it (`~/…`, absolute, `../…`).
 */
export function repoPath(repoRoot: string, path: string): { path: string; inRepo: boolean } {
  let p = path.replace(/\\/g, '/')
  for (;;) {
    const claude = CLAUDE_WORKTREE.exec(p)
    if (claude) {
      p = p.slice(claude[0].length)
      continue
    }
    const cursor = CURSOR_WORKTREE.exec(p)
    if (cursor && cursor[1] === posix.basename(repoRoot.replace(/\\/g, '/'))) {
      p = p.slice(cursor[0].length)
      continue
    }
    break
  }
  p = p.replace(/^\.\//, '')
  const inRepo = p !== '' && p !== '.' && !/^(?:~(?:\/|$)|\/|\.\.(?:\/|$)|[A-Za-z]:\/)/.test(p)
  return { path: p, inRepo }
}

const HEREDOC = /(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_][\w.-]*)\1/g

/**
 * A stored one-line command without the heredoc bodies an older scan kept: from each `<<END` to
 * the next word `END`, or to the end when the command was clipped (`…`) inside one. A command a
 * newer scan stored has no bodies left and is unchanged.
 */
export function withoutStoredHeredocs(command: string): string {
  let out = ''
  let from = 0
  HEREDOC.lastIndex = 0
  for (let m = HEREDOC.exec(command); m; m = HEREDOC.exec(command)) {
    if (m.index < from) continue
    const markerEnd = m.index + m[0].length
    out += command.slice(from, markerEnd)
    const end = new RegExp(`\\s${m[2]?.replace(/[.]/g, '\\.')}(?=[\\s);&|]|$)`, 'g')
    end.lastIndex = markerEnd
    const found = end.exec(command)
    if (found) from = found.index + found[0].length
    else if (command.endsWith('…')) return out.trimEnd()
    else from = markerEnd
    HEREDOC.lastIndex = from
  }
  return (out + command.slice(from)).replace(/\s+/g, ' ').trim()
}

const msOf = (ts: string): number => {
  const ms = Date.parse(ts)
  return Number.isFinite(ms) ? ms : 0
}

/** The event as a trajectory event, or null for lifecycle events and reads the agent didn't make. */
function trajectoryEvent(
  e: NormalizedEvent,
  i: number,
  repoRoot: string,
  turnStartMs: number,
): TrajectoryEvent | null {
  const toolCallId = `e${i}`
  const time = { ts: e.ts, atMs: Math.max(0, msOf(e.ts) - turnStartMs) }
  const durationMs = e.durationMs ?? null
  const ok =
    e.ok === undefined && (e.exitCode === undefined || e.exitCode === null) ? null : !isFailed(e)
  const subagent = e.agentId ? { subagent: e.agentId } : {}
  if (e.type === 'file_edit') {
    if (!e.path) return null
    return {
      ...time,
      type: 'file-edit',
      toolCallId,
      path: repoPath(repoRoot, e.path).path,
      kind: e.tool === 'Write' ? 'write' : 'modify',
      added: null,
      removed: null,
      durationMs,
      input: { path: e.path },
      ...subagent,
    }
  }
  // A skill read through `Read` is also stored as its `file_read`, which names the SKILL.md path.
  if (!isToolEvent(e)) return null
  const tool = (name: string, input: unknown): TrajectoryEvent => ({
    ...time,
    type: 'tool',
    toolCallId,
    tool: name,
    input,
    output: null,
    ok,
    durationMs,
    ...subagent,
  })
  switch (e.type) {
    case 'shell_exec':
      return e.command ? tool('bash', { command: withoutStoredHeredocs(e.command) }) : null
    case 'skill_load':
      return tool('Skill', { skill: e.skillName ?? '' })
    case 'file_read':
      return e.path ? tool(e.tool || 'Read', { path: repoPath(repoRoot, e.path).path }) : null
    case 'tool_call':
      return e.tool ? tool(e.tool, e.detail !== undefined ? { detail: e.detail } : {}) : null
    default:
      return null
  }
}

/**
 * `session`'s events as grader turns, one per main-agent turn number, with each turn's active
 * time and tokens from `turns` where stored. Prompts and replies aren't stored, so `prompt` and
 * `text` are empty.
 */
export function sessionTrajectory(
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  turns: readonly SessionTurnRecord[] = [],
): SessionTrajectory {
  const records = new Map(turns.map((t) => [t.turn, t]))
  const firstTurn = events.find((e) => e.turn !== undefined)?.turn ?? turns[0]?.turn ?? 1
  const byTurn = new Map<number, NormalizedEvent[]>()
  for (const t of turns) byTurn.set(t.turn, [])
  const indexed = new Map<NormalizedEvent, number>()
  for (const [i, e] of events.entries()) {
    indexed.set(e, i)
    const n = e.turn ?? firstTurn
    const list = byTurn.get(n)
    if (list) list.push(e)
    else byTurn.set(n, [e])
  }
  const edited = new Set<string>()
  const outside = new Set<string>()
  const commands: string[] = []
  const graderTurns: GraderTurn[] = []
  for (const n of [...byTurn.keys()].sort((a, b) => a - b)) {
    const list = byTurn.get(n) as NormalizedEvent[]
    const record = records.get(n)
    const startedAt = record?.startedAt ?? list[0]?.ts ?? session.startedAt
    const startMs = msOf(startedAt)
    const trajectory: TrajectoryEvent[] = []
    for (const e of list) {
      const event = trajectoryEvent(e, indexed.get(e) as number, session.repoRoot, startMs)
      if (!event) continue
      trajectory.push(event)
      if (event.type === 'file-edit') {
        const { path, inRepo } = repoPath(session.repoRoot, event.path)
        if (inRepo) edited.add(path)
        else outside.add(path)
      } else if (event.type === 'tool' && event.tool === 'bash') {
        commands.push((event.input as { command: string }).command)
      }
    }
    graderTurns.push({
      prompt: '',
      text: '',
      status: 'completed',
      startedAt,
      durationMs: record?.activeMs ?? 0,
      trajectory,
      usage: record
        ? {
            input: record.inputTokens,
            output: record.outputTokens,
            cacheRead: record.cacheReadTokens,
            cacheWrite: record.cacheWriteTokens,
            reasoning: null,
          }
        : null,
      model: session.model,
      unreported: [...UNREPORTED],
    })
  }
  return {
    turns: graderTurns,
    editedPaths: [...edited],
    outsideRepoPaths: [...outside],
    commands,
  }
}
