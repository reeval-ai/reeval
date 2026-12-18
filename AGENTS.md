# reeval

## Before you finish

Run from the repo root in this order:

```bash
pnpm format
pnpm lint
typos
pnpm typecheck
pnpm build
cd packages/reeval && node --test --experimental-strip-types --no-warnings test/<area>.test.ts && cd -
pnpm docs:check && pnpm docs:test
```

- After touching `src/contract/` or persisted shapes, run `pnpm --filter reeval schema:check` (put field docs in TypeScript TSDoc, not Zod `.describe()`).
- New features/options follow `packages/reeval/test/features/README.md` (fixture + canary, `inventory.ts`, `pnpm features:matrix --write`).
- Specialized maintainer workflows: `.agents/skills/` (`add-a-language`, `add-harness`, `bump-harness`, `telemetry-audit`). Consumer skills live in `skills/`.

## While you work

Do not run broad `pnpm test`, `pnpm test:features`, or `node --test test/features.test.ts` mid-turn (can hang 25–47 min). Run targeted test files or `--test-name-pattern` instead.

## Project rules

- **No backwards compatibility while pre-release** (break APIs/flags freely; exception: persisted files checked by `schema:check`).
- **Conventional Commits** (`type(scope): summary`, imperative lower-case, no trailing period).
- **US English**; comments describe current invariants only (no changelogs or narration).
- **User docs (`docs/`, `skills/reeval/`)** take inline factual corrections and generated blocks only — no unrequested prose sections.

## Changing what reeval persists

Keep persisted shapes additive (optional or `READ_DEFAULTS`), update snapshots with `pnpm --filter reeval schema:update`, and record a base-branch corpus entry via `pnpm --filter reeval corpus:add <name>`.

## Docs

- Canonical terminology lives in `docs/glossary.mdx` and is enforced across `docs/` by Vale rules in `.vale/styles/Reeval/`.
- Run `pnpm build && pnpm docs:check` after user-visible or docs changes. `pnpm docs:check` runs Vale (requires Vale `3.25.1` on `PATH` or `~/.local/bin`), TypeScript snippet compilation (`tsc --noEmit`), sidebar/anchor verification, retired-model checks, public-boundary checks, and drift checks against the source (`scripts/docs-drift.mjs`). An undocumented public surface is a docs bug, not an allowlist entry: `UNDOCUMENTED` in `scripts/docs-drift-map.mjs` takes only a command, config key, option, exit code or `REEVAL_*` variable users are not meant to reach, as `{ category, reason }` with a category (`internal`, `hosted`, `experimental`, `removed`, `separate-package`) the drift check proves from the source; `pnpm docs:test` proves each check still catches its drift.
- Also run `npx -y @docs.page/cli@2.1.0 check --external-links warn` before opening a PR that touches `docs/` or `docs.json`.
- Fit content to the page type: overview and concept pages say what and why, and name an identifier only when their own snippet shows it; guides carry procedures; API Reference carries identifiers, signatures, defaults, and options.
- Choose a format by asking in order: does order matter (numbered list or `<Steps>`), is it reasoning or a trade-off (prose, or an H3 per point), is it navigation (link list or `CardGroup`), are 3+ items compared on 2+ attributes besides their name (table)? Otherwise use bullets with a bold or code term and a one-sentence definition. Keep items parallel in grammar and punctuation.
- Every table column must answer a question the reader has at that point; drop columns that repeat the adjacent snippet or the linked page, or that put identifiers on an overview. A name-and-description table becomes bullets unless a cell needs two sentences or more than 3 code spans, or it mirrors an API on a reference page.
- `pnpm docs:check` enforces the mechanical list limits in `LIST_LIMITS` (`scripts/docs-lists.mjs`): a bullet is one sentence of at most 25 words, a numbered item at most two sentences and 35 words, any item at most 3 code spans and links, a list at most 7 items and one nesting level, and a bold lead-in is only `**Term**: one-sentence definition`.
- Keep user docs scoped to the four core primitives (`Task`, `Agents`, `Environment`, `Graders`) and the eval-driven development loop; avoid legacy redirects in `docs.json`.
