import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { local } from '../src/local.ts'
import { withFallbacks } from '../src/runner.ts'
import { run, runnerConformance, text } from './runner-conformance.ts'

const dirs: string[] = []
const workspace = async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'reeval-agents-local-')))
  dirs.push(dir)
  return dir
}
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))))

runnerConformance('local()', async () => local({ cwd: await workspace() }))

test('local() resolves its workspace and reports this machine', async () => {
  const cwd = await workspace()
  const runner = local({ cwd: join(cwd, '.') })
  assert.equal(runner.local, true)
  assert.equal(withFallbacks(runner).local, true)
  const info = await runner.info()
  assert.equal(info.cwd, cwd)
  assert.equal(info.platform, `${process.platform}-${process.arch}`)
  assert.equal(info.shell, '/bin/sh')
  await runner.close()
})

test('local() passes this environment on unless inherit is false', async () => {
  process.env.REEVAL_AGENTS_LOCAL_TEST = 'from-host'
  try {
    const cwd = await workspace()
    const inherited = local({ cwd, env: { EXTRA: 'x' } })
    assert.equal(
      (await run(inherited, 'printf %s/%s "$REEVAL_AGENTS_LOCAL_TEST" "$EXTRA"')).stdout,
      'from-host/x',
    )
    const isolated = local({ cwd, env: { EXTRA: 'x' }, inherit: false })
    const out = await run(isolated, 'printf %s/%s/%s "$REEVAL_AGENTS_LOCAL_TEST" "$EXTRA" "$HOME"')
    assert.equal(out.stdout, `/x/${(await isolated.info()).home}`)
    assert.equal((await run(isolated, 'command -v sh')).code, 0)
    await Promise.all([inherited.close(), isolated.close()])
  } finally {
    delete process.env.REEVAL_AGENTS_LOCAL_TEST
  }
})

test('local() close kills a process its command left in the background', async () => {
  const runner = local({ cwd: await workspace() })
  const proc = runner.spawn('sleep 300 > /dev/null 2>&1 & echo $!')
  const pid = Number((await text(proc.stdout)).trim())
  assert.equal((await proc.exited).code, 0)
  assert.doesNotThrow(() => process.kill(pid, 0))
  await runner.close()
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('local() close waits for shell descendants to release listening sockets before resolving', async () => {
  const runner = local({ cwd: await workspace() })
  try {
    const script =
      "const s = require('http').createServer((_, r) => r.end('ok')).listen(0, '0.0.0.0', () => console.log(s.address().port))"
    const proc = runner.spawn(`node -e ${JSON.stringify(script)}`)
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let out = ''
    while (!out.includes('\n')) {
      const { done, value } = await reader.read()
      if (done) break
      out += decoder.decode(value, { stream: true })
    }
    reader.releaseLock()
    const port = Number(out.trim())
    assert.ok(Number.isInteger(port) && port > 0)
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'ok')

    const first = runner.close()
    const second = runner.close()
    assert.strictEqual(first, second)
    await second

    await new Promise<void>((resolveBind, rejectBind) => {
      const probe = createServer()
      probe.once('error', rejectBind)
      probe.listen(port, '0.0.0.0', () => probe.close(() => resolveBind()))
    })
  } finally {
    await runner.close()
  }
})

test('local() close continues past EPERM on a recycled group without stalling', async (t) => {
  const runner = local({ cwd: await workspace() })
  const kill = process.kill.bind(process)
  const first = runner.spawn('sleep 300 > /dev/null 2>&1 & echo $!')
  const firstPid = Number((await text(first.stdout)).trim())
  assert.equal((await first.exited).code, 0)
  const second = runner.spawn('sleep 300 > /dev/null 2>&1 & echo $!')
  const secondPid = Number((await text(second.stdout)).trim())
  assert.equal((await second.exited).code, 0)
  const seen: number[] = []
  try {
    t.mock.method(process, 'kill', (pid: number, signal?: string | number) => {
      if (signal === 'SIGKILL' && pid < 0) {
        seen.push(pid)
        if (seen.length === 1) {
          const error = Object.assign(new Error('EPERM'), { code: 'EPERM' })
          throw error
        }
      }
      return kill(pid, signal)
    })
    const started = Date.now()
    await runner.close()
    assert.ok(Date.now() - started < 2000, 'close() should not stall on an EPERM group')
    assert.equal(seen.length, 2, 'close() still signals remaining groups after EPERM')
    assert.throws(() => kill(secondPid, 0), { code: 'ESRCH' })
  } finally {
    try {
      kill(firstPid, 'SIGKILL')
    } catch {}
    try {
      kill(secondPid, 'SIGKILL')
    } catch {}
  }
})

test('local() never signals a group once it is empty, since its id can be reused', async (t) => {
  const runner = local({ cwd: await workspace() })
  const done = runner.spawn(['true'])
  await done.exited
  const lingering = runner.spawn('sleep 300 > /dev/null 2>&1 &')
  await lingering.exited
  const signaled: number[] = []
  const kill = process.kill.bind(process)
  t.mock.method(process, 'kill', (pid: number, signal?: string | number) => {
    if (signal !== 0) signaled.push(pid)
    return kill(pid, signal)
  })
  await done.kill('SIGKILL')
  await runner.close()
  assert.equal(signaled.length, 1, 'only the group with a sleep still in it')
  assert.ok((signaled[0] ?? 0) < 0)
})

test('local() refuses writing to stdin it did not pipe', async () => {
  const runner = local({ cwd: await workspace() })
  const proc = runner.spawn(['true'])
  await assert.rejects(proc.write('x'), /stdin isn't piped/)
  await proc.exited
  await runner.close()
})

test('local() honors an explicit home override for info() and spawned HOME', async () => {
  const cwd = await workspace()
  const customHome = await workspace()
  const isolated = local({ cwd, home: join(customHome, '.'), inherit: false })
  const inherited = local({ cwd, home: customHome, inherit: true })
  try {
    assert.equal((await isolated.info()).home, customHome)
    assert.equal((await inherited.info()).home, customHome)
    assert.equal((await run(isolated, 'printf %s "$HOME"')).stdout, customHome)
    assert.equal((await run(inherited, 'printf %s "$HOME"')).stdout, customHome)
  } finally {
    await Promise.all([isolated.close(), inherited.close()])
  }
})
