import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { got } from '../contract/shared.ts'
import { parseDuration } from '../duration.ts'
import { callerFile, DefinitionError, helpersFor, isHostFile, toPath } from '../environment.ts'
import { UsageError } from '../errors.ts'
import { canonicalJson } from '../eval-source.ts'
import { graderDef } from '../grade/define.ts'
import { functionDigest } from '../grade/digest.ts'
import { sha256 } from '../ids.ts'
import { isObjectLike } from '../object.ts'
import type { Duration, HostFile } from '../types.ts'
import type {
  Oracle,
  OracleCellMeta,
  OracleExpectData,
  OracleHelpers,
  OracleRespondFn,
  OracleSpec,
} from './types.ts'

export const ORACLE = Symbol.for('reeval.oracle')

export const ORACLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const ORACLE_KEYS = ['files', 'respond', 'expect', 'timeout']

/** A resolved oracle file entry ready to hash or write to a sandbox. */
export type OracleFileEntry =
  | { path: string; kind: 'inline'; content: string | Uint8Array }
  | { path: string; kind: 'host'; hostPath: string }

/** Internal definition stored behind an `Oracle` value. */
export type OracleDef = {
  name: string
  files?: OracleFileEntry[]
  respond?: OracleRespondFn<unknown>
  expect: OracleExpectData
  timeoutMs?: number
  digest: string
}

/** Extracts an `OracleDef` from a `defineOracle()` value, or undefined for anything else. */
export function oracleDef(value: unknown): OracleDef | undefined {
  return isObjectLike(value) && ORACLE in value ? (value[ORACLE] as OracleDef) : undefined
}

/** Plain metadata of an oracle for planning and run records. */
export function oracleMeta(def: OracleDef): OracleCellMeta {
  return { name: def.name, digest: def.digest, expect: def.expect }
}

/**
 * Defines a deterministic reference solution or canary for an eval's `oracles` list.
 * Runs only under `reeval run --oracle` (or a profile with `oracle` set), never in ordinary runs.
 */
export function defineOracle<T = never>(
  name: string,
  spec: OracleSpec<T> | ((helpers: OracleHelpers) => OracleSpec<T>),
): Oracle<[T] extends [never] ? unknown : T> {
  checkOracleName(name, 'defineOracle')
  const where = `defineOracle("${name}")`
  const file = callerFile()
  const base = file ? dirname(file) : process.cwd()
  const resolved = specOf(spec, where, base)
  const extra = Object.keys(resolved).filter((k) => !ORACLE_KEYS.includes(k))
  if (extra.length) {
    throw new DefinitionError(
      `Unknown key "${extra[0]}" in ${where}. Use ${ORACLE_KEYS.join(', ')}.`,
    )
  }
  const expect = expectOf(resolved.expect, where)
  const hasFiles = resolved.files !== undefined
  const hasRespond = resolved.respond !== undefined
  if (!hasFiles && !hasRespond && expect === 'pass') {
    throw new DefinitionError(
      `${where} needs at least one of files or respond (or expect: { fail: [...] } for a no-op canary).`,
    )
  }
  const timeoutMs = timeoutOf(resolved.timeout, where)
  const files = hasFiles ? filesOf(resolved.files, where, base) : undefined
  let respond: OracleRespondFn<unknown> | undefined
  let respondDigest: string | undefined
  if (hasRespond) {
    if (typeof resolved.respond !== 'function') {
      throw new DefinitionError(
        `respond in ${where} must be a function (got ${got(resolved.respond)})`,
      )
    }
    respond = resolved.respond as OracleRespondFn<unknown>
    respondDigest = functionDigest(respond as () => unknown, file, `respond in ${where}`)
  }
  const digest = oracleDigest(files, respondDigest, expect)
  const def: OracleDef = {
    name,
    ...(files !== undefined ? { files } : {}),
    ...(respond !== undefined ? { respond } : {}),
    expect,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    digest,
  }
  const oracle: Oracle<[T] extends [never] ? unknown : T> = {
    name: def.name,
    expect: def.expect,
  }
  Object.defineProperty(oracle, ORACLE, { value: def })
  return Object.freeze(oracle)
}

/** Validates an eval's `oracles` list, refusing non-oracles and duplicate names. */
export function oracleList(value: unknown, where: string): OracleDef[] {
  if (!Array.isArray(value)) {
    throw new UsageError(
      `oracles in ${where} must be a list of oracles from defineOracle() (got ${got(value)})`,
    )
  }
  const out: OracleDef[] = []
  const seen = new Set<string>()
  for (const [i, item] of value.entries()) {
    const def = oracleDef(item)
    if (!def) {
      throw new UsageError(
        `oracles[${i}] in ${where} must come from defineOracle() (got ${got(item)})`,
      )
    }
    if (seen.has(def.name)) {
      throw new UsageError(
        `oracles in ${where} declares "${def.name}" twice. Each oracle needs its own name.`,
      )
    }
    seen.add(def.name)
    out.push(def)
  }
  return out
}

