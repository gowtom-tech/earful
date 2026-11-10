#!/usr/bin/env bash
# Packs the .NET packages of the last release into dotnet/.baseline/<version>/, the baseline that
# NuGet package validation compares every `dotnet pack` against (dotnet/src/Directory.Build.props).
#
# The version is PackageValidationBaselineVersion. The packages are built from that release's tag
# (dotnet-v<version>, or v<version> for releases before per-package tags) in a temporary worktree,
# so this works offline and before anything is on nuget.org. Does nothing when they are already there.
#
# Usage: scripts/dotnet-baseline.sh [--force]
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

version="$(sed -n 's|.*<PackageValidationBaselineVersion>\(.*\)</PackageValidationBaselineVersion>.*|\1|p' dotnet/src/Directory.Build.props)"
[ -n "$version" ] || { echo "no PackageValidationBaselineVersion in dotnet/src/Directory.Build.props" >&2; exit 1; }
out="dotnet/.baseline/$version"

if [ "${1:-}" != "--force" ] && [ -f "$out/.complete" ]; then
  echo "baseline $version: already in $out"
  exit 0
fi

tag=""
for candidate in "dotnet-v$version" "v$version"; do
  if git rev-parse -q --verify "refs/tags/$candidate^{commit}" >/dev/null; then tag="$candidate"; break; fi
done
if [ -z "$tag" ]; then
  # CI checks out without tags; fetch just the one needed.
  for candidate in "dotnet-v$version" "v$version"; do
    if git fetch -q --depth=1 origin "refs/tags/$candidate:refs/tags/$candidate" 2>/dev/null; then tag="$candidate"; break; fi
  done
fi
[ -n "$tag" ] || { echo "no tag dotnet-v$version or v$version, locally or on origin" >&2; exit 1; }

work="$(mktemp -d)"
trap 'git worktree remove --force "$work/src" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
git worktree add -q --detach "$work/src" "$tag"
rm -rf "$out"
mkdir -p "$out"
# The release being packed was validated against ITS predecessor when it shipped; checking that again
# would need the predecessor's baseline inside this temporary checkout too, and failed every fresh
# clone after 0.2.2 ("No baseline package at .../0.2.1/...").
dotnet pack "$work/src/dotnet/Earful.slnx" -c Release -o "$root/$out" --nologo -v quiet -p:ContinuousIntegrationBuild=true -p:DisablePackageBaselineValidation=true
touch "$out/.complete"
echo "baseline $version: packed from $tag into $out"
ls "$out"
