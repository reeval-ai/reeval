// Records sessions the way Claude Code and Cursor do, under a temporary home: transcripts and the
// Cursor store written where `reeval sessions` reads them.
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cursorStateDbPath } from '../../src/sessions/cursor-usage.ts'
import { loadSqlite } from '../../src/sessions/db.ts'
import { type ScanResult, scanSessions } from '../../src/sessions/scan.ts'
import { claudeProjectSlug } from '../../src/sessions/scan-claude.ts'

export type SessionsHome = {
  home: string
  /**
   * `process.env` with every folder the scanners read under the temporary home: `HOME`, Claude
   * Code's config, and the config folder Cursor's store is under (`XDG_CONFIG_HOME`, `APPDATA`).
   */
  env: NodeJS.ProcessEnv
}

export function sessionsHome(): SessionsHome {
  const home = mkdtempSync(join(tmpdir(), 'reeval-sessions-home-'))
  // Fixtures carry fixed dates; retention keeps them all unless a test sets its own.
  writeRetentionDays(home, 0)
  return {
    home,
    env: {
      ...process.env,
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_CONFIG_DIRS: undefined,
      XDG_CONFIG_HOME: join(home, '.config'),
      APPDATA: join(home, 'AppData', 'Roaming'),
    },
  }
}

/** Writes `sessions.retentionDays` to the reeval settings file under the home's config folder. */
export function writeRetentionDays(home: string, days: number | string): void {
  const dir = join(home, '.config', 'reeval')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.yaml'), `sessions:\n  retentionDays: ${days}\n`)
}

const jsonl = (rows: readonly unknown[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`

/**
 * Writes Claude Code's transcript of session `sessionId` run in `cwd`, and returns its path. Its
 * subagents' transcripts go in `<path without .jsonl>/subagents/`.
 */
export function writeClaudeSession(
  h: SessionsHome,
  cwd: string,
  sessionId: string,
  rows: readonly unknown[],
  options: { subagents?: Record<string, { rows: readonly unknown[]; meta?: unknown }> } = {},
): string {
  const dir = join(h.home, '.claude', 'projects', claudeProjectSlug(cwd))
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${sessionId}.jsonl`)
  writeFileSync(path, jsonl(rows))
  for (const [agentId, sub] of Object.entries(options.subagents ?? {})) {
    const subDir = join(dir, sessionId, 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(join(subDir, `agent-${agentId}.jsonl`), jsonl(sub.rows))
    if (sub.meta !== undefined) {
      writeFileSync(join(subDir, `agent-${agentId}.meta.json`), JSON.stringify(sub.meta))
    }
  }
  return path
}

/** Moves a file's mtime, so a rescan sees it changed even within the same millisecond. */
export function touch(path: string, ms = Date.now() + 1000): void {
  utimesSync(path, ms / 1000, ms / 1000)
}

/** Scans `repo`'s sessions under `h`, skipping those that ended before `cutoffMs` when given. */
export function scan(
  repo: string,
  h: SessionsHome,
  dbPath?: string,
  cutoffMs: number | null = null,
): ScanResult {
  return scanSessions(repo, { env: h.env, home: h.home, cutoffMs, ...(dbPath ? { dbPath } : {}) })
}

export type CursorBubble = {
  id: string
  /** 1 for the user's message, 2 for the agent's. */
  type: 1 | 2
  createdAt: string
  /** A user message's text. */
  text?: string
  completedAtMs?: number
  turnDurationMs?: number
  tool?: {
    name: string
    callId?: string
    params?: Record<string, unknown>
    result?: Record<string, unknown>
    status?: string
    error?: string
    additionalData?: Record<string, unknown>
  }
}

export type CursorComposer = {
  id: string
  /** The workspace folder; the composer's workspace is created for it. */
  folder: string
  createdAt: number
  lastUpdatedAt?: number
  name?: string
  model?: string
  branch?: string
  isSubagent?: boolean
  subagentType?: string
  parentId?: string
  subagentIds?: string[]
  bubbles: CursorBubble[]
}

/** Writes Cursor's global store and workspace folders for `composers`. */
export function writeCursorStore(h: SessionsHome, composers: readonly CursorComposer[]): string {
  const path = cursorStateDbPath(process.platform, h.home, h.env)
  mkdirSync(join(path, '..'), { recursive: true })
  const { DatabaseSync } = loadSqlite()
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE IF NOT EXISTS composerHeaders (
      composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER,
      isArchived INTEGER, isSubagent INTEGER, recency INTEGER, checkpointAt INTEGER,
      subagentTypeName TEXT, value TEXT
    );
  `)
  const workspaces = new Map<string, string>()
  for (const c of composers) {
    let workspaceId = workspaces.get(c.folder)
    if (!workspaceId) {
      workspaceId = `ws${workspaces.size + 1}`
      workspaces.set(c.folder, workspaceId)
      const wsDir = join(path, '..', '..', 'workspaceStorage', workspaceId)
      mkdirSync(wsDir, { recursive: true })
      writeFileSync(
        join(wsDir, 'workspace.json'),
        JSON.stringify({ folder: pathToFileURL(c.folder).href }),
      )
    }
    db.prepare(
      `INSERT OR REPLACE INTO composerHeaders
       (composerId, workspaceId, createdAt, lastUpdatedAt, isSubagent, subagentTypeName)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      c.id,
      workspaceId,
      c.createdAt,
      c.lastUpdatedAt ?? c.createdAt,
      c.isSubagent ? 1 : 0,
      c.subagentType ?? null,
    )
    db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
      `composerData:${c.id}`,
      JSON.stringify({
        _v: 18,
        composerId: c.id,
        name: c.name,
        modelConfig: { modelName: c.model ?? 'default' },
        subagentComposerIds: c.subagentIds ?? [],
        ...(c.parentId ? { subagentInfo: { parentComposerId: c.parentId } } : {}),
        trackedGitRepos: [{ repoPath: c.folder, branches: c.branch ? [{ name: c.branch }] : [] }],
      }),
    )
    for (const b of c.bubbles) {
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
        `bubbleId:${c.id}:${b.id}`,
        JSON.stringify({
          _v: 3,
          bubbleId: b.id,
          type: b.type,
          createdAt: b.createdAt,
          ...(b.text !== undefined ? { text: b.text } : {}),
          tokenCount: { inputTokens: 0, outputTokens: 0 },
          ...(b.completedAtMs !== undefined ? { completedAtMs: b.completedAtMs } : {}),
          ...(b.turnDurationMs !== undefined ? { turnDurationMs: b.turnDurationMs } : {}),
          ...(b.tool
            ? {
                toolFormerData: {
                  name: b.tool.name,
                  toolCallId: b.tool.callId ?? `${b.id}-call`,
                  status: b.tool.status ?? 'completed',
                  params: JSON.stringify(b.tool.params ?? {}),
                  ...(b.tool.result ? { result: JSON.stringify(b.tool.result) } : {}),
                  ...(b.tool.error ? { error: b.tool.error } : {}),
                  ...(b.tool.additionalData ? { additionalData: b.tool.additionalData } : {}),
                },
              }
            : {}),
        }),
      )
    }
  }
  db.close()
  return path
}
