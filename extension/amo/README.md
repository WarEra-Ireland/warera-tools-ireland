# Irish tools: source of the Firefox extension

The extension runs a game's companion tools inside the game's own pages. This package is the source it is built from, and the steps that build the same files.

## What is built, and from what

- `extension/dist/firefox/` is the extension.
- `content.js` puts the files that `userscript/parts.list` names together into one file, in that order. No file is minified or changed on the way.
- `page.js` does the same with `userscript/src/game-data.js`, `userscript/src/page-probes.js` and `extension/src/page-main.js`. It runs in the page's own world, where it reads what the game's page has loaded and drawn, for `content.js`.
- `model/` holds the employee model's worker:
  - the site's modules from `js/`, and the tools' own from `userscript/src/` that `userscript/model-worker.list` names, copied unchanged;
  - `model/worker.js`, which loads them in order: `extension/build.sh` writes it;
  - `model/wasm/employee_model_bg.wasm` and its glue `employee_model.js`. These are built from the Rust crate in `wasm/` by `wasm/build.sh`: cargo, then wasm-bindgen, then wasm-opt.
- `gear/` holds pictures copied from `images/`.
- The other files are copied from `extension/src/`, except `release.js`, which `extension/build.sh` writes.
- The manifest is written by `extension/build.sh`. Its version comes from `SOURCE_DATE_EPOCH`, which `package.json` sets.

## Tools

Any Linux with bash and the GNU tools (Ubuntu 24.04 works), plus:

- **Node.js** 24 or later. The build runs Node scripts but installs no npm packages.
- **Rust** through rustup. `wasm/rust-toolchain.toml` pins the toolchain (1.99.1) and the `wasm32-unknown-unknown` target, and rustup installs them on the first cargo command.
- **wasm-bindgen-cli** at the version `wasm/Cargo.lock` pins (0.2.130):
  `cargo install --locked wasm-bindgen-cli --version 0.2.130`
- **binaryen** version 133, for `wasm-opt`. Take the release for your machine from https://github.com/WebAssembly/binaryen/releases/tag/version_133 (for example `binaryen-version_133-x86_64-linux.tar.gz` or `binaryen-version_133-aarch64-linux.tar.gz`), and put its `bin/` on the `PATH`.

`wasm/build.sh` checks the wasm-bindgen and wasm-opt versions and stops if either differs. cargo downloads the crates that `wasm/Cargo.lock` pins.

## Build

From this folder:

```
npm run build-for-amo
```

That runs `wasm/build.sh` and then `extension/build.sh firefox`. The extension is then in `extension/dist/firefox/`, the same files as the submitted package.
