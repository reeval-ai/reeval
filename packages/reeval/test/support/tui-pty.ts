// Drives a TUI in a real pseudo-terminal (test/support/pty_driver.py) and keeps a screen of what it drew,
// so tests can send keys and assert on the text a person would see at a given terminal size.
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import stringWidth from 'string-width'

const PTY_SCRIPT = fileURLToPath(new URL('./pty_driver.py', import.meta.url))

/** The keys tests send, as a terminal encodes them. */
export const KEYS = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  enter: '\r',
  tab: '\t',
  escape: '\x1b',
  backspace: '\x7f',
  pageUp: '\x1b[5~',
  pageDown: '\x1b[6~',
  ctrlC: '\x03',
} as const

const segmenter = new Intl.Segmenter()

/**
 * A minimal VT100 screen: printable text (wide characters take two cells), cursor moves, erase
 * line and display, the alternate screen and autowrap. Colors and other modes are ignored.
 */
export class Screen {
  cols: number
  rows: number
  private cells: string[][]
  /** The SGR state each cell was drawn with, as its parameter string ('' for none). */
  private attrs: string[][]
  private sgr: string[] = []
  private x = 0
  private y = 0
  private saved = { x: 0, y: 0 }
  private wrapPending = false
  private rest = ''

  constructor(cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
    this.cells = this.blank()
    this.attrs = this.blank('')
  }

  private blank(fill = ' '): string[][] {
    return Array.from({ length: this.rows }, () => Array<string>(this.cols).fill(fill))
  }

  resize(cols: number, rows: number): void {
    const old = this.cells
    const oldAttrs = this.attrs
    this.cols = cols
    this.rows = rows
    this.cells = this.blank()
    this.attrs = this.blank('')
    for (let r = 0; r < Math.min(rows, old.length); r++) {
      for (let c = 0; c < Math.min(cols, old[r]?.length ?? 0); c++) {
        ;(this.cells[r] as string[])[c] = (old[r] as string[])[c] as string
        ;(this.attrs[r] as string[])[c] = (oldAttrs[r] as string[])[c] as string
      }
    }
    this.x = Math.min(this.x, cols - 1)
    this.y = Math.min(this.y, rows - 1)
  }

  /** The screen as lines, trailing spaces trimmed. */
  lines(): string[] {
    return this.cells.map((row) => row.join('').trimEnd())
  }

  text(): string {
    return this.lines().join('\n')
  }

  /** The SGR parameters cell (`row`, `col`) was drawn with: '' when plain. */
  attrAt(row: number, col: number): string {
    return this.attrs[row]?.[col] ?? ''
  }

  /** Where `needle` first appears on screen, as a row and a column in cells. */
  find(needle: string): { row: number; col: number } | null {
    for (let r = 0; r < this.rows; r++) {
      const row = this.cells[r] as string[]
      const joined = row.join('')
      const at = joined.indexOf(needle)
      if (at < 0) continue
      // Wide characters leave an empty cell after them, so count cells, not string offsets.
      let col = 0
      let len = 0
      while (len < at) len += (row[col++] as string).length
      return { row: r, col }
    }
    return null
  }

  private scroll(): void {
    this.cells.shift()
    this.cells.push(Array<string>(this.cols).fill(' '))
    this.attrs.shift()
    this.attrs.push(Array<string>(this.cols).fill(''))
  }

  private lineFeed(): void {
    if (this.y === this.rows - 1) this.scroll()
    else this.y++
  }

  private put(ch: string): void {
    const w = Math.max(1, stringWidth(ch))
    if (this.wrapPending || this.x + w > this.cols) {
      this.x = 0
      this.lineFeed()
      this.wrapPending = false
    }
    const row = this.cells[this.y] as string[]
    const attr = this.attrs[this.y] as string[]
    row[this.x] = ch
    attr[this.x] = this.sgr.join(';')
    if (w === 2 && this.x + 1 < this.cols) {
      row[this.x + 1] = ''
      attr[this.x + 1] = attr[this.x] as string
    }
    this.x += w
    if (this.x >= this.cols) {
      this.x = this.cols - 1
      this.wrapPending = true
    }
  }

  private eraseLine(mode: number): void {
    const row = this.cells[this.y] as string[]
    const attr = this.attrs[this.y] as string[]
    const [from, to] =
      mode === 1 ? [0, this.x + 1] : mode === 2 ? [0, this.cols] : [this.x, this.cols]
    for (let c = from; c < to; c++) {
      row[c] = ' '
      attr[c] = ''
    }
  }

