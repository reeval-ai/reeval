// Spend and friction by git branch for `reeval sessions`, and yield: which sessions made commits
// that shipped to the default branch. Reads local git only (no GitHub API).
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { formatDuration, plural } from '../text.ts'
import { sessionThrash, type ThrashKind } from './insights.ts'
import { type CostTotalSource, costWithNote, formatCostUsd, totalCostSource } from './pricing.ts'
import type { NormalizedEvent, SessionCostSource, SessionRecord } from './types.ts'

/** A session's yield window runs from its start to its last activity plus this. */
export const YIELD_WINDOW_PAD_MS = 60 * 60 * 1000

export type YieldCategory = 'productive' | 'reverted' | 'abandoned' | 'ambiguous'

export const YIELD_CATEGORIES: readonly YieldCategory[] = [
  'productive',
  'reverted',
  'abandoned',
  'ambiguous',
]

/**
 * Whether a branch's work reached the default branch: `default_branch`, it is the default
 * branch; `squash_merged`, its net change matches a commit on the default branch by patch id;
 * `shipped`, a session on it made commits now on the default branch; `reverted`, its shipped
 * commits were reverted; `not_shipped`, none of that; `unknown`, no branch or no git history.
 */
export type BranchShipStatus =
  | 'default_branch'
  | 'squash_merged'
  | 'shipped'
  | 'reverted'
  | 'not_shipped'
  | 'unknown'

/** Totals for the sessions that started on one branch. */
export type BranchStat = {
  /** The branch the sessions started on; null when none was recorded (detached HEAD, no git). */
  branch: string | null
  sessions: number
  /** Of `sessions`, the ones run in a linked git worktree. */
  worktreeSessions: number
  turns: number
  /** Sum of the sessions' active times, over those whose time is known. */
  activeMs: number
  /** Sessions whose active time is unknown, which `activeMs` leaves out. */
  activeTimeUnknown: number
  /** Input, output, cache-read and cache-write tokens. */
  tokens: number
  /** Sessions whose tokens are unknown (Cursor without its usage export), left out of `tokens`. */
  tokensUnknown: number
  /** Sum over the priced sessions. */
  costUsd: number | null
  costSource: CostTotalSource | null
  /** Sessions with no cost, which `costUsd` leaves out. */
  costUnknown: number
  toolCalls: number
  /** Friction: failed tool calls. */
  toolErrors: number
  toolErrorRatePct: number
  /** Thrash found in the sessions: retry loops, edit/fail cycles and unchanged re-reads. */
  thrash: Record<ThrashKind, number>
  firstStartedAt: string
  lastStartedAt: string
  /** Sessions per yield category; all zero without git history. */
  yield: Record<YieldCategory, number>
  shipped: BranchShipStatus
  /** Most recent first. */
  sessionIds: string[]
}

/** One session's yield. */
export type SessionYield = {
  sessionId: string
  branch: string | null
  title: string | null
  category: YieldCategory
  /** Commits credited to the session. */
  commits: number
  /** Of those, the ones on the default branch. */
  commitsOnDefault: number
  /** Credited commits, oldest first. */
  commitShas: string[]
  /** `squash_merge` when its branch's squash merge moved it to productive. */
  rescuedBy: 'squash_merge' | null
  costUsd: number | null
  costSource: SessionCostSource | null
}

export type YieldBucket = {
  sessions: number
  /** Sum over the priced sessions. */
  costUsd: number | null
  costSource: CostTotalSource | null
  /** Sessions with no cost, which `costUsd` leaves out. */
  costUnknown: number
  /** Share of the priced sessions' cost; 0 when none is priced. */
  costPct: number
}

export type YieldReport = {
  method: {
    attribution: 'timestamp-window'
    windowPadMs: number
    /** The rules, in words. */
    rules: string[]
  }
  defaultBranch: string
  summary: Record<YieldCategory | 'total', YieldBucket>
  /** Most recent first. */
  sessions: SessionYield[]
}

export type BranchesReport = {
  /** Which branch reeval records per session: the one it started on. */
  branchRecorded: 'start'
  notes: string[]
  /** Highest cost first. */
  branches: BranchStat[]
  /** Null without git history or a default branch to compare against (see `notes`). */
  yield: YieldReport | null
}

