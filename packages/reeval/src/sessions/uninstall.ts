// `reeval sessions uninstall`: removes the hooks an older `reeval sessions init` installed for
// Claude Code (`.claude/settings.local.json`) and Cursor (`.cursor/hooks.json`), keeping the user's
// own. Sessions are read from the harnesses' files on disk, so those hooks no longer do anything.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UsageError } from '../errors.ts'
import { resolveWorktreeRoot } from './paths.ts'
import type { SessionHarness } from './types.ts'

const HOOK_MARKER = 'sessions _hook '

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const isReevalHookCommand = (cmd: unknown, harness: SessionHarness): boolean =>
  typeof cmd === 'string' && cmd.includes(`${HOOK_MARKER}${harness}`)

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {}
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new UsageError(
      `Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isObj(parsed)) throw new Error('root must be a JSON object')
    return parsed
  } catch (error) {
    throw new UsageError(
      `${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** Removes only reeval's hook entries from `.claude/settings.local.json`, preserving user hooks. */
export function removeClaudeSettings(existing: Record<string, unknown>): {
  next: Record<string, unknown>
  removed: number
} {
  if (!isObj(existing.hooks)) return { next: existing, removed: 0 }
  const hooks: Record<string, unknown> = { ...existing.hooks }
  let removed = 0
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) continue
    const nextGroups: unknown[] = []
    for (const group of value) {
      if (!isObj(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group)
        continue
      }
      const kept = (group.hooks as unknown[]).filter((entry) => {
        if (isObj(entry) && isReevalHookCommand(entry.command, 'claude-code')) {
          removed++
          return false
        }
        return true
      })
      if (kept.length > 0) nextGroups.push({ ...group, hooks: kept })
    }
    if (nextGroups.length > 0) hooks[event] = nextGroups
    else delete hooks[event]
  }
  return { next: { ...existing, hooks }, removed }
}

/** Removes only reeval's hook entries from `.cursor/hooks.json`, preserving user hooks. */
export function removeCursorHooks(existing: Record<string, unknown>): {
  next: Record<string, unknown>
  removed: number
} {
  if (!isObj(existing.hooks)) return { next: existing, removed: 0 }
  const hooks: Record<string, unknown> = { ...existing.hooks }
  let removed = 0
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) continue
    const kept = value.filter((entry) => {
      if (isObj(entry) && isReevalHookCommand(entry.command, 'cursor')) {
        removed++
        return false
      }
      return true
    })
    if (kept.length > 0) hooks[event] = kept
    else delete hooks[event]
  }
  return { next: { ...existing, hooks }, removed }
}

export type UninstallHookFileResult = {
  harness: SessionHarness
  path: string
  status: 'removed' | 'unchanged' | 'missing'
  eventsRemoved: number
}

export type SessionsUninstallResult = {
  repoRoot: string
  dryRun: boolean
  files: UninstallHookFileResult[]
}

export function uninstallSessionHooks(options: {
  cwd: string
  dryRun?: boolean
}): SessionsUninstallResult {
  const repoRoot = resolveWorktreeRoot(options.cwd)
  const harnesses: readonly SessionHarness[] = ['claude-code', 'cursor']
  const dryRun = !!options.dryRun
  const files: UninstallHookFileResult[] = []

  for (const harness of harnesses) {
    const relPath = harness === 'claude-code' ? '.claude/settings.local.json' : '.cursor/hooks.json'
    const absPath = join(repoRoot, relPath)
    if (!existsSync(absPath)) {
      files.push({ harness, path: relPath, status: 'missing', eventsRemoved: 0 })
      continue
    }
    const existing = readJsonObject(absPath)
    const stripped =
      harness === 'claude-code' ? removeClaudeSettings(existing) : removeCursorHooks(existing)
    if (stripped.removed > 0 && !dryRun) {
      writeFileSync(absPath, `${JSON.stringify(stripped.next, null, 2)}\n`, 'utf8')
    }
    files.push({
      harness,
      path: relPath,
      status: stripped.removed > 0 ? 'removed' : 'unchanged',
      eventsRemoved: stripped.removed,
    })
  }

  return { repoRoot, dryRun, files }
}

export function formatUninstallOutput(result: SessionsUninstallResult): string {
  const lines: string[] = []
  const verb = result.dryRun ? 'Would remove' : 'Removed'
  lines.push(`${verb} reeval sessions hooks in ${result.repoRoot}:`)
  for (const f of result.files) {
    const detail =
      f.status === 'missing'
        ? 'file not present'
        : f.status === 'unchanged'
          ? 'no reeval hooks found'
          : `${f.eventsRemoved} removed`
    lines.push(`  ${f.harness.padEnd(13)} ${f.path}: ${detail}`)
  }
  return lines.join('\n')
}
