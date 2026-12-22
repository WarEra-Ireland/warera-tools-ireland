#!/usr/bin/env bash
# Has Mozilla sign the Firefox extension, unlisted: no page on Mozilla's
# add-ons site, the signed file served from ours instead. Release Firefox,
# on the desktop and on Android, installs only signed add-ons.
#
#   WEB_EXT_API_KEY=… WEB_EXT_API_SECRET=… extension/sign.sh [--release]
#
# The key and secret are the AMO account's API credentials (Developer Hub,
# Manage API Keys: the JWT issuer and the JWT secret). web-ext reads them
# from the environment.
#
# From the commit checked out, which must have no changes:
#   1. builds the model (wasm/build.sh) and the extension (extension/build.sh);
#   2. writes the source package Mozilla asks for with every version, the
#      commit's wasm/, js/, userscript/ and extension/ with a README
#      (extension/amo/README.md) and a package.json whose build-for-amo
#      script builds it;
#   3. builds that package again in a new folder, and stops unless the
#      result is the same, file for file;
#   4. has web-ext sign the build and upload the source. Mozilla signs within
#      minutes, unless it holds the version for a person to review: web-ext
#      then gives up waiting, and the signed file is on the Developer Hub
#      once it is through;
#   5. keeps the signed file as extension/dist/signed/irish-tools-<version>.xpi,
#      the source package beside it, and checks that it holds the build and
#      only a signature besides.
# --release then makes it, with Chrome's zip of the same build
# (extension/dist/irish-tools-<version>.zip, which needs no signature), the
# assets of a GitHub release, extension-v<version>, which the site's deploy
# serves with Firefox's update manifest and the newest version for Chrome's
# notice (.github/scripts/extension-release.sh). Only for a commit on
# origin/main.
set -euo pipefail
cd "$(dirname "$0")/.."

release=
case ${1:-} in
  '') ;;
  --release) release=1 ;;
  *) echo "sign: takes only --release" >&2; exit 2 ;;
esac
[[ -n ${WEB_EXT_API_KEY:-} && -n ${WEB_EXT_API_SECRET:-} ]] || { echo "sign: set WEB_EXT_API_KEY and WEB_EXT_API_SECRET" >&2; exit 2; }
[[ -z $(git status --porcelain --untracked-files=no) ]] || { echo "sign: the checkout has changes: sign a commit" >&2; exit 1; }
commit=$(git rev-parse HEAD)
if [[ -n $release ]]; then
  git fetch --quiet origin main
  git merge-base --is-ancestor "$commit" origin/main || { echo "sign: --release only for a commit on origin/main" >&2; exit 1; }
fi

export SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
wasm/build.sh
extension/build.sh
version=$(node -p 'require("./extension/dist/firefox/manifest.json").version')

out=extension/dist/signed
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# --- The source package ---
name=irish-tools-$version
node - "$work/package.json" "$version" "$SOURCE_DATE_EPOCH" <<'JS'
const fs = require('node:fs'), [file, version, stamp] = process.argv.slice(2);
const pkg = {
  name: 'irish-tools-extension-source',
  version,
  private: true,
  description: 'The source of the Irish tools Firefox extension, as Mozilla asks for it: see README.md.',
  scripts: { 'build-for-amo': `wasm/build.sh && SOURCE_DATE_EPOCH=${stamp} extension/build.sh firefox` },
};
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
JS
cp extension/amo/README.md "$work/README.md"
source=$out/$name-source.tar.gz
git archive --format=tar.gz --prefix="$name/" --add-file="$work/README.md" --add-file="$work/package.json" -o "$source" "$commit" wasm js userscript extension

# --- Built again from the package ---
mkdir "$work/again"
tar -xzf "$source" -C "$work/again"
(cd "$work/again/$name" && npm run --silent build-for-amo)
diff -r extension/dist/firefox "$work/again/$name/extension/dist/firefox" || { echo "sign: the source package builds something else" >&2; exit 1; }
echo "sign: the source package builds the same files"

# --- Signed ---
# web-ext keeps the upload's id in the build (.amo-upload-uuid), and takes it
# up again if signing is run again on the same build. The signed file goes
# straight to extension/dist/signed/, so a failed check below keeps it.
npx --yes web-ext@10.10.0 sign --channel unlisted --source-dir extension/dist/firefox --artifacts-dir "$out/web-ext" --upload-source-code "$source"
xpi=$out/$name.xpi
shopt -s nullglob
signed=("$out"/web-ext/*-"$version".xpi)
(( ${#signed[@]} == 1 )) || { echo "sign: web-ext left ${#signed[@]} signed files" >&2; exit 1; }
mv -- "${signed[0]}" "$xpi"
rmdir -- "$out/web-ext" 2>/dev/null || true

# Mozilla writes the manifest out again: the same JSON, other text.
mkdir "$work/unpacked"
unzip -q "$xpi" -d "$work/unpacked"
[[ -f $work/unpacked/META-INF/cose.sig ]] || { echo "sign: $xpi carries no signature" >&2; exit 1; }
diff -r -x META-INF -x manifest.json -x .amo-upload-uuid extension/dist/firefox "$work/unpacked" &&
  node -e 'const [a, b] = process.argv.slice(1).map(f => JSON.parse(require("fs").readFileSync(f, "utf8"))); process.exit(require("util").isDeepStrictEqual(a, b) ? 0 : 1)' \
    extension/dist/firefox/manifest.json "$work/unpacked/manifest.json" ||
  { echo "sign: $xpi holds something else than the build" >&2; exit 1; }
echo "sign: $xpi, sha256 $(sha256sum < "$xpi" | cut -d' ' -f1)"

if [[ -n $release ]]; then
  zip=extension/dist/irish-tools-$version.zip
  [[ -f $zip ]] || { echo "sign: no $zip" >&2; exit 1; }
  gh release create "extension-v$version" "$xpi" "$zip" --target "$commit" --latest=false \
    --title "Extension $version" \
    --notes "The in-game tools as a browser extension, built from $commit: for Firefox, signed by Mozilla; for Chrome and Brave, a zip to load unpacked. Install either from https://we.hawtre.net/extension/."
fi
