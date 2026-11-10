#!/usr/bin/env bash
#
# release.sh — run the Release Please flow from this machine, without GitHub Actions.
#
# .github/workflows/release-please.yml does the same on every push to main once Actions are on. While
# they are off (private repository: Actions would spend the organisation's minutes), this is the
# release process. Modelled on ChooseLocal's scripts/local-release-please.sh.
#
# Phases:
#   --dry-run  the next versions and changelog entries, computed by Release Please from the local
#              git history and tags. Touches nothing: no GitHub, no network, no files.
#   pr         open or refresh the release pull request on GitHub (one PR for every changed package)
#   merge      squash-merge the open release pull request, then pull main
#   tag        tag each released package (core-v0.3.0, dotnet-v0.3.0, ...) and create its GitHub Release,
#              then commit the .NET public API baseline for the new version (see below)
#   all        pr, merge, tag
#
# Usage:
#   scripts/release.sh --dry-run [--diff] [--branch <ref>]
#   scripts/release.sh pr|merge|tag|all [--rp-dry-run]
#
# --rp-dry-run passes --dry-run to the Release Please CLI: it reads GitHub but writes nothing.
#
# Publishing to npm and NuGet is not done here: nobody publishes from a laptop (CONTRIBUTING.md,
# "Releases"). It happens in release-please.yml, in the run that creates the release, so once Actions
# are on the workflow replaces this script.
#
# The bump comes from the commit types since each package's last release (fix => patch, feat =>
# minor, feat! or BREAKING CHANGE => major; one level lower while 0.x, per release-please-config.json).
# A `Release-As: x.y.z` footer forces a version. Docs: RELEASING.md.
set -euo pipefail
shopt -s inherit_errexit

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

REPO="gowtom-tech/earful"
BRANCH="main"
CONFIG="release-please-config.json"
MANIFEST=".release-please-manifest.json"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
usage() { sed -n '3,30p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

[ $# -gt 0 ] || usage
PHASE="$1"; shift

if [ "$PHASE" = "--dry-run" ]; then
  exec node scripts/release-dry-run.mjs --quiet "$@"
fi

RP_DRY_RUN=false
for a in "$@"; do
  case "$a" in
    --rp-dry-run) RP_DRY_RUN=true ;;
    *) die "unknown argument: $a" ;;
  esac
done
case "$PHASE" in pr|merge|tag|all) ;; *) usage ;; esac

command -v gh >/dev/null || die "gh is not on PATH"
TOKEN="$(gh auth token 2>/dev/null)" || die "gh is not authenticated: run 'gh auth login'"
[ -n "$TOKEN" ] || die "gh returned an empty token"

# From WSL about 1 in 10 new connections to one address times out at connect, and Release Please
# makes hundreds of API calls with no retry for that. This retries only requests that never connected.
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--import=$REPO_ROOT/scripts/lib/fetch-connect-retry.mjs"

retry() {
  local tries=0
  until "$@"; do
    tries=$((tries + 1))
    [ "$tries" -lt 5 ] || return 1
    sleep 2
  done
}

rp() {
  local cmd="$1"; shift
  local args=(--token="$TOKEN" --repo-url="$REPO" --target-branch="$BRANCH"
              --config-file="$CONFIG" --manifest-file="$MANIFEST" "$@")
  $RP_DRY_RUN && args+=(--dry-run)
  pnpm exec release-please "$cmd" "${args[@]}"
}

# Release Please finds each package's last release on GitHub, by its GitHub Release or else by its
# tag. A package whose tag for the manifest's version is not on GitHub makes it fall back to
# bootstrap-sha (release-please-config.json), which is right only once: before the first run, the
# bootstrap tags (core-v0.2.1, ...) must be pushed. Refuse rather than let it guess.
check_release_tags() {
  local missing=() remote
  remote="$(retry git ls-remote --tags origin)" || die "could not list the tags on origin"
  while IFS=$'\t' read -r path version; do
    component="$(node -p "require('./$CONFIG').packages['$path'].component")"
    grep -q "refs/tags/${component}-v${version}\$" <<< "$remote" || missing+=("${component}-v${version}")
  done < <(node -e "for (const [p, v] of Object.entries(require('./$MANIFEST'))) console.log(p + '\t' + v)")
  if [ "${#missing[@]}" -gt 0 ]; then
    die "not on GitHub yet: ${missing[*]}
  Push them first (they mark each package's last release):  git push origin ${missing[*]/#/refs/tags/}"
  fi
}

# Found by its head branch, which Release Please sets when it opens the PR; its 'autorelease: pending'
# label comes in a later call, and GitHub's listing lags a fresh PR by seconds. On 2026-11-10 `pr` then
# `merge` straight after found nothing and released nothing. So: by branch, and a short wait.
open_release_pr() {
  local number tries=0
  while :; do
    number="$(retry gh pr list --repo "$REPO" --head release-please--branches--main --state open --json number --jq '.[0].number // empty')" || return 1
    if [ -n "$number" ] || [ "$tries" -ge "${RELEASE_PR_WAIT_TRIES:-6}" ]; then printf '%s' "$number"; return 0; fi
    tries=$((tries + 1))
    sleep 5
  done
}

# GitHub computes mergeability asynchronously: UNKNOWN straight after a push. Poll until it settles.
pr_mergeable() {
  local tries=0 state
  while [ "$tries" -lt 20 ]; do
    state="$(gh pr view "$1" --repo "$REPO" --json mergeable --jq '.mergeable' 2>/dev/null || echo UNKNOWN)"
    case "$state" in MERGEABLE|CONFLICTING) echo "$state"; return 0 ;; esac
    tries=$((tries + 1))
    sleep 3
  done
  echo UNKNOWN
}

