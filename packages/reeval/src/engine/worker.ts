// One eval file's worker: loads the file, reports what it declares, and with a selection, runs
// those trials and exits. The main process starts a fresh one per file (./pool.ts), from the
// copy of reeval the project itself resolves, so the file registers with the reeval it imports.

import { loadConfigGraders } from '../config.ts'
import { resetDeclarationCollector } from '../evaluate.ts'
import { trackLoad } from '../inputs-load.ts'
import { loadEvalModule } from '../language-runner/load.ts'
import { resetSchedulerChannel, useSchedulerChannel } from '../scheduler/client.ts'
import { resetServiceChannel, useServiceChannel } from '../scheduler/services.ts'
import type { LocalInput, RunContext } from '../types.ts'
import { collect, collectingFile, registerGroup, registerTest } from './collector.ts'
import { type FromWorker, PROTOCOL, type ToWorker } from './protocol.ts'
import { type Reporter, routeConsole, runTests, serializeError } from './run.ts'
import { setConfigGraders, useEngine } from './runtime.ts'

/** The worker's side of its IPC channel. */
export type Channel = {
  send(message: FromWorker): void
  onMessage(listener: (message: ToWorker) => void): void
  /** The main process closed the channel, after `done` or because it's gone. */
  onDisconnect(listener: () => void): void
  exit(code: number): void
}

export type Worker = {
  /** An unhandled rejection or uncaught exception anywhere in the worker. */
  unhandled(error: unknown): void
}

export type WorkerOptions = {
  /** Running inside the main process: scope console routing to trials and reset singletons. */
  inProcess?: boolean
}

export function startWorker(channel: Channel, options: WorkerOptions = {}): Worker {
  const { inProcess = false } = options
  const cancel = new AbortController()
  let grant: ((id: string) => void) | undefined
  let working: Promise<void> = Promise.resolve()
  let running = false
  let resume: ((select: number[] | null) => void) | undefined
  let restoreConsole: (() => void) | undefined
  const stop = () =>
    cancel.abort(Object.assign(new Error('The run was canceled'), { name: 'AbortError' }))
  const reply = useServiceChannel((message) => channel.send(message))
  const cleanup = () => {
    restoreConsole?.()
    restoreConsole = undefined
    if (!inProcess) return
    useEngine(undefined)
    setConfigGraders([])
    resetDeclarationCollector()
    resetSchedulerChannel()
    resetServiceChannel()
  }
  channel.onMessage((message) => {
    if (message.t === 'init') working = init(message.run, message.file, message.select)
    else if (message.t === 'run') resume?.(message.select)
    else if (message.t === 'close') resume?.(null)
    else if (message.t === 'grant') grant?.(message.id)
    else if (message.t === 'reply') reply(message)
    else stop()
  })
  // The main process closed the channel after `done`, or is gone (the CLI was killed): cancel, let
  // every trial clean up, then go. A file still loading has nothing to clean up and may never
  // finish (a top-level await, a language runner that hangs), so the worker goes at once; exiting
  // kills its language runner.
  channel.onDisconnect(() => {
    stop()
    if (resume) resume(null)
    else if (!running) {
      cleanup()
      return channel.exit(0)
    }
    void working.finally(() => {
      cleanup()
      channel.exit(0)
    })
  })

  const reporter: Reporter = {
    start: (index, at) => channel.send({ t: 'start', index, at }),
    progress: (index, progress) => channel.send({ t: 'progress', index, progress }),
    debug: (index, line) => channel.send({ t: 'debug', index, line }),
    log: (index, at, stream, text) =>
      channel.send({ t: 'log', ...(index === undefined ? {} : { index }), at, stream, text }),
    result: (index, result) => channel.send({ t: 'result', index, result }),
    meta: (index, meta) => channel.send({ t: 'meta', index, meta }),
  }

  async function init(run: RunContext, file: string, select: number[] | null): Promise<void> {
    const harnesses = new Set<string>()
    const traits = new Set<string>()
    resetDeclarationCollector()
    useEngine({
      registerTest,
      registerGroup,
      getRunContext: () => run,
      collectingFile,
      declarePlanned: (ids, keys) => {
        for (const id of ids) harnesses.add(id)
        for (const key of keys) traits.add(key)
      },
    })
    restoreConsole = routeConsole(reporter, { trialOnly: inProcess })
    try {
      setConfigGraders(
        run.configPath && (run.config.hasRuntimeGraders || run.suite?.hasRuntimeGraders)
          ? await loadConfigGraders(run.configPath, 'run', run.suite?.name)
          : [],
      )
      const tracked = run.inputs ? trackLoad(run.config.root) : undefined
      let loaded: LocalInput[] = []
      let tests: Awaited<ReturnType<typeof collect>>
      try {
        tests = await collect(file, () => loadEvalModule(file, run.config.root))
      } finally {
        if (tracked) loaded = tracked.stop(file, 'eval')
      }
      let runSelect = select
      const waited =
        runSelect === null
          ? new Promise<number[] | null>((resolve) => {
              resume = (next) => {
                resume = undefined
                resolve(next)
              }
            })
          : undefined
      channel.send({
        t: 'collected',
        tests: tests.map(({ index, name, groups, mode, options: { trial } }) => ({
          index,
          name,
          groups,
          mode,
          ...(trial
            ? {
                trial: tracked ? { ...trial, inputs: [...loaded, ...(trial.inputs ?? [])] } : trial,
              }
            : {}),
        })),
        harnesses: [...harnesses],
        traits: [...traits],
      })
      if (waited) runSelect = await waited
      if (runSelect) {
        running = true
        grant = useSchedulerChannel((message) => channel.send(message as FromWorker))
        await runTests(tests, new Set(runSelect), {
          file,
          stagingDir: run.stagingDir,
          signal: cancel.signal,
          reporter,
          onReady: () => channel.send({ t: 'ready' }),
        })
      }
    } catch (error) {
      channel.send({ t: 'load-error', error: serializeError(error) })
    } finally {
      cleanup()
    }
    // The last message: the main process closes the channel once it has it, and the worker exits.
    channel.send({ t: 'done' })
  }

  channel.send({ t: 'hello', protocol: PROTOCOL })
  return { unhandled: (error) => channel.send({ t: 'unhandled', error: serializeError(error) }) }
}
