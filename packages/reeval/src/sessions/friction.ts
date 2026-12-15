// What a friction item needs so a developer can act on it without a second command: the newest
// kept evidence for one of its failures (raw text, masked and clipped, read from the local
// evidence database and never stored in `sessions.db` or exported), a likely cause with fix
// options and the file each one changes, and local dismissals.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  type EvidenceCall,
  type EvidenceMode,
  type EvidenceSlice,
  evidenceDbPath,
  openEvidenceDb,
  readSlices,
} from './evidence.ts'
import { frictionGuidance } from './guidance.ts'
import { type FrictionItem, fingerprintCommand } from './insights.ts'
import { evidenceCommand, type Finding } from './optimize.ts'
import { scrubErrorSignature } from './paths.ts'

/** The newest kept evidence for one of a friction item's failures. */
export type FrictionEvidence = {
  sessionId: string
  turn: number
  tool: string
  /** The redacted, clipped command line of a shell call. */
  command: string | null
  /** The raw error, clipped and with credentials masked; null for a subagent's call. */
  error: string | null
  /** The turn's prompt, clipped and with credentials masked. */
  prompt: string | null
  /** The subagent that made the call; null for the main agent. */
  agentId: string | null
}

/** The key a friction item is selected and dismissed by. */
export const frictionRowKey = (f: Pick<FrictionItem, 'kind' | 'fingerprint' | 'errorSig'>) =>
  `${f.kind}:${f.fingerprint}:${f.errorSig ?? ''}`

/** Whether a slice's call is one of the item's failures, when no pointer matches it exactly. */
function sameShape(item: FrictionItem, call: EvidenceCall): boolean {
  if (item.kind === 'shell')
    return !!call.command && fingerprintCommand(call.command) === item.fingerprint
  return call.tool === item.fingerprint
}

/**
 * The newest kept evidence for one of the item's failures: the call its pointer names in the turn's
 * slice, else a call of the same command or tool there. One with an error wins over one without.
 */
export function readFrictionEvidence(
  db: DatabaseSync,
  item: FrictionItem,
): FrictionEvidence | null {
  const slices = new Map<string, EvidenceSlice | undefined>()
  let loose: FrictionEvidence | null = null
  for (const ref of item.refs) {
    if (ref.turn === null) continue
    const key = `${ref.sessionId}#${ref.turn}`
    if (!slices.has(key)) slices.set(key, readSlices(db, ref.sessionId, ref.turn)[0])
    const slice = slices.get(key)
    if (!slice) continue
    const exact = ref.entryRef ? slice.calls.find((c) => c.entryRef === ref.entryRef) : undefined
    const call = exact ?? slice.calls.find((c) => sameShape(item, c))
    if (!call) continue
    const evidence: FrictionEvidence = {
      sessionId: slice.sessionId,
      turn: slice.turn,
      tool: call.tool,
      command: call.command,
      error: call.error,
      prompt: slice.prompt,
      agentId: call.agentId,
    }
    if (call.error) return evidence
    loose ??= evidence
  }
  return loose
}

/**
 * The items with their newest kept evidence attached (null where none was kept). Reads nothing
 * with `sessions.evidence: off` or no evidence database.
 */
export function attachFrictionEvidence(
  sessionsDb: string,
  items: readonly FrictionItem[],
  mode: EvidenceMode,
): FrictionItem[] {
  const path = evidenceDbPath(sessionsDb)
  if (mode === 'off' || !items.length || !existsSync(path)) {
    return items.map((f) => ({ ...f, evidence: null }))
  }
  let db: DatabaseSync | null = null
  try {
    db = openEvidenceDb(path)
    const open = db
    return items.map((f) => ({ ...f, evidence: readFrictionEvidence(open, f) }))
  } catch {
    return items.map((f) => ({ ...f, evidence: null }))
  } finally {
    db?.close()
  }
}

