// What a friction item needs so a developer can act on it without a second command: the newest
// kept evidence for one of its failures (raw text, masked and clipped, read from the local
// evidence database and never stored in `sessions.db` or exported), a likely cause with fix
// options and the file each one changes, a prompt to hand an agent, and local dismissals.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { plural } from '../text.ts'
import {
  type EvidenceCall,
  type EvidenceMode,
  type EvidenceSlice,
  evidenceDbPath,
  openEvidenceDb,
  readSlices,
} from './evidence.ts'
import { type FrictionItem, fingerprintCommand, frictionKey } from './insights.ts'
import { evidenceCommand, type Finding, permissionRuleFor } from './optimize.ts'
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

/** One way to fix a friction item, and the file it changes. */
export type FixOption = {
  /** Where the change goes: a file, `package.json` for a script, or `dismiss`. */
  target: string
  change: string
}

export type FrictionGuidance = {
  /** What most likely went wrong. */
  cause: string
  /** A fix `reeval sessions optimize` states in full, to apply as written; null when none. */
  mechanical: string | null
  /** Two or three options, each with the file it changes. */
  options: FixOption[]
}

const AGENTS = 'AGENTS.md'
const GLOBAL = '~/.claude/CLAUDE.md'
const SETTINGS = '.claude/settings.json'
const SCRIPT = 'package.json'
const DISMISS = 'dismiss'

/** The optimize finding that covers the item, the more specific `wrong-cwd` one first. */
export function frictionFinding(item: FrictionItem, findings: readonly Finding[]): Finding | null {
  const cwd = findings.find(
    (f) => f.rule === 'wrong-cwd' && f.id.startsWith(`wrong-cwd:${item.fingerprint}@`),
  )
  if (cwd && (item.failureKind === null || item.failureKind === 'not_found')) return cwd
  const key = frictionKey(item.kind, item.fingerprint, item.errorSig)
  return findings.find((f) => f.frictionKeys?.includes(key)) ?? null
}

/** The likely cause of a friction item and two or three ways to fix it, by its failure kind. */
export function frictionGuidance(
  item: FrictionItem,
  findings: readonly Finding[] = [],
): FrictionGuidance {
  const finding = frictionFinding(item, findings)
  const mechanical = finding?.fixKind === 'mechanical' ? finding.fix : null
  const fp = `\`${item.fingerprint}\``
  const shell = item.kind === 'shell'
  switch (item.failureKind) {
    case 'denied': {
      const rule = shell ? permissionRuleFor(item.fingerprint, item.errorSig) : item.fingerprint
      return {
        cause: 'A permission rule, a sandbox or the user refused the call.',
        // Optimize's permission fix is the first two options below, word for word.
        mechanical: finding?.rule === 'permission-denied' ? null : mechanical,
        options: [
          {
            target: SETTINGS,
            change: rule
              ? `If it is safe, add "${rule}" to permissions.allow (or Cursor's allowlist).`
              : `No allowlist rule is narrower than the program for ${fp}: approve it when asked, or add a package script for it.`,
          },
          {
            target: `${SETTINGS} + ${AGENTS}`,
            change: `If it must stay blocked, add it to permissions.deny (or a PreToolUse hook) and say in AGENTS.md what to run instead.`,
          },
          { target: DISMISS, change: 'If the user refused it on purpose, mark it not a problem.' },
        ],
      }
    }
    case 'policy':
      return {
        cause:
          'The harness itself refused the call (a hook, the auto mode classifier or a blocked pattern). No allowlist entry changes that.',
        mechanical: null,
        options: [
          { target: DISMISS, change: 'If the refusal was right, mark it not a problem.' },
          {
            target: AGENTS,
            change: `If agents keep trying ${fp}, say what to do instead.`,
          },
        ],
      }
    case 'not_found':
      return {
        cause:
          finding?.rule === 'wrong-cwd'
            ? `${fp} works from another directory: agents ran it from the wrong place.`
            : 'A missing dependency or script, a wrong path, or the wrong working directory.',
        mechanical,
        options: [
          {
            target: AGENTS,
            change: `The working command and the directory to run it from (specific to this repo).`,
          },
          { target: SCRIPT, change: 'A script that runs it, so agents call one name that exists.' },
          {
            target: GLOBAL,
            change:
              'If the tool is missing on every repo you use, install it or name the right binary there.',
          },
        ],
      }
    case 'shell_syntax':
      return {
        cause:
          'The shell could not parse the command (quoting, a heredoc, an operator it does not support).',
        mechanical,
        options: [
          {
            target: GLOBAL,
            change:
              'If agents get this wrong in every repo: a rule such as "write multi-line scripts to a file instead of inlining them".',
          },
          {
            target: AGENTS,
            change: `The exact working invocation of ${fp}, if it is this repo's.`,
          },
          { target: SCRIPT, change: 'A script that wraps the complex command.' },
        ],
      }
    case 'check_failed':
      return {
        cause: `${fp} ran and failed. Usually that is the task itself (a test the change broke), not the setup.`,
        mechanical,
        options: [
          {
            target: DISMISS,
            change: 'If the failures were the task itself, mark it not a problem.',
          },
          {
            target: AGENTS,
            change: `What ${fp} checks and how to run it narrowly before editing.`,
          },
          { target: SCRIPT, change: 'A faster, narrower script for the same check.' },
        ],
      }
    case 'timeout':
      return {
        cause: `${fp} ran past its timeout.`,
        mechanical,
        options: [
          { target: AGENTS, change: 'A faster or narrower variant to run instead.' },
          { target: SCRIPT, change: 'A script for that narrower variant.' },
          {
            target: SETTINGS,
            change: 'A longer timeout: BASH_DEFAULT_TIMEOUT_MS under "env".',
          },
        ],
      }
    case 'tool_error':
      return {
        cause: 'The tool rejected the call (bad arguments, a missing file, a server error).',
        mechanical,
        options: [
          {
            target: AGENTS,
            change: 'The right path or arguments, if they are specific to this repo.',
          },
          { target: GLOBAL, change: 'A rule, if agents make this mistake in every repo.' },
          {
            target: 'rule or skill',
            change: 'Fix the rule or skill that sends the agent down this path, if one does.',
          },
        ],
      }
    default:
      return {
        cause: item.hint,
        mechanical,
        options: [
          {
            target: AGENTS,
            change: `The working invocation of ${fp}, if it is specific to this repo.`,
          },
          shell
            ? { target: SCRIPT, change: 'A script the agent can call instead.' }
            : {
                target: 'rule or skill',
                change: 'Fix the rule or skill that sends the agent down this path, if one does.',
              },
          { target: GLOBAL, change: 'A rule, if agents make this mistake in every repo.' },
        ],
      }
  }
}

