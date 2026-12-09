// `reeval try <id|url>`: pulls a shared playground eval and its companion files locally without
// running them. In an existing project it leaves the config untouched; outside one it scaffolds a
// minimal reeval.config.ts alongside evals/.
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Flags } from './cli-spec.ts'
import { CommandError } from './commands.ts'
import { CONFIG_FILES, findConfig, isYamlConfig } from './config.ts'
import { UsageError } from './errors.ts'
import { PACKAGE_DIR } from './root.ts'

/** Default hosted playground origin used when `REEVAL_PLAYGROUND_URL` is unset. */
export const DEFAULT_PLAYGROUND_URL = 'https://try.reeval.ai'

/** Environment variable overriding the hosted playground base URL for bare snapshot ids. */
export const PLAYGROUND_URL_ENV = 'REEVAL_PLAYGROUND_URL'

/** Valid shared snapshot id: 8–24 URL-safe base64url characters. */
export const SHARE_ID_RE = /^[A-Za-z0-9_-]{8,24}$/

const DEFAULT_EVAL_FILENAME = 'hello-world.eval.ts'
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,128}$/
const SAFE_PROJECT_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/
const MAX_PROJECT_REL_PATH_LEN = 256
const FETCH_TIMEOUT_MS = 30_000
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const RESERVED_PROJECT_ROOTS = new Set(['evals', '.reeval', 'node_modules'])
const RESERVED_PROJECT_FILES = new Set([
  ...CONFIG_FILES,
  'package.json',
  '.playground-active-eval',
  '.playground-managed-files',
])
const SCRIPT_FILES = CONFIG_FILES.filter((name) => !isYamlConfig(name))
const YAML_FILES = CONFIG_FILES.filter((name) => isYamlConfig(name))

/** Network or upstream server failure while fetching a playground snapshot. Exits 3. */
export class PlaygroundError extends Error {
  override name = 'PlaygroundError'
}

export type TryTarget = {
  id: string
  apiUrl: string
  origin: string
}

export type ParsedSnapshot = {
  evalFilename: string
  evalCode: string
  files: Record<string, string>
}

export type PlannedTryWrite = {
  /** Relative to targetDir, with `/` separators. */
  relPath: string
  absPath: string
  content: string
  overwritten: boolean
}

export type TryPlan = {
  targetDir: string
  existingConfig: string | undefined
  writes: PlannedTryWrite[]
}

export type TryIO = {
  out: (line: string) => void
  cwd: string
  env?: NodeJS.ProcessEnv
  fetch?: typeof globalThis.fetch
}

