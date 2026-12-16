// Tests for session specs: recorded sessions rebuilt as grader turns, `defineSessionSpec` and its
// helpers, the evaluator's per-check results, the `evals/**/*.session.ts` loader, and the
// commands `reeval sessions to-eval` replays.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { calledSkill, ran, searched, wrote } from '../src/grade/match.ts'
import { defineSessionSpec, ranAfterLastEdit, script } from '../src/sessions/define.ts'
import { fingerprintCommand } from '../src/sessions/insights.ts'
import { sanitizeCommand } from '../src/sessions/paths.ts'
import { evaluateSessionAgainstSpec, evaluateSpec } from '../src/sessions/spec.ts'
import {
  findSessionSpecFiles,
  loadSessionSpecs,
  selectSessionSpecs,
} from '../src/sessions/spec-load.ts'
import {
  renderSessionEvalSource,
  replayableCommand,
  selectValidationCommands,
} from '../src/sessions/to-eval.ts'
import { repoPath, sessionTrajectory, withoutStoredHeredocs } from '../src/sessions/trajectory.ts'
import type { NormalizedEvent, SessionRecord } from '../src/sessions/types.ts'
import { fakeConfig, pkgRoot, project, runCli } from './helpers.ts'

const dirs: string[] = []
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const REPO = '/Users/dev/projects/reeval'

const session = (id: string, overrides: Partial<SessionRecord> = {}): SessionRecord =>
  ({
    sessionId: id,
    repoRoot: REPO,
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    startedAt: '2026-12-01T10:00:00.000Z',
    gitBranch: 'main',
    costUsd: 0.5,
    ...overrides,
  }) as SessionRecord

let seconds = 0
const at = () => new Date(Date.parse('2026-12-01T10:00:00.000Z') + 1000 * seconds++).toISOString()
const shell = (command: string, extra: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  type: 'shell_exec',
  ts: at(),
  tool: 'Bash',
  command,
  exitCode: 0,
  turn: 1,
  ...extra,
})
const edit = (path: string, extra: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  type: 'file_edit',
  ts: at(),
  tool: 'Edit',
  path,
  turn: 1,
  ...extra,
})

