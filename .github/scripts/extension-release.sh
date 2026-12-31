#!/usr/bin/env bash
# Fetches the newest extension, the assets of the newest extension-v<version>
# release (extension/sign.sh --release makes them), and writes what the site
# serves under extension/:
#   irish-tools-<version>.xpi  the signed Firefox file, where Firefox updates from
#   irish-tools.xpi            the same, at the address the install page links
#   updates.json               Firefox's update manifest, which the manifest's
#                              update_url names
#   irish-tools-<version>.zip  Chrome's, to load unpacked, when the release has it
#   irish-tools.zip            the same, at the address the install page links
#   latest.json                the version, and the file of it for each
#                              browser: { version, firefox, chrome }. The
#                              install page reads it, and Chrome's extension,
#                              which doesn't update itself, to say when a
#                              newer version is out
#
#   .github/scripts/extension-release.sh <folder>
#
# Needs gh, signed in (GH_TOKEN in Actions). With no such release yet it
# writes nothing, and the install page says so.
set -euo pipefail
(( $# == 1 )) || { echo "extension-release: give the folder to write" >&2; exit 2; }
out=$1

# By itself, so that a lookup that fails stops the run: read as "no release", it would take the extension off the site.
tags=$(gh release list --limit 100 --exclude-drafts --json tagName --jq '.[].tagName')
tag=$({ grep '^extension-v' <<< "$tags" || true; } | sort -V | tail -n 1)
if [[ -z $tag ]]; then
  echo "extension-release: no extension-v release yet"
  exit 0
fi
version=${tag#extension-v}
rm -rf -- "$out"
mkdir -p -- "$out"
gh release download "$tag" --pattern "irish-tools-$version.xpi" --pattern "irish-tools-$version.zip" --dir "$out"
xpi=$out/irish-tools-$version.xpi zip=$out/irish-tools-$version.zip
[[ -f $xpi ]] || { echo "extension-release: $tag has no irish-tools-$version.xpi" >&2; exit 1; }
cp -- "$xpi" "$out/irish-tools.xpi"
chrome=
if [[ -f $zip ]]; then
  cp -- "$zip" "$out/irish-tools.zip"
  chrome=irish-tools.zip
fi
config=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/extension/config.cjs
node - "$config" "$out" "$version" "sha256:$(sha256sum < "$xpi" | cut -d' ' -f1)" "$chrome" <<'JS'
const fs = require('node:fs'), [file, out, version, hash, chrome] = process.argv.slice(2), config = require(file);
const update = { version, update_link: `${config.installPage}irish-tools-${version}.xpi`, update_hash: hash };
fs.writeFileSync(`${out}/updates.json`, `${JSON.stringify({ addons: { [config.fixed.firefoxId]: { updates: [update] } } }, null, 2)}\n`);
fs.writeFileSync(`${out}/latest.json`, `${JSON.stringify({ version, firefox: 'irish-tools.xpi', chrome: chrome || null }, null, 2)}\n`);
JS
echo "extension-release: $tag into $out${chrome:+, with the zip for Chrome}"