const posix = (path: string): string => path.split(sep).join('/')

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function safeLstat(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Resolves the playground base URL from `REEVAL_PLAYGROUND_URL` or the default hosted origin. */
export function resolvePlaygroundBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[PLAYGROUND_URL_ENV]?.trim()
  if (!raw) return DEFAULT_PLAYGROUND_URL
  if (raw.includes('\0')) {
    throw new UsageError(`${PLAYGROUND_URL_ENV} must be a valid http(s) URL.`)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new UsageError(
      `${PLAYGROUND_URL_ENV} must be a valid http(s) URL (got ${JSON.stringify(raw)}).`,
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UsageError(
      `${PLAYGROUND_URL_ENV} must use http: or https: (got ${JSON.stringify(raw)}).`,
    )
  }
  if (parsed.search || parsed.hash) {
    throw new UsageError(
      `${PLAYGROUND_URL_ENV} must not include a query string or fragment (got ${JSON.stringify(raw)}).`,
    )
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${pathname}`
}

/**
 * Parses `<id|url>` into the snapshot id and API endpoint URL.
 * Bare ids resolve against `REEVAL_PLAYGROUND_URL` (default `https://try.reeval.ai`); full URLs
 * (`https://.../s/<id>` or `/api/shares/<id>`) resolve against their own origin.
 */
export function parseTryTarget(input: string, env: NodeJS.ProcessEnv = process.env): TryTarget {
  const trimmed = input.trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new UsageError(
      `Invalid playground snapshot id or URL. Pass a snapshot id or ${DEFAULT_PLAYGROUND_URL}/s/<id>.`,
    )
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new UsageError(
        `Invalid playground snapshot URL "${trimmed}". Expected ${DEFAULT_PLAYGROUND_URL}/s/<id>.`,
      )
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new UsageError(
        `Unsupported URL scheme "${parsed.protocol}" in "${trimmed}". Expected http: or https:.`,
      )
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '')
    const match = /^\/(?:s|api\/shares)\/([^/]+)$/.exec(cleanPath)
    if (!match?.[1]) {
      throw new UsageError(
        `Invalid playground snapshot URL "${trimmed}". Expected a /s/<id> snapshot link.`,
      )
    }
    const rawSegment = match[1]
    let decoded: string
    try {
      decoded = decodeURIComponent(rawSegment)
    } catch {
      throw new UsageError(
        `Invalid playground snapshot id in URL "${trimmed}". Expected a /s/<id> snapshot link.`,
      )
    }
    if (decoded !== rawSegment || !SHARE_ID_RE.test(decoded)) {
      throw new UsageError(`Invalid playground snapshot id "${decoded}" in URL "${trimmed}".`)
    }
    return {
      id: decoded,
      apiUrl: `${parsed.origin}/api/shares/${decoded}`,
      origin: parsed.origin,
    }
  }

  if (!SHARE_ID_RE.test(trimmed)) {
    throw new UsageError(
      `Invalid playground snapshot id "${trimmed}". Expected an 8–24 character id or ${DEFAULT_PLAYGROUND_URL}/s/<id>.`,
    )
  }

  const baseUrl = resolvePlaygroundBaseUrl(env)
  return {
    id: trimmed,
    apiUrl: `${baseUrl}/api/shares/${trimmed}`,
    origin: new URL(baseUrl).origin,
  }
}

export function isSafeEvalFilename(name: string): boolean {
  if (!name || name.length > 128) return false
  if (name === '.' || name === '..') return false
  if (name.includes('\0') || name.includes('/') || name.includes('\\') || name.includes(':')) {
    return false
  }
  return SAFE_FILENAME_RE.test(name)
}

export function isSafeCompanionRelPath(relPath: string): boolean {
  if (!relPath || relPath.length > MAX_PROJECT_REL_PATH_LEN || FORBIDDEN_OBJECT_KEYS.has(relPath)) {
    return false
  }
  if (
    relPath.startsWith('/') ||
    relPath.endsWith('/') ||
    relPath.includes('\\') ||
    relPath.includes('\0') ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    return false
  }
  if (RESERVED_PROJECT_FILES.has(relPath)) return false
  const segments = relPath.split('/')
  if (RESERVED_PROJECT_ROOTS.has(segments[0] ?? '')) return false
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !SAFE_PROJECT_SEGMENT_RE.test(seg)) {
      return false
    }
  }
  return true
}

function hasPathCollision(paths: readonly string[]): boolean {
  const seen = new Set(paths)
  for (const path of seen) {
    let idx = path.indexOf('/')
    while (idx !== -1) {
      if (seen.has(path.slice(0, idx))) return true
      idx = path.indexOf('/', idx + 1)
    }
  }
  return false
}

/** Validates the JSON snapshot returned by `GET /api/shares/:id` and extracts its project files. */
export function parseSnapshotPayload(raw: unknown): ParsedSnapshot {
  if (!isPlainRecord(raw)) {
    throw new CommandError('Malformed playground snapshot: expected a JSON object.')
  }
  if (raw.schemaVersion !== 1) {
    throw new CommandError(
      `Unsupported playground snapshot schemaVersion: ${String(raw.schemaVersion)}.`,
    )
  }
  if (raw.kind !== 'share' && raw.kind !== 'example') {
    throw new CommandError('Malformed playground snapshot: kind must be "share" or "example".')
  }
  if (!isPlainRecord(raw.project)) {
    throw new CommandError('Malformed playground snapshot: missing project object.')
  }
  const { evalCode, evalFilename: rawFilename, files: rawFiles } = raw.project
  if (typeof evalCode !== 'string') {
    throw new CommandError('Malformed playground snapshot: project.evalCode must be a string.')
  }

  let evalFilename = DEFAULT_EVAL_FILENAME
  if (rawFilename !== undefined) {
    if (typeof rawFilename !== 'string' || !isSafeEvalFilename(rawFilename)) {
      throw new CommandError(
        `Malformed playground snapshot: unsafe or invalid project.evalFilename (${JSON.stringify(rawFilename)}).`,
      )
    }
    evalFilename = rawFilename
  }

  const files: Record<string, string> = {}
  if (rawFiles !== undefined) {
    if (!isPlainRecord(rawFiles)) {
      throw new CommandError('Malformed playground snapshot: project.files must be an object.')
    }
    for (const [relPath, content] of Object.entries(rawFiles)) {
      if (!isSafeCompanionRelPath(relPath)) {
        throw new CommandError(
          `Unsafe companion file path in playground snapshot: ${JSON.stringify(relPath)}.`,
        )
      }
      if (typeof content !== 'string') {
        throw new CommandError(
          `Malformed playground snapshot: project.files[${JSON.stringify(relPath)}] must be a string.`,
        )
      }
      files[relPath] = content
    }
    if (hasPathCollision(Object.keys(files))) {
      throw new CommandError(
        'Malformed playground snapshot: project.files contains colliding file and directory paths.',
      )
    }
  }

  return { evalFilename, evalCode, files }
}

