# Manual release (GitHub Actions down)

Use this when one or more PRs are ready to ship but GitHub Actions isn't running, so neither CI nor
`release.yml` will run. In the commands, replace `<pr>` with the PR number, `vX.Y.Z` with the new version and
`vPREVIOUS` with the one before it.

## Before you start

- **GitHub's git service is up:** `git push` works and github.com loads. If git itself is down, this procedure
  doesn't work; see [If GitHub git itself is down](#if-github-git-itself-is-down).
- **You're logged in to GHCR** with a token that can write packages. You only need to do this once per machine:

  ```bash
  gh auth refresh -s write:packages
  gh auth token | docker login ghcr.io -u <github user> --password-stdin
  ```

## 1. Run CI yourself

CI hasn't run on the PR, and `main` has no branch protection, so GitHub won't stop a broken merge. Your local
run is the only check.

1. Check out the PR branch:

   ```bash
   gh pr checkout <pr> && git pull
   ```

2. Test what will actually land. If the PR is behind `main`, merge `main` into the branch first:

   ```bash
   git fetch origin && git merge origin/main
   ```

3. Start the dev stack, then run the full gate. Either use `/full-gate` in a Claude session, or run it in the
   nix shell from the repo root:

   ```bash
   pnpm stack:up
   nix develop . -c sh -c 'pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm --filter @woolrus/web test:e2e'
   ```

4. If anything fails, fix it on the branch, commit, push, and run the gate again. Don't continue until it passes.
5. If you merged `main` in at step 2, push it, so the PR on GitHub is exactly what you tested.

## 2. Merge

1. Make sure GitHub can merge the PR. Look for `"mergeable":"MERGEABLE"`:

   ```bash
   gh pr view <pr> --json mergeable,mergeStateStatus
   ```

2. Merge it with a merge commit, the same as the rest of the history:

   ```bash
   gh pr merge <pr> --merge --delete-branch
   ```

   If you're merging several PRs, do them one at a time and check `mergeable` again before each one, because
   every merge changes `main`.

3. Update your local `main`:

   ```bash
   git switch main && git pull
   ```

Merging doesn't deploy anything. Normally Actions would publish `:main` at this point. You only need to do
that yourself (`pnpm release main`) if something runs `WOOLRUS_VERSION=main`, such as a staging host.

## 3. Pick the version and tag it

1. Find the latest version:

   ```bash
   git ls-remote --tags --refs origin 'v*' | awk '{print $2}' | sort -V | tail -3
   ```

2. Pick the next one:
   - **Patch** (`2.2.1 → 2.2.2`): fixes only.
   - **Minor** (`2.2.1 → 2.3.0`): new modules or features. Migrations are fine.
   - **Major** (`2.x → 3.0.0`): a release that needs manual work on the host, such as a new required env var or
     a data change you have to run yourself.
3. Tag the head of `main` and push the tag. `-a` makes an annotated tag, which records who tagged it and when:

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z
   ```

## 4. Publish the images

```bash
pnpm release vX.Y.Z
```

1. Before it pushes anything, it prints one line per image. Check that:
   - the commit and its message are the merge you expect;
   - each image says `build`, or `retag` if images for that commit already exist;
   - the tags are `X.Y.Z`, `sha-<commit>` and `latest`. If `latest` is missing, a higher version tag already
     exists. Stop and find out why.
2. Answer `y`. Building takes a few minutes, one image after another.
3. Check the images are published:

   ```bash
   docker buildx imagetools inspect ghcr.io/isaacvarg/woolrus-web:X.Y.Z
   ```

## 5. Deploy on the host

1. Check whether the release adds migrations:

   ```bash
   git diff --stat vPREVIOUS..vX.Y.Z -- packages/db/prisma/migrations
   ```

   If it does, take a backup first ([backup and restore runbook](runbook-backup-restore.md)). Going back to the
   old version doesn't undo migrations. Restoring the backup does.
2. Check whether the release needs new configuration:

   ```bash
   git diff vPREVIOUS..vX.Y.Z -- docker/.env.prod.example docker/compose.prod.yml
   ```

   Add any new variables to the host's `.env`. If `compose.prod.yml` changed, update the copy on the host (or
   in Arcane).
3. Set `WOOLRUS_VERSION=X.Y.Z` in the host's `.env`.
4. Pull the images and start them:

   ```bash
   docker compose -f compose.prod.yml pull && docker compose -f compose.prod.yml up -d
   ```

## 6. Check it worked

1. Migrations ran. `migrate` should show `Exited (0)`:

   ```bash
   docker compose -f compose.prod.yml ps -a migrate
   ```

   If it failed, `web` and `worker` won't start. The reason is in
   `docker compose -f compose.prod.yml logs migrate`.
2. `web` and `worker` are running, and their logs show no errors:

   ```bash
   docker compose -f compose.prod.yml ps
   docker compose -f compose.prod.yml logs --tail 50 web worker
   ```

3. Health is `ok` for the database, encryption and storage:

   ```bash
   curl -s http://localhost:3000/api/health
   ```

4. Open the app and try the feature you shipped. Check GlitchTip for new errors on the new release.

## 7. Roll back

- **App problem, no migration involved:** set `WOOLRUS_VERSION` back to the previous version, then run `pull`
  and `up -d`.
- **Problem caused by a migration:** do the same, then restore the backup you took in step 5
  ([backup and restore runbook](runbook-backup-restore.md)).
- Then fix forward: release a new patch version with these same steps.

## 8. When Actions comes back

There's nothing to clean up. Actions runs the workflows it missed, and `release.yml` asks `scripts/release.sh`
what each run should do:

- a run for a commit you already published only re-tags those images;
- a run for a commit that's no longer the head of `main` does nothing;
- `:latest` only ever moves to the newest version.

Check the Actions tab once to confirm the release runs passed. Let CI finish on `main` too: it runs the same
checks as your local gate, but on a clean machine. If it fails, release a patch. The host is pinned to
`WOOLRUS_VERSION`, so none of this changes what's running until you change that line.

## If GitHub git itself is down

If you can't push or run `git ls-remote origin`, `pnpm release` can't work, because it builds exactly what's on
GitHub. That's on purpose, so every release matches pushed code. Either wait for GitHub, or as a last resort
build on the host from a local checkout (`docker compose build`) and push the commits and tags once GitHub is
back.
