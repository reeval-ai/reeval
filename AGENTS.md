# reeval: working on this repo

Maintainer guide for coding agents working on `reeval`. For using `reeval` (or writing evals in `evals/`), load `skills/reeval/SKILL.md` or read `docs/`.

| Topic | Where |
|---|---|
| Feature fixtures, canaries, tiers | `packages/reeval/test/features/README.md` |
| Real-harness contract | `packages/reeval/test/contract/README.md` |
| Add a language runtime | `.agents/skills/add-a-language/SKILL.md` |
| Add / bump / audit a harness | `.agents/skills/add-harness/SKILL.md`, `bump-harness/SKILL.md`, `telemetry-audit/SKILL.md` |
| Consumer skill (ships in npm) | `skills/reeval/SKILL.md` |

## Before you finish

Run from the repo root in this order before finishing a change:

```bash
pnpm format            # Biome rewrites formatting; pnpm lint fails on any diff
pnpm lint
typos                  # US English and misspellings (_typos.toml)
pnpm typecheck         # checks src/contract/ _SameAsSchema invariants
pnpm build             # tests run dist/, not src/
cd packages/reeval && node --test --experimental-strip-types --no-warnings test/<area>.test.ts && cd -
pnpm docs:gen && pnpm docs:check   # after any user-visible change
```

- Run the targeted test files for what you changed (`pnpm test:plan` for plan changes, `test/refusals.test.ts` for refusals, `test/matrix.test.ts` after touching options/inventory).
- After touching `src/contract/` or persisted shapes, run `pnpm --filter reeval typecheck` and `pnpm --filter reeval schema:check`. Put field docs in TypeScript TSDoc, not Zod `.describe()` (only trial protocol wording stays in `.describe()`).
- For a new feature or option, add the fixture/plan case per `packages/reeval/test/features/README.md`, update `test/features/inventory.ts` (and `eval-options.ts` for eval options), and run `pnpm features:matrix --write`.

## While you work

Do **not** run broad `node --test test/features.test.ts`, `pnpm test:features`, or full `pnpm test` mid-turn: a hung run can stall an agent turn for 25–47 minutes. Run targeted `node --test --experimental-strip-types --no-warnings test/<file>.test.ts` (or `--test-name-pattern` on one fixture) while iterating.

## Project rules

- **No backwards compatibility while pre-release.** Break APIs, CLI flags, and layouts freely; delete dead code instead of writing shims, deprecations, or compatibility readers. Exception: persisted files reeval writes and reads back keep loading (`pnpm --filter reeval schema:check`).
- **Conventional Commits.** Commit messages and PR titles use `type(scope): summary` (`feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, `revert`), imperative lower-case, no trailing period.
- **US English.** Use US spelling everywhere (`behavior`, `normalize`, `canceled`, `judgment`).
- **Comments describe current invariants.** Explain *why* the code is as it is now — never changelogs ("used to", "previously", "#123"), narration, or stale names.
- **User docs take corrections, not additions.** `docs/` and `skills/reeval/` take inline factual corrections, required Reference entries, and generated blocks only — no unrequested prose sections or headings.
- **Keep `skills/` and `.agents/skills/` separate.** `skills/` ships to end-users in the npm tarball; `.agents/skills/` is maintainer-only.
- **CLI flags live in `packages/reeval/src/cli-spec.ts`.** Add flags/commands there, update `test/cli.test.ts`, and refresh the help golden with `REEVAL_UPDATE_SNAPSHOTS=1`.

## Changing what reeval persists

Persisted shapes (`packages/reeval/scripts/schema/shapes.ts`, snapshotted in `packages/reeval/schema/`) are checked by `pnpm --filter reeval schema:check` and updated with `pnpm --filter reeval schema:update`:

- Keep changes additive (optional field or a `READ_DEFAULTS` entry in `src/view/record.ts`); only a breaking change bumps `schemaVersion` with a migration.
- When changing a persisted shape, add a corpus entry recorded on the base branch via `pnpm build && pnpm --filter reeval corpus:add <name>` (`packages/reeval/test/fixtures/records/README.md`).

## Docs

- Run `pnpm build && pnpm docs:gen && pnpm docs:check` after any user-visible change (option, helper, harness, CLI command/flag, exit code, query view, record field, or `REEVAL_*` variable).
- Use `{{ pkg }}` wherever docs install or import the package, and always write `reeval` (never `npx re`).
- Task pages outside `docs/reference/` stay within `scripts/docs.mjs`'s word limit; keep edits minimal and factual.
