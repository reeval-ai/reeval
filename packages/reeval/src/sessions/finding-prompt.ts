// The one prompt reeval hands an agent for a finding, whatever view it is copied from: read the
// evidence, then either apply the stated fix or offer options and apply the one the user picks,
// with targets from the harnesses that recorded the sessions, and dismiss it when done.
import { AGENTS_FILE, DISMISS, type FixOption, globalRulesTarget } from './guidance.ts'
import type { HarnessProfile } from './harness-profile.ts'
import type { FindingEvidence } from './optimize.ts'

export type FindingPromptInput = {
  repoRoot: string
  id: string
  title: string
  detail: string
  fixKind: 'mechanical' | 'judgment'
  fix: string
  evidence: readonly FindingEvidence[]
  /** The harnesses behind the finding, for where each kind of fix goes. */
  profiles: readonly HarnessProfile[]
  /** For a judgment finding, what to look for in the evidence. */
  ask: string | null
  /** For a friction finding, its likely cause and candidate fixes. */
  guidance: { cause: string; options: readonly FixOption[] } | null
}

/** `s` as one shell word. */
const shellWord = (s: string): string =>
  /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`

/** The command that dismisses a finding, as a prompt tells an agent to run it. */
export const dismissCommand = (id: string, reason: 'fixed' | 'not-a-problem'): string =>
  `reeval sessions dismiss ${shellWord(id)} --reason ${reason}`

/**
 * Where to open the raw transcript if the evidence isn't enough. Cursor keeps sessions in its own
 * database rather than a file, which reeval names `cursor:<id>`; only the evidence command reads it.
 */
function transcriptNote(path: string | null): string {
  if (!path) return ''
  if (path.startsWith('cursor:')) return ' (in Cursor’s database: read it with the command)'
  return ` (transcript: ${path})`
}

/** Where each kind of fix goes in these harnesses, one line each. */
function whereFixesGo(profiles: readonly HarnessProfile[]): string[] {
  const rules = profiles.map((p) => `${p.rulesFiles.join(' or ')} for ${p.label}`).join('; ')
  const perms = profiles
    .map((p) => (p.permissions ? `${p.permissions.file} for ${p.label}` : null))
    .filter(Boolean)
  const skills = profiles.map((p) => `${p.skillDirs[0]} for ${p.label}`).join('; ')
  return [
    `- this repo's rules (${rules}; when CLAUDE.md only imports ${AGENTS_FILE}, edit ${AGENTS_FILE}) for commands, paths and directories specific to this repo`,
    `- ${globalRulesTarget(profiles)} for habits that hold across repositories`,
    ...(perms.length ? [`- ${perms.join('; ')} for calls the harness refuses`] : []),
    '- a package script for a command that is missing or keeps being guessed wrong',
    `- a skill (${skills}) for a procedure agents need only for some tasks`,
  ]
}

export function findingPrompt(f: FindingPromptInput): string {
  const lines = [`In ${f.repoRoot}, reeval sessions found: ${f.title}`, f.detail]
  if (f.profiles.length) {
    lines.push(`The sessions were recorded by ${f.profiles.map((p) => p.label).join(' and ')}.`)
  }
  if (f.evidence.length) {
    lines.push(
      '',
      'Read the evidence for each session first. Each command prints the turn’s prompt, the agent’s last reply and its failing calls with their errors (credentials masked), from a copy reeval kept or from the transcript while it exists. Turn N is the Nth prompt the user sent in that session.',
      ...f.evidence.map((e) => `- \`${e.command}\`${transcriptNote(e.transcriptPath)}`),
    )
  }
  if (f.guidance) lines.push('', `Likely cause: ${f.guidance.cause}`)
  lines.push('')
  if (f.fixKind === 'mechanical') {
    lines.push(
      `The fix: ${f.fix}`,
      '',
      'Then:',
      '1. Check that it still applies: the file or setting may already have the change. If it does, say so and stop.',
      '2. Apply exactly that change, nothing else, and show me the diff.',
      `3. Run \`${dismissCommand(f.id, 'fixed')}\`, so reeval stops showing it until it happens again.`,
    )
    return lines.join('\n')
  }
  const candidates = f.guidance
    ? f.guidance.options.filter((o) => o.target !== DISMISS).map((o) => `${o.target}: ${o.change}`)
    : [f.fix]
  lines.push(
    'Then:',
    `1. ${f.ask ? `${f.ask} ` : ''}Confirm the finding against the evidence. If it shows normal work (the task itself, a test the change broke), say so, run \`${dismissCommand(f.id, 'not-a-problem')}\` and stop.`,
    '2. Present 2 to 3 fix options, each naming the file it changes and why that file fits:',
    ...whereFixesGo(f.profiles).map((l) => `   ${l}`),
    '   Candidates to start from:',
    ...candidates.map((c) => `   - ${c}`),
    '3. Wait for me to pick one, then apply only that one. Do not change code for the original tasks.',
    `4. Run \`${dismissCommand(f.id, 'fixed')}\`, so reeval stops showing it until it happens again.`,
  )
  return lines.join('\n')
}