/** The command that prints the evidence of an item's newest failure with a known turn. */
export function frictionEvidenceCommand(item: FrictionItem): string | null {
  const ref = item.refs.find((r) => r.turn !== null) ?? item.refs[0]
  if (ref) return evidenceCommand(ref.sessionId, ref.turn)
  const session = item.sessionIds[0]
  return session ? evidenceCommand(session, null) : null
}

/** Error lines a friction item's detail shows. */
export const FRICTION_ERROR_LINES = 4

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text)

/** What a friction item's detail shows of what failed. */
export type FrictionShown = {
  /** The command (or tool) that failed. */
  ran: string | null
  /** The first lines of the masked error; the scrubbed template when nothing was kept. */
  error: string[]
  /** Whether `error` is the kept text (true) or only the scrubbed template. */
  kept: boolean
  /** The first line of the turn's prompt, when kept. */
  prompt: string | null
  /** The session (short id) and turn the evidence is from. */
  where: string | null
  /** The command that prints the full evidence. */
  evidenceCommand: string | null
}

/**
 * The lines of an error worth showing: from the line its scrubbed template was taken from (else
 * the first line that reads as an error) on, so a code frame or `Exit code 1` printed above the
 * message does not use up the room.
 */
export function errorExcerpt(
  text: string,
  errorSig: string | null,
  max: number = FRICTION_ERROR_LINES,
): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
  let at = errorSig ? lines.findIndex((l) => scrubErrorSignature(l) === errorSig) : -1
  if (at < 0) at = lines.findIndex((l) => scrubErrorSignature(l) !== null)
  return lines.slice(Math.max(0, at), Math.max(0, at) + max)
}

/** What failed, from the item's kept evidence, else its scrubbed template. */
export function frictionShown(item: FrictionItem): FrictionShown {
  const ev = item.evidence
  if (ev) {
    const lines = errorExcerpt(ev.error ?? '', item.errorSig)
    const prompt = ev.prompt?.split('\n').find((l) => l.trim())
    return {
      ran: ev.command ?? (ev.tool !== item.fingerprint ? ev.tool : item.fingerprint),
      error: lines.length ? lines.map((l) => clip(l, 240)) : item.errorSig ? [item.errorSig] : [],
      kept: lines.length > 0,
      prompt: prompt ? clip(prompt.trim(), 160) : null,
      where: `${ev.sessionId.slice(0, 8)} turn ${ev.turn}${ev.agentId ? ` (subagent ${ev.agentId})` : ''}`,
      evidenceCommand: evidenceCommand(ev.sessionId, ev.turn),
    }
  }
  return {
    ran: item.sampleCommand ?? (item.kind === 'tool' ? item.fingerprint : null),
    error: item.errorSig ? [item.errorSig] : [],
    kept: false,
    prompt: null,
    where: null,
    evidenceCommand: frictionEvidenceCommand(item),
  }
}

// --- Cause and fix options ---------------------------------------------------------------------

export {
  type FixOption,
  type FrictionGuidance,
  frictionFinding,
  frictionGuidance,
} from './guidance.ts'

// --- Dismissals --------------------------------------------------------------------------------

/** Why a friction item was dismissed. */
export type DismissReason = 'fixed' | 'not-a-problem'

export type FrictionDismissal = {
  /** When it was dismissed; it shows again once it fails after this. */
  at: string
  reason: DismissReason
}

type DismissalsFile = {
  version: 1
  /** Dismissals by repository, then by {@link frictionRowKey}. */
  repos: Record<string, Record<string, FrictionDismissal>>
}

/** Dismissals live in `friction-dismissed.json` beside the sessions database. */
export const frictionDismissalsPath = (sessionsDb: string): string =>
  join(dirname(sessionsDb), 'friction-dismissed.json')

function readDismissalsFile(path: string): DismissalsFile {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<DismissalsFile>
    if (raw && raw.version === 1 && raw.repos && typeof raw.repos === 'object') {
      return { version: 1, repos: raw.repos }
    }
  } catch {}
  return { version: 1, repos: {} }
}

