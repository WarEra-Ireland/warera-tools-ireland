#!/usr/bin/env bash
# Builds the browser extension, the in-game tools with the employee model as
# WebAssembly: for Firefox into extension/dist/firefox/, and for Chrome (and
# Brave) into extension/dist/chrome/, that folder also zipped as
# extension/dist/irish-tools-<version>.zip, to unzip and load unpacked.
#
#   extension/build.sh [firefox] [chrome] [store]      (firefox and chrome, without any)
#
# store is Firefox's build for Mozilla's add-on store, into
# extension/dist/store/. The store updates the extension itself and refuses
# an update_url, so that build has none. Mozilla takes a version number once
# for an add-on, in the store or out of it, so the store's has a fourth part,
# .1, and one commit can be signed both ways. All else is as in firefox.
#
# The tools' views and marks (userscript/src/) with the site's own modules,
# in the order userscript/parts.list gives, run as a content script on the
# game's pages. The game's page lets a script reach only the game's own
# hosts and forbids WebAssembly, but not an extension's own pages, nor a
# worker one of them starts: so the tools' requests go out from a hidden
# frame of the extension's own in the game's page
# (extension/src/frame-link.js, frame.html), and the employee model's
# worker runs there.
#
# Each package:
#   - manifest.json, written here. Its version is the time of the commit
#     it is built from, or SOURCE_DATE_EPOCH when that is set
#     (a source package has no git: extension/sign.sh sets it there). Firefox
#     looks for newer signed versions at the update_url, on the site.
#     Chrome's carries a fixed key, so the extension keeps its id, and with
#     it its settings, whichever folder it is loaded from.
#   - content.js: extension/src/frame-link.js where the list says @host, and
#     where it says @model-worker, a MODEL_WORKER started in the frame and
#     what its self-check should answer (userscript/model-check.cjs). It
#     all runs inside one async function,
#     which reads the extension's settings before the script starts.
#     EXTENSION_BUILD says which browser it is for.
#   - page.js, run in the page's own world, before content.js and the game's
#     own scripts. A content script is shown neither the game's components
#     (React's fibers on its elements) nor the page's fetch, so page.js reads
#     them for it, hears of React's updates and follows the game's own copy
#     of its data: GameData, PageProbes, extension/src/react-updates.js,
#     live-data.js and page-main.js, inside one function.
#     content.js's side of that talk is extension/src/page-link.js, after
#     frame-link.js at @host.
#   - site-link.js, run on the tools' own website: it gives the site a
#     player's tools and plan, which it can't see, when the site asks.
#   - frame.html and frame.js, the frame; options.html and options.js, the
#     extension's own page, which asks for what the browser holds back;
#     background.js, which tells the content script what the browser allows
#     (only it may ask, of the scripts on the game's page): an event page in
#     Firefox, and in Chrome a service worker (service-worker.js loads it);
#     sites.js, where the game, the tools' server and the website are, from the manifest,
#     for all three; release.js, written here: the browser, and where the
#     site says its newest version, which only Chrome's frame asks (Firefox
#     updates the extension itself).
#   - model/: the employee model's worker, on the site's files as the site
#     serves them, loaded with importScripts, so model/ holds them under
#     their own names:
#       - model/worker.js, written here, loads the site's planner worker,
#         which loads the model's glue (wasm/employee_model.js), its loader,
#         the planner's modules and the .wasm, all beside it; then the
#         modules userscript/model-worker.list names, in its order.
#       - The planner worker and the loader read version tags from the
#         worker's address. A package's files don't need them: the address
#         carries none.
set -euo pipefail
cd "$(dirname "$0")/.."