export const YIELD_RULES: readonly string[] = [
  'Only your commits count: the author or committer email is `git config user.email`, or a local reflog records the commit being made.',
  "Your commits on local and remote-tracking branches, and on deleted branches up to their last tip in HEAD's reflog, are matched to sessions by author time.",
  'Copies of a commit with the same patch id and author time (a rebase merge or a cherry-pick) count once, as the copy on the default branch.',
  `A session's window runs from its start to its last activity plus ${formatDuration(YIELD_WINDOW_PAD_MS)}.`,
  'Each commit is credited to at most one session: the tightest window holding it, then the earlier start, then the lower session id.',
  "When a branch's reflog shows the commit was made on it, sessions that started on that branch are preferred.",
  'productive: a credited commit is on the default branch.',
  'reverted: at least half of the credited commits on the default branch were reverted ("This reverts commit <sha>").',
  'ambiguous: no commits, but its window held a commit another session was credited with.',
  'abandoned: otherwise.',
  "A squash merge counts as shipped: an abandoned or ambiguous session is productive when its branch has commits of your own, the branch's net change since its merge base has the patch id of a commit on the default branch, and one of those own commits was made in the session's window. A deleted branch is read at its last tip in HEAD's reflog.",
]

export const BRANCH_RECORDED_NOTE =
  'reeval records the branch each session started on, so a session that switched branches counts toward its start branch.'

// --- Git ------------------------------------------------------------------------------------

/** One commit in the yield window. */
export type YieldCommit = {
  sha: string
  authoredMs: number
  onDefault: boolean
  reverted: boolean
  /** The branch a local reflog recorded the commit being made on, when one did. */
  madeOn: string | null
}

/** What one tip of a session's branch shows about its work landing as a squash merge. */
export type BranchTip = {
  /** The ref, or the commit HEAD's reflog last recorded on the branch when no local ref is left. */
  ref: string
  /** Patch id of the tip's net change since its merge base with the default branch; null when it changes nothing. */
  netPatchId: string | null
  /** Author times of your commits on it that are not on the default branch. */
  ownCommitMs: number[]
}

export type YieldGit = {
  defaultBranch: string
  /** Your commits in the window, one per change (see {@link YIELD_RULES}). */
  commits: YieldCommit[]
  /** Patch ids of the default branch's commits in the window. */
  defaultPatchIds: ReadonlySet<string>
  /** Tips per session branch name: local, remote-tracking, and a deleted branch's last reflog tip. */
  tips: ReadonlyMap<string, BranchTip[]>
}

const GIT_MAX_BUFFER = 256 * 1024 * 1024

function runGit(cwd: string, args: readonly string[], input?: string): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      ...(input === undefined ? {} : { input }),
    }).trim()
  } catch {
    return null
  }
}

const lines = (out: string | null): string[] => (out ? out.split('\n').filter(Boolean) : [])