  private eraseDisplay(mode: number): void {
    const clearRow = (r: number) => {
      this.cells[r] = Array<string>(this.cols).fill(' ')
      this.attrs[r] = Array<string>(this.cols).fill('')
    }
    if (mode === 2 || mode === 3) {
      for (let r = 0; r < this.rows; r++) clearRow(r)
      return
    }
    if (mode === 0) {
      this.eraseLine(0)
      for (let r = this.y + 1; r < this.rows; r++) clearRow(r)
    } else {
      this.eraseLine(1)
      for (let r = 0; r < this.y; r++) clearRow(r)
    }
  }

  private csi(params: string, final: string): void {
    const priv = params.startsWith('?')
    const nums = (priv ? params.slice(1) : params)
      .split(';')
      .map((p) => (p === '' ? NaN : Number(p)))
    const n = (i: number, d: number) => (Number.isFinite(nums[i]) ? (nums[i] as number) : d)
    const clampX = (x: number) => Math.max(0, Math.min(this.cols - 1, x))
    const clampY = (y: number) => Math.max(0, Math.min(this.rows - 1, y))
    if (final !== 'm') this.wrapPending = false
    switch (final) {
      case 'A':
        this.y = clampY(this.y - n(0, 1))
        break
      case 'B':
        this.y = clampY(this.y + n(0, 1))
        break
      case 'C':
        this.x = clampX(this.x + n(0, 1))
        break
      case 'D':
        this.x = clampX(this.x - n(0, 1))
        break
      case 'E':
        this.x = 0
        this.y = clampY(this.y + n(0, 1))
        break
      case 'F':
        this.x = 0
        this.y = clampY(this.y - n(0, 1))
        break
      case 'G':
        this.x = clampX(n(0, 1) - 1)
        break
      case 'H':
      case 'f':
        this.y = clampY(n(0, 1) - 1)
        this.x = clampX(n(1, 1) - 1)
        break
      case 'J':
        this.eraseDisplay(n(0, 0))
        break
      case 'K':
        this.eraseLine(n(0, 0))
        break
      case 'm':
        if (!priv) this.applySgr(params)
        break
      case 'h':
      case 'l':
        // Entering or leaving the alternate screen starts from a clear one.
        if (priv && (nums.includes(1049) || nums.includes(47))) this.eraseDisplay(2)
        break
      default:
        break
    }
  }

  /** Keeps the SGR parameters in effect since the last reset, in order. */
  private applySgr(params: string): void {
    const parts = params === '' ? ['0'] : params.split(';')
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i] as string
      if (p === '0' || p === '') this.sgr = []
      else if (p === '38' || p === '48') {
        const span = parts[i + 1] === '5' ? 3 : parts[i + 1] === '2' ? 5 : 1
        this.sgr.push(parts.slice(i, i + span).join(';'))
        i += span - 1
      } else if (p === '22') this.sgr = this.sgr.filter((x) => x !== '1' && x !== '2')
      else if (p === '39') this.sgr = this.sgr.filter((x) => !/^(3[0-7]|9[0-7]|38;)/.test(x))
      else if (p === '49') this.sgr = this.sgr.filter((x) => !/^(4[0-7]|10[0-7]|48;)/.test(x))
      else if (p === '27') this.sgr = this.sgr.filter((x) => x !== '7')
      else this.sgr.push(p)
    }
  }

  /** Feeds terminal output in; a sequence split across chunks is kept for the next call. */
  write(data: string): void {
    let s = this.rest + data
    this.rest = ''
    let i = 0
    while (i < s.length) {
      const ch = s[i] as string
      if (ch === '\x1b') {
        const next = s[i + 1]
        if (next === undefined) {
          this.rest = s.slice(i)
          return
        }
        if (next === '[') {
          // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences
          const m = /^\x1b\[([0-9;?<>=]*)[ -/]*([@-~])/.exec(s.slice(i))
          if (!m) {
            this.rest = s.slice(i)
            return
          }
          this.csi(m[1] as string, m[2] as string)
          i += m[0].length
          continue
        }
        if (next === ']') {
          // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences
          const end = s.slice(i).search(/\x07|\x1b\\/)
          if (end < 0) {
            this.rest = s.slice(i)
            return
          }
          i += end + (s[i + end] === '\x07' ? 1 : 2)
          continue
        }
        if (next === '7') this.saved = { x: this.x, y: this.y }
        if (next === '8') ({ x: this.x, y: this.y } = this.saved)
        i += 2
        continue
      }
      if (ch === '\r') {
        this.x = 0
        this.wrapPending = false
        i++
        continue
      }
      if (ch === '\n') {
        this.lineFeed()
        this.wrapPending = false
        i++
        continue
      }
      if (ch === '\b') {
        this.x = Math.max(0, this.x - 1)
        i++
        continue
      }
      if (ch < ' ' || ch === '\x7f') {
        i++
        continue
      }
      // One grapheme at a time, so an emoji with joiners takes its two cells once.
      let j = i
      while (j < s.length && s[j] !== '\x1b' && (s[j] as string) >= ' ' && s[j] !== '\x7f') j++
      for (const { segment } of segmenter.segment(s.slice(i, j))) this.put(segment)
      i = j
    }
    s = ''
  }
}