describe('recorded sessions as grader turns', () => {
  test('repoPath strips a worktree prefix and flags paths outside the repository', () => {
    const cases: Array<[string, string, boolean]> = [
      ['packages/reeval/src/a.ts', 'packages/reeval/src/a.ts', true],
      ['./docs/x.md', 'docs/x.md', true],
      ['.claude/worktrees/agent-1/src/a.ts', 'src/a.ts', true],
      ['~/.cursor/worktrees/reeval/esf3/src/a.ts', 'src/a.ts', true],
      [
        '~/.cursor/worktrees/other-repo/esf3/src/a.ts',
        '~/.cursor/worktrees/other-repo/esf3/src/a.ts',
        false,
      ],
      ['~/notes.md', '~/notes.md', false],
      ['/tmp/scratch.ts', '/tmp/scratch.ts', false],
      ['../sibling/a.ts', '../sibling/a.ts', false],
      ['C:\\Users\\dev\\a.ts', 'C:/Users/dev/a.ts', false],
    ]
    for (const [stored, path, inRepo] of cases) {
      assert.deepEqual(repoPath(REPO, stored), { path, inRepo }, stored)
    }
  })

  test('withoutStoredHeredocs drops the bodies an older scan kept on one line', () => {
    assert.equal(
      withoutStoredHeredocs(`cat > notes.md <<'EOF' pnpm test is broken EOF && pnpm lint`),
      `cat > notes.md <<'EOF' && pnpm lint`,
    )
    assert.equal(
      withoutStoredHeredocs('git commit -F - <<EOF fix: run pnpm test:features first…'),
      'git commit -F - <<EOF',
      'a body clipped before its end word is dropped to the end',
    )
    assert.equal(withoutStoredHeredocs('pnpm test'), 'pnpm test')
    assert.equal(withoutStoredHeredocs('echo $((1 << 2))'), 'echo $((1 << 2))')
  })

  test('sanitizeCommand drops heredoc bodies before folding the command onto one line', () => {
    assert.equal(
      sanitizeCommand(`cat > notes.md <<'EOF'\nrun pnpm test:features\nEOF\npnpm lint`),
      `cat > notes.md <<'EOF' ; pnpm lint`,
    )
  })

  test('sanitizeCommand keeps the command after a heredoc its own segment', () => {
    const raw = `cd /x && cat > /tmp/s.ts <<'EOF'\nconsole.log(1)\nEOF\nnode --experimental-strip-types /tmp/s.ts`
    const clean = sanitizeCommand(raw)
    assert.equal(
      clean,
      `cd /x && cat > /tmp/s.ts <<'EOF' ; node --experimental-strip-types /tmp/s.ts`,
    )
    assert.equal(fingerprintCommand(clean), 'cat ; node --experimental-strip-types s.ts')
  })

  test('sanitizeCommand joins continued lines and keeps line breaks inside quotes', () => {
    assert.equal(sanitizeCommand('pnpm test \\\n  --run'), 'pnpm test --run')
    assert.equal(sanitizeCommand('git status &&\ngit diff'), 'git status && git diff')
    assert.equal(sanitizeCommand(`git commit -m "one\ntwo"`), 'git commit -m "one two"')
    assert.equal(
      sanitizeCommand('for f in a b; do\necho $f\ndone'),
      'for f in a b; do echo $f ; done',
    )
  })

  test('maps edits, shell calls, reads, skills, tool calls and subagents onto trajectory events', () => {
    const s = session('traj')
    const events: NormalizedEvent[] = [
      { type: 'turn_start', ts: at(), turn: 1 },
      { type: 'file_read', ts: at(), path: 'AGENTS.md', loadReason: 'session_start', turn: 1 },
      { type: 'file_read', ts: at(), tool: 'Read', path: '.agents/skills/x/SKILL.md', turn: 1 },
      {
        type: 'skill_load',
        ts: at(),
        tool: 'Read',
        path: '.agents/skills/x/SKILL.md',
        skillName: 'x',
        loadReason: 'skill_file_read',
        turn: 1,
      },
      { type: 'skill_load', ts: at(), tool: 'Skill', skillName: 'review', turn: 1 },
      edit('.claude/worktrees/w1/src/a.ts'),
      edit('/tmp/out.txt', { tool: 'Write' }),
      shell(`cat <<EOF body pnpm test:features EOF`),
      shell('pnpm test', { exitCode: 1 }),
      { type: 'tool_call', ts: at(), tool: 'WebSearch', detail: 'query', turn: 1 },
      shell('pnpm typecheck', { agentId: 'sub-1', turn: 2 }),
    ]
    const t = sessionTrajectory(s, events)
    assert.equal(t.turns.length, 2)
    const types = t.turns[0]?.trajectory.map((e) =>
      e.type === 'tool' ? `${e.tool}:${JSON.stringify(e.input)}` : `${e.type}:${e.path}`,
    )
    assert.deepEqual(types, [
      'Read:{"path":".agents/skills/x/SKILL.md"}',
      'Skill:{"skill":"review"}',
      'file-edit:src/a.ts',
      'file-edit:/tmp/out.txt',
      'bash:{"command":"cat <<EOF"}',
      'bash:{"command":"pnpm test"}',
      'WebSearch:{"detail":"query"}',
    ])
    assert.deepEqual(t.editedPaths, ['src/a.ts'])
    assert.deepEqual(t.outsideRepoPaths, ['/tmp/out.txt'])
    assert.deepEqual(t.commands, ['cat <<EOF', 'pnpm test', 'pnpm typecheck'])
    const failed = t.turns[0]?.trajectory.find(
      (e) => e.type === 'tool' && e.tool === 'bash' && e.ok === false,
    )
    assert.ok(failed, 'a non-zero exit is a failed call')
    const sub = t.turns[1]?.trajectory[0]
    assert.equal(sub?.type === 'tool' && sub.subagent, 'sub-1')

    const c = { turns: t.turns }
    assert.equal(calledSkill(c, 'x'), true, 'a read of its SKILL.md')
    assert.equal(calledSkill(c, 'review'), true)
    assert.deepEqual(wrote(c, 'src/a.ts'), ['src/a.ts'])
    assert.equal(ran(c, script('test:features')), 0, 'a heredoc body is not a command')
    assert.throws(() => searched(c), /web-search/)
  })
})

