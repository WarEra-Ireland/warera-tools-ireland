#!/usr/bin/env bash
# Builds the employee model crate into js/wasm/ (--target no-modules), which
# the page and its workers load, and Node through wasm/node.cjs.
# The toolchain comes from rust-toolchain.toml; wasm-bindgen-cli must be the
# version Cargo.lock pins, and wasm-opt (binaryen) the version below: CI
# builds the deployed .wasm with the same pins, and another version gives
# other bytes. js/wasm/ isn't in git; the deploy stamps its cache tag.
#
#   wasm/build.sh                    the build the site ships
#   wasm/build.sh --checked <folder> one that works out in full whatever the
#                                    rules skip or keep, and stops where a
#                                    figure differs: slow, for checking a
#                                    change to the rules, and written to
#                                    <folder>, never to js/wasm/
set -euo pipefail
out=$(realpath "$(dirname "$0")/../js")/wasm
features=()
if [ "${1:-}" = --checked ]; then
  checked=$(realpath -m "${2:?build.sh --checked needs a folder to write to}")
  [ "$checked" != "$out" ] || { echo "A checked build can't go to js/wasm/, which the site ships." >&2; exit 1; }
  out=$checked features=(--features checked)
elif [ $# -gt 0 ]; then
  echo "Usage: wasm/build.sh [--checked <folder>]" >&2; exit 1
fi
cd "$(dirname "$0")"
export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"

want=$(awk '$0 == "name = \"wasm-bindgen\"" { getline; gsub(/[^0-9.]/, "", $3); print $3 }' Cargo.lock)
have=$(wasm-bindgen --version 2>/dev/null | awk '{ print $2 }') || true
if [ -z "$want" ] || [ "$have" != "$want" ]; then
  echo "wasm-bindgen-cli is '${have:-missing}', Cargo.lock pins '$want'." >&2
  echo "Install it with: cargo install --locked wasm-bindgen-cli --version $want" >&2
  exit 1
fi

wasm_opt_want=133
wasm_opt_have=$(wasm-opt --version 2>/dev/null | awk '{ print $3 }') || true
if [ "$wasm_opt_have" != "$wasm_opt_want" ]; then
  echo "wasm-opt is '${wasm_opt_have:-missing}', build.sh pins $wasm_opt_want." >&2
  echo "Install binaryen version_$wasm_opt_want from https://github.com/WebAssembly/binaryen/releases" >&2
  exit 1
fi

cargo fmt --check >/dev/null || { echo "Not formatted: run cargo fmt in wasm/ first." >&2; exit 1; }
# Path-free builds, so the .wasm is the same bytes whichever checkout and
# home build it: crates.io sources would otherwise carry absolute paths
# into panic locations. The crate's own paths are already relative. The
# sources are unpacked first: the remap lists what is unpacked, and a fresh
# Cargo home (a CI runner, rust-cache) has nothing there until the build.
cargo fetch --locked --quiet
remap=()
for d in "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/; do remap+=("--remap-path-prefix=$d="); done
RUSTFLAGS="${remap[*]}" cargo build --release --locked --target wasm32-unknown-unknown ${features[@]+"${features[@]}"}
wasm=${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/employee_model.wasm
wasm-bindgen --target no-modules --no-typescript --remove-name-section --remove-producers-section --out-dir "$out" "$wasm"

# The features rustc enables by default for wasm32-unknown-unknown.
f=$out/employee_model_bg.wasm
wasm-opt -O3 --enable-bulk-memory --enable-mutable-globals --enable-nontrapping-float-to-int \
  --enable-sign-ext --enable-reference-types --enable-multivalue "$f" -o "$f"

for f in employee_model.js employee_model_bg.wasm; do
  printf '%-36s %7d B, %6d B gzip\n' "$f" "$(wc -c < "$out/$f")" "$(gzip -9n < "$out/$f" | wc -c)"
done
