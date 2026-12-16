// What most likely went wrong with a friction item, and two or three ways to fix it, each naming
// the file it changes in the harnesses that recorded its sessions.
import { type HarnessProfile, perHarness, permissionAdvice, profilesOf } from './harness-profile.ts'
import { type FrictionItem, frictionKey } from './insights.ts'
import type { Finding } from './optimize.ts'
import { SESSION_HARNESSES, type SessionHarness } from './types.ts'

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

export const AGENTS_FILE = 'AGENTS.md'
const SCRIPT = 'package.json'
export const DISMISS = 'dismiss'

/** Where the user's rules for every repository live in these harnesses: a file, or a setting. */
export function globalRulesTarget(profiles: readonly HarnessProfile[]): string {
  return [...new Set(profiles.map((p) => p.globalRules ?? p.globalRulesHint))].join(' or ')
}

/** The optimize finding that covers the item, the more specific `wrong-cwd` one first. */
export function frictionFinding(item: FrictionItem, findings: readonly Finding[]): Finding | null {
  const cwd = findings.find(
    (f) => f.rule === 'wrong-cwd' && f.id.startsWith(`wrong-cwd:${item.fingerprint}@`),
  )
  if (cwd && (item.failureKind === null || item.failureKind === 'not_found')) return cwd
  const key = frictionKey(item.kind, item.fingerprint, item.errorSig)
  return findings.find((f) => f.frictionKeys?.includes(key)) ?? null
}

/**
 * The likely cause of a friction item and two or three ways to fix it, by its failure kind. Files
 * a harness owns are those of the harnesses behind its finding's sessions, else `harnesses`.
 */
export function frictionGuidance(
  item: FrictionItem,
  findings: readonly Finding[] = [],
  harnesses: readonly SessionHarness[] = SESSION_HARNESSES,
): FrictionGuidance {
  const finding = frictionFinding(item, findings)
  const behind = new Set(finding?.sessions.map((s) => s.harness) ?? [])
  const profiles = profilesOf(behind.size ? behind : harnesses)
  const mechanical = finding?.fixKind === 'mechanical' ? finding.fix : null
  const fp = `\`${item.fingerprint}\``
  const shell = item.kind === 'shell'
  const global = globalRulesTarget(profiles)
  switch (item.failureKind) {
    case 'denied': {
      const advice = profiles.map((p) => ({ p, ...permissionAdvice(p, item) }))
      const files = [...new Set(advice.map((a) => a.target))].join(', ')
      return {
        cause: 'A permission rule, a sandbox or the user refused the call.',
        // Optimize's permission fix is the first two options below, word for word.
        mechanical: finding?.rule === 'permission-denied' ? null : mechanical,
        options: [
          ...advice.map((a) => ({ target: a.target, change: a.allow })),
          {
            target: `${files} + ${AGENTS_FILE}`,
            change: perHarness(profiles, (p) => advice.find((a) => a.p === p)?.deny ?? ''),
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
          { target: AGENTS_FILE, change: `If agents keep trying ${fp}, say what to do instead.` },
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
            target: AGENTS_FILE,
            change: `The working command and the directory to run it from (specific to this repo).`,
          },
          { target: SCRIPT, change: 'A script that runs it, so agents call one name that exists.' },
          {
            target: global,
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
            target: global,
            change:
              'If agents get this wrong in every repo: a rule such as "write multi-line scripts to a file instead of inlining them".',
          },
          {
            target: AGENTS_FILE,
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
            target: AGENTS_FILE,
            change: `What ${fp} checks and how to run it narrowly before editing.`,
          },
          { target: SCRIPT, change: 'A faster, narrower script for the same check.' },
        ],
      }
    case 'timeout': {
      const timeouts = profiles.flatMap((p) =>
        p.shellTimeout
          ? [
              {
                target: p.shellTimeout.file,
                change: `A longer timeout: ${p.shellTimeout.setting}${profiles.length > 1 ? ` (${p.label})` : ''}.`,
              },
            ]
          : [],
      )
      return {
        cause: `${fp} ran past its timeout.`,
        mechanical,
        options: [
          { target: AGENTS_FILE, change: 'A faster or narrower variant to run instead.' },
          { target: SCRIPT, change: 'A script for that narrower variant.' },
          ...timeouts,
        ],
      }
    }
    case 'tool_error':
      return {
        cause: 'The tool rejected the call (bad arguments, a missing file, a server error).',
        mechanical,
        options: [
          {
            target: AGENTS_FILE,
            change: 'The right path or arguments, if they are specific to this repo.',
          },
          { target: global, change: 'A rule, if agents make this mistake in every repo.' },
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
            target: AGENTS_FILE,
            change: `The working invocation of ${fp}, if it is specific to this repo.`,
          },
          shell
            ? { target: SCRIPT, change: 'A script the agent can call instead.' }
            : {
                target: 'rule or skill',
                change: 'Fix the rule or skill that sends the agent down this path, if one does.',
              },
          { target: global, change: 'A rule, if agents make this mistake in every repo.' },
        ],
      }
  }
}
