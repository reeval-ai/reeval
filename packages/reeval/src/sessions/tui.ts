// Interactive live TUI for `reeval sessions`, built with Ink (already a reeval dependency).
// Dynamically imported only when stdout/stdin are interactive TTYs and neither `--plain` nor `--json`
// is set, so hooks and non-TTY commands never load React or Ink.
import { spawnSync } from 'node:child_process'
import { Box, render, Text, useApp, useInput, useStdout } from 'ink'
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { redactSecrets } from '../redact.ts'
import { colors, depthOf } from '../ui/colors.ts'
import { copyPromptNotice, copyToClipboard, onPath, osc52 } from './clipboard.ts'
import { dismissFinding } from './dismissals.ts'
import { findLaunchBins, profileOf } from './harness-profile.ts'
import { resolveRepoRoot, sessionsDbPath } from './paths.ts'
import { type SessionsScope, sameScope } from './period.ts'
import { configuredRetention, type RetentionInfo } from './retention.ts'
import {
  type BuilderInit,
  type SnapshotBuilder,
  SnapshotBuilds,
  startSnapshotBuilder,
} from './tui-builder.ts'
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
  reduceTuiKey,
  renderTuiFrame,
  sliceViewport,
  type TuiSnapshot,
  type TuiState,
} from './tui-model.ts'
import type { SessionHarness } from './types.ts'

const POLL_INTERVAL_MS = 1000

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
  /** The retention `reeval sessions` opened with; by default, the one `config.yaml` sets. */
  retention?: RetentionInfo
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

/** A harness CLI to start once the TUI has closed (`a` on a row with a prompt). */
type Launch = { bin: string; args: string[]; cwd: string; label: string } | null

type AppProps = {
  initial: TuiSnapshot
  optimize?: boolean
  builder: SnapshotBuilder
  dbPath: string
  /** Where the app leaves the launch `a` asked for. */
  launch: { current: Launch }
  /** The terminal itself, for the clipboard escape when no clipboard program is found. */
  terminal: NodeJS.WriteStream
}