/** A repository's dismissals, by {@link frictionRowKey}. */
export function readFrictionDismissals(
  sessionsDb: string,
  repoRoot: string,
): Map<string, FrictionDismissal> {
  const path = frictionDismissalsPath(sessionsDb)
  if (!existsSync(path)) return new Map()
  return new Map(Object.entries(readDismissalsFile(path).repos[repoRoot] ?? {}))
}

/** Records a dismissal, replacing any earlier one for the same item. */
export function dismissFriction(
  sessionsDb: string,
  repoRoot: string,
  key: string,
  reason: DismissReason,
  at: string = new Date().toISOString(),
): void {
  const path = frictionDismissalsPath(sessionsDb)
  const file = readDismissalsFile(path)
  file.repos[repoRoot] = { ...file.repos[repoRoot], [key]: { at, reason } }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
  try {
    chmodSync(path, 0o600)
  } catch {}
}

/** Whether a dismissal still hides the item: it has not failed since it was dismissed. */
export const isDismissed = (
  item: FrictionItem,
  dismissals: ReadonlyMap<string, FrictionDismissal>,
): boolean => {
  const d = dismissals.get(frictionRowKey(item))
  return !!d && Date.parse(item.lastSeen) <= Date.parse(d.at)
}

// --- Text --------------------------------------------------------------------------------------

/**
 * What failed, the likely cause and the fix options, as lines for the TUI's detail and the plain
 * report. Kept text when there is some; else the scrubbed template and the command to read more.
 */
export function frictionDetailLines(
  item: FrictionItem,
  findings: readonly Finding[] = [],
): string[] {
  const shown = frictionShown(item)
  const g = frictionGuidance(item, findings)
  const lines: string[] = []
  if (shown.ran) lines.push(`Ran: ${shown.ran}`)
  if (shown.kept) {
    for (const [i, l] of shown.error.entries()) lines.push(`${i ? '       ' : 'Error: '}${l}`)
  } else {
    lines.push(`Error: ${shown.error[0] ?? 'no error text was recorded'}`)
    if (shown.evidenceCommand) {
      lines.push(`  No kept evidence shows the real text. Try: ${shown.evidenceCommand}`)
    }
  }
  if (shown.prompt) lines.push(`Prompt: "${shown.prompt}" (${shown.where})`)
  else if (shown.where) lines.push(`From: ${shown.where}`)
  lines.push(`Likely cause: ${g.cause}`)
  if (g.mechanical) lines.push(`Fix: ${g.mechanical}`)
  lines.push('Options:')
  for (const [i, o] of g.options.entries()) lines.push(`  ${i + 1}. ${o.target}: ${o.change}`)
  return lines
}

/** {@link frictionDetailLines} as markdown. */
export function frictionMarkdownLines(
  item: FrictionItem,
  findings: readonly Finding[] = [],
): string[] {
  const shown = frictionShown(item)
  const g = frictionGuidance(item, findings)
  const lines: string[] = []
  if (shown.ran) lines.push(`- **Ran:** \`${shown.ran}\``)
  if (shown.kept) {
    lines.push('- **Error:**', '', '  ````text', ...shown.error.map((l) => `  ${l}`), '  ````', '')
  } else {
    lines.push(
      `- **Error:** ${shown.error[0] ? `\`${shown.error[0]}\`` : 'no error text was recorded'}${shown.evidenceCommand ? ` (no kept evidence; try \`${shown.evidenceCommand}\`)` : ''}`,
    )
  }
  if (shown.prompt) lines.push(`- **Prompt:** "${shown.prompt}" (${shown.where})`)
  lines.push(`- **Likely cause:** ${g.cause}`)
  if (g.mechanical) lines.push(`- **Fix:** ${g.mechanical}`)
  lines.push('- **Options:**')
  for (const [i, o] of g.options.entries()) lines.push(`  ${i + 1}. \`${o.target}\`: ${o.change}`)
  return lines
}
