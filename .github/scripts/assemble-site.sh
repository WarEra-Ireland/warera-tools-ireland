#!/usr/bin/env bash
# Assembles the site into _site/ at the checkout's root: the tracked files
# that ship, at the paths they have here, plus the built employee model in
# js/wasm/ (run wasm/build.sh first). Then stamp-tags.cjs sets the ?v= and
# worker ?w= cache tags in _site/ from the files' contents; the source keeps
# its own. To try it locally, run `python3 -m http.server` from inside _site/.
# keep-files.cjs comes last, on or off as set here.
#
# Left out:
#   .github/              CI config and these scripts
#   wasm/                 the model's Rust sources: its build ships in js/wasm/
#   worker/               the Cloudflare Worker, deployed with wrangler
#   userscript/           the in-game tools' sources, which the browser
#                         extension is built from
#   extension/            the browser extension's sources: what ships is its
#                         page (extension/site/) and, once
#                         .github/scripts/extension-release.sh has fetched it
#                         into extension/dist/release/, the signed Firefox
#                         extension, all under extension/
#   *.py                  the data bot's script, run in Actions
#   README.md             the repo's docs
#   .gitignore            git's file
# Untracked files never ship (wasm/target/, _site/ itself).
set -euo pipefail

# Whether browsers keep the site's files until their contents change. If that
# ever goes wrong: set it to off and push to main. Each browser drops what it
# kept at its next visit after the deploy. Don't remove the code instead: a
# browser holds on to its worker when sw.js is merely gone.
keep_files=on

if (( $# )); then
  echo "assemble-site: takes no arguments; it always writes _site/ at the checkout's root." >&2
  exit 2
fi
cd "$(git rev-parse --show-toplevel)"
if [[ -n $(git ls-files -- _site) ]]; then
  echo "assemble-site: _site/ holds tracked files; it must be this script's output only." >&2
  exit 1
fi

model=(js/wasm/employee_model.js js/wasm/employee_model_bg.wasm)
for f in "${model[@]}"; do
  [[ -f $f ]] || { echo "assemble-site: no $f: run wasm/build.sh first." >&2; exit 1; }
done
# Stops at a script tag that would open a view without a script it uses.
node .github/scripts/check-views.cjs .

# The one thing this deletes: its own previous output, at a fixed path.
rm -rf -- _site
mkdir -- _site
git ls-files -z -- . ':!.github/' ':!wasm/' ':!worker/' ':!userscript/' ':!extension/' ':!*.py' ':!README.md' ':!.gitignore' ':!js/wasm/' |
  tar -cf - --null -T - | tar -xf - -C _site
mkdir -p -- _site/js/wasm
cp -- "${model[@]}" _site/js/wasm/
list=$(mktemp)
trap 'rm -f -- "$list"' EXIT
node .github/scripts/stamp-tags.cjs _site "$list"
node .github/scripts/keep-files.cjs _site "$keep_files" "$list"
mkdir -- _site/extension
cp -r -- extension/site/. _site/extension/
if [[ -d extension/dist/release ]]; then
  cp -- extension/dist/release/* _site/extension/
fi

echo "assemble-site: $(find _site -type f | wc -l) files, $(du -sh --apparent-size -- _site | cut -f1), in $PWD/_site"
