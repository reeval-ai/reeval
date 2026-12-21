// Where each harness that records sessions reads rules, skills, permissions and MCP servers, and how
// to start it with a prompt. Rules files and skill directories come from `@reeval/agents`, so
// sessions and eval runs agree; the rest is from each harness's own documentation.
import { LAYOUTS, SKILL_LAYOUTS } from '@reeval/agents'
import type { SessionHarness } from './types.ts'

/** How a harness's allowlist names an allowed command or tool. */
export type PermissionsProfile = {
  /** The repo file that holds the allowlist. */
  file: string
  /** The change that allows commands starting with `prefix` (`gh pr view`). */
  allowShell(prefix: string): string
  /** The change that allows one tool (`WebFetch`, `mcp__server__tool`); null when the file can't. */
  allowTool(tool: string): string | null
  /** The change that keeps commands starting with `prefix` blocked; null when the file has no deny list. */
  denyShell: ((prefix: string) => string) | null
}

export type HarnessProfile = {
  harness: SessionHarness
  label: string
  /** Repo files the harness reads rules from, the one a new rule goes in first. */
  rulesFiles: readonly string[]
  /** Repo skill directories the harness loads skills from. */
  skillDirs: readonly string[]
  /** The file holding the user's rules for every repository; null when they live in settings. */
  globalRules: string | null
  /** Where those rules live when there is no file. */
  globalRulesHint: string
  permissions: PermissionsProfile | null
  /** Repo MCP config files, the shared one first. */
  mcpConfig: readonly string[]
  /** Where the shell tool's default timeout is set; null when the harness has no such setting. */
  shellTimeout: { file: string; setting: string } | null
  /**
   * Starting the harness's CLI with a prompt: the first of `bins` on PATH, with `args(prompt)`.
   * Null when no CLI documents starting an interactive session from a prompt.
   */
  launch: { bins: readonly string[]; args(prompt: string): string[] } | null
}

const skillDirs = (layout: {
  workspaceSkillDir: string
  alsoReadsSkillDirs?: readonly string[]
}): string[] => [...new Set([layout.workspaceSkillDir, ...(layout.alsoReadsSkillDirs ?? [])])]

/** `mcp__github__get_pr` → `github:get_pr`, as Cursor's allowlist names MCP tools. */
const cursorMcpName = (tool: string): string => {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool)
  return m ? `${m[1]}:${m[2]}` : tool
}

export const HARNESS_PROFILES: Record<SessionHarness, HarnessProfile> = {
  // https://code.claude.com/docs/en/memory, /settings, /permissions, /mcp, /cli-reference
  'claude-code': {
    harness: 'claude-code',
    label: 'Claude Code',
    rulesFiles: [LAYOUTS['claude-code'].rulesFile],
    skillDirs: skillDirs(SKILL_LAYOUTS['claude-code']),
    globalRules: '~/.claude/CLAUDE.md',
    globalRulesHint: '~/.claude/CLAUDE.md',
    permissions: {
      file: '.claude/settings.json',
      allowShell: (prefix) =>
        `add "Bash(${prefix} *)" to permissions.allow in .claude/settings.json`,
      allowTool: (tool) => `add "${tool}" to permissions.allow in .claude/settings.json`,
      denyShell: (prefix) => `add "Bash(${prefix} *)" to permissions.deny in .claude/settings.json`,
    },
    mcpConfig: ['.mcp.json'],
    shellTimeout: { file: '.claude/settings.json', setting: 'env.BASH_DEFAULT_TIMEOUT_MS' },
    launch: { bins: ['claude'], args: (prompt) => [prompt] },
  },
  // https://docs.grok.com/build/agents-window/rules, /skills, /mcp, /reference/permissions.md
  // (cursor.com/docs redirects there). The terminal agent the docs name now is `grok`, a harness
  // of its own, and none documents opening an interactive session from a prompt, so no launch.
  cursor: {
    harness: 'cursor',
    label: 'Cursor',
    rulesFiles: [LAYOUTS.cursor.rulesFile, '.cursor/rules/*.mdc'],
    skillDirs: skillDirs(SKILL_LAYOUTS.cursor),
    globalRules: null,
    globalRulesHint: 'Cursor settings, under Rules',
    permissions: {
      file: '.cursor/permissions.json',
      allowShell: (prefix) => `add "${prefix}" to terminalAllowlist in .cursor/permissions.json`,
      allowTool: (tool) =>
        tool.startsWith('mcp__')
          ? `add "${cursorMcpName(tool)}" to mcpAllowlist in .cursor/permissions.json`
          : null,
      denyShell: null,
    },
    mcpConfig: ['.cursor/mcp.json'],
    shellTimeout: null,
    launch: null,
  },
}

export const profileOf = (harness: SessionHarness): HarnessProfile => HARNESS_PROFILES[harness]

