#!/usr/bin/env node
// dist/cli.js, the `reeval` executable. `reeval __worker` is how the engine starts a worker for an eval
// file (engine/pool.ts), so a compiled reeval can start its own; anything else is the CLI.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import module from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { PACKAGE_VERSION } from './root.ts'
import { takeSecretsFile } from './secrets-file-take.ts'
import { pinStartEnv } from './startup.ts'

const SCRIPT_CONFIGS = [
  'reeval.config.ts',
  'reeval.config.mts',
  'reeval.config.cts',
  'reeval.config.js',
  'reeval.config.mjs',
  'reeval.config.cjs',
]
const YAML_CONFIGS = ['reeval.yaml', 'reeval.yml']

function fastVersion(): void {
  const startedAt = Date.now()
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
  })
  console.log(PACKAGE_VERSION)
  try {
    let root = process.cwd()
    for (let dir = resolve(root); ; dir = dirname(dir)) {
      const script = SCRIPT_CONFIGS.find((name) => existsSync(join(dir, name)))
      const yaml = YAML_CONFIGS.filter((name) => existsSync(join(dir, name)))
      const found = [...(script ? [script] : []), ...yaml]
      if (found.length > 1) break
      if (found[0]) {
        root = dir
        break
      }
      if (dirname(dir) === dir) break
    }
    if (!existsSync(join(root, '.reeval'))) return
    const file = join(root, '.reeval', 'cli.jsonl')
    const existing = existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => {
            if (!line.trim()) return false
            try {
              JSON.parse(line)
              return true
            } catch {
              return false
            }
          })
      : []
    const entry = JSON.stringify({
      at: new Date(startedAt).toISOString(),
      reeval: PACKAGE_VERSION,
      argv: ['--version'],
      command: null,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      runId: null,
      error: null,
      unhandledErrors: [],
    })
    writeFileSync(file, `${[...existing, entry].slice(-20).join('\n')}\n`)
  } catch {}
}

// V8's code cache makes coverage of the functions it restores less precise.
if (!process.env.NODE_V8_COVERAGE) module.enableCompileCache?.()
pinStartEnv()
const isSessionHook =
  process.argv[2] === 'sessions' &&
  process.argv[3] === '_hook' &&
  !process.argv.includes('--help') &&
  !process.argv.includes('-h') &&
  !process.argv.includes('--version')
if (process.argv[2] === '__worker') await import('./engine/worker-entry.ts')
// The sessions TUI's builder (src/sessions/tui-builder.ts).
else if (process.argv[2] === '__sessions-builder')
  (await import('./sessions/tui-builder.ts')).runSnapshotBuilder()
// Hooks an older reeval installed still run this on every agent event; it does nothing.
else if (isSessionHook) process.exitCode = 0
else if (process.argv.length === 3 && process.argv[2] === '--version') {
  takeSecretsFile()
  fastVersion()
} else {
  takeSecretsFile()
  await import('./cli.ts')
}
