// One-shot rate of checked edit turns: of the turns that edited files and then ran a check, the
// share where no file had to be touched again once a check had run after its previous edit, the
// user rejected none of its calls, and the next prompt didn't correct it. An edit
// turn nothing checked is counted but left out of the rate, since otherwise not testing would score
// as one-shot. Each turn also gets a task type, classified from metadata only (tool names, programs
// run, file kinds), since reeval never stores prompt text. Computed at read time from stored
// events, so the rules can change without re-recording.
import { isFailed, parseCommand } from './calls.ts'
import { summarizeShellProgram } from './paths.ts'
import { memoBySession } from './session-data.ts'
import type {
  NormalizedEvent,
  SessionAgentRecord,
  SessionRecord,
  SessionTurnRecord,
} from './types.ts'

export type TaskType =
  | 'coding'
  | 'debugging'
  | 'testing'
  | 'docs'
  | 'git'
  | 'build'
  | 'exploration'
  | 'planning'
  | 'delegation'
  | 'conversation'
  | 'other'

export const TASK_TYPES: readonly TaskType[] = [
  'coding',
  'debugging',
  'testing',
  'docs',
  'git',
  'build',
  'exploration',
  'planning',
  'delegation',
  'conversation',
  'other',
]

/** Model name used when neither the session nor the subagent recorded one. */
export const UNKNOWN_MODEL = '(unknown)'

/** One turn of a session's main agent, with the work its subagents did for it. */
export type TurnOneShot = {
  turn: number
  taskType: TaskType
  /** At least one successful file edit, by the main agent or a subagent the turn spawned. */
  hasEdits: boolean
  /**
   * A shell command that isn't read-only ran after the turn's first edit, by any agent in the
   * turn. An edit turn with none is left out of the rate: nothing showed its edits worked.
   */
  checked: boolean
  /** Edits of a file that a check had already followed. */
  retries: number
  /** Edited files that were retried. */
  retriedFiles: string[]
  /** Models of the agents that made the turn's edits; more than one is a mixed-model turn. */
  models: string[]
  /** Calls in the turn the user rejected; 0 when the harness didn't say. */
  rejectedCalls: number
  /** The next prompt read as a correction of the turn (see `correctionRule`). */
  corrected: boolean
}

export type OneShotRate = {
  /** Every edit turn, checked or not. */
  editTurns: number
  /** Edit turns with no check after their first edit, left out of `ratePct`. */
  uncheckedTurns: number
  oneShotTurns: number
  /**
   * `oneShotTurns` over the checked edit turns (`editTurns - uncheckedTurns`) as a percentage with
   * one decimal, null with no checked edit turns. No minimum sample: the counts sit beside it.
   */
  ratePct: number | null
}

export type OneShotModelRow = OneShotRate & { model: string }

export type OneShotTaskTypeRow = OneShotRate & {
  taskType: TaskType
  /** Every turn of this type, with or without edits. */
  turns: number
}

export type OneShotSessionRow = OneShotRate & {
  sessionId: string
  title: string | null
  model: string | null
}

export type RetriedTurnItem = {
  sessionId: string
  title: string | null
  turn: number
  taskType: TaskType
  retries: number
  files: string[]
}

export type OneShotInsights = OneShotRate & {
  /** Edit turns whose edits all came from one model. */
  byModel: OneShotModelRow[]
  /** Edit turns whose edits came from agents on different models, left out of `byModel`. */
  mixedModelTurns: number
  byTaskType: OneShotTaskTypeRow[]
  /** Every session with at least one edit turn, lowest rate first. */
  sessions: OneShotSessionRow[]
  /** Retried turns, most retries first, capped. */
  retriedTurns: RetriedTurnItem[]
}

const RETRIED_TURNS_CAP = 25

/** Programs that only look at files or state, so running one between edits verifies nothing. */
const READ_ONLY_PROGRAMS = new Set([
  'cat',
  'echo',
  'file',
  'find',
  'grep',
  'head',
  'jq',
  'less',
  'ls',
  'pwd',
  'rg',
  'stat',
  'tail',
  'tree',
  'wc',
  'which',
])
const READ_ONLY_GIT = new Set(['blame', 'diff', 'log', 'rev-parse', 'show', 'status'])
/** Segments that change only the shell's own state, so they neither read nor check anything. */
const SHELL_STATE = new Set(['cd', 'pushd', 'popd', 'export', 'unset', 'set', 'true'])

const programOf = (e: NormalizedEvent): string =>
  e.program ?? (e.command ? summarizeShellProgram(e.command) : '')

const isReadOnlySegment = (program: string, args: readonly string[]): boolean => {
  if (SHELL_STATE.has(program) || READ_ONLY_PROGRAMS.has(program)) return true
  if (program === 'git') {
    const sub = args.find((a) => !a.startsWith('-'))
    return sub !== undefined && READ_ONLY_GIT.has(sub)
  }
  if (program === 'sed') {
    return !args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))
  }
  return false
}

