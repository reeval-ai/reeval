// The one view of a finding that the dashboard and `reeval sessions optimize` both print.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { findingLines, findingPromptCommand, shellWord } from '../src/sessions/finding-view.ts'
import type { FrictionItem } from '../src/sessions/insights.ts'
import type { Finding } from '../src/sessions/optimize.ts'

const item: FrictionItem = {
  kind: 'shell',
  fingerprint: 'gh pr merge <arg>',
  errorSig: 'The <value> no <value> for <value>',
  failureKind: 'other',
  failures: 3,
  sessions: 2,
  days: 2,
  lastSeen: '2026-12-02T10:00:00Z',
  sampleCommand: 'gh pr merge 9',
  sessionIds: ['sess-2', 'sess-1'],
  refs: [{ sessionId: 'sess-2', turn: 3, entryRef: 'toolu_2' }],
  hint: 'It keeps failing.',
  evidence: {
    sessionId: 'sess-2',
    turn: 3,
    tool: 'Bash',
    command: 'gh pr merge 9 --squash',
    error: 'Exit code 1\nThe pull request has no reviews for merging',
    prompt: 'merge it',
    agentId: null,
  },
}

const finding = {
  id: "recurring-failure:gh pr merge <arg>#it's",
  rule: 'recurring-failure',
  area: 'friction',
  group: 'habits',
  severity: 'low',
  title: '`gh pr merge <arg>` failed 3 times in 2 sessions',
  detail: 'Seen on 2 days.',
  cost: { tokens: null, usd: null, timeMs: 30_000, basis: 'measured' },
  sessions: [],
  sessionCount: 0,
  files: [],
  commands: [],
  fixKind: 'judgment',
  fix: 'Document the working invocation.',
  agentPrompt: 'Read the evidence.',
  evidence: [],
  frictionKeys: [`shell\u0000${item.fingerprint}\u0000${item.errorSig}`],
} as unknown as Finding

describe('findingLines', () => {
  test('shows the real error a friction finding kept, not the scrubbed template', () => {
    const lines = findingLines(finding, { friction: [item], prompt: 'inline' })
    assert.ok(lines.includes('Ran: gh pr merge 9 --squash'), lines.join('\n'))
    assert.ok(
      lines.some((l) => l.includes('has no reviews for merging')),
      lines.join('\n'),
    )
    assert.ok(!lines.some((l) => l.includes('<value>')), lines.join('\n'))
    assert.deepEqual(lines.slice(-2), ['Agent prompt:', '  Read the evidence.'])
  })

  test('points plain output at the command that prints the prompt, with the same scope', () => {
    const lines = findingLines(finding, {
      friction: [],
      prompt: { scope: { harness: 'cursor', period: '7d' } },
    })
    assert.equal(
      lines.at(-1),
      `Agent prompt: reeval sessions optimize --prompt 'recurring-failure:gh pr merge <arg>#it'\\''s' --harness cursor --period 7d`,
    )
  })
})

describe('findingPromptCommand', () => {
  test('quotes ids for the shell and keeps --since', () => {
    assert.equal(
      findingPromptCommand('model-heavy-turns', { since: '7d' }),
      'reeval sessions optimize --prompt model-heavy-turns --since 7d',
    )
    assert.equal(shellWord("a b'c"), `'a b'\\''c'`)
  })
})