/** Whether a repo-relative skill file is in one of the harness's skill directories. */
export function readsSkill(harness: SessionHarness, path: string): boolean {
  const lower = path.toLowerCase()
  return profileOf(harness).skillDirs.some((dir) => lower.startsWith(`${dir.toLowerCase()}/`))
}

/** The profiles of `harnesses`, in table order, so text that lists them reads the same each time. */
export function profilesOf(harnesses: Iterable<SessionHarness>): HarnessProfile[] {
  const set = new Set(harnesses)
  return Object.values(HARNESS_PROFILES).filter((p) => set.has(p.harness))
}

/**
 * One harness's line, or one line per harness when they differ: `Claude Code: …  Cursor: …`.
 * Harnesses whose line is the same share it.
 */
export function perHarness(
  profiles: readonly HarnessProfile[],
  line: (p: HarnessProfile) => string,
): string {
  const lines = profiles.map((p) => ({ p, text: line(p) }))
  const distinct = [...new Set(lines.map((l) => l.text))]
  if (distinct.length <= 1) return distinct[0] ?? ''
  return lines.map(({ p, text }) => `${p.label}: ${text}`).join(' ')
}

/** Programs that only set up or wait for the command after them; never the one refused. */
const SETUP_PROGRAMS = new Set(['cd', 'export', 'sleep', 'echo', 'true', 'set', 'source', '.'])

/**
 * The command prefix an allowlist entry for a fingerprint should name: the program and the
 * subcommand words before its first argument or flag (`gh pr view`). Of several `;` segments it
 * takes the one whose program the error names, else the first that isn't setup (`cd`, `sleep`).
 * Null when no prefix is narrow enough: a flag before the subcommand (`git -C <arg> push`) would
 * leave only the program, which allows every subcommand.
 */
export function commandPrefixFor(
  fingerprint: string,
  errorSig: string | null = null,
): string | null {
  const segments = fingerprint
    .split(' ; ')
    .map((seg) => seg.split(' '))
    .filter((words) => words[0] && !SETUP_PROGRAMS.has(words[0]))
  const named = errorSig
    ? segments.find((words) =>
        new RegExp(`(?:^|[\\s:/])${escapeRe(words[0] as string)}\\b`).test(errorSig),
      )
    : undefined
  const seg = named ?? segments[0]
  if (!seg) return null
  const prefix: string[] = []
  for (const w of seg) {
    if (w === '<arg>' || w.startsWith('-') || w.endsWith('…')) break
    prefix.push(w)
  }
  const narrow = prefix.length > 1 || prefix.length === seg.length || seg[1] === '<arg>'
  return narrow ? prefix.join(' ') : null
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A refused call, as friction groups it. */
export type RefusedCall = { kind: 'shell' | 'tool'; fingerprint: string; errorSig: string | null }

/**
 * How to stop a harness refusing a call that is safe (`allow`), and how to keep it refused and
 * point agents elsewhere when it isn't (`deny`), each one sentence for that harness.
 */
export function permissionAdvice(
  p: HarnessProfile,
  call: RefusedCall,
): { target: string; allow: string; deny: string } {
  const fp = `\`${call.fingerprint}\``
  const prefix = call.kind === 'shell' ? commandPrefixFor(call.fingerprint, call.errorSig) : null
  const perms = p.permissions
  const change =
    call.kind === 'shell'
      ? prefix && perms
        ? perms.allowShell(prefix)
        : null
      : (perms?.allowTool(call.fingerprint) ?? null)
  const allow = change
    ? `If it is safe, ${change}.`
    : call.kind === 'shell' && perms
      ? `No allowlist entry is narrower than the program for ${fp}: approve it when asked, or add a package script for it.`
      : `If it is safe, allow it in ${p.label}'s settings.`
  const deny =
    prefix && perms?.denyShell
      ? `If it must stay blocked, ${perms.denyShell(prefix)} and say in AGENTS.md what to run instead.`
      : 'If it must stay blocked, say in AGENTS.md what to run instead.'
  return { target: perms?.file ?? `${p.label} settings`, allow, deny }
}

/** Each harness's CLI that `a` can start, by the first of its `launch.bins` on PATH. */
export type LaunchBins = Partial<Record<SessionHarness, string>>

/** The launch CLIs `onPath` finds, for the harnesses that have one. */
export function findLaunchBins(onPath: (bin: string) => boolean): LaunchBins {
  const out: LaunchBins = {}
  for (const p of Object.values(HARNESS_PROFILES)) {
    const bin = p.launch?.bins.find((b) => onPath(b))
    if (bin) out[p.harness] = bin
  }
  return out
}

/** The first of `harnesses` whose CLI is on PATH: the one `a` starts. */
export function launchTarget(
  harnesses: readonly SessionHarness[] | undefined,
  bins: LaunchBins,
): SessionHarness | null {
  return harnesses?.find((h) => bins[h] !== undefined) ?? null
}
