// Context snapshotter: scans repo rules, skills, MCP configs, and spec-declared lazy doc bundles.
// Stores hashes, byte/line counts, and eager/lazy token estimates only — never file contents.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import picomatch from 'picomatch'
import { parse as parseYaml } from 'yaml'
import { sha256 } from '../ids.ts'
import { readsSkill } from './harness-profile.ts'
import { type GitCheckout, readCheckoutHead, resolveCheckout } from './paths.ts'
import type {
  ContextFileKind,
  ContextFileSnapshot,
  ContextSnapshot,
  SessionHarness,
} from './types.ts'

/** Calibrated character-to-token divisor validated on real coding-agent markdown bundles. */
const CHARS_PER_TOKEN = 3.8

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.reeval',
  '.yarn',
  'dist',
  'build',
  'Pods',
  '.next',
  '.turbo',
  'coverage',
])

const MAX_SCAN_FILES = 1000
const MAX_LINK_DEPTH = 2

const CLAUDE_MD_FILES = new Set(['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'])
const CLAUDE_AGENTS_FILES = new Set(['AGENTS.md', '.claude/AGENTS.md'])

export function estimateTokens(chars: number): number {
  if (chars <= 0) return 0
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

/** Lazy tokens available from one context file for a specific harness (0 if eagerly loaded by it). */
export function harnessLazyTokens(
  file: Pick<
    ContextFileSnapshot,
    'kind' | 'eagerTokensClaude' | 'eagerTokensCursor' | 'lazyTokens'
  >,
  harness: SessionHarness,
): number {
  if (file.kind === 'mcp') return 0
  if (file.kind === 'rules' || file.kind === 'doc' || file.kind === 'spec_doc') {
    const eager = harness === 'claude-code' ? file.eagerTokensClaude : file.eagerTokensCursor
    if (eager > 0) return 0
  }
  return file.lazyTokens
}

/** Total lazy tokens available across a snapshot's files for a specific harness. */
export function snapshotLazyTokensForHarness(
  files: readonly Pick<
    ContextFileSnapshot,
    'kind' | 'eagerTokensClaude' | 'eagerTokensCursor' | 'lazyTokens'
  >[],
  harness: SessionHarness,
): number {
  let total = 0
  for (const file of files) total += harnessLazyTokens(file, harness)
  return total
}

/** Extracts leading YAML frontmatter (`--- ... ---`) and body without retaining content. */
function splitFrontmatter(text: string): {
  frontmatterRaw: string
  frontmatter: Record<string, unknown> | null
  body: string
} {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(clean)
  if (!match) return { frontmatterRaw: '', frontmatter: null, body: clean }
  const frontmatterRaw = match[0]
  const body = clean.slice(frontmatterRaw.length)
  try {
    const parsed = parseYaml(match[1] ?? '')
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    return { frontmatterRaw, frontmatter: obj as Record<string, unknown> | null, body }
  } catch {
    return { frontmatterRaw, frontmatter: null, body }
  }
}

function parseGlobs(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const list = value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return list.length ? list : undefined
  }
  if (Array.isArray(value)) {
    const list = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    return list.length ? list : undefined
  }
  return undefined
}

/**
 * The files a snapshot reads: a checkout's working tree, or one commit's tree. Paths are
 * POSIX and relative to the checkout root.
 */
export type ContextTree = {
  isFile(rel: string): boolean
  read(rel: string): Buffer | null
  /**
   * Visits the files under `dirRel` (`''` for the root) in path order, skipping ignored
   * directories, until `visit` returns false.
   */
  walk(dirRel: string, visit: (rel: string) => boolean): void
}

const isIgnoredPath = (rel: string) => rel.split('/').some((seg) => IGNORED_DIRS.has(seg))

/** The working tree under `root`, read from disk. */
export function workingTree(root: string): ContextTree {
  const walk = (dirRel: string, visit: (rel: string) => boolean): boolean => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(join(root, dirRel), { withFileTypes: true })
    } catch {
      return true
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        if (!walk(rel, visit)) return false
      } else if (entry.isFile() && !visit(rel)) {
        return false
      }
    }
    return true
  }
  return {
    isFile: (rel) => {
      try {
        return statSync(join(root, rel)).isFile()
      } catch {
        return false
      }
    },
    read: (rel) => {
      try {
        return readFileSync(join(root, rel))
      } catch {
        return null
      }
    },
    walk: (dirRel, visit) => {
      walk(dirRel, visit)
    },
  }
}

