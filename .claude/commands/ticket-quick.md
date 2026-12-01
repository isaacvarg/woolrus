---
description: Like /ticket, but quick checks per ticket and the slow full gate once at the end. Given a spec issue, builds all its tickets in parallel sub-sessions this session manages
argument-hint: "[ticket or spec issue number] [--child] (omit the number for the next unblocked ticket)"
---

`/ticket-quick` builds tickets exactly as `/ticket` does, but runs only the quick checks below on each ticket.
The full gate isn't skipped: it runs once, after the spec's last ticket. That choice applies only to this run.
`SPEC.md`'s definition of green and `/ticket` stay as they are.

**Which mode.** Read the issue `$ARGUMENTS` names (`gh api repos/{owner}/{repo}/issues/<n>`):

- **A ticket**, or no number: build that one ticket here (*Single ticket* below).
- **A `spec` issue**: manage the whole spec (*Spec manager* below).
- **`--child`** in `$ARGUMENTS`: you are a sub-session a spec manager started. Build the one ticket with the
  *Child* changes.

## Single ticket

Read `.claude/commands/ticket.md` and follow every step for the ticket, with two changes.

### Replaces `/ticket` step 5.3: quick checks

Run these instead of the full suite and the build:

1. `pnpm lint` and `pnpm typecheck`.
2. Only the Vitest files this ticket added or changed, for example
   `pnpm --filter @woolrus/core exec vitest run src/picking/groups.test.ts`. Do the same for
   `@woolrus/contracts` and `@woolrus/web`.
   - If the ticket changes a shared helper, also run the test files that import it (`grep -rl` for the import).
   - When other sessions are testing on this machine, add `--maxWorkers=3`.
3. If the ticket adds a migration, apply it to the dev and test databases (`pnpm db:migrate`). Then run
   `pnpm --filter @woolrus/db migrate:check`.
4. If the ticket changes UI, run only the Playwright specs it adds or touches, on the tablet project against the
   dev server: `pnpm --filter @woolrus/web exec playwright test <spec> --project=tablet`.

Hold off on these:
- the full `pnpm test`: every package, timing benchmarks included
- `pnpm build`
- Playwright's other specs, and the desktop project

Exception: if a quick check fails in a way that suggests a wider break, run the full suite then. Don't defer a
failure you've already seen.

### Adds to `/ticket` step 6: record what was deferred

- End the `Done:` comment with one line: `Checks: quick only (lint, typecheck, <test files>, <e2e specs>);
  full gate deferred to the end of the spec.`
- After closing the ticket, check the parent spec issue's sub-issues
  (`gh api repos/{owner}/{repo}/issues/<spec>/sub_issues`). If any are still open, report the next frontier
  ticket as `/ticket` does and stop.
- If this was the spec's **last open ticket**, run `/full-gate` now (read `.claude/commands/full-gate.md`). Do this
  before saying `/agent-skills:review` is next.

## Child

You are working in your own worktree, on your own branch, cut from the module branch. Build the ticket as in
*Single ticket*, except:

- **Setup, before any test.** This worktree has no `.env`.
  1. Copy it from the main checkout: the first path in `git worktree list`.
  2. In your copy, set `TEST_DATABASE_URL`'s database name to `woolrus_test_t<ticket number>`, so parallel
     sessions don't share test databases (`CLAUDE.md` "Things that bite").
  3. Never commit `.env`.
- **Step 4 (claim and branch):** claim the ticket, but stay on this session's branch. Don't switch or create
  branches.
- **Step 6:**
  - Don't run `/full-gate`, and don't report the next ticket. The manager does both.
  - End your turn with the branch name, the commit SHAs and the ticket's state.
- **Git:** don't push, open a PR or merge anything.
- **If you're blocked** by an ambiguous spec or a failure you can't fix: stop and say so in your final message.
  Leave the ticket open.

## Spec manager

The spec issue must be labelled `spec approved`. This mode needs the desktop app's session tools
(`mcp__ccd_session__start_session`; load it with ToolSearch if it's deferred). Without them, say so and build
the tickets one at a time here, in *Single ticket* mode.

**What invoking this authorizes.** Running `/ticket-quick <spec>` is the user's go-ahead to:
- start one sub-session per ticket;
- merge each sub-session's branch into the module branch here.

It doesn't authorize any of these:
- pushing the sub-sessions' branches;
- merging into `main`;
- opening a PR.

### 1. Set up

- **Module branch.** Use the current branch if it isn't `main`. Otherwise create `<module-id>/<short-description>`
  from `main`.
- **Clean tree.** `git status --porcelain` must be clean.
- **Show the tickets.** List the spec's sub-issues with their blockers, and put them on the task list.

### 2. Start the frontier

The **frontier** is every open ticket that is unassigned and has all its blockers closed. Start a session for
each, at most **3 at a time**: they share the machine's test database server and CPU.

- **Migrations go one at a time.** Two frontier tickets that both add a Prisma migration would collide. Start the
  first, and hold the other until the first is merged.
- **Each session's settings.** `initiation: "user_asked"`, `context: "fresh"`, `use_worktree: true`, and
  `source_branch` set to the module branch.
- **Its prompt:** `/ticket-quick <n> --child`.
- **Its background:**
  - the spec issue and spec path;
  - what earlier tickets left: their `Done:` comments, in a line each;
  - that it must not push, merge or open a PR.

Name each step on the task list after its session.

### 3. As each session ends its turn

Treat a session's note as its report, not proof. Check it:

- the ticket is closed with a `Done:` comment;
- its branch has `Refs #<n>` commits (`git log <module>..refs/heads/<branch>`).

If it's blocked or asking something:
- answer it (`SendMessage` to its session id) when the spec answers it;
- otherwise ask the user.

When it's done:

1. **Merge it here:** `git merge --no-ff refs/heads/<branch>`.
2. **Resolve conflicts.** They're usually the shared files: i18n `en`/`es`, `router.ts`, the contracts index and
   seed data. Keep both sides, then run `pnpm lint && pnpm typecheck`. Commit the resolution as its own commit.
3. **Start the next frontier.** Recompute it and start the next sessions (step 2). Don't wait for the whole
   wave to finish.

### 4. When every ticket is closed and merged

- Run `/full-gate` here, on the module branch with everything merged in.
- Report to the user:
  - the tickets and their sessions;
  - each merge;
  - the gate result.
- Say that `/agent-skills:review` is next.
- Offer to archive the sub-sessions; archive them only on the user's yes. Don't push or open a PR unless the user
  asks.
