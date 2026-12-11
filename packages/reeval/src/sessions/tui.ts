// Interactive live TUI for `reeval sessions`, built with Ink (already a reeval dependency).
// Dynamically imported only when stdout/stdin are interactive TTYs and neither `--plain` nor `--json`
// is set, so hooks and non-TTY commands never load React or Ink.
import { existsSync, type FSWatcher, watch } from 'node:fs'
import { dirname } from 'node:path'
import { Box, render, Text, useApp, useInput, useStdout } from 'ink'
import { createElement as h, useCallback, useEffect, useState } from 'react'
import { redactSecrets } from '../redact.ts'
import { colors, depthOf } from '../ui/colors.ts'
import { resolveRepoRoot, sessionsDbPath } from './paths.ts'
import { type SessionsScope, sameScope } from './period.ts'
import {
  buildDashboardBoxes,
  type DashboardState,
  dashboardFocusId,
  initialDashboardState,
  listOf,
} from './tui-dashboard.ts'
import {
  applyTuiSnapshot,
  createInitialTuiState,
  loadTuiSnapshot,
  reduceTuiKey,
  renderTuiFrame,
  sliceViewport,
  type TuiSnapshot,
  type TuiState,
} from './tui-model.ts'
import type { SessionHarness } from './types.ts'

const POLL_INTERVAL_MS = 1000
const WATCH_DEBOUNCE_MS = 120

export type SessionsTuiOptions = {
  cwd: string
  dbPath?: string
  scope: SessionsScope
  /** Open on the compare view. */
  compare?: boolean
  /** Open on the context versions view. */
  versions?: boolean
  harness?: SessionHarness
  specRef?: string
  /** Open on the dashboard's Optimize list (`reeval sessions optimize`). */
  optimize?: boolean
  stdout?: NodeJS.WriteStream
  stdin?: NodeJS.ReadStream
}