/** Reads an oracle's `files` from disk as bytes/strings ready to write to a sandbox. */
export function readOracleFiles(
  entries: readonly OracleFileEntry[],
): Array<{ path: string; content: string | Uint8Array; executable?: true }> {
  return entries.map((entry) => {
    if (entry.kind === 'inline') return { path: entry.path, content: entry.content }
    const content = readFileSync(entry.hostPath)
    const executable = (statSync(entry.hostPath).mode & 0o100) !== 0 ? (true as const) : undefined
    return { path: entry.path, content, ...(executable ? { executable } : {}) }
  })
}

export function checkOracleName(name: unknown, where: string): void {
  if (typeof name !== 'string' || !ORACLE_NAME.test(name)) {
    throw new DefinitionError(
      `${where} name must be 1–80 letters, digits, ".", "_" or "-", starting with a letter or digit (got ${got(name)})`,
    )
  }
}

function specOf<T>(
  input: OracleSpec<T> | ((helpers: OracleHelpers) => OracleSpec<T>),
  where: string,
  base: string,
): Record<string, unknown> {
  let spec: unknown = input
  if (typeof input === 'function') {
    const { file, directory } = helpersFor(base)
    spec = input({ file, directory })
  }
  if (!isObjectLike(spec) || Array.isArray(spec)) {
    throw new DefinitionError(
      `${where} must be an object or a callback that returns one (got ${got(spec)})`,
    )
  }
  return spec
}

function expectOf(value: unknown, where: string): OracleExpectData {
  if (value === undefined || value === 'pass') return 'pass'
  const usage = `expect in ${where} must be 'pass' or { fail: [grader, ...] } (got ${got(value)})`
  if (!isObjectLike(value) || Array.isArray(value)) throw new DefinitionError(usage)
  const extra = Object.keys(value).filter((k) => k !== 'fail')
  if (extra.length) {
    throw new DefinitionError(
      `Unknown key "${extra[0]}" in expect of ${where}. Use 'pass' or { fail: [grader, ...] }.`,
    )
  }
  const fail = value.fail
  if (!Array.isArray(fail) || fail.length === 0) {
    throw new DefinitionError(
      `expect.fail in ${where} must be a non-empty list of graders (got ${got(fail)})`,
    )
  }
  const names: string[] = []
  for (const [i, item] of fail.entries()) {
    const def = graderDef(item)
    const name = def ? def.name : typeof item === 'string' && item.trim() ? item : undefined
    if (!name) {
      throw new DefinitionError(
        `expect.fail[${i}] in ${where} must be a grader from defineGrader() or a grader name (got ${got(item)})`,
      )
    }
    if (!names.includes(name)) names.push(name)
  }
  return { fail: names }
}

function timeoutOf(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined
  try {
    return parseDuration(value as Duration)
  } catch (error) {
    throw new DefinitionError(`timeout in ${where}: ${(error as Error).message}`)
  }
}

function filesOf(value: unknown, where: string, base: string): OracleFileEntry[] {
  if (!isObjectLike(value) || Array.isArray(value)) {
    throw new DefinitionError(
      `files in ${where} must be an object mapping paths to strings, Uint8Arrays or file() values (got ${got(value)})`,
    )
  }
  const entries: OracleFileEntry[] = []
  for (const [rawPath, content] of Object.entries(value)) {
    checkOraclePath(rawPath, where)
    if (typeof content === 'string' || content instanceof Uint8Array) {
      entries.push({ path: rawPath, kind: 'inline', content })
    } else if (isHostFile(content)) {
      const hostPath = toPath((content as HostFile).path, base)
      if (!existsSync(hostPath)) {
        throw new DefinitionError(
          `files[${JSON.stringify(rawPath)}] in ${where}: ${hostPath} doesn't exist. Paths are relative to the file that defines the oracle.`,
        )
      }
      entries.push({ path: rawPath, kind: 'host', hostPath })
    } else {
      throw new DefinitionError(
        `files[${JSON.stringify(rawPath)}] in ${where} must be a string, Uint8Array or file() (got ${got(content)})`,
      )
    }
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

function checkOraclePath(path: string, where: string): void {
  if (
    !path ||
    path.includes('\\') ||
    path.includes('\0') ||
    isAbsolute(path) ||
    path.split('/').some((part) => part === '..')
  ) {
    throw new DefinitionError(
      `files path ${JSON.stringify(path)} in ${where} must be relative to the workspace or ~/…, with forward slashes and no ..`,
    )
  }
}

function oracleDigest(
  files: readonly OracleFileEntry[] | undefined,
  respondDigest: string | undefined,
  expect: OracleExpectData,
): string {
  const hashedFiles = files?.map((entry) => {
    const bytes =
      entry.kind === 'inline'
        ? typeof entry.content === 'string'
          ? Buffer.from(entry.content, 'utf8')
          : Buffer.from(entry.content.buffer, entry.content.byteOffset, entry.content.byteLength)
        : readFileSync(entry.hostPath)
    return [entry.path, sha256(bytes)] as const
  })
  return sha256(
    canonicalJson({
      ...(hashedFiles !== undefined ? { files: hashedFiles } : {}),
      ...(respondDigest !== undefined ? { respond: respondDigest } : {}),
      expect,
    }),
  )
}
