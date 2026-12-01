---
description: Run the full green gate (lint, typecheck, every test, build, all of Playwright) and fix what it finds; the end step of a /ticket-quick run
argument-hint: "[spec issue number] (omit to use the current branch's spec)"
---

Run the checks `/ticket-quick` deferred, once, on the module branch with every ticket of the spec merged in.
Green is defined in `SPEC.md` § Commands.

## 1. Set up

- `git status --porcelain` must be clean; stop if it isn't.
- Find the spec issue: `$ARGUMENTS` if given, else the `spec` issue that is the parent of the tickets referenced
  (`Refs #<n>`) in this branch's commits since `main`. Confirm every sub-issue is closed. If any is open, say which
  ones and ask before going on.
- Make sure the dev stack is up (`pnpm stack:up`) and migrations are applied (`pnpm db:migrate`).

## 2. Run the gate

Run in this order and stop at the first failure:

1. `pnpm lint`
2. `pnpm typecheck`
3. `pnpm --filter @woolrus/db migrate:check`
4. `pnpm test` (add `-- --maxWorkers=3` when other sessions are testing on this machine)
5. `pnpm build`
6. `pnpm --filter @woolrus/web test:e2e` (desktop and tablet, every spec)

Long steps (4–6) run in the background; wait for the notification rather than polling.

## 3. Fix what it finds

For each failure, follow agent-skills:debugging-and-error-recovery: reproduce it, find which ticket's change
caused it, write or fix the test first, then the code. Never skip or delete a failing test to get green.
Commit each fix on its own with `Refs #<ticket>` for the ticket that caused it. After fixing, rerun the gate
from the step that failed through to the end.

## 4. Record

Comment on the spec issue:
`Full gate green on <short sha>: lint, typecheck, migrate:check, test, build, e2e (desktop + tablet).` plus one
line per fix commit, if any. Then say `/agent-skills:review` is next.