const GIT_MAX_BUFFER = 64 * 1024 * 1024

/**
 * The tree of commit `sha` in the repository at `cwd`, or null when git can't list it (an unknown
 * or pruned commit). Files are read with `git cat-file` when the snapshot asks for them.
 */
export function commitTree(cwd: string, sha: string): ContextTree | null {
  let listing: string
  try {
    listing = execFileSync('git', ['ls-tree', '-r', '-z', '--full-tree', sha], {
      cwd,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  // `<mode> blob <object>\t<path>` per file.
  const blobs = new Map<string, string>()
  for (const entry of listing.split('\0')) {
    const tab = entry.indexOf('\t')
    if (tab < 0) continue
    const [, type, object] = entry.slice(0, tab).split(' ')
    const rel = entry.slice(tab + 1)
    if (type === 'blob' && object && !isIgnoredPath(rel)) blobs.set(rel, object)
  }
  const paths = [...blobs.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return {
    isFile: (rel) => blobs.has(rel),
    read: (rel) => {
      const object = blobs.get(rel)
      return object ? readBlob(cwd, object) : null
    },
    walk: (dirRel, visit) => {
      const prefix = dirRel ? `${dirRel}/` : ''
      for (const rel of paths) {
        if (rel.startsWith(prefix) && !visit(rel)) return
      }
    },
  }
}

/** Blob contents by object id: context files rarely change between the commits sessions start on. */
const blobCache = new Map<string, Buffer | null>()
const BLOB_CACHE_MAX = 2000

function readBlob(cwd: string, object: string): Buffer | null {
  if (blobCache.has(object)) return blobCache.get(object) ?? null
  let buf: Buffer | null
  try {
    buf = execFileSync('git', ['cat-file', 'blob', object], {
      cwd,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    buf = null
  }
  if (blobCache.size >= BLOB_CACHE_MAX) blobCache.clear()
  blobCache.set(object, buf)
  return buf
}

function listFiles(tree: ContextTree, dirRel: string): string[] {
  const out: string[] = []
  tree.walk(dirRel, (rel) => {
    out.push(rel)
    return out.length < MAX_SCAN_FILES
  })
  return out
}

function walkMatchingGlobs(tree: ContextTree, globs: readonly string[]): string[] {
  if (!globs.length) return []
  const matchers = globs.map((pattern) => picomatch(pattern, { dot: true }))
  const matched: string[] = []
  tree.walk('', (rel) => {
    if (matchers.some((m) => m(rel))) matched.push(rel)
    return matched.length < MAX_SCAN_FILES
  })
  return matched
}

function countLines(text: string): number {
  if (!text) return 0
  let count = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++
  }
  return text.endsWith('\n') ? count - 1 : count
}

function stripFencedCode(text: string): string {
  return text.replace(/^```[\s\S]*?^```[ \t]*$/gm, '')
}

function resolveLocalMarkdownTarget(
  tree: ContextTree,
  sourceRel: string,
  rawTarget: string,
): string | null {
  let target = rawTarget.trim()
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim()
  if (!target || target.startsWith('#')) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null
  target = target.split('#')[0]?.split('?')[0]?.trim() ?? ''
  if (!target || !/\.mdx?$/i.test(target)) return null

  const clean = target.startsWith('/') ? target.slice(1) : target
  const sourceDir = posix.dirname(sourceRel)
  const topDir = sourceRel.includes('/') ? sourceRel.split('/')[0] : undefined
  const candidates = target.startsWith('/')
    ? [
        // Try repo root first, then the source file's directory and top-level doc bundle directory
        // (e.g. `okf-bundle/index.md` linking to `/ios-spm-native-imports.md`).
        posix.join('.', clean),
        posix.join(sourceDir, clean),
        ...(topDir ? [posix.join(topDir, clean)] : []),
      ]
    : [posix.join(sourceDir, target), posix.join('.', target)]

  for (const rel of candidates) {
    if (!rel || rel === '.' || rel.startsWith('../') || rel === '..' || rel.startsWith('/'))
      continue
    if (isIgnoredPath(rel)) continue
    if (tree.isFile(rel)) return rel
  }
  return null
}

/** Extracts local repo `.md`/`.mdx` markdown links and `@path/to/file.md` imports from a doc. */
function extractLocalMarkdownRefs(
  tree: ContextTree,
  sourceRel: string,
  text: string,
): { links: string[]; atImports: string[] } {
  const cleaned = stripFencedCode(text)
  const links = new Set<string>()
  const atImports = new Set<string>()

  // Standard markdown links `[label](relative/path.md)` (skipping image embeds `![...]`).
  const linkRe = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g
  for (const match of cleaned.matchAll(linkRe)) {
    const resolved = match[1] ? resolveLocalMarkdownTarget(tree, sourceRel, match[1]) : null
    if (resolved && resolved !== sourceRel) links.add(resolved)
  }

  // Inline backtick-quoted local markdown paths (e.g. `` `okf-bundle/index.md` ``).
  const codeRefRe = /`([A-Za-z0-9_./-]+\.mdx?(?:#[A-Za-z0-9_./-]+)?)`/g
  for (const match of cleaned.matchAll(codeRefRe)) {
    const resolved = match[1] ? resolveLocalMarkdownTarget(tree, sourceRel, match[1]) : null
    if (resolved && resolved !== sourceRel) links.add(resolved)
  }

  // Native Claude Code `@path/to/file.md` imports (skipping email addresses like `a@b.md`).
  const importRe = /(?:^|[\s(>])@([A-Za-z0-9_./-]+\.mdx?)(?=[\s),.;:]|$)/gm
  for (const match of cleaned.matchAll(importRe)) {
    const resolved = match[1] ? resolveLocalMarkdownTarget(tree, sourceRel, match[1]) : null
    if (resolved && resolved !== sourceRel) atImports.add(resolved)
  }

  return { links: [...links], atImports: [...atImports] }
}

function inspectFile(
  tree: ContextTree,
  relPath: string,
  kind: ContextFileKind,
  claudeEagerImports: ReadonlySet<string>,
  hasClaudeMd: boolean,
): ContextFileSnapshot | null {
  const buf = tree.read(relPath)
  if (!buf) return null
  const text = buf.toString('utf8')
  const fileHash = sha256(buf)
  const bytes = buf.byteLength
  const lines = countLines(text)
  const totalTokens = estimateTokens(text.length)

  if (kind === 'skill') {
    const { frontmatterRaw, body } = splitFrontmatter(text)
    const eager = frontmatterRaw ? estimateTokens(frontmatterRaw.length) : 0
    const lazy = frontmatterRaw ? estimateTokens(body.length) : totalTokens
    const match = /(?:^|\/)(?:\.agents|\.claude|\.cursor)\/skills\/([^/]+)\/SKILL\.md$/i.exec(
      relPath,
    )
    // A skill's description loads only for a harness that reads its directory.
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: readsSkill('claude-code', relPath) ? eager : 0,
      eagerTokensCursor: readsSkill('cursor', relPath) ? eager : 0,
      lazyTokens: lazy,
      ...(match?.[1] ? { skillName: match[1] } : {}),
    }
  }

  if (kind === 'mcp') {
    const isCursorOnly = relPath.startsWith('.cursor/')
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: isCursorOnly ? 0 : totalTokens,
      eagerTokensCursor: totalTokens,
      lazyTokens: 0,
    }
  }

  if (kind === 'spec_doc') {
    const claudeEager = claudeEagerImports.has(relPath)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeEager ? totalTokens : 0,
      eagerTokensCursor: 0,
      lazyTokens: totalTokens,
    }
  }

  if (kind === 'doc') {
    const claudeEager = claudeEagerImports.has(relPath)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeEager ? totalTokens : 0,
      eagerTokensCursor: 0,
      lazyTokens: totalTokens,
    }
  }

  // Rules files (`AGENTS.md`, `.claude/AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`,
  // `CLAUDE.local.md`, `.claude/rules/*`, `.cursor/rules/*`, `.cursorrules`).
  // Claude Code loads `AGENTS.md` (and `.claude/AGENTS.md`) eagerly when no `CLAUDE*.md` exists.
  if (relPath === 'AGENTS.md') {
    const claudeEager = !hasClaudeMd || claudeEagerImports.has(relPath)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeEager ? totalTokens : 0,
      eagerTokensCursor: totalTokens,
      lazyTokens: claudeEager ? 0 : totalTokens,
    }
  }

  if (relPath === '.claude/AGENTS.md') {
    const claudeEager = !hasClaudeMd || claudeEagerImports.has(relPath)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeEager ? totalTokens : 0,
      eagerTokensCursor: 0,
      lazyTokens: claudeEager ? 0 : totalTokens,
    }
  }

  if (CLAUDE_MD_FILES.has(relPath)) {
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: totalTokens,
      eagerTokensCursor: 0,
      lazyTokens: 0,
    }
  }

  if (relPath.startsWith('.claude/rules/')) {
    const { frontmatter } = splitFrontmatter(text)
    const globs = parseGlobs(frontmatter?.paths ?? frontmatter?.globs)
    const eager = !globs
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: eager ? totalTokens : 0,
      eagerTokensCursor: 0,
      lazyTokens: eager ? 0 : totalTokens,
      ...(globs ? { globs } : {}),
    }
  }

  if (relPath === '.cursorrules') {
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: 0,
      eagerTokensCursor: totalTokens,
      lazyTokens: 0,
      alwaysApply: true,
    }
  }

  if (relPath.startsWith('.cursor/rules/')) {
    const { frontmatter } = splitFrontmatter(text)
    const alwaysApply = frontmatter?.alwaysApply === true
    const globs = parseGlobs(frontmatter?.globs)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: 0,
      eagerTokensCursor: alwaysApply ? totalTokens : 0,
      lazyTokens: alwaysApply ? 0 : totalTokens,
      alwaysApply,
      ...(globs ? { globs } : {}),
    }
  }

  return {
    path: relPath,
    kind,
    sha256: fileHash,
    bytes,
    lines,
    eagerTokensClaude: 0,
    eagerTokensCursor: 0,
    lazyTokens: totalTokens,
  }
}

