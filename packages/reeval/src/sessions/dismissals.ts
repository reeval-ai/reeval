// Findings the user marked fixed or not a problem, kept in `finding-dismissed.json` beside the
// sessions database (never in `sessions.db` or an export). A dismissed finding stays hidden until
// it happens again: a failure after the dismissal, or a session behind it that started later.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Why a finding was dismissed. */
export type DismissReason = 'fixed' | 'not-a-problem'

export const DISMISS_REASONS: readonly DismissReason[] = ['fixed', 'not-a-problem']

export type FindingDismissal = {
  /** When it was dismissed; it shows again once it happens after this. */
  at: string
  reason: DismissReason
}

type DismissalsFile = {
  version: 1
  /** Dismissals by repository, then by finding id. */
  repos: Record<string, Record<string, FindingDismissal>>
}

/** Dismissals live in `finding-dismissed.json` beside the sessions database. */
export const findingDismissalsPath = (sessionsDb: string): string =>
  join(dirname(sessionsDb), 'finding-dismissed.json')

function readDismissalsFile(path: string): DismissalsFile {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<DismissalsFile>
    if (raw && raw.version === 1 && raw.repos && typeof raw.repos === 'object') {
      return { version: 1, repos: raw.repos }
    }
  } catch {}
  return { version: 1, repos: {} }
}

/** A repository's dismissals, by finding id. */
export function readFindingDismissals(
  sessionsDb: string,
  repoRoot: string,
): Map<string, FindingDismissal> {
  const path = findingDismissalsPath(sessionsDb)
  if (!existsSync(path)) return new Map()
  return new Map(Object.entries(readDismissalsFile(path).repos[repoRoot] ?? {}))
}

/** Records a dismissal, replacing any earlier one for the same finding. */
export function dismissFinding(
  sessionsDb: string,
  repoRoot: string,
  id: string,
  reason: DismissReason,
  at: string = new Date().toISOString(),
): void {
  const path = findingDismissalsPath(sessionsDb)
  const file = readDismissalsFile(path)
  file.repos[repoRoot] = { ...file.repos[repoRoot], [id]: { at, reason } }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
  try {
    chmodSync(path, 0o600)
  } catch {}
}