/** Minimal `reeval.config.ts` scaffolded when pulling outside an existing reeval project. */
export function minimalTryConfigSource(pkg: string): string {
  return `import { defineConfig } from '${pkg}'
import { openrouter } from '${pkg}/gateway'

export default defineConfig({
  include: ['evals/**/*.eval.ts'],
  gateway: [openrouter()],
})
`
}

function findConfigInDir(dir: string, cwd: string): string | undefined {
  const script = SCRIPT_FILES.find((name) => existsSync(join(dir, name)))
  const yaml = YAML_FILES.filter((name) => existsSync(join(dir, name)))
  const found = [...(script ? [script] : []), ...yaml]
  if (found.length > 1) {
    const where = posix(relative(cwd, dir)) || '.'
    throw new UsageError(
      `${found.join(' and ')} are both in ${where}: reeval reads one config per directory. Keep one, or pass --config.`,
    )
  }
  return found[0] ? join(dir, found[0]) : undefined
}

function resolveTargetDir(
  flags: Flags,
  cwd: string,
): { targetDir: string; existingConfig: string | undefined } {
  if (flags.dir !== undefined && flags.config !== undefined) {
    throw new UsageError('Pass either --dir or --config, not both.')
  }
  if (flags.dir !== undefined) {
    if (!flags.dir.trim() || flags.dir.includes('\0')) {
      throw new UsageError('--dir must be a valid directory path.')
    }
    const targetDir = resolve(cwd, flags.dir)
    const stat = safeLstat(targetDir)
    if (stat && !stat.isDirectory()) {
      throw new UsageError(`--dir ${flags.dir} exists and is not a directory.`)
    }
    const existingConfig = stat ? findConfigInDir(targetDir, cwd) : undefined
    return { targetDir, existingConfig }
  }
  if (flags.config !== undefined) {
    const configPath = resolve(cwd, flags.config)
    if (!existsSync(configPath)) {
      throw new UsageError(`Config file not found: ${flags.config}`)
    }
    return { targetDir: dirname(configPath), existingConfig: configPath }
  }
  const existingConfig = findConfig(cwd)
  if (existingConfig) {
    return { targetDir: dirname(existingConfig), existingConfig }
  }
  return { targetDir: resolve(cwd), existingConfig: undefined }
}

/**
 * Plans every write for a pulled snapshot and pre-flight checks target paths for safety and
 * collisions before anything touches disk.
 */
