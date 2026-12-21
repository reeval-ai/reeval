// Builds the sessions TUI's snapshots away from the process that draws it, so keys answer while a
// build runs. `reeval __sessions-builder` is a child the TUI starts once: each request scans the
// repository's transcripts, and builds a new snapshot only when that scan or the store changed
// something (or a minute went by, for what moves with the clock). The child keeps each session's
// events and the insights computed from them between builds (`session-data.ts`). Where no child can
// start (reeval run from its sources), builds run in the TUI's own process.
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { COMPILED, DIST_DIR, reevalCommand } from '../root.ts'
import { openSessionsDb } from './db.ts'
import { evidenceDbPath } from './evidence.ts'
import type { SessionsScope } from './period.ts'
import { applyRetention, type RetentionInfo, retentionInfo } from './retention.ts'
import { scanSessions } from './scan.ts'
import {
  type LoadedSessionSpec,
  loadSessionSpecs,
  type RepoSessionSpecs,
  selectSessionSpecs,
} from './spec-load.ts'
import { loadTuiSnapshot, type TuiSnapshot } from './tui-model.ts'
import type { SessionHarness } from './types.ts'

/** What every build of one TUI shares. */
export type BuilderInit = {
  dbPath: string
  harness?: SessionHarness
  /** `--spec`: a spec's name or path; another project evaluates all of its own specs. */
  specRef?: string
  /** The repository `--spec` names a spec in. */
  specRepoRoot: string
  /** Where a relative `--spec` path starts. */
  specCwd: string
  retention: RetentionInfo
}

export type BuildRequest = {
  repoRoot: string
  scope: SessionsScope
  compare: boolean
  versions: boolean
  /** Build even when nothing changed (`r`, a period or project switch). */
  force: boolean
}

type ToBuilder = { t: 'init'; init: BuilderInit } | { t: 'build'; id: number; req: BuildRequest }
type FromBuilder =
  | { t: 'built'; id: number; snapshot: TuiSnapshot | null }
  | { t: 'failed'; id: number; message: string }

/** Rebuilds at least this often while idle, for what moves with the clock (live sessions, today). */
const CLOCK_REBUILD_MS = 60_000
/** The TUI prunes expired sessions at most this often. */
const PRUNE_EVERY_MS = 86_400_000

/** One TUI's builds, kept between requests so an unchanged store isn't built again. */
export class SnapshotBuilds {
  private last = new Map<string, { stamp: string; at: number }>()
  private prunedAt = 0
  private readonly init: BuilderInit

  constructor(init: BuilderInit) {
    this.init = init
  }

  /** A new snapshot, or null when nothing it shows has changed since the last one for `req`. */
  async build(req: BuildRequest, nowMs = Date.now()): Promise<TuiSnapshot | null> {
    const { dbPath } = this.init
    const retention = this.retention(nowMs)
    this.prune(retention, nowMs)
    const repo = await loadSessionSpecs(req.repoRoot)
    const specRef = req.repoRoot === this.init.specRepoRoot ? this.init.specRef : undefined
    const specs = specRef
      ? await selectSessionSpecs(repo, req.repoRoot, specRef, this.init.specCwd)
      : repo.specs
    const scanned = scanSessions(req.repoRoot, {
      dbPath,
      cutoffMs: retention.cutoff === null ? null : Date.parse(retention.cutoff),
      bundle: repo.bundle,
    })
    const key = JSON.stringify([req.repoRoot, req.scope, req.compare, req.versions])
    const stamp = [storeStamp(dbPath, req.repoRoot), ...specStamp(specs, repo)].join('|')
    const prev = this.last.get(key)
    if (
      !req.force &&
      prev &&
      prev.stamp === stamp &&
      scanned.read === 0 &&
      scanned.hookReplaced === 0 &&
      nowMs - prev.at < CLOCK_REBUILD_MS
    ) {
      return null
    }
    const snapshot = loadTuiSnapshot({
      cwd: req.repoRoot,
      dbPath,
      scope: req.scope,
      compare: req.compare,
      versions: req.versions,
      nowMs,
      retention,
      scan: false,
      specs,
      bundle: repo.bundle,
      specErrors: repo.errors,
      ...(this.init.harness ? { harness: this.init.harness } : {}),
    })
    this.last.set(key, { stamp, at: nowMs })
    return snapshot
  }

  /** The retention cutoff moves with the clock; its days are the ones the TUI opened with. */
  private retention(nowMs: number): RetentionInfo {
    return retentionInfo(this.init.retention.days, nowMs)
  }

  private prune(retention: RetentionInfo, nowMs: number): void {
    if (!retention.cutoff || nowMs - this.prunedAt < PRUNE_EVERY_MS) return
    // `reeval sessions` pruned as it opened; this one is for a TUI left open past a day.
    if (this.prunedAt === 0) {
      this.prunedAt = nowMs
      return
    }
    this.prunedAt = nowMs
    if (!existsSync(this.init.dbPath)) return
    const db = openSessionsDb(this.init.dbPath)
    try {
      applyRetention(db, retention, evidenceDbPath(this.init.dbPath))
    } finally {
      db.close()
    }
  }
}

const specIds = new WeakMap<object, number>()
let nextSpecId = 1