function masking(stdout: NodeJS.WriteStream): NodeJS.WriteStream {
  return new Proxy(stdout, {
    get(target, prop) {
      if (prop === 'write') {
        return (chunk: unknown, ...rest: unknown[]) =>
          (target.write as (...a: unknown[]) => boolean)(
            typeof chunk === 'string' ? redactSecrets(chunk) : chunk,
            ...rest,
          )
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

type Load = (
  repoRoot: string,
  scope: SessionsScope,
  compare: boolean,
  versions: boolean,
) => TuiSnapshot

type AppProps = {
  initial: TuiSnapshot
  optimize?: boolean
  load: Load
  dbPath: string
}

/** The dashboard opened on its Optimize list, first finding selected. */
function openOptimize(snapshot: TuiSnapshot): DashboardState {
  const box = buildDashboardBoxes(snapshot.report).find((b) => b.id === 'optimize')
  return {
    ...initialDashboardState(),
    box: 'optimize',
    open: 'optimize',
    row: box ? (listOf(box).rows[0]?.key ?? null) : null,
  }
}

/** Whether a snapshot was loaded for what the state now asks for. */
function loadedFor(state: TuiState, snapshot: TuiSnapshot): boolean {
  return (
    state.snapshot.repoRoot === snapshot.repoRoot &&
    sameScope(state.scope, snapshot.scope) &&
    state.compare === snapshot.compare &&
    state.versions === (snapshot.versions !== null)
  )
}

function SessionsTuiApp({ initial, optimize, load, dbPath }: AppProps) {
  const { exit } = useApp()
  const { stdout } = useStdout()
  const [state, setState] = useState<TuiState>(() =>
    createInitialTuiState(initial, 'dashboard', optimize ? openOptimize(initial) : undefined),
  )
  const [pulse, setPulse] = useState(0)
  const [repoRoot, setRepoRoot] = useState(initial.repoRoot)

  const { scope, compare, versions } = state
  const doRefresh = useCallback(() => {
    try {
      const next = load(repoRoot, scope, compare, versions)
      // A refresh started before a project or period switch must not bring the old one back.
      setState((prev) => (loadedFor(prev, next) ? applyTuiSnapshot(prev, next) : prev))
    } catch {
      // Keep previous snapshot on transient read contention.
    }
  }, [load, repoRoot, scope, compare, versions])

  // Switch period or open the compare or versions view: reload what the state now asks for.
  const stale =
    !sameScope(scope, state.snapshot.scope) ||
    compare !== state.snapshot.compare ||
    versions !== (state.snapshot.versions !== null)
  useEffect(() => {
    if (stale) doRefresh()
  }, [stale, doRefresh])

  useEffect(() => {
    if (state.quit) exit()
  }, [state.quit, exit])

  // Switch project: load the chosen repository and start over on its dashboard.
  useEffect(() => {
    const target = state.requestedRepoRoot
    if (!target) return
    try {
      const next = load(target, state.scope, state.compare, state.versions)
      setRepoRoot(next.repoRoot)
      setState(createInitialTuiState(next))
    } catch {
      setState((prev) => ({ ...prev, requestedRepoRoot: null }))
    }
  }, [state.requestedRepoRoot, state.scope, state.compare, state.versions, load])

  // Watch the global sessions DB dir for updates; the poll also reads new transcript activity.
  useEffect(() => {
    const watchers: FSWatcher[] = []
    let debounceTimer: NodeJS.Timeout | undefined

    const scheduleRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined
        doRefresh()
      }, WATCH_DEBOUNCE_MS)
    }

    const dirs = [dirname(dbPath)]
    for (const dir of dirs) {
      if (!existsSync(dir)) continue
      try {
        const w = watch(dir, { persistent: false }, () => scheduleRefresh())
        w.on('error', () => {})
        watchers.push(w)
      } catch {
        // Poll fallback handles missing or unsupported watch targets.
      }
    }

    const poll = setInterval(() => {
      setPulse((n) => (n + 1) % 2)
      doRefresh()
    }, POLL_INTERVAL_MS)
    poll.unref()

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      clearInterval(poll)
      for (const w of watchers) {
        try {
          w.close()
        } catch {}
      }
    }
  }, [repoRoot, dbPath, doRefresh])

  const columns = (stdout as { columns?: number }).columns || 80
  const rows = (stdout as { rows?: number }).rows || 24
  const bodyHeight = Math.max(4, rows - 7)

  useInput((input, key) => {
    if (!state.searchActive && input === 'r') {
      doRefresh()
      return
    }
    setState((prev) =>
      reduceTuiKey(prev, {
        input,
        upArrow: key.upArrow,
        downArrow: key.downArrow,
        leftArrow: key.leftArrow,
        rightArrow: key.rightArrow,
        pageUp: key.pageUp,
        pageDown: key.pageDown,
        return: key.return,
        escape: key.escape,
        backspace: key.backspace,
        delete: key.delete,
        tab: key.tab,
        ctrl: key.ctrl,
        pageSize: bodyHeight,
        columns,
      }),
    )
  })

  const getColorDepth = (stdout as { getColorDepth?: () => number }).getColorDepth
  const depth = typeof getColorDepth === 'function' ? depthOf(getColorDepth.call(stdout)) : 4
  const c = colors(true, depth)

  const { header, body, footer } = renderTuiFrame(state, columns, c, pulse, bodyHeight)
  const actualBodyHeight = Math.max(4, rows - header.length - footer.length - 1)
  const focusId =
    state.projectPicker !== null
      ? `project:${state.projectPicker}`
      : state.tab === 'dashboard' && state.versions
        ? 'versions:detail'
        : state.tab === 'dashboard'
          ? dashboardFocusId(state.dashboard, buildDashboardBoxes(state.snapshot.report))
          : state.tab === 'overview'
            ? state.overviewSelectedKey
            : state.detailSessionId !== null
              ? null
              : state.selectedId
  const visible =
    state.projectPicker === null && state.tab === 'threads' && state.detailSessionId !== null
      ? body.slice(0, actualBodyHeight)
      : sliceViewport(
          body,
          focusId,
          actualBodyHeight,
          state.tab === 'overview' ? state.overviewScroll : 0,
        )

  return h(
    Box,
    { flexDirection: 'column' },
    ...header.map((line, i) => h(Text, { key: `h${i}`, wrap: 'truncate-end' }, line || ' ')),
    ...visible.map((line, i) => h(Text, { key: `b${i}`, wrap: 'truncate-end' }, line.text || ' ')),
    ...footer.map((line, i) => h(Text, { key: `f${i}`, wrap: 'truncate-end' }, line || ' ')),
  )
}

/** Launches the live interactive `reeval sessions` TUI in an alternate screen buffer. */
export async function runSessionsTui(options: SessionsTuiOptions): Promise<number> {
  const stdout = options.stdout ?? process.stdout
  const stdin = options.stdin ?? process.stdin
  const repoRoot = resolveRepoRoot(options.cwd)
  const dbPath = options.dbPath ?? sessionsDbPath()

  // `--spec` names a spec in the repo the TUI started in; another project loads without it.
  const load: Load = (root, scope, compare, versions) =>
    loadTuiSnapshot({
      cwd: root,
      dbPath,
      scope,
      compare,
      versions,
      ...(options.harness ? { harness: options.harness } : {}),
      ...(options.specRef && root === repoRoot ? { specRef: options.specRef } : {}),
    })

  const initial = load(repoRoot, options.scope, !!options.compare, !!options.versions)
  let altScreenEntered = false
  const leaveAltScreen = () => {
    if (!altScreenEntered) return
    altScreenEntered = false
    try {
      stdout.write('\x1b[?25h\x1b[?1049l')
    } catch {}
  }

  try {
    stdout.write('\x1b[?1049h\x1b[H\x1b[?25l')
    altScreenEntered = true

    const app = render(h(SessionsTuiApp, { initial, optimize: !!options.optimize, load, dbPath }), {
      interactive: true,
      stdout: masking(stdout),
      stdin,
      exitOnCtrlC: false,
      patchConsole: true,
    })

    const onSignal = () => {
      app.unmount()
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    try {
      await app.waitUntilExit()
    } finally {
      process.removeListener('SIGINT', onSignal)
      process.removeListener('SIGTERM', onSignal)
    }
  } finally {
    leaveAltScreen()
  }
  return 0
}
