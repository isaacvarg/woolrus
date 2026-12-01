---
description: Like /ticket, but runs only quick checks per ticket and defers the slow full gate until the spec's last ticket closes
argument-hint: "[issue number] (omit for the next unblocked ticket)"
---

Build one ticket exactly as `/ticket` does: read `.claude/commands/ticket.md` and follow every step with
`$ARGUMENTS`. Only the checks change. The full gate isn't skipped; it runs once, after the spec's last ticket.
That's a choice made for this run: `SPEC.md`'s definition of green and `/ticket` stay as they are.

## Replaces `/ticket` step 5.3: quick checks

Run these instead of the full suite and the build:

1. `pnpm lint` and `pnpm typecheck`.
2. Only the Vitest files this ticket added or changed, for example
   `pnpm --filter @woolrus/core exec vitest run src/picking/groups.test.ts` (likewise for `@woolrus/contracts`
   and `@woolrus/web`).
   If the ticket changes a shared helper, also run the test files that import it (`grep -rl` for the import).
   When other sessions are testing on this machine, add `--maxWorkers=3`.
3. If the ticket adds a migration, apply it to the dev and test databases (`pnpm db:migrate`) and run
   `pnpm --filter @woolrus/db migrate:check`.
4. If the ticket changes UI, only the Playwright specs it adds or touches, on the tablet project against the dev
   server: `pnpm --filter @woolrus/web exec playwright test <spec> --project=tablet`.

Hold off on: the full `pnpm test` (every package, timing benchmarks included), `pnpm build`, and Playwright's
other specs and the desktop project. Exception: if a quick check fails in a way that suggests a wider break,
run the full suite then; don't defer a failure you've already seen.

## Adds to `/ticket` step 6: record what was deferred

- End the `Done:` comment with one line: `Checks: quick only (lint, typecheck, <test files>, <e2e specs>);
  full gate deferred to the end of the spec.`
- After closing the ticket, check the parent spec issue's sub-issues
  (`gh api repos/{owner}/{repo}/issues/<spec>/sub_issues`). If any are still open, report the next frontier
  ticket as `/ticket` does and stop.
- If this was the spec's **last open ticket**, run `/full-gate` now (read `.claude/commands/full-gate.md`),
  before saying `/agent-skills:review` is next.