/** Evidence references for an agent: one per distinct turn, newest first, at most three. */
function evidenceRefs(item: FrictionItem): string[] {
  const seen = new Set<string>()
  for (const r of item.refs) {
    const cmd = evidenceCommand(r.sessionId, r.turn)
    if (seen.size < 3) seen.add(cmd)
  }
  if (!seen.size) for (const id of item.sessionIds.slice(0, 3)) seen.add(evidenceCommand(id, null))
  return [...seen]
}

/**
 * A prompt to hand an agent: read the evidence, confirm the cause, present two or three fixes with
 * the file each changes, and apply only the one the user picks. It points at the evidence rather
 * than quoting it.
 */
export function frictionAgentPrompt(
  repoRoot: string,
  item: FrictionItem,
  guidance: FrictionGuidance,
): string {
  const sig = item.errorSig ? ` (${item.errorSig})` : ''
  const kind = item.failureKind ? `, kind ${item.failureKind}` : ''
  return [
    `In ${repoRoot}, reeval sessions found a recurring failure: \`${item.fingerprint}\` failed ${plural(item.failures, 'time')} in ${plural(item.sessions, 'session')}${sig}${kind}.`,
    '',
    'Read the evidence first. Each command prints the turn’s prompt, the agent’s last reply and the failing calls with their errors (credentials masked), from a copy reeval kept or from the transcript while it exists. Turn N is the Nth prompt the user sent in that session.',
    ...evidenceRefs(item).map((c) => `- \`${c}\``),
    '',
    `Likely cause: ${guidance.cause}`,
    ...(guidance.mechanical ? [`reeval suggests: ${guidance.mechanical}`] : []),
    '',
    'Then:',
    '1. Confirm the cause against the evidence. If the failures were the task itself or normal work, say so and stop.',
    '2. Present 2 to 3 fix options, each naming the file it changes and why that file fits:',
    '   - this repo’s AGENTS.md (or CLAUDE.md) for commands, paths and directories specific to this repo',
    '   - ~/.claude/CLAUDE.md for habits that hold across repositories',
    '   - .claude/settings.json permissions or a hook for calls the harness refuses',
    '   - a package script for a command that is missing or keeps being guessed wrong',
    '   Candidates to start from:',
    ...guidance.options
      .filter((o) => o.target !== DISMISS)
      .map((o) => `   - ${o.target}: ${o.change}`),
    '3. Wait for me to pick one, then apply only that one. Do not change code for the original tasks.',
  ].join('\n')
}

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
