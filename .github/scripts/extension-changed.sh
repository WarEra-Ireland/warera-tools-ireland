#!/usr/bin/env bash
# Says whether the extension at the checked-out commit should be released:
# prints yes when it differs from the newest extension-v<version> release, no
# when it doesn't. Why goes to stderr.
#
# It builds the extension as that release's version and compares the files
# with the release's, Firefox's and Chrome's both. So whatever goes into the
# extension counts, the site's modules and the employee model included, and
# nothing else does.
#
#   .github/scripts/extension-changed.sh
#
# Needs the model in js/wasm/ and gh, signed in (GH_TOKEN in Actions). Leaves
# builds with the release's version in extension/dist/: build again before
# using those.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
say() { echo "extension-changed: $*" >&2; }

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
.github/scripts/extension-release.sh "$work/release" >&2
if [[ ! -d $work/release ]]; then
  say "no release yet"
  echo yes
  exit 0
fi
version=$(node -p 'require(process.argv[1]).version' "$work/release/latest.json")

# The version is a time, to the minute: 2026.1123.152.
released=$(node -e '
  const [year, day, time] = process.argv[1].split(".").map(Number);
  console.log(Date.UTC(year, Math.floor(day / 100) - 1, day % 100, Math.floor(time / 100), time % 100) / 1000);
' "$version")
SOURCE_DATE_EPOCH=$released node extension/build.cjs firefox chrome >&2

same=1
extension/same.sh extension/dist/firefox "$work/release/irish-tools-$version.xpi" >&2 || same=
if [[ -f $work/release/irish-tools-$version.zip ]]; then
  extension/same.sh extension/dist/chrome "$work/release/irish-tools-$version.zip" >&2 || same=
else
  say "$version has no zip for Chrome"
  same=
fi
if [[ -n $same ]]; then
  say "the same as $version"
  echo no
  exit 0
fi

# A release must have a later version than the one before, or no browser takes it.
made=$(git log -1 --format=%ct)
if (( made / 60 <= released / 60 )); then
  git fetch --quiet origin "refs/tags/extension-v$version"
  if git merge-base --is-ancestor HEAD FETCH_HEAD; then
    say "differs from $version, which is of a later commit"
    echo no
    exit 0
  fi
  say "differs from $version, but this commit was made before it, and its time is the version: make a new commit"
  exit 1
fi
say "differs from $version"
echo yes