/**
 * Scans a checkout's working tree for rules, skills, MCP configs, and the lazy doc bundles the
 * session specs' `bundle` globs match. Returns a deterministic content-addressed snapshot
 * containing metadata only (never file contents). `target` is a directory, or a checkout the
 * caller already resolved.
 */
export function snapshotContext(
  target: string | GitCheckout,
  bundle: readonly string[] = [],
): ContextSnapshot {
  const checkout = typeof target === 'string' ? resolveCheckout(target) : target
  const { sha, branch } = readCheckoutHead(checkout)
  return snapshotTree(workingTree(checkout.worktreeRoot), {
    repoRoot: checkout.repoRoot,
    gitSha: sha,
    gitBranch: branch,
    bundle,
  })
}

/**
 * {@link snapshotContext} for the tree of commit `sha`, as a session that started there saw it
 * (uncommitted files left out). Null when git can't read the commit.
 */
export function snapshotCommit(
  checkout: GitCheckout,
  sha: string,
  branch: string | null,
  bundle: readonly string[] = [],
): ContextSnapshot | null {
  const cwd = checkout.commonDir ?? checkout.repoRoot
  const tree = commitTree(cwd, sha)
  if (!tree) return null
  return snapshotTree(tree, { repoRoot: checkout.repoRoot, gitSha: sha, gitBranch: branch, bundle })
}

