// `reeval sessions evidence <session>[#turn]`: prints the evidence behind a session's turns for
// an agent or a person to read: the slice reeval kept, or, for a turn it kept none of, the same
// slice read from the transcript while it still exists.
import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { UsageError } from '../errors.ts'
import { parseClaudeSession } from './build.ts'
import {
  cutSlices,
  type EvidenceMode,
  type EvidenceSlice,
  evidenceDbPath,
  openEvidenceDb,
  readSlices,
} from './evidence.ts'
import { findSessionThrash } from './insights.ts'
import { parseTranscriptJsonl } from './transcript.ts'
import type { NormalizedEvent } from './types.ts'

/** A slice and where it came from. */
export type EvidenceView = EvidenceSlice & { source: 'stored' | 'transcript' }

export type EvidenceReport = {
  sessionId: string
  /** The turn asked for; null for every flagged turn. */
  turn: number | null
  slices: EvidenceView[]
  /** Why nothing could be shown, when `slices` is empty. */
  note: string | null
}

/** Parses `<session>` or `<session>#<turn>`. */
export function parseEvidenceRef(ref: string): { session: string; turn: number | null } {
  const match = /^([^#\s]+)(?:#(\d+))?$/.exec(ref.trim())
  if (!match) {
    throw new UsageError(`Expected <session> or <session>#<turn>, e.g. 3f2a9c1e#4 (got "${ref}")`)
  }
  const turn = match[2] === undefined ? null : Number(match[2])
  if (turn !== null && turn < 1) throw new UsageError('Turns count from 1')
  return { session: match[1] as string, turn }
}

/** The stored session of `repoRoot` that a full id or unique prefix names. */
export function resolveSession(
  db: DatabaseSync,
  repoRoot: string,
  ref: string,
): { sessionId: string; harness: string; worktree: string; transcriptPath: string | null } {
  const rows = db
    .prepare(
      `SELECT s.session_id, s.harness, COALESCE(s.worktree_path, s.repo_root) AS worktree,
        (SELECT path FROM scan_sources WHERE session_id = s.session_id LIMIT 1) AS path
       FROM sessions s
       WHERE s.repo_root = ? AND (s.session_id = ? OR s.session_id LIKE ? ESCAPE '\\')
       ORDER BY s.session_id = ? DESC LIMIT 3`,
    )
    .all(repoRoot, ref, `${ref.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, ref) as Array<{
    session_id: string
    harness: string
    worktree: string
    path: string | null
  }>
  const exact = rows.find((r) => r.session_id === ref)
  const row = exact ?? (rows.length === 1 ? rows[0] : undefined)
  if (!row) {
    throw new UsageError(
      rows.length
        ? `"${ref}" matches more than one session; give more of its id`
        : `No recorded session "${ref}" in this repository. Run reeval sessions to read new ones.`,
    )
  }
  return {
    sessionId: row.session_id,
    harness: row.harness,
    worktree: row.worktree,
    transcriptPath: row.path,
  }
}

/** The ids of the stored sessions, so a resumed session's copied rows count where they began. */
function storedSessionIds(db: DatabaseSync): Set<string> {
  const rows = db.prepare('SELECT session_id FROM sessions').all() as Array<{ session_id: string }>
  return new Set(rows.map((r) => r.session_id))
}

/**
 * The evidence for a session of `repoRoot` (its flagged turns) or one of its turns: the stored
 * slices, and for what is not stored, slices read from its transcript when it is a JSONL file that
 * still exists. With `sessions.evidence: off`, nothing is read.
 */
export function readEvidence(
  db: DatabaseSync,
  dbPath: string,
  repoRoot: string,
  ref: string,
  mode: EvidenceMode,
): EvidenceReport {
  const { session, turn } = parseEvidenceRef(ref)
  const s = resolveSession(db, repoRoot, session)
  const report = (slices: EvidenceView[], note: string | null): EvidenceReport => ({
    sessionId: s.sessionId,
    turn,
    slices,
    note: slices.length ? null : note,
  })
  if (mode === 'off') {
    return report(
      [],
      `sessions.evidence is off, so reeval reads no evidence${s.transcriptPath ? `; the transcript is ${s.transcriptPath}` : ''}.`,
    )
  }
  const stored: EvidenceSlice[] = []
  const path = evidenceDbPath(dbPath)
  if (existsSync(path)) {
    const evidence = openEvidenceDb(path)
    try {
      stored.push(...readSlices(evidence, s.sessionId, turn ?? undefined))
    } finally {
      evidence.close()
    }
  }
  if (stored.length)
    return report(
      stored.map((x) => ({ ...x, source: 'stored' })),
      null,
    )

  const file = s.transcriptPath
  if (!file?.endsWith('.jsonl')) {
    return report(
      [],
      file
        ? `No slice was kept for it, and ${file} isn't a transcript reeval can read a turn from.`
        : 'No slice was kept for it, and reeval knows no transcript for this session.',
    )
  }
  if (!existsSync(file)) {
    return report([], `No slice was kept for it, and its transcript ${file} is gone.`)
  }
  // Read as the scan read it, so turns number the same: a resumed session's copied rows skipped,
  // and its subagents' calls and active times included.
  let parsed: ReturnType<typeof parseTranscriptJsonl>
  let events: NormalizedEvent[]
  if (s.harness === 'claude-code') {
    const ids = storedSessionIds(db)
    const read = parseClaudeSession(file, s.worktree, {
      skipRowsOf: (id) => id !== s.sessionId && ids.has(id),
    })
    parsed = read.parsed
    events = [...parsed.events, ...read.subagents.flatMap((sub) => sub.events)]
  } else {
    parsed = parseTranscriptJsonl(file, s.worktree)
    events = parsed.events
  }
  if (turn !== null && turn > parsed.turns) {
    return report([], `The session has ${parsed.turns} turns.`)
  }
  const live = cutSlices({
    sessionId: s.sessionId,
    repoRoot,
    transcriptPath: file,
    endedAt: parsed.lastTs ?? '',
    events,
    turns: parsed.turnStats,
    thrash: findSessionThrash(events),
    text: parsed.turnText,
    errors: parsed.rawErrors,
    ...(turn !== null ? { only: turn } : {}),
  })
  return report(
    live.map((x) => ({ ...x, source: 'transcript' })),
    'No turn of this session is flagged. Name a turn (<session>#<turn>) to read it anyway.',
  )
}

const indent = (text: string) =>
  text
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n')

/** The report as text, one block per turn. */
export function formatEvidence(r: EvidenceReport): string {
  if (!r.slices.length) {
    return `Session ${r.sessionId}${r.turn !== null ? ` turn ${r.turn}` : ''}: ${r.note ?? 'no evidence.'}\n`
  }
  const blocks = r.slices.map((s) => {
    const lines = [
      `Session ${s.sessionId} turn ${s.turn} (${s.source === 'stored' ? 'kept copy' : 'read from the transcript'})${s.reasons.length ? `: ${s.reasons.join(', ')}` : ''}`,
      `  Transcript: ${s.transcriptPath ?? 'unknown'}${s.entryRef ? ` at ${s.entryRef}` : ''}`,
      '  Prompt:',
      indent(s.prompt ?? '(none)'),
      '  Last reply:',
      indent(s.reply ?? '(none)'),
    ]
    if (s.calls.length) {
      lines.push('  Failing calls:')
      for (const c of s.calls) {
        lines.push(
          `    ${c.agentId ? `subagent ${c.agentId}: ` : ''}${c.tool}${c.failureKind ? ` [${c.failureKind}]` : ''}${c.entryRef ? ` (${c.entryRef})` : ''}${c.command ? `: ${c.command}` : ''}`,
        )
        if (c.error) lines.push(indent(indent(c.error)))
      }
    }
    return lines.join('\n')
  })
  return `${blocks.join('\n\n')}\n`
}
