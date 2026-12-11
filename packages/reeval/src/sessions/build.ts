// Builds stored sessions from what a harness recorded: read-token attribution against a context
// snapshot, simulated Cursor rule loads, and a Claude Code session's transcripts. Metadata only.
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import picomatch from 'picomatch'
import { resolveCheckout } from './paths.ts'
import { harnessLazyTokens } from './snapshot.ts'
import { type ParsedSubagent, parseClaudeSubagents } from './subagents.ts'
import {
  type ParsedTranscript,
  type ParseTranscriptOptions,
  parseTranscriptJsonl,
} from './transcript.ts'
import type {
  ContextFileSnapshot,
  NormalizedEvent,
  SessionAgentRecord,
  SessionHarness,
  SessionSubagentUsage,
} from './types.ts'

export function isWithin(root: string, dir: string): boolean {
  const rel = relative(root, dir)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function attributeReadTokens(
  events: NormalizedEvent[],
  snapshotFiles: readonly ContextFileSnapshot[],
  harness: SessionHarness,
): {
  events: NormalizedEvent[]
  lazyTokensRead: number
  /** The part of `lazyTokensRead` each subagent read, by agent id. */
  lazyTokensReadByAgent: Map<string, number>
} {
  const byPath = new Map(snapshotFiles.map((f) => [f.path, f]))
  let lazyTokensRead = 0
  const lazyTokensReadByAgent = new Map<string, number>()
  const enriched = events.map((e) => {
    if (e.type !== 'file_read' || !e.path) return e
    const file = byPath.get(e.path)
    if (!file) return e
    const lazy = harnessLazyTokens(file, harness)
    const eager = harness === 'cursor' ? file.eagerTokensCursor : file.eagerTokensClaude
    const baseTokens = lazy > 0 ? lazy : eager || file.eagerTokensCursor || file.eagerTokensClaude
    let estTokens: number
    if (e.lineLimit !== undefined && file.lines > 0) {
      const fraction = Math.min(1, Math.max(0.01, e.lineLimit / file.lines))
      estTokens = Math.max(1, Math.round(baseTokens * fraction))
    } else if (e.estTokens !== undefined && e.estTokens > 0) {
      // Preserve partial read token estimate from tool metadata (e.g. Cursor `content_length`),
      // capped at the file's full token estimate.
      estTokens = Math.min(e.estTokens, Math.max(1, baseTokens))
    } else {
      estTokens = Math.max(1, Math.round(baseTokens))
    }
    const isLazyDoc = lazy > 0
    // Per-turn prompt attachments and always-applied rules are not agent lazy reads.
    if (isLazyDoc && e.loadReason !== 'frontmatter_always_apply' && e.loadReason !== 'attachment') {
      lazyTokensRead += estTokens
      if (e.agentId) {
        lazyTokensReadByAgent.set(
          e.agentId,
          (lazyTokensReadByAgent.get(e.agentId) ?? 0) + estTokens,
        )
      }
    }
    return {
      ...e,
      estTokens,
      ...(isLazyDoc ? { isLazyDoc: true } : {}),
    }
  })
  return { events: enriched, lazyTokensRead, lazyTokensReadByAgent }
}

/** Simulates Cursor `.cursor/rules/*.mdc` frontmatter `alwaysApply` and `globs` loads. */
export function simulateCursorRuleLoads(
  snapshotFiles: readonly ContextFileSnapshot[],
  touchedPaths: readonly string[],
  ts: string,
): NormalizedEvent[] {
  const events: NormalizedEvent[] = []
  for (const file of snapshotFiles) {
    if (file.kind !== 'rules') continue
    if (!file.path.startsWith('.cursor/rules/') && file.path !== '.cursorrules') continue
    if (file.alwaysApply) {
      events.push({
        type: 'file_read',
        ts,
        path: file.path,
        loadReason: 'frontmatter_always_apply',
        estTokens: file.eagerTokensCursor,
      })
      continue
    }
    if (file.globs?.length && touchedPaths.length > 0) {
      const matchers = file.globs.map((g) => picomatch(g, { dot: true }))
      if (touchedPaths.some((p) => matchers.some((m) => m(p)))) {
        events.push({
          type: 'file_read',
          ts,
          path: file.path,
          loadReason: 'frontmatter_glob_match',
          estTokens: file.lazyTokens,
          isLazyDoc: true,
        })
      }
    }
  }
  return events
}

/**
 * A Claude Code session's main transcript and its subagents' transcripts. The main one is parsed
 * again with each subagent's own active time, so a spawning call counts only what its subagent
 * did; the spawns, and so the subagents, don't depend on times.
 */
export function parseClaudeSession(
  transcriptPath: string,
  worktreeRoot: string,
  options: Pick<ParseTranscriptOptions, 'skipRowsOf'> = {},
): { parsed: ParsedTranscript; subagents: ParsedSubagent[] } {
  const firstParse = parseTranscriptJsonl(transcriptPath, worktreeRoot, options)
  // A subagent working anywhere inside the session's checkout, including a nested repository
  // such as a mounted `.agents/`, reports paths against the session's checkout. Only one that
  // ran outside it (another worktree) resolves its own.
  const rootByCwd = new Map<string, string>()
  const rootForCwd = (dir: string): string => {
    let root = rootByCwd.get(dir)
    if (root === undefined) {
      let realDir: string | null = null
      try {
        if (existsSync(dir)) realDir = realpathSync(dir)
      } catch {}
      root =
        !realDir || isWithin(worktreeRoot, realDir)
          ? worktreeRoot
          : resolveCheckout(realDir).worktreeRoot
      rootByCwd.set(dir, root)
    }
    return root
  }
  const subagents = parseClaudeSubagents(
    transcriptPath,
    worktreeRoot,
    firstParse.spawns,
    rootForCwd,
  )
  const subagentActiveMs = new Map<string, number>()
  for (const sub of subagents) {
    const { spawnToolUseId, durationMs } = sub.agent
    if (spawnToolUseId && durationMs !== null) subagentActiveMs.set(spawnToolUseId, durationMs)
  }
  const parsed = subagentActiveMs.size
    ? parseTranscriptJsonl(transcriptPath, worktreeRoot, { ...options, subagentActiveMs })
    : firstParse
  return { parsed, subagents }
}

/** Whether a session's totals count its subagents' usage; null when it spawned none. */
export function subagentUsageOf(
  agents: readonly SessionAgentRecord[],
): SessionSubagentUsage | null {
  if (!agents.length) return null
  return agents.every((a) => a.inputTokens !== null) ? 'counted' : 'missing'
}