/**
 * A shell command that only reads (`rg`, `cat`, `git diff`): every program on its command line
 * does, so `rg foo && pnpm test` is a check. `sed -i` writes, so it isn't one.
 */
export function isReadOnlyShell(e: NormalizedEvent): boolean {
  if (e.command) {
    const segments = parseCommand(e.command)
    return segments.length > 0 && segments.every((s) => isReadOnlySegment(s.program, s.args))
  }
  const [first, ...rest] = programOf(e).split(' ')
  return !!first && first !== 'sed' && isReadOnlySegment(first, rest)
}

const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|spec|e2e)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i
const DOC_PATH_RE = /\.(?:md|mdx|rst|txt|adoc)$|(?:^|\/)docs?\//i

/** A test, spec or fixture file, by path alone. */
export const isTestPath = (path: string): boolean => TEST_PATH_RE.test(path)
/** A documentation file, by path alone. Tests win: `test/fixtures/README.md` is a test file. */
export const isDocPath = (path: string): boolean => !isTestPath(path) && DOC_PATH_RE.test(path)

const TEST_PROGRAM_RE =
  /\b(?:test|tests|vitest|jest|pytest|mocha|playwright|ava|tap|rspec|phpunit)\b|^(?:go|cargo) test\b/
const BUILD_PROGRAM_RE =
  /\b(?:build|install|ci|compile|tsc|make|docker|podman|deploy|publish|pack|bundle|lint|typecheck|format|check|images)\b/
const GIT_WRITE = new Set([
  'add',
  'checkout',
  'cherry-pick',
  'commit',
  'fetch',
  'merge',
  'pull',
  'push',
  'rebase',
  'reset',
  'restore',
  'stash',
  'switch',
  'tag',
])

/** Runs tests: a test script, a test runner or `node --test`. */
export function isTestRun(e: NormalizedEvent): boolean {
  const program = programOf(e)
  if (TEST_PROGRAM_RE.test(program)) return true
  return program === 'node' && !!e.command && /(?:^|\s)--test\b/.test(e.command)
}

function isGitOp(e: NormalizedEvent): boolean {
  const [first, sub] = programOf(e).split(' ')
  return first === 'gh' || (first === 'git' && sub !== undefined && GIT_WRITE.has(sub))
}

const isBuildRun = (e: NormalizedEvent): boolean => BUILD_PROGRAM_RE.test(programOf(e))

const PLANNING_TOOLS = new Set([
  'enterplanmode',
  'exitplanmode',
  'todowrite',
  'todo_write',
  'taskcreate',
  'taskupdate',
  'create_plan',
])
const SPAWN_TOOLS = new Set(['agent', 'task'])
const SEARCH_TOOLS = new Set(['glob', 'grep', 'websearch', 'webfetch', 'web_search', 'web_fetch'])

const isEdit = (e: NormalizedEvent): boolean =>
  e.type === 'file_edit' && !!e.path && e.ok !== false && !e.errorSig
const isFailedShell = (e: NormalizedEvent): boolean => e.type === 'shell_exec' && isFailed(e)

/**
 * Retried edits in one agent's events for one turn. A file is checked once a shell command that
 * isn't read-only runs after its latest edit; editing a checked file is a retry, and leaves it
 * unchecked until the next such command. Edits of files no check has seen since are not retries.
 */
export function countRetries(events: readonly NormalizedEvent[]): {
  retries: number
  files: string[]
} {
  const uncheckedFiles = new Set<string>()
  const checkedFiles = new Set<string>()
  const retried = new Set<string>()
  let retries = 0
  for (const e of events) {
    if (e.type === 'shell_exec') {
      if (isReadOnlyShell(e)) continue
      for (const f of uncheckedFiles) checkedFiles.add(f)
      uncheckedFiles.clear()
    } else if (isEdit(e)) {
      const path = e.path as string
      if (checkedFiles.delete(path)) {
        retries++
        retried.add(path)
      }
      uncheckedFiles.add(path)
    }
  }
  return { retries, files: [...retried].sort() }
}

/** Events the harness produced on its own (turn markers, rules, a skill's files), not the agent. */
const isHarnessContext = (e: NormalizedEvent): boolean =>
  e.type === 'turn_start' ||
  e.type === 'session_start' ||
  (e.type === 'file_read' && e.loadReason !== undefined && e.loadReason !== 'tool_read') ||
  (e.type === 'skill_load' && e.loadReason === 'skill_file_read')

/**
 * An edit turn is docs or testing when every edited file is one, debugging when a shell command
 * that isn't read-only failed before its first edit, and coding otherwise.
 */