export function planTryWrites(options: {
  targetDir: string
  existingConfig: string | undefined
  snapshot: ParsedSnapshot
  pkg: string
  force: boolean
}): TryPlan {
  const { targetDir, existingConfig, snapshot, pkg, force } = options
  const candidates: Array<{ relPath: string; content: string }> = []
  if (!existingConfig) {
    candidates.push({ relPath: 'reeval.config.ts', content: minimalTryConfigSource(pkg) })
  }
  candidates.push({ relPath: `evals/${snapshot.evalFilename}`, content: snapshot.evalCode })
  for (const relPath of Object.keys(snapshot.files).sort()) {
    candidates.push({ relPath, content: snapshot.files[relPath] as string })
  }

  const writes: PlannedTryWrite[] = []
  const collidingFiles: string[] = []

  for (const item of candidates) {
    const absPath = resolve(targetDir, ...item.relPath.split('/'))
    const rel = relative(targetDir, absPath)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new CommandError(`Refusing to write outside target directory: ${item.relPath}.`)
    }

    // Verify no ancestor between targetDir and dirname(absPath) is an existing non-directory.
    const parts = item.relPath.split('/')
    for (let i = 1; i < parts.length; i++) {
      const ancestorRel = parts.slice(0, i).join('/')
      const ancestorStat = safeLstat(join(targetDir, ...parts.slice(0, i)))
      if (ancestorStat && !ancestorStat.isDirectory()) {
        throw new UsageError(
          `Cannot write ${item.relPath}: ${ancestorRel} already exists and is not a directory. Nothing was written.`,
        )
      }
    }

    const existing = safeLstat(absPath)
    if (existing?.isDirectory()) {
      throw new UsageError(
        `Cannot write ${item.relPath}: a directory already exists at that path. Nothing was written.`,
      )
    }
    const overwritten = Boolean(existing)
    if (overwritten) collidingFiles.push(item.relPath)
    writes.push({ relPath: item.relPath, absPath, content: item.content, overwritten })
  }

  if (collidingFiles.length > 0 && !force) {
    const plural = collidingFiles.length > 1
    const list = collidingFiles.map((path) => `  ${path}`).join('\n')
    throw new UsageError(
      `Target ${plural ? 'files already exist' : 'file already exists'}:\n${list}\nNothing was written. Re-run with --force to overwrite.`,
    )
  }

  return { targetDir, existingConfig, writes }
}

async function fetchSnapshot(
  target: TryTarget,
  fetchFn: typeof globalThis.fetch,
): Promise<ParsedSnapshot> {
  let response: Response
  try {
    response = await fetchFn(target.apiUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (error) {
    const reason =
      error instanceof Error && error.name === 'TimeoutError'
        ? `request timed out after ${Math.round(FETCH_TIMEOUT_MS / 1000)}s`
        : error instanceof Error
          ? error.message
          : String(error)
    throw new PlaygroundError(`Could not reach playground at ${target.origin}: ${reason}.`)
  }

  if (response.status === 404) {
    throw new CommandError(`Playground snapshot "${target.id}" was not found or has expired.`)
  }
  if (response.status >= 500) {
    throw new PlaygroundError(
      `Playground server error while fetching snapshot "${target.id}" (HTTP ${response.status}).`,
    )
  }
  if (!response.ok) {
    throw new CommandError(
      `Could not fetch playground snapshot "${target.id}" (HTTP ${response.status}).`,
    )
  }

  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    throw new CommandError('Malformed playground snapshot: response body is not valid JSON.')
  }
  return parseSnapshotPayload(raw)
}

function isInsideOrEqual(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function quoteShellArg(arg: string): string {
  if (/^[A-Za-z0-9._/@:+-]+$/.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

/** `reeval try <id|url>`: pulls a shared playground eval into the target directory. */
export async function tryCommand(flags: Flags, args: string[], io: TryIO): Promise<number> {
  const input = args[0]
  if (!input) {
    throw new UsageError('reeval try requires a snapshot id or URL. Usage: reeval try <id|url>.')
  }
  const env = io.env ?? process.env
  const target = parseTryTarget(input, env)
  const { targetDir, existingConfig } = resolveTargetDir(flags, io.cwd)
  const snapshot = await fetchSnapshot(target, io.fetch ?? globalThis.fetch)

  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
    name: string
  }
  const plan = planTryWrites({
    targetDir,
    existingConfig,
    snapshot,
    pkg: manifest.name,
    force: !!flags.force,
  })

  for (const item of plan.writes) {
    mkdirSync(dirname(item.absPath), { recursive: true })
    writeFileSync(item.absPath, item.content, 'utf8')
  }

  const where = posix(relative(io.cwd, plan.targetDir)) || '.'
  const keptNote = plan.existingConfig ? ` (kept existing ${basename(plan.existingConfig)})` : ''
  io.out(`Pulled snapshot ${target.id} into ${where}${keptNote}`)
  for (const item of plan.writes) {
    io.out(`  ${item.relPath}${item.overwritten ? ' (overwritten)' : ''}`)
  }

  const evalRelPath = `evals/${snapshot.evalFilename}`
  const runCmd = isInsideOrEqual(resolve(io.cwd), plan.targetDir)
    ? `reeval run ${evalRelPath}`
    : `cd ${quoteShellArg(where)} && reeval run ${evalRelPath}`
  io.out('')
  io.out(`Run it with: ${runCmd}`)
  return 0
}