# After a .NET release: what shipped becomes the baseline the next build is checked against.
#   - PublicAPI.Unshipped.txt moves into PublicAPI.Shipped.txt (Microsoft.CodeAnalysis.PublicApiAnalyzers)
#   - PackageValidationBaselineVersion becomes the new version (dotnet/src/Directory.Build.props), and
#     scripts/dotnet-baseline.sh packs that version from its tag for package validation.
# Committed locally as a chore, which Release Please does not release; push it with the next change.
ship_dotnet_api() {
  local version="$1" shipped unshipped
  for unshipped in dotnet/src/*/PublicAPI.Unshipped.txt; do
    shipped="${unshipped%Unshipped.txt}Shipped.txt"
    # Unshipped lines join Shipped; a `*REMOVED*<symbol>` line takes <symbol> out of it.
    awk 'FNR == NR { if ($0 ~ /^\*REMOVED\*/) gone[substr($0, 10)] = 1; else if ($0 != "#nullable enable" && $0 != "") add[$0] = 1; next }
         $0 != "#nullable enable" && $0 != "" && !($0 in gone) { keep[$0] = 1 }
         END { for (k in add) keep[k] = 1; for (k in keep) print k }' "$unshipped" "$shipped" \
      | LC_ALL=C sort | { echo '#nullable enable'; cat; } > "$shipped.new"
    mv "$shipped.new" "$shipped"
    echo '#nullable enable' > "$unshipped"
  done
  sed -i "s|<PackageValidationBaselineVersion>[^<]*</PackageValidationBaselineVersion>|<PackageValidationBaselineVersion>${version}</PackageValidationBaselineVersion>|" \
    dotnet/src/Directory.Build.props
  if git diff --quiet -- dotnet; then
    ok ".NET API baseline already at ${version}"
    return
  fi
  git add dotnet/src/*/PublicAPI.*.txt dotnet/src/Directory.Build.props
  git commit -q -m "chore(dotnet): baseline the public API and package validation on ${version}"
  ok "committed the .NET API baseline for ${version} (push it with your next change)"
}

if [ "$PHASE" = "pr" ] || [ "$PHASE" = "all" ]; then
  bold "==> release pull request"
  check_release_tags
  rp manifest-pr
  ok "release pull request reconciled"
fi

if [ "$PHASE" = "merge" ] || [ "$PHASE" = "all" ]; then
  bold "==> merge the release pull request"
  number="$(open_release_pr)" || die "could not list the open release pull requests"
  if [ -z "$number" ]; then
    ok "no release pull request open"
  elif $RP_DRY_RUN; then
    printf '\033[2m  would merge #%s\033[0m\n' "$number"
  else
    [ "$(pr_mergeable "$number")" = MERGEABLE ] \
      || die "release pull request #$number is not mergeable: run 'scripts/release.sh pr' to regenerate it against main"
    # Squash, as the hosted flow does: one commit per release, whose subject Release Please parses.
    # A dropped connection can lose GitHub's answer to a merge that happened, so only believe a
    # failure once the pull request itself says it is not merged.
    # shellcheck disable=SC2016 # expanded by the inner bash
    gh pr merge "$number" --repo "$REPO" --squash --delete-branch \
      || retry bash -c '[ "$(gh pr view "$1" --repo "$2" --json state --jq .state)" = MERGED ]' _ "$number" "$REPO" \
      || die "could not merge #$number"
    ok "merged #$number"
  fi
fi

if [ "$PHASE" = "tag" ] || [ "$PHASE" = "all" ]; then
  bold "==> tags and GitHub Releases"
  rp manifest-release
  $RP_DRY_RUN && { bold "==> done (Release Please dry run: nothing was written)"; exit 0; }
  [ "$(git rev-parse --abbrev-ref HEAD)" = "$BRANCH" ] || die "check out $BRANCH to finish the release bookkeeping"
  retry git pull --ff-only --quiet origin "$BRANCH" || die "could not fast-forward $BRANCH"
  retry git fetch --quiet --tags origin || die "could not fetch the new tags"
  dotnet_now="$(node -p "require('./$MANIFEST').dotnet")"
  baseline="$(sed -n 's|.*<PackageValidationBaselineVersion>\(.*\)</PackageValidationBaselineVersion>.*|\1|p' dotnet/src/Directory.Build.props)"
  if git rev-parse -q --verify "refs/tags/dotnet-v${dotnet_now}" >/dev/null && [ "$dotnet_now" != "$baseline" ]; then
    ship_dotnet_api "$dotnet_now"
  fi
  ok "releases reconciled"
fi

bold "==> done"