function editTurnType(work: readonly NormalizedEvent[], edits: NormalizedEvent[]): TaskType {
  const paths = edits.map((e) => e.path as string)
  if (paths.every(isDocPath)) return 'docs'
  if (paths.every(isTestPath)) return 'testing'
  const beforeEdits = work.slice(0, work.indexOf(edits[0] as NormalizedEvent))
  // `rg` and `grep` exit 1 when nothing matches, so a failed lookup isn't a bug found.
  return beforeEdits.some((e) => isFailedShell(e) && !isReadOnlyShell(e)) ? 'debugging' : 'coding'
}

/**
 * The types a turn without edits can take, the strongest evidence first: steering the work
 * (a plan, a subagent) outranks running tests, which outranks committing, then building, then
 * only looking around.
 */
const NO_EDIT_PRECEDENCE: readonly TaskType[] = [
  'planning',
  'delegation',
  'testing',
  'git',
  'build',
  'exploration',
]

/** The task types one event of a turn without edits is evidence for. */
function evidenceOf(e: NormalizedEvent): TaskType[] {
  const name = e.tool?.toLowerCase() ?? ''
  const shell = e.type === 'shell_exec'
  const readOnly = shell && isReadOnlyShell(e)
  const types: TaskType[] = []
  if (PLANNING_TOOLS.has(name)) types.push('planning')
  if (e.agentId !== undefined || SPAWN_TOOLS.has(name)) types.push('delegation')
  if (shell && isTestRun(e)) types.push('testing')
  if (shell && isGitOp(e)) types.push('git')
  if (shell && !readOnly && isBuildRun(e)) types.push('build')
  if (readOnly || e.type === 'file_read' || SEARCH_TOOLS.has(name)) types.push('exploration')
  return types
}

/**
 * The task type of one turn's events (main agent and subagents): conversation with no work, by
 * the edited files when it edited, otherwise the first type in `NO_EDIT_PRECEDENCE` any event is
 * evidence for. No prompt text is stored, so there are no keyword rules.
 */
export function classifyTurn(events: readonly NormalizedEvent[]): TaskType {
  const work = events.filter((e) => !isHarnessContext(e))
  if (!work.length) return 'conversation'
  const edits = work.filter(isEdit)
  if (edits.length) return editTurnType(work, edits)
  const evidence = new Set(work.flatMap(evidenceOf))
  return NO_EDIT_PRECEDENCE.find((t) => evidence.has(t)) ?? 'other'
}

/**
 * Every turn of one session, with its task type and one-shot result.
 *
 * A subagent's edits count toward the main-agent turn that spawned it: the turn delivered them,
 * and on Claude Code most edits in a delegating turn are a subagent's. Retries are found per agent,
 * though, so parallel subagents editing the same file, or a subagent's shell command landing
 * between two of the main agent's edits, are not taken for a retry. A subagent with no recorded
 * model is taken to run on the session's model.
 */
export function analyzeSessionTurns(
  session: Pick<SessionRecord, 'model'>,
  events: readonly NormalizedEvent[],
  agents: readonly Pick<SessionAgentRecord, 'agentId' | 'model'>[] = [],
  turns: readonly Pick<SessionTurnRecord, 'turn' | 'rejectedCalls' | 'corrected'>[] = [],
): TurnOneShot[] {
  const reactions = new Map(turns.map((t) => [t.turn, t]))
  const mainModel = session.model ?? UNKNOWN_MODEL
  const agentModel = new Map(agents.map((a) => [a.agentId, a.model ?? mainModel]))
  const byTurn = new Map<number, NormalizedEvent[]>()
  for (const t of turns) byTurn.set(t.turn, [])
  for (const e of events) {
    if (e.turn === undefined || e.type === 'session_end') continue
    const list = byTurn.get(e.turn) ?? []
    list.push(e)
    byTurn.set(e.turn, list)
  }
  return [...byTurn.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([turn, turnEvents]) => {
      const byAgent = new Map<string, NormalizedEvent[]>()
      for (const e of turnEvents) {
        const key = e.agentId ?? ''
        const list = byAgent.get(key) ?? []
        list.push(e)
        byAgent.set(key, list)
      }
      let retries = 0
      const retriedFiles = new Set<string>()
      const models = new Set<string>()
      for (const [agentId, agentEvents] of byAgent) {
        const r = countRetries(agentEvents)
        retries += r.retries
        for (const f of r.files) retriedFiles.add(f)
        if (agentEvents.some(isEdit)) {
          models.add(agentId ? (agentModel.get(agentId) ?? mainModel) : mainModel)
        }
      }
      const firstEdit = turnEvents.findIndex(isEdit)
      return {
        turn,
        taskType: classifyTurn(turnEvents),
        hasEdits: models.size > 0,
        checked:
          firstEdit >= 0 &&
          turnEvents
            .slice(firstEdit + 1)
            .some((e) => e.type === 'shell_exec' && !isReadOnlyShell(e)),
        retries,
        retriedFiles: [...retriedFiles].sort(),
        models: [...models].sort(),
        rejectedCalls: reactions.get(turn)?.rejectedCalls ?? 0,
        corrected: reactions.get(turn)?.corrected === true,
      }
    })
}