describe('defineSessionSpec helpers', () => {
  const turnsOf = (...commands: string[]) =>
    sessionTrajectory(
      session('m'),
      commands.map((cmd) => shell(cmd)),
    ).turns

  test('script() matches a package script however a package manager runs it', () => {
    const cases: Array<[string, string, boolean]> = [
      ['typecheck', 'pnpm typecheck', true],
      ['typecheck', 'pnpm run typecheck', true],
      ['typecheck', 'npm run typecheck --workspace reeval', true],
      ['typecheck', 'pnpm --filter reeval typecheck', true],
      ['typecheck', 'pnpm -r typecheck', true],
      ['typecheck', 'yarn workspace reeval typecheck', true],
      ['typecheck', 'cd packages/reeval && pnpm typecheck', true],
      ['typecheck', 'bun run typecheck', true],
      ['typecheck', 'pnpm typecheck2', false],
      ['typecheck', 'npx tsc --noEmit', false],
      ['test', 'pnpm test', true],
      ['test', 'pnpm test -- --test-name-pattern x', true],
      ['test', 'pnpm test:features', false],
      ['test:features', 'pnpm test:features', true],
      ['schema:check', 'pnpm --filter reeval schema:check', true],
      ['docs:check', 'pnpm docs:gen && pnpm docs:check', true],
      ['lint', 'echo pnpm lint', false],
    ]
    for (const [name, command, hit] of cases) {
      assert.equal(ran({ turns: turnsOf(command) }, script(name)) > 0, hit, `${name} in ${command}`)
    }
    assert.throws(() => script('two words'), /package script's name/)
  })

  test('ranAfterLastEdit counts only what ran after the last edit', () => {
    const s = session('after')
    const t = sessionTrajectory(s, [
      shell('pnpm typecheck'),
      edit('src/a.ts'),
      shell('pnpm lint'),
      edit('src/b.ts'),
      shell('pnpm typecheck'),
    ])
    assert.equal(ranAfterLastEdit(t, script('typecheck')), 1)
    assert.equal(ranAfterLastEdit(t, script('lint')), 0)
    assert.equal(ranAfterLastEdit(t), 1)
  })

  test('rejects a malformed spec, naming the problem', () => {
    const pass = () => true
    const cases: Array<[unknown, RegExp]> = [
      [
        { name: 'x', checks: { a: { kind: 'required', pass } }, slice: [] },
        /has no "slice".*Did you mean "slices"/,
      ],
      [{ name: '', checks: { a: { kind: 'required', pass } } }, /needs a name/],
      [{ name: 'x' }, /needs checks, by name, or a bundle/],
      [
        { name: 'x', checks: { a: { kind: 'omit', pass } } },
        /kind is 'required', 'forbidden', 'unnecessary'/,
      ],
      [{ name: 'x', checks: { a: { kind: 'required', pass: true } } }, /pass is a function/],
      [
        { name: 'x', checks: { a: { kind: 'required', pas: pass } } },
        /has no "pas".*Did you mean "pass"/,
      ],
      [
        {
          name: 'x',
          slices: [{ name: 'src', globs: ['src/**'] }],
          checks: { a: { kind: 'required', slice: 'scr', pass } },
        },
        /names slice "scr", which defineSessionSpec\("x"\) doesn't declare. Did you mean "src"/,
      ],
      [
        {
          name: 'x',
          slices: [{ name: 'read-only', globs: ['a'] }],
          checks: { a: { kind: 'required', pass } },
        },
        /can't be named "read-only"/,
      ],
      [
        {
          name: 'x',
          slices: [{ name: 'a', globs: [] }],
          checks: { a: { kind: 'required', pass } },
        },
        /one glob or more/,
      ],
      [
        { name: 'x', checks: { a: { kind: 'required', pass } }, thresholds: { omissionPct: 120 } },
        /percent from 0 to 100/,
      ],
      [
        {
          name: 'x',
          checks: { a: { kind: 'required', pass } },
          thresholds: { wrongValidationPct: 5 },
        },
        /has no "wrongValidationPct"/,
      ],
    ]
    for (const [spec, message] of cases) {
      assert.throws(() => defineSessionSpec(spec as never), message, JSON.stringify(spec))
    }
    assert.equal(
      defineSessionSpec({ name: 'bundle-only', bundle: ['docs/**/*.md'] }).kind,
      'session-spec',
    )
  })
})

describe('evaluating a spec', () => {
  const spec = defineSessionSpec({
    name: 'repo',
    bundle: ['packages/reeval/test/features/*.md'],
    slices: [
      { name: 'docs', globs: ['docs/**'] },
      { name: 'src', globs: ['packages/*/src/**'] },
    ],
    checks: {
      'no-broad-tests': {
        kind: 'forbidden',
        pass: (c) => ran(c, { program: 'pnpm', args: /^test(?::features)?$/ }) === 0,
      },
      typecheck: {
        kind: 'required',
        slice: 'src',
        pass: (c) => ranAfterLastEdit(c, script('typecheck')) > 0,
      },
      'docs-check': {
        kind: 'required',
        slice: 'docs',
        pass: (c) => ran(c, script('docs:check')) > 0,
      },
      'no-typecheck-on-docs': {
        kind: 'unnecessary',
        slice: 'docs',
        pass: (c) => ran(c, script('typecheck')) === 0,
      },
      'no-web': { kind: 'unnecessary', pass: (c) => searched(c) === 0 },
      throws: {
        kind: 'unnecessary',
        slice: 'docs',
        pass: () => {
          throw new Error('boom')
        },
      },
      'returns-promise': { kind: 'unnecessary', slice: 'src', pass: (async () => true) as never },
    },
    thresholds: { omissionPct: 10 },
  })

  test('scores each check on the sessions in its slices, with eligibility and errors', () => {
    const sessions = [session('wt-src'), session('docs'), session('read'), session('heredoc')]
    const events = new Map<string, NormalizedEvent[]>([
      [
        'wt-src',
        [
          edit('~/.cursor/worktrees/reeval/esf3/packages/reeval/src/a.ts'),
          shell('pnpm typecheck'),
          edit('~/.cursor/worktrees/reeval/esf3/packages/reeval/src/b.ts'),
          shell('pnpm lint'),
        ],
      ],
      [
        'docs',
        [
          edit('docs/guide.mdx'),
          shell('pnpm typecheck'),
          shell('pnpm docs:gen && pnpm docs:check'),
        ],
      ],
      ['read', [shell('pnpm test:features')]],
      [
        'heredoc',
        [edit('docs/a.md'), shell(`cat <<EOF pnpm test EOF`), shell('git commit -m docs')],
      ],
    ])
    const ev = evaluateSpec(sessions, events, spec, { file: 'evals/repo.session.ts' })
    const byId = new Map(ev.verdicts.map((v) => [v.sessionId, v]))

    const wt = byId.get('wt-src')
    assert.equal(wt?.slice, 'src', 'a worktree session is classified by its repository paths')
    assert.deepEqual(wt?.omission, ['typecheck'], 'the typecheck came before the last edit')
    const status = (id: string, check: string) =>
      byId.get(id)?.checks.find((r) => r.check === check)?.status
    assert.equal(status('wt-src', 'returns-promise'), 'error')
    assert.equal(status('wt-src', 'docs-check'), undefined, 'out of its slice')

    assert.equal(byId.get('docs')?.slice, 'docs')
    assert.deepEqual(byId.get('docs')?.commission, ['no-typecheck-on-docs'])
    assert.deepEqual(byId.get('docs')?.omission, [])
    assert.equal(status('docs', 'throws'), 'error')
    assert.equal(status('docs', 'no-web'), 'not-checkable')

    assert.equal(byId.get('read')?.slice, 'read-only')
    assert.equal(byId.get('read')?.omissionEligible, false)
    assert.deepEqual(byId.get('read')?.commission, ['no-broad-tests'])

    assert.equal(byId.get('heredoc')?.omissionEligible, true, 'git commit makes it eligible')
    assert.deepEqual(byId.get('heredoc')?.commission, [], 'a heredoc body is not a forbidden run')
    assert.deepEqual(byId.get('heredoc')?.omission, ['docs-check'])

    assert.deepEqual(ev.commission, { failing: 2, of: 4, pct: 50 })
    assert.deepEqual(ev.omission, { failing: 2, of: 3, pct: 66.7 })
    assert.deepEqual(ev.byCheck.typecheck, {
      kind: 'required',
      slices: ['src'],
      sessions: 1,
      passed: 0,
      failed: 1,
      notEligible: 0,
      notCheckable: 0,
      errors: 0,
      failingSessions: ['wt-src'],
    })
    assert.equal(ev.byCheck['no-web']?.notCheckable, 4)
    assert.deepEqual(Object.keys(ev.bySlice).sort(), ['docs', 'read-only', 'src'])
    assert.ok(
      ev.remarks.some((r) => r.startsWith('omission failures in 66.7% of eligible sessions')),
    )
    assert.ok(
      ev.remarks.some((r) => r.includes('forbidden checks failed in 1 session: no-broad-tests')),
    )
    assert.ok(ev.remarks.some((r) => r.startsWith(`check "no-web" can't be checked`)))
    assert.ok(ev.remarks.some((r) => r.startsWith('check "throws" threw in 2 sessions: boom')))
  })

  test('reports edits outside the repository apart from slices', () => {
    const v = evaluateSessionAgainstSpec(session('out'), [edit('~/notes.md')], spec)
    assert.equal(v.slice, 'read-only')
    assert.equal(v.outsideRepoEdits, 1)
  })
})

describe('loading evals/**/*.session.ts', () => {
  function repo(files: Record<string, string>): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reeval-session-specs-')))
    dirs.push(dir)
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    symlinkSync(pkgRoot, join(dir, 'node_modules/reeval'), 'dir')
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), content)
    }
    return dir
  }
  const specFile = (name: string) =>
    `import { ran } from 'reeval/graders/match'\nimport { defineSessionSpec } from 'reeval/sessions'\nexport default defineSessionSpec({ name: '${name}', checks: { lint: { kind: 'required', pass: (c) => ran(c, 'pnpm lint') > 0 } } })\n`

  test('finds spec files, loads each, and names the ones that fail', async () => {
    const dir = repo({
      'evals/a.session.ts': specFile('a'),
      'evals/nested/b.session.mts': specFile('b'),
      'evals/dupe.session.ts': specFile('a'),
      'evals/not-a-spec.session.ts': 'export default { name: "x" }\n',
      'evals/bad.session.ts': `import { defineSessionSpec } from 'reeval/sessions'\nexport default defineSessionSpec({ name: 'bad', checks: { x: { kind: 'nope', pass: () => true } } })\n`,
      'evals/task.eval.ts': 'export default {}\n',
      'evals/node_modules/c.session.ts': specFile('c'),
    })
    assert.deepEqual(
      findSessionSpecFiles(dir).map((f) => f.slice(dir.length + 1)),
      [
        'evals/a.session.ts',
        'evals/bad.session.ts',
        'evals/dupe.session.ts',
        'evals/nested/b.session.mts',
        'evals/not-a-spec.session.ts',
      ],
    )
    const loaded = await loadSessionSpecs(dir)
    assert.deepEqual(
      loaded.specs.map((s) => [s.spec.name, s.file]),
      [
        ['a', 'evals/a.session.ts'],
        ['a', 'evals/dupe.session.ts'],
        ['b', 'evals/nested/b.session.mts'],
      ],
    )
    const messages = loaded.errors.map((e) => e.message)
    assert.ok(
      messages.some((m) =>
        /^Failed to load session spec evals\/bad\.session\.ts: .*kind is/.test(m),
      ),
      messages.join('\n'),
    )
    assert.ok(
      messages.some((m) =>
        m.startsWith("evals/not-a-spec.session.ts doesn't export a session spec"),
      ),
    )
    assert.ok(
      messages.some(
        (m) =>
          m === 'Two session specs are named "a": evals/a.session.ts and evals/dupe.session.ts',
      ),
    )
    await assert.rejects(
      selectSessionSpecs(loaded, dir, undefined),
      /kind is|doesn't export|Two session specs/,
    )
  })

  test('selects one spec by name or by path, and lists the names when none matches', async () => {
    const dir = repo({ 'evals/a.session.ts': specFile('a'), 'evals/b.session.ts': specFile('b') })
    const loaded = await loadSessionSpecs(dir)
    assert.deepEqual(
      (await selectSessionSpecs(loaded, dir, undefined)).map((s) => s.spec.name),
      ['a', 'b'],
    )
    assert.deepEqual(
      (await selectSessionSpecs(loaded, dir, 'b')).map((s) => s.file),
      ['evals/b.session.ts'],
    )
    const fromSub = join(dir, 'evals')
    assert.deepEqual(
      (await selectSessionSpecs(loaded, dir, 'a.session.ts', fromSub)).map((s) => s.spec.name),
      ['a'],
      'a path from the working directory',
    )
    await assert.rejects(
      selectSessionSpecs(loaded, dir, 'c'),
      /No session spec named "c" \(the repository has a, b\)/,
    )
    const empty = repo({})
    await assert.rejects(
      selectSessionSpecs(await loadSessionSpecs(empty), empty, 'c'),
      /the repository has no evals\/\*\*\/\*\.session\.ts/,
    )
  })

  test('imports a spec again only when its file changed', async () => {
    const dir = repo({ 'evals/a.session.ts': specFile('a') })
    const first = await loadSessionSpecs(dir)
    const again = await loadSessionSpecs(dir)
    assert.equal(again.specs[0]?.spec, first.specs[0]?.spec)
    writeFileSync(join(dir, 'evals/a.session.ts'), specFile('renamed'))
    const changed = await loadSessionSpecs(dir)
    assert.equal(changed.specs[0]?.spec.name, 'renamed')
  })
})