/** The default branch (`origin/HEAD`, else `main` or `master`) and the refs that hold it. */
function findDefaultBranch(cwd: string): { name: string; refs: string[] } | null {
  const remoteHead = runGit(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  const names = remoteHead ? [remoteHead.replace(/^refs\/remotes\/origin\//, '')] : []
  names.push('main', 'master')
  for (const name of names) {
    const refs = [`refs/heads/${name}`, `refs/remotes/origin/${name}`].filter(
      (ref) => runGit(cwd, ['rev-parse', '--verify', '--quiet', ref]) !== null,
    )
    if (refs.length) return { name, refs }
  }
  return null
}

/** The branch name a ref stands for: `refs/heads/x` and `refs/remotes/<remote>/x` are both `x`. */
function branchOfRef(ref: string): string | null {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  const remote = /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref)
  return remote?.[1] && remote[1] !== 'HEAD' ? remote[1] : null
}

/** A reflog subject for a commit made locally. */
const MADE_SUBJECT = /^(commit|cherry-pick)\b/

/** Patch ids by commit sha, or by `<base>..<tip>` for a net change; null when there is no diff. */
const patchIdCache = new Map<string, string | null>()
const PATCH_ID_CACHE_SIZE = 50_000

function cachePatchId(key: string, id: string | null): void {
  if (patchIdCache.size >= PATCH_ID_CACHE_SIZE) patchIdCache.clear()
  patchIdCache.set(key, id)
}

/** Diffs without context lines, so a change's patch id holds after nearby lines move on. */
const DIFF_ARGS = ['-U0', '--no-color', '--no-ext-diff', '--no-renames']

/** `git patch-id --stable` of each of `shas`, computing only the ones not seen before. */
function commitPatchIds(cwd: string, shas: readonly string[]): Map<string, string> {
  const missing = [...new Set(shas)].filter((sha) => !patchIdCache.has(sha))
  if (missing.length) {
    const log = runGit(
      cwd,
      ['log', '--no-walk=unsorted', '--stdin', '--format=commit %H', '-p', ...DIFF_ARGS],
      `${missing.join('\n')}\n`,
    )
    const found = new Map<string, string>()
    if (log) {
      for (const line of lines(runGit(cwd, ['patch-id', '--stable'], `${log}\n`))) {
        const [id, sha] = line.split(' ')
        if (id && sha) found.set(sha, id)
      }
    }
    for (const sha of missing) cachePatchId(sha, found.get(sha) ?? null)
  }
  const out = new Map<string, string>()
  for (const sha of shas) {
    const id = patchIdCache.get(sha)
    if (id) out.set(sha, id)
  }
  return out
}

/** `git patch-id --stable` of the change from `base` to `tip`; null when there is none. */
function netPatchId(cwd: string, base: string, tip: string): string | null {
  const key = `${base}..${tip}`
  if (!patchIdCache.has(key)) {
    const diff = runGit(cwd, ['diff', ...DIFF_ARGS, base, tip])
    const out = diff ? runGit(cwd, ['patch-id', '--stable'], `${diff}\n`) : null
    cachePatchId(key, out?.split(' ')[0] || null)
  }
  return patchIdCache.get(key) ?? null
}

/** The HEADs whose reflogs to read: this checkout's and each linked worktree's. */
function headRefs(cwd: string): string[] {
  const common = runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  let ids: string[] = []
  try {
    ids = common ? readdirSync(join(common, 'worktrees')) : []
  } catch {
    ids = []
  }
  return ['HEAD', ...ids.map((id) => `worktrees/${id}/HEAD`)]
}

const DETACHED = /^[0-9a-f]{7,64}$/

/**
 * Walks each HEAD's reflog newest first from the branch it is on now, so every entry gets the
 * branch HEAD was on: the commits made on each branch, and each branch's last recorded tip.
 */
function readHeadReflogs(cwd: string): {
  madeOn: Map<string, string>
  made: Set<string>
  lastTip: Map<string, string>
} {
  const madeOn = new Map<string, string>()
  const made = new Set<string>()
  const lastTip = new Map<string, string>()
  for (const head of headRefs(cwd)) {
    let current = runGit(cwd, ['symbolic-ref', '--quiet', '--short', head]) || null
    let rebasing: string | null = null
    for (const line of lines(runGit(cwd, ['log', '-g', head, '--format=%H%x1f%gs']))) {
      const [sha, subject] = line.split('\x1f')
      if (!sha || subject === undefined) continue
      const finish = /^rebase(?: -i)? \(finish\): returning to refs\/heads\/(.+)$/.exec(subject)
      if (finish?.[1]) current = finish[1]
      if (current !== null && !lastTip.has(current)) lastTip.set(current, sha)
      if (MADE_SUBJECT.test(subject)) {
        made.add(sha)
        if (current !== null && !madeOn.has(sha)) madeOn.set(sha, current)
      }
      // Older entries belong to the branch HEAD was on before this one.
      const checkout = /^checkout: moving from (.+) to .+$/.exec(subject)
      if (checkout?.[1]) current = DETACHED.test(checkout[1]) ? null : checkout[1]
      else if (finish) {
        rebasing = current
        current = null
      } else if (/^rebase(?: -i)? \(start\)/.test(subject)) current = rebasing
    }
  }
  return { madeOn, made, lastTip }
}

/**
 * Reads what yield needs from the repository at `cwd`: your commits authored since `sinceMs`,
 * the default branch's patch ids, reverts, reflog branches, and the tips of `branches`. Null when
 * `cwd` isn't in a git repository or no default branch is found.
 */
export function readYieldGit(
  cwd: string,
  sinceMs: number,
  branches: ReadonlySet<string>,
): YieldGit | null {
  if (runGit(cwd, ['rev-parse', '--git-dir']) === null) return null
  const def = findDefaultBranch(cwd)
  if (!def) return null
  const since = `--since=${new Date(sinceMs).toISOString()}`
  const me = runGit(cwd, ['config', 'user.email'])?.toLowerCase() || null

  const head = readHeadReflogs(cwd)
  const made = head.made
  const madeOn = new Map<string, string>()
  for (const line of lines(runGit(cwd, ['log', '-g', '--branches', '--format=%H%x1f%gD%x1f%gs']))) {
    const [sha, selector, subject] = line.split('\x1f')
    if (!sha || !selector || !subject || !MADE_SUBJECT.test(subject)) continue
    made.add(sha)
    const branch = selector.replace(/@\{\d+\}$/, '').replace(/^refs\/heads\//, '')
    if (!madeOn.has(sha)) madeOn.set(sha, branch)
  }
  for (const [sha, branch] of head.madeOn) if (!madeOn.has(sha)) madeOn.set(sha, branch)
  const isMine = (sha: string, authorEmail = '', committerEmail = ''): boolean =>
    made.has(sha) ||
    (me !== null && (authorEmail.toLowerCase() === me || committerEmail.toLowerCase() === me))

  // Committer time is at or after author time, so `--since` (committer time) keeps every commit
  // authored in the window.
  const defaultShas = new Set(lines(runGit(cwd, ['log', since, '--format=%H', ...def.refs])))

  const revertedShas = new Set<string>()
  const bodies = runGit(cwd, [
    'log',
    '--branches',
    '--remotes',
    since,
    '--grep=^This reverts commit',
    '--format=%B',
  ])
  for (const m of (bodies ?? '').matchAll(/This reverts commit ([0-9a-f]{7,64})/g)) {
    revertedShas.add((m[1] as string).toLowerCase())
  }
  const wasReverted = (sha: string) =>
    revertedShas.has(sha) ||
    [...revertedShas].some((r) => r.length < sha.length && sha.startsWith(r))

  const localBranches = new Set(
    lines(runGit(cwd, ['for-each-ref', 'refs/heads', '--format=%(refname:short)'])),
  )
  // A deleted branch's commits stay reachable from its last tip in HEAD's reflog.
  const goneTips = new Map(
    [...head.lastTip].filter(([branch]) => !localBranches.has(branch) && branch !== def.name),
  )

  const found: YieldCommit[] = []
  const commitLog = runGit(
    cwd,
    ['log', '--branches', '--remotes', '--stdin', since, '--format=%H%x1f%at%x1f%ae%x1f%ce'],
    `${[...new Set(goneTips.values())].join('\n')}\n`,
  )
  for (const line of lines(commitLog)) {
    const [sha, at, authorEmail, committerEmail] = line.split('\x1f')
    const authoredMs = Number(at) * 1000
    if (!sha || !Number.isFinite(authoredMs) || authoredMs < sinceMs) continue
    if (!isMine(sha, authorEmail, committerEmail)) continue
    found.push({
      sha,
      authoredMs,
      onDefault: defaultShas.has(sha),
      reverted: wasReverted(sha),
      madeOn: madeOn.get(sha) ?? null,
    })
  }

  const patchIds = commitPatchIds(cwd, [...found.map((c) => c.sha), ...defaultShas])
  const defaultPatchIds = new Set(
    [...defaultShas].map((sha) => patchIds.get(sha)).filter((id): id is string => !!id),
  )

  const candidates: Array<{ branch: string; ref: string; tip: string }> = []
  for (const line of lines(
    runGit(cwd, [
      'for-each-ref',
      'refs/heads',
      'refs/remotes',
      '--format=%(refname) %(objectname)',
    ]),
  )) {
    const [ref, tip] = line.split(' ')
    const branch = ref ? branchOfRef(ref) : null
    if (ref && tip && branch) candidates.push({ branch, ref, tip })
  }
  for (const [branch, tip] of goneTips) candidates.push({ branch, ref: tip, tip })

  const tips = new Map<string, BranchTip[]>()
  for (const { branch, ref, tip } of candidates) {
    if (branch === def.name || !branches.has(branch)) continue
    const ownCommitMs = lines(
      runGit(cwd, ['log', '--format=%H%x1f%at%x1f%ae%x1f%ce', tip, '--not', ...def.refs]),
    )
      .map((l) => l.split('\x1f'))
      .filter(([sha, , ae, ce]) => !!sha && isMine(sha, ae, ce))
      .map(([, at]) => Number(at) * 1000)
    if (!ownCommitMs.length) continue
    const base = runGit(cwd, ['merge-base', tip, ...def.refs])
    const list = tips.get(branch) ?? []
    list.push({ ref, netPatchId: base ? netPatchId(cwd, base, tip) : null, ownCommitMs })
    tips.set(branch, list)
  }

  return {
    defaultBranch: def.name,
    commits: dedupeCopies(found, patchIds),
    defaultPatchIds,
    tips,
  }
}

/**
 * Keeps one commit per change: copies with the same patch id and author time (a rebase merge or a
 * cherry-pick) become the default branch's copy, keeping the reflog branch of the original.
 */
function dedupeCopies(
  commits: readonly YieldCommit[],
  patchIds: ReadonlyMap<string, string>,
): YieldCommit[] {
  const out: YieldCommit[] = []
  const groups = new Map<string, YieldCommit[]>()
  for (const c of commits) {
    const id = patchIds.get(c.sha)
    if (!id) {
      out.push(c)
      continue
    }
    const key = `${id} ${c.authoredMs}`
    const group = groups.get(key) ?? []
    group.push(c)
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    const onDefault = group.filter((c) => c.onDefault)
    const kept = onDefault[0]
    if (!kept || onDefault.length === group.length) {
      out.push(...group)
      continue
    }
    out.push({
      ...kept,
      madeOn: group.find((c) => !c.onDefault && c.madeOn)?.madeOn ?? kept.madeOn,
      reverted: onDefault.some((c) => c.reverted),
    })
  }
  return out
}

/** Recent yield reads per repository and window, reused while refs and HEADs stay the same. */
const yieldGitCache = new Map<string, { state: string; git: YieldGit | null }>()
const YIELD_GIT_CACHE_SIZE = 4

function readYieldGitCached(
  cwd: string,
  sinceMs: number,
  branches: ReadonlySet<string>,
): YieldGit | null {
  const refs = runGit(cwd, [
    'for-each-ref',
    'refs/heads',
    'refs/remotes',
    '--format=%(refname) %(objectname)',
  ])
  if (refs === null) return null
  const state = `${refs}\n${runGit(cwd, ['worktree', 'list', '--porcelain']) ?? ''}`
  const key = JSON.stringify([cwd, sinceMs, [...branches].sort()])
  const cached = yieldGitCache.get(key)
  if (cached?.state === state) return cached.git
  const git = readYieldGit(cwd, sinceMs, branches)
  yieldGitCache.delete(key)
  yieldGitCache.set(key, { state, git })
  if (yieldGitCache.size > YIELD_GIT_CACHE_SIZE) {
    yieldGitCache.delete(yieldGitCache.keys().next().value as string)
  }
  return git
}

// --- Attribution ----------------------------------------------------------------------------

type Window = { sessionId: string; branch: string | null; start: number; end: number }

function sessionWindow(s: SessionRecord): Window | null {
  const start = Date.parse(s.startedAt)
  if (!Number.isFinite(start)) return null
  const ended = s.endedAt ? Date.parse(s.endedAt) : start
  const last = Number.isFinite(ended) ? Math.max(start, ended) : start
  return { sessionId: s.sessionId, branch: s.gitBranch, start, end: last + YIELD_WINDOW_PAD_MS }
}

const tighter = (a: Window, b: Window): Window => {
  const spanA = a.end - a.start
  const spanB = b.end - b.start
  if (spanA !== spanB) return spanA < spanB ? a : b
  if (a.start !== b.start) return a.start < b.start ? a : b
  return a.sessionId < b.sessionId ? a : b
}

/** Credits each commit to at most one session; see {@link YIELD_RULES}. */
function attributeCommits(
  windows: readonly Window[],
  commits: readonly YieldCommit[],
): { credited: Map<string, YieldCommit[]>; lostCandidacy: Set<string> } {
  const credited = new Map<string, YieldCommit[]>()
  const lostCandidacy = new Set<string>()
  for (const commit of [...commits].sort((a, b) => a.authoredMs - b.authoredMs)) {
    let candidates = windows.filter(
      (w) => commit.authoredMs >= w.start && commit.authoredMs <= w.end,
    )
    if (commit.madeOn) {
      const onBranch = candidates.filter((w) => w.branch === commit.madeOn)
      if (onBranch.length) candidates = onBranch
    }
    if (!candidates.length) continue
    const owner = candidates.reduce(tighter)
    for (const c of candidates) if (c !== owner) lostCandidacy.add(c.sessionId)
    const list = credited.get(owner.sessionId) ?? []
    list.push(commit)
    credited.set(owner.sessionId, list)
  }
  return { credited, lostCandidacy }
}

function categorize(commits: readonly YieldCommit[], lost: boolean): YieldCategory {
  if (!commits.length) return lost ? 'ambiguous' : 'abandoned'
  const onDefault = commits.filter((c) => c.onDefault)
  const reverted = onDefault.filter((c) => c.reverted).length
  if (reverted > 0 && reverted >= onDefault.length / 2) return 'reverted'
  return onDefault.length > 0 ? 'productive' : 'abandoned'
}

/** Whether a branch tip shows a squash merge: your own commits, and its net change as one commit on the default branch. */
const squashMerged = (tip: BranchTip, git: YieldGit): boolean =>
  tip.ownCommitMs.length > 0 && tip.netPatchId !== null && git.defaultPatchIds.has(tip.netPatchId)

function shippedBySquash(w: Window, git: YieldGit): boolean {
  if (!w.branch || w.branch === git.defaultBranch) return false
  return (git.tips.get(w.branch) ?? []).some(
    (tip) => squashMerged(tip, git) && tip.ownCommitMs.some((ms) => ms >= w.start && ms <= w.end),
  )
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4

function bucket(sessions: readonly SessionYield[], pricedTotal: number): YieldBucket {
  const priced = sessions.filter((s) => s.costUsd !== null)
  const cost = priced.reduce((acc, s) => acc + (s.costUsd ?? 0), 0)
  return {
    sessions: sessions.length,
    costUsd: priced.length ? round4(cost) : null,
    costSource: totalCostSource(priced.map((s) => s.costSource)),
    costUnknown: sessions.length - priced.length,
    costPct: pricedTotal > 0 ? Math.round((cost / pricedTotal) * 1000) / 10 : 0,
  }
}

/** Classifies each session as productive, reverted, abandoned or ambiguous against `git`. */
export function computeYield(sessions: readonly SessionRecord[], git: YieldGit): YieldReport {
  const windows = sessions.map(sessionWindow).filter((w): w is Window => w !== null)
  const windowById = new Map(windows.map((w) => [w.sessionId, w]))
  const { credited, lostCandidacy } = attributeCommits(windows, git.commits)

  const items: SessionYield[] = [...sessions]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map((s) => {
      const commits = credited.get(s.sessionId) ?? []
      let category = categorize(commits, lostCandidacy.has(s.sessionId))
      let rescuedBy: SessionYield['rescuedBy'] = null
      const w = windowById.get(s.sessionId)
      if ((category === 'abandoned' || category === 'ambiguous') && w && shippedBySquash(w, git)) {
        category = 'productive'
        rescuedBy = 'squash_merge'
      }
      return {
        sessionId: s.sessionId,
        branch: s.gitBranch,
        title: s.title ?? null,
        category,
        commits: commits.length,
        commitsOnDefault: commits.filter((c) => c.onDefault).length,
        commitShas: commits.map((c) => c.sha),
        rescuedBy,
        costUsd: s.costUsd,
        costSource: s.costUsd !== null ? (s.costSource ?? 'recorded') : null,
      }
    })

  const pricedTotal = items.reduce((acc, s) => acc + (s.costUsd ?? 0), 0)
  const summary = Object.fromEntries([
    ...YIELD_CATEGORIES.map((c) => [
      c,
      bucket(
        items.filter((s) => s.category === c),
        pricedTotal,
      ),
    ]),
    ['total', bucket(items, pricedTotal)],
  ]) as YieldReport['summary']

  return {
    method: {
      attribution: 'timestamp-window',
      windowPadMs: YIELD_WINDOW_PAD_MS,
      rules: [...YIELD_RULES],
    },
    defaultBranch: git.defaultBranch,
    summary,
    sessions: items,
  }
}

// --- By branch ------------------------------------------------------------------------------

const sessionTokens = (s: SessionRecord): number =>
  s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens

function shipStatus(
  branch: string | null,
  sessions: readonly SessionYield[],
  git: YieldGit | null,
): BranchShipStatus {
  if (branch === null || git === null) return 'unknown'
  if (branch === git.defaultBranch) return 'default_branch'
  if ((git.tips.get(branch) ?? []).some((tip) => squashMerged(tip, git))) return 'squash_merged'
  if (sessions.some((s) => s.category === 'productive')) return 'shipped'
  if (sessions.some((s) => s.category === 'reverted')) return 'reverted'
  return 'not_shipped'
}

/**
 * Groups sessions by the branch they started on, with spend, friction, thrash and yield per
 * branch. `repoRoot` is the main checkout, where git runs for every worktree's sessions.
 */
export function buildBranchesReport(input: {
  repoRoot: string
  sessions: readonly SessionRecord[]
  eventsBySession: ReadonlyMap<string, readonly NormalizedEvent[]>
  /** Reads git; defaults to the repository at `repoRoot`. Tests pass a fixed history. */
  readGit?: (sinceMs: number, branches: ReadonlySet<string>) => YieldGit | null
}): BranchesReport {
  const { sessions } = input
  const notes = [BRANCH_RECORDED_NOTE]
  let yieldReport: YieldReport | null = null
  let git: YieldGit | null = null
  if (sessions.length) {
    const starts = sessions.map((s) => Date.parse(s.startedAt)).filter(Number.isFinite)
    const sinceMs = starts.length ? Math.min(...starts) : Date.now()
    const branches = new Set(sessions.map((s) => s.gitBranch).filter((b): b is string => !!b))
    git = (input.readGit ?? ((since, b) => readYieldGitCached(input.repoRoot, since, b)))(
      sinceMs,
      branches,
    )
    if (git) yieldReport = computeYield(sessions, git)
    else {
      notes.push(
        'No yield: the repository has no git history or no default branch (origin/HEAD, main or master).',
      )
    }
  }
  const yieldById = new Map(yieldReport?.sessions.map((s) => [s.sessionId, s]))

  const groups = new Map<string | null, SessionRecord[]>()
  for (const s of sessions) {
    const list = groups.get(s.gitBranch) ?? []
    list.push(s)
    groups.set(s.gitBranch, list)
  }

  const branches: BranchStat[] = [...groups].map(([branch, list]) => {
    const sorted = [...list].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    const priced = list.filter((s) => s.costUsd !== null)
    const known = list.filter((s) => s.usageSource !== 'none')
    const toolCalls = list.reduce((acc, s) => acc + s.toolCalls, 0)
    const toolErrors = list.reduce((acc, s) => acc + s.toolErrors, 0)
    const thrash: Record<ThrashKind, number> = { retry_loop: 0, edit_fail_cycle: 0, reread: 0 }
    for (const s of list) {
      for (const hit of sessionThrash(s.sessionId, input.eventsBySession.get(s.sessionId) ?? [])) {
        thrash[hit.kind]++
      }
    }
    const yields = list.map((s) => yieldById.get(s.sessionId)).filter((y) => y !== undefined)
    const counts = Object.fromEntries(
      YIELD_CATEGORIES.map((c) => [c, yields.filter((y) => y.category === c).length]),
    ) as Record<YieldCategory, number>
    return {
      branch,
      sessions: list.length,
      worktreeSessions: list.filter((s) => !!s.worktreePath && s.worktreePath !== s.repoRoot)
        .length,
      turns: list.reduce((acc, s) => acc + s.turns, 0),
      activeMs: list.reduce((acc, s) => acc + (s.durationMs ?? 0), 0),
      activeTimeUnknown: list.filter((s) => s.durationMs === null).length,
      tokens: known.reduce((acc, s) => acc + sessionTokens(s), 0),
      tokensUnknown: list.length - known.length,
      costUsd: priced.length ? round4(priced.reduce((acc, s) => acc + (s.costUsd ?? 0), 0)) : null,
      costSource: totalCostSource(priced.map((s) => s.costSource ?? 'recorded')),
      costUnknown: list.length - priced.length,
      toolCalls,
      toolErrors,
      toolErrorRatePct: toolCalls > 0 ? Math.round((toolErrors / toolCalls) * 1000) / 10 : 0,
      thrash,
      firstStartedAt: (sorted[sorted.length - 1] as SessionRecord).startedAt,
      lastStartedAt: (sorted[0] as SessionRecord).startedAt,
      yield: counts,
      shipped: shipStatus(branch, yields, git),
      sessionIds: sorted.map((s) => s.sessionId),
    }
  })
  branches.sort(
    (a, b) =>
      (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
      b.tokens - a.tokens ||
      b.lastStartedAt.localeCompare(a.lastStartedAt),
  )

  return { branchRecorded: 'start', notes, branches, yield: yieldReport }
}

// --- Formatting -----------------------------------------------------------------------------

export const SHIP_LABELS: Record<BranchShipStatus, string> = {
  default_branch: 'default',
  squash_merged: 'squashed',
  shipped: 'shipped',
  reverted: 'reverted',
  not_shipped: 'no',
  unknown: '—',
}

const compactNum = (n: number): string =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e4
        ? `${(n / 1e3).toFixed(1)}K`
        : n.toLocaleString('en-US')

export const branchLabel = (branch: string | null): string => branch ?? '(no branch)'

/** A total's cost, its source, and how many sessions it leaves out for having no cost. */
type CostTotal = {
  costUsd: number | null
  costSource: CostTotalSource | null
  costUnknown?: number
}

/**
 * A cost for a table cell: `$1.234`, `~` in front when estimated, `*` after when part estimated,
 * `+` after when sessions with no cost are left out; `—` with no cost. {@link costMarkNotes} says
 * what the marks mean.
 */
export const branchCost = (t: CostTotal): string =>
  t.costUsd === null
    ? '—'
    : `${formatCostUsd(t.costUsd, t.costSource)}${t.costSource === 'mixed' ? '*' : ''}${t.costUnknown ? '+' : ''}`

/** A cost in words: `$1.234 (part estimated from tokens), 1 session with no cost left out`. */
export const branchCostWithNote = (t: CostTotal): string =>
  `${t.costUsd === null ? 'no cost' : costWithNote(t.costUsd, t.costSource)}${
    t.costUsd !== null && t.costUnknown
      ? `, ${plural(t.costUnknown, 'session')} with no cost left out`
      : ''
  }`

/** What the `*` and `+` of {@link branchCost} mean, for the marks `costs` use. */
export function costMarkNotes(costs: readonly CostTotal[]): string[] {
  const priced = costs.filter((t) => t.costUsd !== null)
  return [
    ...(priced.some((t) => t.costSource === 'mixed') ? ['* part estimated from tokens'] : []),
    ...(priced.some((t) => t.costUnknown) ? ['+ leaves out sessions with no cost'] : []),
  ]
}

export const thrashTotal = (b: BranchStat): number =>
  b.thrash.retry_loop + b.thrash.edit_fail_cycle + b.thrash.reread

/** The by-branch table for the text and Markdown reports. */
export function branchTable(r: BranchesReport): {
  headers: string[]
  rows: string[][]
  align: Array<'left' | 'right'>
  /** What the cost marks in `rows` mean. */
  notes: string[]
} {
  return {
    notes: costMarkNotes(r.branches),
    headers: [
      'Branch',
      'Sessions',
      'Turns',
      'Active',
      'Tokens',
      'Cost',
      'Errors',
      'Thrash',
      'Shipped',
    ],
    align: ['left', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'left'],
    rows: r.branches.map((b) => [
      branchLabel(b.branch),
      `${b.sessions}${b.worktreeSessions ? ` (${b.worktreeSessions} wt)` : ''}`,
      b.turns.toLocaleString('en-US'),
      formatDuration(b.activeMs),
      `${compactNum(b.tokens)}${b.tokensUnknown ? '+' : ''}`,
      branchCost(b),
      `${b.toolErrors} (${b.toolErrorRatePct}%)`,
      String(thrashTotal(b)),
      SHIP_LABELS[b.shipped],
    ]),
  }
}

/** One line per yield category, then the method. */
export function yieldLines(y: YieldReport): string[] {
  const label: Record<YieldCategory, string> = {
    productive: 'shipped to the default branch',
    reverted: 'shipped, then reverted',
    abandoned: 'no commits, or none that shipped',
    ambiguous: 'lost their commits to a tighter session',
  }
  return [
    ...YIELD_CATEGORIES.map((c) => {
      const b = y.summary[c]
      const rescued =
        c === 'productive' ? y.sessions.filter((s) => s.rescuedBy === 'squash_merge').length : 0
      return `${c.padEnd(11)} ${branchCost(b).padStart(9)} (${b.costPct}%)  ${plural(b.sessions, 'session')} ${label[c]}${rescued ? `, ${rescued} through a squash merge` : ''}`
    }),
    ...costMarkNotes(YIELD_CATEGORIES.map((c) => y.summary[c])),
    `Method: timestamp window against ${y.defaultBranch}, local git only (see yield.method in --json).`,
  ]
}