type Counts = { edit: number; unchecked: number; oneShot: number }

const rate = ({ edit, unchecked, oneShot }: Counts): OneShotRate => {
  const checked = edit - unchecked
  return {
    editTurns: edit,
    uncheckedTurns: unchecked,
    oneShotTurns: oneShot,
    ratePct: checked > 0 ? Math.round((oneShot / checked) * 1000) / 10 : null,
  }
}

const count = (c: Counts, t: TurnOneShot): void => {
  c.edit++
  if (!t.checked) c.unchecked++
  else if (isOneShot(t)) c.oneShot++
}

/**
 * A checked edit turn is one-shot when no file had to be touched again after a check, the user
 * rejected none of its calls, and the next prompt didn't correct it.
 */
export const isOneShot = (t: TurnOneShot): boolean =>
  t.retries === 0 && t.rejectedCalls === 0 && !t.corrected

export type OneShotInput = {
  sessions: readonly SessionRecord[]
  eventsBySession: ReadonlyMap<string, readonly NormalizedEvent[]>
  turnsBySession: ReadonlyMap<string, readonly SessionTurnRecord[]>
  agentsBySession?: ReadonlyMap<string, readonly SessionAgentRecord[]>
}

/** The one-shot rate overall, by model, by task type and by session. */
export function computeOneShot(input: OneShotInput): OneShotInsights {
  const total: Counts = { edit: 0, unchecked: 0, oneShot: 0 }
  let mixedModelTurns = 0
  const byModel = new Map<string, Counts>()
  const byType = new Map<TaskType, Counts & { turns: number }>()
  const sessions: OneShotSessionRow[] = []
  const retried: RetriedTurnItem[] = []
  for (const s of input.sessions) {
    const events = input.eventsBySession.get(s.sessionId) ?? []
    const turns = memoBySession('oneShotTurns', s.sessionId, events, () =>
      analyzeSessionTurns(
        s,
        events,
        input.agentsBySession?.get(s.sessionId) ?? [],
        input.turnsBySession.get(s.sessionId) ?? [],
      ),
    )
    const sCounts: Counts = { edit: 0, unchecked: 0, oneShot: 0 }
    for (const t of turns) {
      const type = byType.get(t.taskType) ?? { turns: 0, edit: 0, unchecked: 0, oneShot: 0 }
      type.turns++
      byType.set(t.taskType, type)
      if (!t.hasEdits) continue
      count(total, t)
      count(sCounts, t)
      count(type, t)
      if (t.retries > 0) {
        retried.push({
          sessionId: s.sessionId,
          title: s.title ?? null,
          turn: t.turn,
          taskType: t.taskType,
          retries: t.retries,
          files: t.retriedFiles,
        })
      }
      if (t.models.length > 1) {
        mixedModelTurns++
      } else {
        const model = t.models[0] ?? UNKNOWN_MODEL
        const m = byModel.get(model) ?? { edit: 0, unchecked: 0, oneShot: 0 }
        count(m, t)
        byModel.set(model, m)
      }
    }
    if (sCounts.edit > 0) {
      sessions.push({
        sessionId: s.sessionId,
        title: s.title ?? null,
        model: s.model,
        ...rate(sCounts),
      })
    }
  }
  return {
    ...rate(total),
    byModel: [...byModel.entries()]
      .map(([model, m]) => ({ model, ...rate(m) }))
      .sort((a, b) => b.editTurns - a.editTurns || a.model.localeCompare(b.model)),
    mixedModelTurns,
    byTaskType: [...byType.entries()]
      .map(([taskType, t]) => ({ taskType, turns: t.turns, ...rate(t) }))
      .sort(
        (a, b) =>
          b.editTurns - a.editTurns ||
          b.turns - a.turns ||
          TASK_TYPES.indexOf(a.taskType) - TASK_TYPES.indexOf(b.taskType),
      ),
    sessions: sessions.sort(
      (a, b) =>
        (a.ratePct ?? 100) - (b.ratePct ?? 100) ||
        b.editTurns - a.editTurns ||
        a.sessionId.localeCompare(b.sessionId),
    ),
    retriedTurns: retried
      .sort(
        (a, b) =>
          b.retries - a.retries || a.sessionId.localeCompare(b.sessionId) || a.turn - b.turn,
      )
      .slice(0, RETRIED_TURNS_CAP),
  }
}
