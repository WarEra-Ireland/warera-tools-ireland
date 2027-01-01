#!/usr/bin/env bash
# Whether a package of the extension, signed or not, holds what a build does:
# exits 0 when it does, and otherwise names the files that differ and exits 1.
#
#   extension/same.sh extension/dist/<build> <package: .xpi or .zip>
#
# Mozilla adds its signature (META-INF/) and writes the manifest out again,
# the same JSON in other text, so the manifests are compared as JSON.
set -euo pipefail
(( $# == 2 )) || { echo "same: give a build's folder and a package" >&2; exit 2; }
build=$1 package=$2
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
unzip -q "$package" -d "$work"
# Chrome's has everything in one folder.
held=$work
[[ ! -d $work/irish-tools ]] || held=$work/irish-tools

same=0
diff -rq -x META-INF -x manifest.json -x .amo-upload-uuid "$build" "$held" || same=1
node -e '
  const [a, b] = process.argv.slice(1).map(folder => JSON.parse(require("fs").readFileSync(`${folder}/manifest.json`, "utf8")));
  if (!require("util").isDeepStrictEqual(a, b)) { console.log("The manifests differ"); process.exit(1); }
' "$build" "$held" || same=1
exit $same