/** What moves when a spec file is edited, added, removed or breaks (each import is a new object). */
function specStamp(specs: readonly LoadedSessionSpec[], repo: RepoSessionSpecs): string[] {
  const id = (spec: object) => {
    let n = specIds.get(spec)
    if (n === undefined) {
      n = nextSpecId++
      specIds.set(spec, n)
    }
    return n
  }
  return [
    ...specs.map((s) => `${s.file}#${id(s.spec)}`),
    ...repo.errors.map((e) => `${e.file}!${e.message}`),
  ]
}

/** What in the store moves when a session of `repoRoot` is stored, replaced or deleted. */
function storeStamp(dbPath: string, repoRoot: string): string {
  if (!existsSync(dbPath)) return 'none'
  let db: DatabaseSync | null = null
  try {
    db = openSessionsDb(dbPath)
    const s = db
      .prepare(
        `SELECT COUNT(*) AS n, MAX(updated_at) AS u, SUM(tool_calls) AS c, SUM(turns) AS t
         FROM sessions WHERE repo_root = ?`,
      )
      .get(repoRoot) as Record<string, unknown>
    const scans = db
      .prepare('SELECT COUNT(*) AS n, MAX(scanned_at) AS at FROM scan_sources WHERE repo_root = ?')
      .get(repoRoot) as Record<string, unknown>
    const repos = db.prepare('SELECT COUNT(DISTINCT repo_root) AS n FROM sessions').get() as {
      n: number
    }
    return [s.n, s.u, s.c, s.t, scans.n, scans.at, repos.n].join(',')
  } catch {
    return `unreadable:${Date.now()}`
  } finally {
    db?.close()
  }
}

export type SnapshotBuilder = {
  /** The snapshot for `req`, or null when nothing changed. Rejects when the build failed. */
  build(req: BuildRequest): Promise<TuiSnapshot | null>
  close(): void
}

/** Whether this reeval runs from its build, so `reeval __sessions-builder` runs the same code. */
function builderEntry(): string | null {
  const cli = join(DIST_DIR, 'cli.js')
  if (COMPILED) return cli
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(cli) ? cli : null
  } catch {
    return null
  }
}

/** Starts the TUI's builder: a child process where it can, else builds in this process. */
export function startSnapshotBuilder(init: BuilderInit): SnapshotBuilder {
  const entry = builderEntry()
  if (!entry) return inProcessBuilder(init)
  const [command, ...args] = reevalCommand(entry, ['__sessions-builder'], process.execArgv)
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(command, args, {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      windowsHide: true,
    })
  } catch {
    return inProcessBuilder(init)
  }
  const pending = new Map<
    number,
    { resolve: (s: TuiSnapshot | null) => void; reject: (e: Error) => void }
  >()
  let nextId = 1
  let dead: Error | null = null
  const fail = (error: Error) => {
    dead ??= error
    for (const p of pending.values()) p.reject(error)
    pending.clear()
  }
  child.on('message', (m: FromBuilder) => {
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    if (m.t === 'built') p.resolve(m.snapshot)
    else p.reject(new Error(m.message))
  })
  child.on('error', (error) => fail(error))
  child.on('exit', () => fail(new Error('the sessions builder exited')))
  // The child mustn't keep the TUI's process alive.
  child.unref()
  const channel = child as unknown as { channel?: { unref(): void } }
  channel.channel?.unref()
  const send = (message: ToBuilder) => child.send(message)
  send({ t: 'init', init })
  return {
    build(req) {
      if (dead) return Promise.reject(dead)
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        try {
          send({ t: 'build', id, req })
        } catch (error) {
          pending.delete(id)
          reject(error as Error)
        }
      })
    },
    close() {
      try {
        child.kill()
      } catch {}
    },
  }
}

function inProcessBuilder(init: BuilderInit): SnapshotBuilder {
  const builds = new SnapshotBuilds(init)
  let queue: Promise<unknown> = Promise.resolve()
  return {
    build(req) {
      // Let the TUI draw what it has before a build holds this thread; one build at a time.
      const next = queue.then(() =>
        new Promise<void>((resolve) => setImmediate(resolve)).then(() => builds.build(req)),
      )
      queue = next.catch(() => {})
      return next
    },
    close() {},
  }
}

/** `reeval __sessions-builder`: answers the TUI's build requests until its channel closes. */
export function runSnapshotBuilder(): void {
  if (!process.send) {
    console.error(
      "reeval __sessions-builder is the process the sessions TUI starts; it isn't a command.",
    )
    process.exit(2)
  }
  let builds: SnapshotBuilds | null = null
  let queue: Promise<void> = Promise.resolve()
  process.on('SIGINT', () => {})
  process.on('disconnect', () => process.exit(0))
  process.on('message', (m: ToBuilder) => {
    if (m.t === 'init') {
      builds = new SnapshotBuilds(m.init)
      return
    }
    const current = builds
    queue = queue.then(async () => {
      let reply: FromBuilder
      try {
        if (!current) throw new Error('the sessions builder got a build before its settings')
        reply = { t: 'built', id: m.id, snapshot: await current.build(m.req) }
      } catch (error) {
        reply = { t: 'failed', id: m.id, message: (error as Error).message }
      }
      process.send?.(reply, undefined, {}, () => {})
    })
  })
}