targets=("$@")
(( ${#targets[@]} )) || targets=(firefox chrome)
for t in "${targets[@]}"; do
  [[ $t == firefox || $t == chrome || $t == store ]] || { echo "build: no target $t (firefox, chrome, store)" >&2; exit 2; }
done
for f in js/wasm/employee_model.js js/wasm/employee_model_bg.wasm; do
  [[ -f $f ]] || { echo "build: no $f (wasm/build.sh writes it, or wasm/fetch.sh)" >&2; exit 1; }
done

stamp=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct)}
# Year, month and day, hour and minute (UTC), each a plain number: 2026.1123.152.
commit_version=$(date -u -d "@$stamp" +%Y).$((10#$(date -u -d "@$stamp" +%m%d))).$((10#$(date -u -d "@$stamp" +%H%M)))
worker=$(sed -n "s/^const WORKER_PROD = '\(.*\)';$/\1/p" js/shared.js)
[[ $worker == https://* ]] || { echo "build: no WORKER_PROD in js/shared.js" >&2; exit 1; }
# The site's page for the extension: where it is installed from, and its latest.json says the newest version.
site=https://we.hawtre.net/extension/
# Chrome's id comes from this key: its public half (nothing is signed with the other).
chrome_key=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA5OUsfxbym6l8T752G9K9Y5x1Q07cWjU0W28Me2buJmlFEtM7w1xmC+9IVDZRokemZv4n92lHFxOMNEiFhSpoxLbYgbUumkLFjuUD1IRjGt40TE9GvGgFOhINlbeZ6LM7PZhlIE/XD0qmC38Is2zW7DqbSiWXd8bwuIJx/Vn25WEMiZ8qFKdwPhIUEv1VCRQId+nbAyETi9tXtWNtdhc3zjrXSVedwqVSYn9OMQbLdF+RIqgFlrqv3Ji/JAfdqsLyMDRqnEALeDnfVqvssUDwUTRADT2lK2bsYVcIPR9A0SmblVFwmw83fY/jZo9fW+6sZD5FRburBs97pmUcuBfUPwIDAQAB

parts_dir=extension/dist/parts
rm -rf "$parts_dir"
trap 'rm -rf "$parts_dir"' EXIT

# --- The model worker ---
# What the site's planner worker loads itself, beside it.
planner=(js/employee-planner-worker.js js/figures.js js/employee-model.js js/employee-traits.js js/employee-core.js js/employee-planner.js js/employee-career.js)
mapfile -t modules < <(grep -v -e '^#' -e '^$' userscript/model-worker.list)
names=("${planner[@]##*/}" "${modules[@]##*/}")
twice=$(printf '%s\n' "${names[@]}" | sort | uniq -d)
[[ -z $twice ]] || { echo "build: two files would be model/$twice" >&2; exit 1; }
model=$parts_dir/model
mkdir -p "$model/wasm"
cp -- "${planner[@]}" "${modules[@]}" "$model/"
cp -- js/wasm/employee_model.js js/wasm/employee_model_bg.wasm "$model/wasm/"
{
  printf '%s\n' \
    "// The employee model's worker, written by extension/build.sh: the site's" \
    "// planner worker on the WebAssembly model, then the in-game tools' summary" \
    "// and fighting build messages over it." \
    "importScripts('employee-planner-worker.js');"
  printf 'importScripts(\n'
  for name in "${modules[@]##*/}"; do printf "  '%s',\n" "$name"; done
  printf ');\n'
} > "$model/worker.js"
node --check "$model/worker.js"

expected=$(node userscript/model-check.cjs)
node -e '
  process.stdout.write(`const MODEL_WORKER = { start: FrameLink.worker };\nconst MODEL_CHECK_EXPECTED = ${JSON.stringify(process.argv[1])};\n`);
' "$expected" > "$parts_dir/model-worker.js"

# --- Each browser's package ---
for target in "${targets[@]}"; do
  out=extension/dist/$target
  rm -rf "$out"
  mkdir -p "$out"
  cp -r "$model" "$out/model"
  version=$commit_version
  [[ $target != store ]] || version+=.1
  case $target in
    firefox|store) browser=Firefox updates_itself=true latest=null page=$site ;;
    chrome) browser=Chrome updates_itself=false latest="'${site}latest.json'" page="${site}#chrome" ;;
  esac

  # The content script.
  parts=()
  while read -r part; do
    case $part in
      ''|'#'*) ;;
      @host) parts+=(extension/src/frame-link.js extension/src/page-link.js) ;;
      @settled) parts+=(extension/src/settled.js) ;;
      @model-worker) parts+=("$parts_dir/model-worker.js") ;;
      *) parts+=("$part") ;;
    esac
  done < userscript/parts.list
  {
    printf '// The Irish tools in the game'"'"'s pages, as a %s extension: written by extension/build.sh.\n' "$browser"
    printf "(function () {\nconst SCRIPT_VERSION = '%s';\n" "$version"
    printf "const EXTENSION_BUILD = { browser: '%s', updatesItself: %s };\n" "$browser" "$updates_itself"
    cat -- userscript/src/failure.js
    printf '\ntry { (async function () {\n'
    for part in "${parts[@]}"; do
      printf '\n// --- %s ---\n' "$(basename "$part")"
      cat -- "$part"
    done
    printf '\n})().catch(startFailed); } catch (error) { startFailed(error); }\n})();\n'
  } > "$out/content.js"
  node --check "$out/content.js"

  # The script in the page's own world, and Chrome's service worker.
  {
    printf "// The Irish tools' script in the game's own page, for the extension's content script: written by extension/build.sh.\n(() => {\n"
    for part in userscript/src/game-data.js userscript/src/page-probes.js extension/src/react-updates.js extension/src/live-data.js extension/src/page-main.js; do
      printf '\n// --- %s ---\n' "$(basename "$part")"
      cat -- "$part"
    done
    printf '\n})();\n'
  } > "$out/page.js"
  node --check "$out/page.js"
  if [[ $target == chrome ]]; then
    printf "// Chrome's service worker: the extension's background.\nimportScripts('sites.js', 'background.js');\n" > "$out/service-worker.js"
  fi

  {
    printf '// Written by extension/build.sh: the browser this build is for, and where the site says\n'
    printf '// its newest version (null where the browser updates the extension itself).\n'
    printf "const RELEASE = { browser: '%s', latest: %s, page: '%s' };\n" "${browser,,}" "$latest" "$page"
  } > "$out/release.js"
  cp -- extension/src/{site-link.js,sites.js,background.js,frame.html,frame.js,options.html,options.js,icon.svg,icon-16.png,icon-32.png,icon-48.png,icon-128.png} "$out/"
  for f in "$out"/{site-link,sites,background,frame,options,release}.js; do node --check "$f"; done

  mkdir -p "$out/gear"
  cp images/{helmet,chest,gloves,pants,boots,knife,gun,rifle,sniper,tank,jet}.png "$out/gear/"

  # The manifest.
  node - "$out/manifest.json" "$target" "$version" "$worker" "$chrome_key" <<'JS'
