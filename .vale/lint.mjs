#!/usr/bin/env node
// Lints docs/ with the Reeval Vale style rules (.vale.ini and .vale/styles/Reeval/*.yml).
// Fails with exit code 1 on any alert (error, warning, or suggestion) and exit code 2 when
// Vale is missing or does not match PINNED_VALE.
//
//   node .vale/lint.mjs [paths...]   (default: docs)
//   node .vale/lint.mjs --self-test
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const repoRoot = path.resolve(path.dirname(script), '..')
const PINNED_VALE = '3.25.1'

function envWithLocalBin(baseEnv = process.env) {
  const extra = [
    path.join(os.homedir(), '.local', 'bin'),
    process.env.RUNNER_TEMP ? path.join(process.env.RUNNER_TEMP, 'bin') : undefined,
  ].filter((dir) => dir && existsSync(dir))
  if (extra.length === 0) return baseEnv
  const current = baseEnv.PATH ?? ''
  const parts = current.split(path.delimiter).filter(Boolean)
  const merged = [...extra.filter((d) => !parts.includes(d)), ...parts]
  return { ...baseEnv, PATH: merged.join(path.delimiter) }
}

function valeVersionProblem(env) {
  const probe = spawnSync('vale', ['--version'], { encoding: 'utf8', env })
  if (probe.error) {
    return `vale is not on PATH. Install Vale ${PINNED_VALE} (https://github.com/errata-ai/vale/releases/tag/v${PINNED_VALE}) and run again.`
  }
  const found = /(\d+\.\d+\.\d+)/.exec(probe.stdout ?? '')?.[1]
  if (found === PINNED_VALE) return undefined
  return `vale ${found ?? `(unreadable: ${JSON.stringify((probe.stdout ?? '').trim())})`} is installed, but the docs lint needs exactly ${PINNED_VALE}. Install Vale ${PINNED_VALE} from https://github.com/errata-ai/vale/releases/tag/v${PINNED_VALE} and run again.`
}

function requireVale(env) {
  const problem = valeVersionProblem(env)
  if (!problem) return
  console.error(`docs lint: ${problem}`)
  process.exit(2)
}

function runValeJson(targets, env) {
  let out
  try {
    out = execFileSync('vale', ['--output=JSON', ...targets], {
      cwd: repoRoot,
      encoding: 'utf8',
      env,
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (error) {
    if (error.status !== 1 || !error.stdout) throw error
    out = error.stdout
  }
  return JSON.parse(out || '{}')
}

function flatten(result) {
  return Object.entries(result).flatMap(([file, alerts]) =>
    alerts.map((alert) => ({ file, ...alert })),
  )
}

function selfTest(env) {
  requireVale(env)
  if (process.platform !== 'win32') {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeval-vale-'))
    const shim = (name, body) => {
      const bin = path.join(dir, name)
      mkdirSync(bin, { recursive: true })
      writeFileSync(path.join(bin, 'vale'), `#!/bin/sh\n${body}\n`)
      chmodSync(path.join(bin, 'vale'), 0o755)
      return { ...process.env, PATH: bin, HOME: dir, RUNNER_TEMP: '' }
    }
    const [major, minor] = PINNED_VALE.split('.')
    const cases = [
      ['an older vale', shim('old', 'echo "vale version 3.12.0"'), /3\.12\.0 is installed/],
      [
        'a newer vale',
        shim('new', `echo "vale version ${major}.${Number(minor) + 1}.0"`),
        /needs exactly/,
      ],
      ['an unreadable version', shim('odd', 'echo "dev"'), /unreadable/],
      [
        'no vale',
        { ...process.env, PATH: path.join(dir, 'empty'), HOME: dir, RUNNER_TEMP: '' },
        /not on PATH/,
      ],
    ]
    let failed = false
    for (const [name, caseEnv, message] of cases) {
      const run = spawnSync(process.execPath, [script], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: caseEnv,
      })
      const ok = run.status === 2 && message.test(run.stderr) && run.stderr.includes(PINNED_VALE)
      console.log(`${ok ? '  ok' : 'FAIL'}  version pin refuses ${name}`)
      if (!ok) failed = true
    }
    rmSync(dir, { recursive: true, force: true })
    if (failed) {
      console.error('Self-test failed: the version pin did not stop a mismatched or missing vale.')
      process.exit(1)
    }
  }

  const canaryDir = mkdtempSync(path.join(os.tmpdir(), 'reeval-vale-canary-'))
  const canary = path.join(canaryDir, 'canary.mdx')
  writeFileSync(
    canary,
    [
      '---',
      'title: Canary',
      '---',
      '',
      'Simply inspect the transcript — then we compare the control -> variant.',
      '',
    ].join('\n'),
  )
  const checks = new Set(flatten(runValeJson([canary], env)).map((a) => a.Check))
  rmSync(canaryDir, { recursive: true, force: true })
  const expected = [
    'Reeval.BannedWords',
    'Reeval.Terminology',
    'Reeval.EmDash',
    'Reeval.SecondPerson',
    'Reeval.ArrowChains',
  ]
  const missing = expected.filter((rule) => !checks.has(rule))
  if (missing.length > 0) {
    console.error(`Self-test failed: canary missed rules: ${missing.join(', ')}`)
    process.exit(1)
  }
  console.log('  ok  canary triggers core Reeval style rules')
  console.log('Self-test passed.')
}

const env = envWithLocalBin()

if (process.argv[2] === '--self-test') {
  selfTest(env)
  process.exit(0)
}

requireVale(env)

const toRoot = (t) => path.relative(repoRoot, path.resolve(t)).split(path.sep).join('/') || '.'
const targets = (
  process.argv.length > 2 ? process.argv.slice(2) : [path.join(repoRoot, 'docs')]
).map(toRoot)

const alerts = flatten(runValeJson(targets, env))
console.log(`Vale lint (${targets.join(', ')}): ${alerts.length} alert(s)`)
const byRule = new Map()
for (const alert of alerts) {
  byRule.set(alert.Check, (byRule.get(alert.Check) ?? 0) + 1)
}
for (const [rule, count] of [...byRule].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(count).padStart(4)}  ${rule}`)
}
for (const alert of alerts) {
  const where = `${alert.file}:${alert.Line}:${alert.Span[0]}`
  console.log(`${where}  ${alert.Severity}  ${alert.Check}  ${alert.Message}`)
}

process.exitCode = alerts.length > 0 ? 1 : 0