function snapshotTree(
  tree: ContextTree,
  meta: {
    repoRoot: string
    gitSha: string | null
    gitBranch: string | null
    bundle: readonly string[]
  },
): ContextSnapshot {
  const { repoRoot, gitSha, gitBranch, bundle } = meta
  const found = new Map<string, ContextFileKind>()
  const add = (rel: string, kind: ContextFileKind) => {
    if (!found.has(rel)) found.set(rel, kind)
  }

  // Standard single-file rules and MCP configs.
  for (const file of [
    'AGENTS.md',
    '.claude/AGENTS.md',
    'CLAUDE.md',
    '.claude/CLAUDE.md',
    'CLAUDE.local.md',
    '.cursorrules',
  ]) {
    if (tree.isFile(file)) add(file, 'rules')
  }
  for (const file of ['.mcp.json', '.cursor/mcp.json']) {
    if (tree.isFile(file)) add(file, 'mcp')
  }

  // Standard rules directories.
  for (const dir of ['.cursor/rules', '.claude/rules']) {
    for (const rel of listFiles(tree, dir)) add(rel, 'rules')
  }

  // Standard skill directories.
  for (const dir of ['.agents/skills', '.claude/skills', '.cursor/skills']) {
    for (const rel of listFiles(tree, dir)) {
      if (posix.basename(rel).toLowerCase() === 'skill.md') add(rel, 'skill')
    }
  }

  // Spec-declared lazy doc bundles.
  for (const rel of walkMatchingGlobs(tree, bundle)) {
    add(rel, 'spec_doc')
  }

  // Follow local relative `.md`/`.mdx` links and `@path/to/file.md` imports from rules files
  // up to MAX_LINK_DEPTH hops so linked knowledge bundles are discovered with zero config.
  const hasClaudeMd = [...CLAUDE_MD_FILES].some((f) => found.has(f))
  const claudeEagerImports = new Set<string>()
  const isClaudeEagerRoot = (rel: string, text: string): boolean => {
    if (CLAUDE_MD_FILES.has(rel)) return true
    if (!hasClaudeMd && CLAUDE_AGENTS_FILES.has(rel)) return true
    if (rel.startsWith('.claude/rules/')) {
      const { frontmatter } = splitFrontmatter(text)
      return !parseGlobs(frontmatter?.paths ?? frontmatter?.globs)
    }
    return false
  }

  const queue: Array<{ rel: string; depth: number; claudeEagerContext: boolean }> = []
  const visitedLinks = new Set<string>()
  const visitedClaudeEager = new Set<string>()
  for (const [rel, kind] of found) {
    if (kind !== 'rules') continue
    let eagerRoot = false
    if (
      CLAUDE_MD_FILES.has(rel) ||
      (!hasClaudeMd && CLAUDE_AGENTS_FILES.has(rel)) ||
      rel.startsWith('.claude/rules/')
    ) {
      const buf = tree.read(rel)
      if (buf) eagerRoot = isClaudeEagerRoot(rel, buf.toString('utf8'))
    }
    queue.push({ rel, depth: 0, claudeEagerContext: eagerRoot })
  }

  while (queue.length > 0 && found.size < MAX_SCAN_FILES) {
    const item = queue.shift() as { rel: string; depth: number; claudeEagerContext: boolean }
    const alreadyVisited = item.claudeEagerContext
      ? visitedClaudeEager.has(item.rel)
      : visitedLinks.has(item.rel)
    if (alreadyVisited || item.depth >= MAX_LINK_DEPTH) continue
    visitedLinks.add(item.rel)
    if (item.claudeEagerContext) visitedClaudeEager.add(item.rel)

    const buf = tree.read(item.rel)
    if (!buf) continue
    const { links, atImports } = extractLocalMarkdownRefs(tree, item.rel, buf.toString('utf8'))

    for (const target of atImports) {
      if (item.claudeEagerContext) claudeEagerImports.add(target)
      if (!found.has(target) && found.size < MAX_SCAN_FILES) {
        add(target, 'doc')
      }
      queue.push({
        rel: target,
        depth: item.depth + 1,
        claudeEagerContext: item.claudeEagerContext,
      })
    }

    for (const target of links) {
      if (!found.has(target) && found.size < MAX_SCAN_FILES) {
        add(target, 'doc')
      }
      queue.push({ rel: target, depth: item.depth + 1, claudeEagerContext: false })
    }
  }

  const sortedPaths = [...found.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const files: ContextFileSnapshot[] = []
  let eagerTokensClaude = 0
  let eagerTokensCursor = 0
  let lazyTokens = 0

  for (const rel of sortedPaths) {
    const kind = found.get(rel) as ContextFileKind
    const snap = inspectFile(tree, rel, kind, claudeEagerImports, hasClaudeMd)
    if (!snap) continue
    files.push(snap)
    eagerTokensClaude += snap.eagerTokensClaude
    eagerTokensCursor += snap.eagerTokensCursor
    lazyTokens += snap.lazyTokens
  }

  const manifest = files.map((f) => `${f.path}\0${f.sha256}\n`).join('')
  const hash = sha256(manifest)

  return {
    hash,
    repoRoot,
    gitSha,
    gitBranch,
    eagerTokensClaude,
    eagerTokensCursor,
    lazyTokens,
    fileCount: files.length,
    files,
  }
}