const fs = require('node:fs'), [file, target, version, worker, key] = process.argv.slice(2);
const game = ['https://app.warera.io/*'];
// The page's own world first: it goes under the game's fetch before the game's scripts start.
const tools = [
  { matches: game, js: ['page.js'], run_at: 'document_start', world: 'MAIN' },
  { matches: game, js: ['content.js'], run_at: 'document_start' },
];
const website = { matches: ['https://we.hawtre.net/*'], js: ['site-link.js'], run_at: 'document_start' };
const common = {
  manifest_version: 3,
  name: "War Era tools · An Irish player's toolkit",
  version,
  description: "The Irish tools inside the game's own pages: your loot, employees, fighting builds and bars, on the real employee model.",
  homepage_url: 'https://we.hawtre.net/',
  permissions: ['storage'],
  host_permissions: [`${worker}/*`],
  web_accessible_resources: [{ resources: ['frame.html', 'options.html', 'gear/*.png'], matches: game }],
  options_ui: { page: 'options.html' },
};
const manifest = target !== 'chrome' ? {
  ...common,
  icons: { 48: 'icon.svg', 96: 'icon.svg' },
  browser_specific_settings: {
    gecko: {
      id: 'irish-tools@we.hawtre.net',
      strict_min_version: '140.0',
      data_collection_permissions: { required: ['websiteContent'] },
      // Fixed for good: a copy keeps the address it was installed with.
      ...(target === 'store' ? {} : { update_url: 'https://we.hawtre.net/extension/updates.json' }),
    },
    gecko_android: { strict_min_version: '142.0' },
  },
  background: { scripts: ['sites.js', 'background.js'] },
  content_scripts: [...tools, website],
  content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'" },
  action: { default_title: 'Irish tools', default_icon: 'icon.svg', default_popup: 'options.html' },
} : {
  ...common,
  // The id stays the same wherever the folder is unzipped: the settings are kept under it.
  key,
  // Content scripts in the page's own world.
  minimum_chrome_version: '111',
  icons: { 16: 'icon-16.png', 32: 'icon-32.png', 48: 'icon-48.png', 128: 'icon-128.png' },
  background: { service_worker: 'service-worker.js' },
  content_scripts: [...tools, website],
  content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
  action: { default_title: 'Irish tools', default_icon: { 16: 'icon-16.png', 32: 'icon-32.png' }, default_popup: 'options.html' },
};
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
JS

  zip=
  # Chrome's folder, zipped to be unzipped and loaded: every file under irish-tools/, dated as the build.
  if [[ $target == chrome ]]; then
    zip=extension/dist/irish-tools-$version.zip
    rm -f extension/dist/irish-tools-*.zip
    python3 -I -c '
import os, sys, time, zipfile
src, dest, stamp = sys.argv[1], sys.argv[2], int(sys.argv[3])
when = time.gmtime(max(stamp, 315532800))[:6]
with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as z:
    for here, dirs, files in sorted(os.walk(src)):
        for name in sorted(files):
            path = os.path.join(here, name)
            info = zipfile.ZipInfo("irish-tools/" + os.path.relpath(path, src), when)
            info.compress_type, info.external_attr = zipfile.ZIP_DEFLATED, 0o644 << 16
            with open(path, "rb") as f:
                z.writestr(info, f.read())
' "$out" "$zip" "$stamp"
  fi
  echo "build: $out $version, $(du -sb "$out" | cut -f1) bytes ($(wc -c < "$out/content.js") the content script, $(du -sb "$out/model" | cut -f1) the model)${zip:+, zipped as $zip ($(wc -c < "$zip") bytes)}"
done
