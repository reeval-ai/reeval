// Compile-time checks of `defineSessionSpec`, run by `pnpm typecheck` (tsconfig.json here): a
// check's `slice` names a declared slice, a check's `c` takes the functions of
// `reeval/graders/match`, and unknown keys are refused. An unused `@ts-expect-error` fails the
// build too.
import { calledSkill, ran, wrote } from '../../src/grade/match.ts'
import { defineSessionSpec, ranAfterLastEdit, script } from '../../src/sessions-spec.ts'

defineSessionSpec({
  name: 'repo',
  slices: [
    { name: 'src', globs: ['src/**'] },
    { name: 'docs', globs: ['docs/**'] },
  ],
  checks: {
    typecheck: {
      kind: 'required',
      slice: 'src',
      pass: (c) => ranAfterLastEdit(c, script('typecheck')) > 0,
    },
    'docs-check': {
      kind: 'required',
      slice: ['docs'],
      pass: (c) => ran(c, script('docs:check')) > 0,
    },
    'no-broad-tests': { kind: 'forbidden', pass: (c) => ran(c, script('test')) === 0 },
    'read-skill': {
      kind: 'unnecessary',
      pass: (c) => !calledSkill(c, 'x') || !wrote(c, '*.md').length,
    },
    cheap: {
      kind: 'unnecessary',
      pass: (c) => c.session.harness === 'cursor' && (c.session.costUsd ?? 0) < 5,
    },
  },
})
defineSessionSpec({ name: 'bundle-only', bundle: ['docs/**/*.md'] })
defineSessionSpec({
  name: 'unknown-slice',
  slices: [{ name: 'src', globs: ['src/**'] }],
  // @ts-expect-error a check's slice is one the spec declares
  checks: { a: { kind: 'required', slice: 'scr', pass: () => true } },
})
defineSessionSpec({
  name: 'no-slices',
  // @ts-expect-error a spec without slices has no slice to name
  checks: { a: { kind: 'required', slice: 'src', pass: () => true } },
})
defineSessionSpec({
  name: 'bad-kind',
  // @ts-expect-error kind is required, forbidden or unnecessary
  checks: { a: { kind: 'optional', pass: () => true } },
})
defineSessionSpec({
  name: 'unknown-key',
  // @ts-expect-error a check takes kind, slice and pass
  checks: { a: { kind: 'required', pass: () => true, weight: 2 } },
})
// @ts-expect-error a spec takes name, bundle, slices, checks and thresholds
defineSessionSpec({ name: 'typo', check: {} })
defineSessionSpec({
  name: 'no-prompts',
  // @ts-expect-error a stored session has no prompts or replies
  checks: { a: { kind: 'required', pass: (c) => c.reply.length > 0 } },
})