export type PtyRun = {
  screen: Screen
  /** Everything the process wrote, raw. */
  raw: () => string
  send: (keys: string) => void
  resize: (cols: number, rows: number) => void
  /** Resolves with the screen text once `match` holds; rejects with the screen after `timeoutMs`. */
  waitFor: (
    match: RegExp | string | ((text: string) => boolean),
    timeoutMs?: number,
  ) => Promise<string>
  /** Waits until nothing new has been drawn for `quietMs`. */
  settle: (quietMs?: number, timeoutMs?: number) => Promise<string>
  exited: Promise<number | null>
  kill: () => void
  /** The pseudo-terminal driver's process id; the command runs under it. */
  pid: number
}

/** Starts `cmd` in a `cols` x `rows` pseudo-terminal. */
export function runInPty(
  cmd: string,
  args: string[],
  options: { cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv },
): PtyRun {
  const screen = new Screen(options.cols, options.rows)
  const child: ChildProcessWithoutNullStreams = spawn(
    'python3',
    ['-I', PTY_SCRIPT, String(options.cols), String(options.rows), '--', cmd, ...args],
    { cwd: options.cwd, env: { TERM: 'xterm-256color', ...options.env } },
  )
  let raw = ''
  let lastOutput = Date.now()
  const listeners = new Set<() => void>()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d: string) => {
    raw += d
    lastOutput = Date.now()
    screen.write(d)
    for (const l of listeners) l()
  })
  let stderr = ''
  child.stderr.on('data', (d) => {
    stderr += d
  })
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  let done = false
  void exited.then(() => {
    done = true
    for (const l of listeners) l()
  })

  const send = (keys: string) => child.stdin.write(`${JSON.stringify({ keys })}\n`)
  const resize = (cols: number, rows: number) => {
    screen.resize(cols, rows)
    child.stdin.write(`${JSON.stringify({ resize: [cols, rows] })}\n`)
  }
  const waitFor: PtyRun['waitFor'] = (match, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const test =
        typeof match === 'function'
          ? match
          : typeof match === 'string'
            ? (t: string) => t.includes(match)
            : (t: string) => match.test(t)
      const check = () => {
        const text = screen.text()
        if (test(text)) {
          cleanup()
          resolve(text)
        } else if (done) {
          cleanup()
          reject(new Error(`process exited before ${String(match)}\n${text}\n${stderr}`))
        }
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(
          new Error(`timed out waiting for ${String(match)}; screen:\n${screen.text()}\n${stderr}`),
        )
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        listeners.delete(check)
      }
      listeners.add(check)
      check()
    })
  const settle: PtyRun['settle'] = (quietMs = 250, timeoutMs = 10_000) =>
    new Promise((resolve) => {
      const started = Date.now()
      const tick = () => {
        if (Date.now() - lastOutput >= quietMs || Date.now() - started > timeoutMs || done) {
          resolve(screen.text())
        } else setTimeout(tick, 25)
      }
      setTimeout(tick, quietMs)
    })
  return {
    screen,
    raw: () => raw,
    send,
    resize,
    waitFor,
    settle,
    exited,
    pid: child.pid as number,
    kill: () => {
      try {
        child.stdin.end()
      } catch {}
      setTimeout(() => child.kill('SIGKILL'), 2000).unref()
    },
  }
}

/** `ps`'s `[[dd-]hh:]mm:ss[.cc]` CPU time, in milliseconds. */
function psTimeMs(text: string): number {
  const [days, rest] = text.includes('-') ? text.split('-') : ['0', text]
  const parts = (rest ?? '').split(':').map(Number)
  while (parts.length < 3) parts.unshift(0)
  const [h = 0, m = 0, sec = 0] = parts
  return ((Number(days) * 24 + h) * 3600 + m * 60 + sec) * 1000
}

/** The CPU time used so far by `pid` and every process under it that is still running, in ms. */
export function treeCpuMs(pid: number): number {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,time='], { encoding: 'utf8' })
  const rows = out
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .map(([p, pp, t]) => ({ pid: Number(p), ppid: Number(pp), ms: psTimeMs(t ?? '0') }))
  const tree = new Set([pid])
  for (let grew = true; grew; ) {
    grew = false
    for (const r of rows) {
      if (!tree.has(r.pid) && tree.has(r.ppid)) {
        tree.add(r.pid)
        grew = true
      }
    }
  }
  return rows.filter((r) => tree.has(r.pid)).reduce((n, r) => n + r.ms, 0)
}
