// Claude Code sessions from the transcripts it writes under `<config>/projects/<checkout slug>/`:
// one `<sessionId>.jsonl` per session, with its subagents' transcripts beside it.
import { existsSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { attributeReadTokens, isWithin, parseClaudeSession, subagentUsageOf } from './build.ts'
import { readSnapshotFiles, saveScanSource, upsertSessionWithEvents } from './db.ts'
import { normalizeSessionPath, resolveCheckout, safeRealpath, skillNameFromPath } from './paths.ts'
import {
  commitAt,
  expiredFiles,
  fingerprint,
  isUnchanged,
  listFilesDeep,
  rebaseNestedCheckoutPaths,
  replaceStoredSession,
  type ScanContext,
  type ScanResult,
  snapshotAt,
  storeEvidence,
} from './scan-context.ts'
import { snapshotLazyTokensForHarness } from './snapshot.ts'
import { foldSubagentTokensIntoTurns } from './subagents.ts'
import type { NormalizedEvent, SessionAgentRecord, SessionRecord } from './types.ts'

/**
 * Claude Code's `projects` folders: under each of `CLAUDE_CONFIG_DIRS` (separated like `PATH`),
 * else `CLAUDE_CONFIG_DIR`, else `~/.claude`.
 */
export function claudeProjectsDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  const multi = env.CLAUDE_CONFIG_DIRS?.split(process.platform === 'win32' ? ';' : ':')
  const dirs = multi?.filter(Boolean).length
    ? multi.filter(Boolean)
    : [env.CLAUDE_CONFIG_DIR || join(home, '.claude')]
  return [...new Set(dirs.map((d) => join(d, 'projects')))].filter((d) => existsSync(d))
}

/** Claude Code's folder name for a working directory: every non-alphanumeric character as `-`. */
export function claudeProjectSlug(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, '-')
}

/**
 * The project folders that hold the repository's sessions, each with the checkout it was named
 * for: one per known checkout, and any other under the repository's own folder (a worktree inside
 * the repository that has since been removed).
 */
function claudeProjectFolders(
  ctx: ScanContext,
  projectsDir: string,
): Array<{ dir: string; checkout: string | null }> {
  let names: string[]
  try {
    names = readdirSync(projectsDir)
  } catch {
    return []
  }
  const bySlug = new Map<string, string>()
  for (const path of ctx.checkouts) {
    bySlug.set(claudeProjectSlug(path), path)
    const real = safeRealpath(path)
    if (real !== path) bySlug.set(claudeProjectSlug(real), path)
  }
  const nested = `${claudeProjectSlug(ctx.repoRoot)}-`
  const out: Array<{ dir: string; checkout: string | null }> = []
  for (const name of names) {
    const checkout = bySlug.get(name)
    if (checkout !== undefined) out.push({ dir: join(projectsDir, name), checkout })
    else if (name.startsWith(nested)) out.push({ dir: join(projectsDir, name), checkout: null })
  }
  return out
}

/** The checkout a session ran in: its transcript's `cwd`, when that's inside this repository. */
function claudeSessionCheckout(
  ctx: ScanContext,
  cwd: string | null,
  folderCheckout: string | null,
): string | null {
  if (cwd) {
    if (existsSync(cwd)) {
      const resolved = resolveCheckout(cwd)
      if (resolved.repoRoot === ctx.repoRoot) return resolved.worktreeRoot
      // A folder named for this repository's checkout whose session moved into a nested
      // repository (such as a mounted `.agents/`) still belongs to the checkout.
      if (folderCheckout && isWithin(folderCheckout, resolved.worktreeRoot)) return folderCheckout
      return null
    }
    // A removed worktree: kept when it was inside this repository or one of its known checkouts.
    if (isWithin(ctx.repoRoot, cwd)) return folderCheckout ?? cwd
    if (ctx.checkouts.some((path) => path === cwd)) return cwd
    return folderCheckout
  }
  return folderCheckout
}

