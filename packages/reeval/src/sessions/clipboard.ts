// Copying text to the system clipboard and finding a program on PATH, for the sessions TUI's row
// actions (`p` copies an agent prompt, `a` opens `claude` with it).
import { spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

/** Clipboard programs to try, in order, per platform: the command and its arguments. */
function clipboardCommands(platform: NodeJS.Platform): Array<[string, string[]]> {
  if (platform === 'darwin') return [['pbcopy', []]]
  if (platform === 'win32') return [['clip', []]]
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ]
}

/** Whether `program` is an executable on `PATH`. */
export function onPath(program: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      try {
        accessSync(join(dir, program + ext), constants.X_OK)
        return true
      } catch {}
    }
  }
  return false
}

/** The OSC 52 escape that asks the terminal to put `text` on the clipboard. */
export const osc52 = (text: string): string =>
  `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`

/**
 * Copies `text` with the platform's clipboard program; the program used, or null when none worked
 * (the caller can fall back to {@link osc52}).
 */
export function copyToClipboard(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  for (const [cmd, args] of clipboardCommands(platform)) {
    if (!onPath(cmd, env)) continue
    const r = spawnSync(cmd, args, { input: text, stdio: ['pipe', 'ignore', 'ignore'], env })
    if (r.status === 0) return cmd
  }
  return null
}

/**
 * The footer notice after copying a prompt: `tool` is the clipboard program used (null when the
 * terminal escape was sent instead). It suggests `a` only with `launch`, the harness `a` opens.
 */
export function copyPromptNotice(tool: string | null, launch: string | null): string {
  if (tool) return `Agent prompt copied (${tool}). Paste it into your agent.`
  const sent = 'Agent prompt sent to the terminal clipboard (OSC 52).'
  return launch ? `${sent} If nothing pastes, press a to open ${launch} with it.` : sent
}