/** Copies a prompt; what happened, for the footer. */
function copyPrompt(prompt: string, terminal: NodeJS.WriteStream, launch: string | null): string {
  const tool = copyToClipboard(prompt)
  if (!tool) {
    try {
      terminal.write(osc52(prompt))
    } catch {}
  }
  return copyPromptNotice(tool, launch)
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

function SessionsTuiApp({ initial, optimize, builder, dbPath, launch, terminal }: AppProps) {
  const { exit } = useApp()
  const { stdout } = useStdout()
  const launchBins = useRef(findLaunchBins((bin) => onPath(bin))).current
  const [state, setState] = useState<TuiState>(() => ({
    ...createInitialTuiState(initial, 'dashboard', optimize ? openOptimize(initial) : undefined),
    launchBins,
  }))
  const [pulse, setPulse] = useState(0)
  const [repoRoot, setRepoRoot] = useState(initial.repoRoot)

  const { scope, compare, versions } = state
  // One build at a time: a refresh asked for while one runs waits for it, then runs once.
  const inFlight = useRef<Promise<void> | null>(null)
  const queued = useRef<{ force: boolean } | null>(null)
  const lastBuildMs = useRef(0)
  const request = useRef({ repoRoot, scope, compare, versions })
  request.current = { repoRoot, scope, compare, versions }

  const refresh = useCallback(
    (force: boolean): Promise<void> => {
      if (inFlight.current) {
        queued.current = { force: force || !!queued.current?.force }
        return inFlight.current
      }
      const started = Date.now()
      const run = builder
        .build({ ...request.current, force })
        .then((next) => {
          // A build started before a project or period switch must not bring the old one back.
          if (next)
            setState((prev) => (loadedFor(prev, next) ? applyTuiSnapshot(prev, next) : prev))
        })
        .catch(() => {
          // Keep the previous snapshot on transient read contention.
        })
        .finally(() => {
          lastBuildMs.current = Date.now() - started
          inFlight.current = null
          const again = queued.current
          queued.current = null
          if (again) void refresh(again.force)
        })
      inFlight.current = run
      return run
    },
    [builder],
  )

  // Switch period or open the compare or versions view: reload what the state now asks for.
  const stale =
    !sameScope(scope, state.snapshot.scope) ||
    compare !== state.snapshot.compare ||
    versions !== (state.snapshot.versions !== null)
  useEffect(() => {
    if (stale) void refresh(true)
  }, [stale, refresh])

  useEffect(() => {
    if (state.quit) {
      builder.close()
      exit()
    }
  }, [state.quit, exit, builder])

  // Do what an opened dashboard row asked for: copy its prompt, open its harness with it, dismiss it.
  const act = state.pendingAct
  const actRepo = state.snapshot.repoRoot
  useEffect(() => {
    if (!act) return
    let notice: string | null = null
    let quit = false
    if (act.type === 'copyPrompt') {
      notice = copyPrompt(act.prompt, terminal, act.harness && profileOf(act.harness).label)
    } else if (act.type === 'launchAgent') {
      const profile = profileOf(act.harness)
      const bin = launchBins[act.harness]
      if (bin && profile.launch) {
        launch.current = {
          bin,
          args: profile.launch.args(act.prompt),
          cwd: actRepo,
          label: profile.label,
        }
        quit = true
      }
    } else {
      try {
        dismissFinding(dbPath, actRepo, act.key, act.reason)
        notice = `Marked ${act.reason === 'fixed' ? 'fixed' : 'not a problem'}: hidden until it happens again.`
        void refresh(true)
      } catch (error) {
        notice = `Could not save the dismissal: ${(error as Error).message}`
      }
    }
    setState((prev) => ({ ...prev, pendingAct: null, notice, quit: prev.quit || quit }))
  }, [act, actRepo, dbPath, launch, launchBins, terminal, refresh])

  // Switch project: load the chosen repository and start over on its dashboard.
  useEffect(() => {
    const target = state.requestedRepoRoot
    if (!target) return
    let current = true
    builder
      .build({
        repoRoot: target,
        scope: state.scope,
        compare: state.compare,
        versions: state.versions,
        force: true,
      })
      .then((next) => {
        if (!current || !next) return
        setRepoRoot(next.repoRoot)
        setState({ ...createInitialTuiState(next), launchBins })
      })
      .catch(() => {
        if (current) setState((prev) => ({ ...prev, requestedRepoRoot: null }))
      })
    return () => {
      current = false
    }
  }, [state.requestedRepoRoot, state.scope, state.compare, state.versions, builder])

  // Poll for new transcript activity. The next poll starts once the last build is done, and a
  // slow build spaces them out; a poll that finds nothing changed builds nothing.
  useEffect(() => {
    let stopped = false
    let timer: NodeJS.Timeout | undefined
    const tick = () => {
      setPulse((n) => (n + 1) % 2)
      void refresh(false).then(() => {
        if (stopped) return
        timer = setTimeout(tick, Math.max(POLL_INTERVAL_MS, 2 * lastBuildMs.current))
        timer.unref()
      })
    }
    timer = setTimeout(tick, POLL_INTERVAL_MS)
    timer.unref()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, [repoRoot, refresh])

  const columns = (stdout as { columns?: number }).columns || 80
  const rows = (stdout as { rows?: number }).rows || 24
  const bodyHeight = Math.max(4, rows - 7)

  useInput((input, key) => {
    if (!state.searchActive && input === 'r') {
      void refresh(true)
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

  const init: BuilderInit = {
    dbPath,
    specRepoRoot: repoRoot,
    specCwd: options.cwd,
    retention: options.retention ?? configuredRetention(),
    ...(options.harness ? { harness: options.harness } : {}),
    ...(options.specRef ? { specRef: options.specRef } : {}),
  }
  // The first frame waits for its snapshot here; later builds run in the builder.
  const initial = (await new SnapshotBuilds(init).build({
    repoRoot,
    scope: options.scope,
    compare: !!options.compare,
    versions: !!options.versions,
    force: true,
  })) as TuiSnapshot
  const builder = startSnapshotBuilder(init)
  const launch: { current: Launch } = { current: null }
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

    const app = render(
      h(SessionsTuiApp, {
        initial,
        optimize: !!options.optimize,
        builder,
        dbPath,
        launch,
        terminal: stdout,
      }),
      {
        interactive: true,
        stdout: masking(stdout),
        stdin,
        exitOnCtrlC: false,
        patchConsole: true,
      },
    )

    const onSignal = () => {
      app.unmount()
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    try {
      await app.waitUntilExit()
    } finally {
      builder.close()
      process.removeListener('SIGINT', onSignal)
      process.removeListener('SIGTERM', onSignal)
    }
  } finally {
    leaveAltScreen()
  }
  const next = launch.current as Launch
  if (next) {
    const run = spawnSync(next.bin, next.args, { stdio: 'inherit', cwd: next.cwd })
    stdout.write(
      `\n${next.label} exited. Run reeval sessions optimize to see what is left, or reeval sessions dismiss <id> --reason fixed once a finding is fixed.\n`,
    )
    return run.status ?? 1
  }
  return 0
}