describe('to-eval commands', () => {
  test('replayableCommand keeps what a c.exec from the repository root can run', () => {
    const cases: Array<[string, string | null]> = [
      ['pnpm typecheck', 'pnpm typecheck'],
      ['cd /Users/dev/projects/reeval && pnpm lint', 'pnpm lint'],
      ['cd ~/projects/reeval; cd /tmp && pnpm lint', 'pnpm lint'],
      [
        'cd packages/reeval && node --test test/a.test.ts',
        'cd packages/reeval && node --test test/a.test.ts',
      ],
      ['timeout 600 pnpm test', 'pnpm test'],
      ['pnpm typecheck 2>&1 | tail -20', 'pnpm typecheck'],
      ['pnpm build > /tmp/build.log 2>&1', 'pnpm build'],
      ['pnpm lint; echo "exit: $?"', 'pnpm lint'],
      ['pnpm lint || true', 'pnpm lint'],
      ['git stash && pnpm test && git stash pop', null],
      [`cat <<'EOF' > a.md`, null],
      ['pnpm test --test-name-pattern something-very-lo…', null],
    ]
    for (const [command, replay] of cases) assert.equal(replayableCommand(command), replay, command)
  })

  test('selectValidationCommands takes distinct validation commands, labeled by what ran', () => {
    const events = [
      shell('cd /repo && pnpm typecheck 2>&1 | tail -5'),
      shell('pnpm typecheck'),
      shell('git status'),
      shell('rg foo'),
      shell(`node --test --experimental-strip-types --no-warnings test/sessions-spec.test.ts`),
      shell('git stash && pnpm test'),
    ]
    assert.deepEqual(selectValidationCommands(events), [
      { label: 'pnpm typecheck', command: 'pnpm typecheck' },
      {
        label: 'node --test --experimental-strip-types --no-war…',
        command: 'node --test --experimental-strip-types --no-warnings test/sessions-spec.test.ts',
      },
    ])
    assert.deepEqual(selectValidationCommands([shell('ls'), shell('git status')]), [])
  })

  test('the scaffolded eval and a session spec typecheck, and only the eval is planned', async () => {
    const s = session('0e9c2d1a-sess', { gitSha: 'abc1234', bundleHashStart: null })
    const { source } = renderSessionEvalSource(
      s,
      [
        edit('~/.cursor/worktrees/reeval/esf3/packages/reeval/src/a.ts'),
        edit('/tmp/scratch.ts'),
        shell(`cd ${REPO} && pnpm typecheck 2>&1 | tail -5`),
        shell(`cat > notes.md <<'EOF' pnpm test EOF`),
      ],
      'src',
    )
    assert.match(source, /hasFile\('packages\/reeval\/src\/a\.ts'\)/)
    assert.doesNotMatch(source, /scratch|worktrees|notes\.md/)
    assert.match(source, /await c\.exec\('pnpm typecheck', \{ label: 'pnpm typecheck' \}\)/)
    const p = await project('session-to-eval', {
      'reeval.config.ts': fakeConfig(),
      'evals/session-0e9c2d1a.eval.ts': source,
      'evals/repo.session.ts': `import { ran } from 'reeval/graders/match'
import { defineSessionSpec, ranAfterLastEdit, script } from 'reeval/sessions'

export default defineSessionSpec({
  name: 'repo',
  bundle: ['docs/**/*.md'],
  slices: [{ name: 'src', globs: ['packages/*/src/**'] }],
  checks: {
    typecheck: {
      kind: 'required',
      slice: 'src',
      pass: (c) => ranAfterLastEdit(c, script('typecheck')) > 0,
    },
    'no-broad-tests': { kind: 'forbidden', pass: (c) => ran(c, script('test')) === 0 },
    cheap: { kind: 'unnecessary', pass: (c) => (c.session.costUsd ?? 0) < 5 },
  },
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'es2023',
          module: 'nodenext',
          moduleResolution: 'nodenext',
          skipLibCheck: true,
          types: [],
        },
        include: ['evals/**/*.ts'],
      }),
    })
    const tsc = spawnSync(join(pkgRoot, '../../node_modules/.bin/tsc'), ['-p', p.dir], {
      encoding: 'utf8',
    })
    assert.equal(tsc.status, 0, tsc.stdout + tsc.stderr)
    const plan = await runCli(p.dir, ['run', '--dry-run'])
    assert.equal(plan.code, 0, plan.stdout + plan.stderr)
    assert.match(plan.stdout, /session-0e9c2d1a/)
    assert.doesNotMatch(plan.stdout + plan.stderr, /repo\.session/)
  })
})
