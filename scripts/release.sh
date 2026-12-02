#!/usr/bin/env bash
# Publish the release images from this machine, for when GitHub Actions is down.
#
#   scripts/release.sh main          # origin/main → :main and :sha-<commit>
#   scripts/release.sh v2.3.0        # the pushed tag → :2.3.0, :sha-<commit>, and :latest if it is the newest
#   scripts/release.sh plan <ref> <target> [commit]
#                                    # print what a release of one image should do; release.yml runs this
#
# Run it from any branch: it builds the exact commit origin has for <ref>, in a temporary worktree. It asks before
# pushing. Pushing needs a GHCR login that can write packages:
#   gh auth refresh -s write:packages
#   gh auth token | docker login ghcr.io -u <github user> --password-stdin
#
# The rules, shared with release.yml so a late Actions run after an outage can't undo a manual release:
#   - an image already pushed for the commit (:sha-<commit>) is re-tagged, never rebuilt;
#   - a run for a commit that is no longer the head of main does nothing, so :main never goes backwards;
#   - :latest only moves to the newest vX.Y.Z tag, so an older tag's late run can't roll it back.
set -euo pipefail

TARGETS=(web worker migrate backup)

die() {
  echo "release: $*" >&2
  exit 1
}

# owner/name from the origin remote, lowercased (GHCR image names must be).
repo_slug() {
  local url
  url=$(git remote get-url origin)
  url=${url%.git}
  url=${url#*github.com[:/]}
  echo "${url,,}"
}

# The commit a ref on origin points at, peeling annotated tags. Empty if the ref doesn't exist.
remote_commit() {
  local ref=$1 out
  out=$(git ls-remote origin "$ref" "$ref^{}") || die "cannot reach origin"
  awk -v r="$ref" '$2 == r "^{}" { peeled = $1 } $2 == r { direct = $1 } END { print (peeled != "" ? peeled : direct) }' <<<"$out"
}

# The highest vX.Y.Z tag on origin (pre-releases never become :latest).
newest_version_tag() {
  git ls-remote --tags --refs origin 'v*' | awk '{ sub("refs/tags/", "", $2); print $2 }' |
    grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1
}

# plan <ref> <target> [commit] → key=value lines (GITHUB_OUTPUT format):
#   action  skip | retag | build
#   reason  why, for skip
#   image   ghcr.io/<owner>/woolrus-<target>
#   source  the :sha-<commit> image a retag copies from
#   tags    comma-separated full image refs to publish
#   version label value: main or the tag without its v
plan() {
  local ref=$1 target=$2 commit=${3:-$(git rev-parse HEAD)}
  local short=${commit:0:7} image version tags=()
  image="ghcr.io/$(repo_slug | cut -d/ -f1)/woolrus-$target"

  case $ref in
  main)
    if [[ $(remote_commit refs/heads/main) != "$commit" ]]; then
      echo "action=skip"
      echo "reason=main has moved past $short; the newer commit's release publishes :main"
      return
    fi
    version=main
    tags=(main "sha-$short")
    ;;
  v*)
    [[ $ref =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-.+)?$ ]] || die "'$ref' is not a vX.Y.Z tag"
    [[ $(remote_commit "refs/tags/$ref") == "$commit" ]] || die "$ref is not on origin at $short"
    version=${ref#v}
    tags=("$version" "sha-$short")
    [[ $(newest_version_tag) == "$ref" ]] && tags+=(latest)
    ;;
  *) die "ref must be main or a vX.Y.Z tag, got '$ref'" ;;
  esac

  if docker buildx imagetools inspect "$image:sha-$short" >/dev/null 2>&1; then
    echo "action=retag"
  else
    echo "action=build"
  fi
  echo "image=$image"
  echo "source=$image:sha-$short"
  echo "tags=$(
    IFS=,
    echo "${tags[*]/#/$image:}"
  )"
  echo "version=$version"
}

# Pull one key out of plan output.
field() { sed -n "s/^$1=//p" <<<"$2"; }

release() {
  local ref=$1 commit slug
  case $ref in
  main) commit=$(remote_commit refs/heads/main) ;;
  v*) commit=$(remote_commit "refs/tags/$ref") ;;
  *) die "ref must be main or a vX.Y.Z tag, got '$ref'" ;;
  esac
  [[ -n $commit ]] || die "$ref is not on origin; push it first"
  git fetch --quiet --tags origin main
  git cat-file -e "$commit^{commit}" 2>/dev/null || die "commit $commit isn't available locally after fetching"
  slug=$(repo_slug)

  local -A plans
  local target p needs_build=false
  echo "Releasing $ref at ${commit:0:7} ($(git log -1 --format=%s "$commit"))"
  for target in "${TARGETS[@]}"; do
    p=$(plan "$ref" "$target" "$commit")
    plans[$target]=$p
    printf '  %-8s %-6s %s\n' "$target" "$(field action "$p")" "$(field tags "$p" | tr , ' ')"
    [[ $(field action "$p") == build ]] && needs_build=true
  done

  read -rp "Push these to GHCR? [y/N] " answer
  [[ $answer == [yY]* ]] || die "nothing pushed"

  local src=""
  if $needs_build; then
    src=$(mktemp -d)
    trap 'git worktree remove --force "$src/tree" >/dev/null 2>&1 || true; rm -rf "$src"' EXIT
    git worktree add --quiet --detach "$src/tree" "$commit"
  fi

  local tag_args
  for target in "${TARGETS[@]}"; do
    p=${plans[$target]}
    tag_args=()
    IFS=, read -ra list <<<"$(field tags "$p")"
    for t in "${list[@]}"; do tag_args+=(--tag "$t"); done

    case $(field action "$p") in
    retag)
      echo "→ $target: re-tagging $(field source "$p")"
      docker buildx imagetools create "${tag_args[@]}" "$(field source "$p")"
      ;;
    build)
      echo "→ $target: building"
      # linux/amd64 like the hosted runners; labels match what docker/metadata-action sets in CI.
      docker buildx build --platform linux/amd64 \
        --file "$src/tree/docker/Dockerfile" --target "$target" \
        --label "org.opencontainers.image.source=https://github.com/$slug" \
        --label "org.opencontainers.image.revision=$commit" \
        --label "org.opencontainers.image.version=$(field version "$p")" \
        --label "org.opencontainers.image.created=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        "${tag_args[@]}" --push "$src/tree"
      ;;
    esac
  done
  echo "Done. On the host: set WOOLRUS_VERSION if this is a new version, then docker compose pull && docker compose up -d"
}

case ${1:-} in
plan)
  [[ $# -ge 3 ]] || die "usage: $0 plan <main|vX.Y.Z> <target> [commit]"
  plan "$2" "$3" "${4:-}"
  ;;
main | v*) release "$1" ;;
*) die "usage: $0 <main|vX.Y.Z> | $0 plan <main|vX.Y.Z> <target> [commit]" ;;
esac