export function scanClaudeCode(
  ctx: ScanContext,
  projectsDirs: readonly string[],
  result: ScanResult,
) {
  const transcripts: Array<{ path: string; sessionId: string; checkout: string | null }> = []
  for (const projectsDir of projectsDirs) {
    for (const folder of claudeProjectFolders(ctx, projectsDir)) {
      let names: string[]
      try {
        names = readdirSync(folder.dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue
        transcripts.push({
          path: join(folder.dir, name),
          sessionId: basename(name, '.jsonl'),
          checkout: folder.checkout,
        })
      }
    }
  }
  const sessionIds = new Set(transcripts.map((t) => t.sessionId))
  for (const t of transcripts) {
    try {
      scanClaudeTranscript(ctx, t, sessionIds, result)
    } catch {}
  }
}

function scanClaudeTranscript(
  ctx: ScanContext,
  t: { path: string; sessionId: string; checkout: string | null },
  sessionIds: ReadonlySet<string>,
  result: ScanResult,
): void {
  const subagentFiles = listFilesDeep(join(t.path.slice(0, -'.jsonl'.length), 'subagents'), 2)
  const files = [t.path, ...subagentFiles]
  if (expiredFiles(ctx, files)) {
    result.expired++
    return
  }
  const print = fingerprint(files, ctx.evidence.mode)
  if (isUnchanged(ctx, t.path, t.sessionId, print)) {
    result.unchanged++
    return
  }
  const remember = (sessionId: string) =>
    saveScanSource(ctx.db, {
      path: t.path,
      harness: 'claude-code',
      sessionId,
      repoRoot: ctx.repoRoot,
      fingerprint: print,
      scannedAt: new Date().toISOString(),
    })

  // Rows another session wrote, copied here when it was forked or resumed, count there.
  const skipRowsOf = (id: string) => id !== t.sessionId && sessionIds.has(id)
  // A first pass finds the checkout from the transcript's `cwd`; paths are read against it.
  const probeRoot = t.checkout ?? ctx.repoRoot
  let { parsed, subagents } = parseClaudeSession(t.path, probeRoot, { skipRowsOf })
  const worktree = claudeSessionCheckout(ctx, parsed.cwd, t.checkout)
  if (!worktree) {
    remember(t.sessionId)
    return
  }
  if (worktree !== probeRoot) {
    ;({ parsed, subagents } = parseClaudeSession(t.path, worktree, { skipRowsOf }))
  }
  if (!parsed.firstTs) {
    remember(t.sessionId)
    return
  }
  const built = buildClaudeSession(ctx, t.sessionId, worktree, parsed, subagents)
  const { events, turns, saved } = storeEvidence(ctx, {
    sessionId: t.sessionId,
    transcriptPath: t.path,
    endedAt: built.session.endedAt ?? built.session.startedAt,
    events: built.events,
    turns: built.turns,
    text: parsed.turnText,
    errors: parsed.rawErrors,
  })
  // A rescan replaces the stored session whole, rather than merging into it.
  replaceStoredSession(ctx, t.sessionId, result)
  upsertSessionWithEvents(ctx.db, built.session, events, built.agents, undefined, turns)
  if (saved) remember(t.sessionId)
  result.read++
}

function buildClaudeSession(
  ctx: ScanContext,
  sessionId: string,
  worktree: string,
  parsed: ReturnType<typeof parseClaudeSession>['parsed'],
  subagents: ReturnType<typeof parseClaudeSession>['subagents'],
): {
  session: SessionRecord
  events: NormalizedEvent[]
  agents: SessionAgentRecord[]
  turns: ReturnType<typeof foldSubagentTokensIntoTurns>
} {
  const startedAt = parsed.firstTs as string
  let lastTs = parsed.lastTs ?? startedAt
  for (const sub of subagents) {
    if (sub.agent.endedAt && sub.agent.endedAt > lastTs) lastTs = sub.agent.endedAt
  }
  const startBranch = parsed.firstGitBranch
  const endBranch = parsed.lastGitBranch ?? startBranch
  const startSha = commitAt(ctx, { worktree, branch: startBranch }, startedAt)
  const endSha = commitAt(ctx, { worktree, branch: endBranch }, lastTs)
  const startSnap = snapshotAt(ctx, startSha, startBranch, startedAt)
  const endSnap = snapshotAt(ctx, endSha, endBranch, lastTs)
  const snapshotFiles = startSnap ? readSnapshotFiles(ctx.db, ctx.repoRoot, startSnap.hash) : []

  const instructionEvents: NormalizedEvent[] = parsed.instructions.map((file, i) => {
    const path = normalizeSessionPath(worktree, file.path)
    const skillName = skillNameFromPath(path)
    return {
      type: 'file_read',
      ts: file.ts,
      path,
      // The first load is the session's start; Claude Code loads them again after a compaction.
      loadReason: i < firstBatchSize(parsed.instructions) ? 'session_start' : 'compact',
      ...(skillName ? { skillName } : {}),
    }
  })
  const subagentEvents = subagents.flatMap((sub) => sub.events)
  const body = rebaseNestedCheckoutPaths(ctx, worktree, [
    ...instructionEvents,
    ...parsed.events,
    ...subagentEvents,
  ])
    .map((ev, idx) => {
      const ms = Date.parse(ev.ts)
      return { ev, idx, ms: Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY }
    })
    .sort((a, b) => a.ms - b.ms || a.idx - b.idx)
    .map((x) => x.ev)
  const combined: NormalizedEvent[] = [{ type: 'session_start', ts: startedAt }, ...body]
  const { events, lazyTokensRead, lazyTokensReadByAgent } = attributeReadTokens(
    combined,
    snapshotFiles,
    'claude-code',
  )
  const agents: SessionAgentRecord[] = subagents.map((sub) => ({
    ...sub.agent,
    sessionId,
    lazyTokensRead: lazyTokensReadByAgent.get(sub.agent.agentId) ?? 0,
  }))
  const sumAgents = (pick: (a: SessionAgentRecord) => number | null) =>
    agents.reduce((acc, a) => acc + (pick(a) ?? 0), 0)

  const session: SessionRecord = {
    sessionId,
    repoRoot: ctx.repoRoot,
    worktreePath: worktree,
    harness: 'claude-code',
    model: parsed.model,
    title: parsed.customTitle ?? parsed.title,
    startedAt,
    endedAt: lastTs,
    durationMs: parsed.activeDurationMs,
    gitSha: startSnap?.gitSha ?? null,
    gitBranch: startBranch,
    turns: parsed.turns,
    inputTokens: parsed.inputTokens + sumAgents((a) => a.inputTokens),
    outputTokens: parsed.outputTokens + sumAgents((a) => a.outputTokens),
    cacheReadTokens: parsed.cacheReadTokens + sumAgents((a) => a.cacheReadTokens),
    cacheWriteTokens: parsed.cacheWriteTokens + sumAgents((a) => a.cacheWriteTokens),
    turn1InputTokens: parsed.turn1InputTokens,
    costUsd: parsed.costUsd,
    costSource: parsed.costUsd === null ? null : 'recorded',
    modelUsage: [...parsed.usage, ...subagents.flatMap((sub) => sub.usage)],
    bundleHashStart: startSnap?.hash ?? null,
    bundleHashEnd: endSnap?.hash ?? null,
    bundleModified: !!startSnap && !!endSnap && startSnap.hash !== endSnap.hash,
    eagerTokens: startSnap?.eagerTokensClaude ?? 0,
    lazyTokensAvailable: startSnap
      ? snapshotLazyTokensForHarness(startSnap.files, 'claude-code')
      : 0,
    lazyTokensRead,
    toolCalls: parsed.toolCalls + sumAgents((a) => a.toolCalls),
    toolErrors: parsed.toolErrors + sumAgents((a) => a.toolErrors),
    preCompacts: parsed.compactions,
    subagentCount: agents.length,
    subagentUsage: subagentUsageOf(agents),
    source: 'transcript',
    updatedAt: lastTs,
  }
  return {
    session,
    events,
    agents,
    turns: foldSubagentTokensIntoTurns(parsed.turnStats, subagents),
  }
}

/** The number of instruction files Claude Code loaded at the session's start (one timestamp). */
function firstBatchSize(instructions: ReadonlyArray<{ ts: string }>): number {
  const first = instructions[0]?.ts
  let n = 0
  while (n < instructions.length && instructions[n]?.ts === first) n++
  return n
}
