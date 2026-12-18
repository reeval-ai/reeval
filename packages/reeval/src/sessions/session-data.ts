// Each session's stored events, turns and subagents, kept between reads while the session's row
// is unchanged, so a long-running reader (the TUI's builder) reads from SQLite only the sessions
// that changed. The arrays are the same objects from one read to the next, so what's computed from
// one session's events is kept with them ({@link memoBySession}) and computed again only when a
// scan replaced the session.
import type { DatabaseSync } from 'node:sqlite'
import { listAgentsForSessions, listEventsForSessions, listTurnsForSessions } from './db.ts'
import type {
  NormalizedEvent,
  SessionAgentRecord,
  SessionRecord,
  SessionTurnRecord,
} from './types.ts'

type Entry = {
  stamp: string
  events: NormalizedEvent[]
  turns: SessionTurnRecord[]
  agents: SessionAgentRecord[]
}

/** Past this many cached events, the cache starts over. */
const MAX_CACHED_EVENTS = 1_000_000
const cache = new Map<string, Entry>()
let cachedEvents = 0

/** Changes whenever a scan stores the session again with something new. */
const stampOf = (s: SessionRecord): string =>
  [
    s.repoRoot,
    s.updatedAt,
    s.endedAt,
    s.source,
    s.turns,
    s.toolCalls,
    s.toolErrors,
    s.subagentCount ?? 0,
    s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens,
  ].join('\u0000')

export type SessionData = {
  eventsBySession: Map<string, NormalizedEvent[]>
  turnsBySession: Map<string, SessionTurnRecord[]>
  agentsBySession: Map<string, SessionAgentRecord[]>
}

/** The events, turns and subagents of `sessions`, read from the store only where they changed. */
export function loadSessionData(db: DatabaseSync, sessions: readonly SessionRecord[]): SessionData {
  const stale: string[] = []
  const stamps = new Map<string, string>()
  for (const s of sessions) {
    const stamp = stampOf(s)
    stamps.set(s.sessionId, stamp)
    if (cache.get(s.sessionId)?.stamp !== stamp) stale.push(s.sessionId)
  }
  if (stale.length) {
    const events = listEventsForSessions(db, stale)
    const turns = listTurnsForSessions(db, stale)
    const agents = listAgentsForSessions(db, stale)
    for (const id of stale) {
      const old = cache.get(id)
      if (old) cachedEvents -= old.events.length
      const entry: Entry = {
        stamp: stamps.get(id) as string,
        events: events.get(id) ?? [],
        turns: turns.get(id) ?? [],
        agents: agents.get(id) ?? [],
      }
      if (cachedEvents + entry.events.length > MAX_CACHED_EVENTS) {
        cache.clear()
        cachedEvents = 0
      }
      cache.set(id, entry)
      cachedEvents += entry.events.length
    }
  }
  const out: SessionData = {
    eventsBySession: new Map(),
    turnsBySession: new Map(),
    agentsBySession: new Map(),
  }
  for (const s of sessions) {
    // A session the cache dropped while filling it is read on its own.
    const entry = cache.get(s.sessionId) ?? readOne(db, s.sessionId)
    out.eventsBySession.set(s.sessionId, entry.events)
    out.turnsBySession.set(s.sessionId, entry.turns)
    out.agentsBySession.set(s.sessionId, entry.agents)
  }
  return out
}

function readOne(db: DatabaseSync, id: string): Omit<Entry, 'stamp'> {
  return {
    events: listEventsForSessions(db, [id]).get(id) ?? [],
    turns: listTurnsForSessions(db, [id]).get(id) ?? [],
    agents: listAgentsForSessions(db, [id]).get(id) ?? [],
  }
}

const memos = new Map<string, WeakMap<readonly NormalizedEvent[], Map<string, unknown>>>()

/**
 * `compute()`, once per session's events: `name` says what's computed, and `events` is session
 * `sessionId`'s list as {@link loadSessionData} returned it (its turns and subagents come with it).
 */
export function memoBySession<T>(
  name: string,
  sessionId: string,
  events: readonly NormalizedEvent[],
  compute: () => T,
): T {
  let memo = memos.get(name)
  if (!memo) {
    memo = new WeakMap()
    memos.set(name, memo)
  }
  let bySession = memo.get(events)
  if (!bySession) {
    bySession = new Map()
    memo.set(events, bySession)
  }
  if (bySession.has(sessionId)) return bySession.get(sessionId) as T
  const value = compute()
  bySession.set(sessionId, value)
  return value
}
