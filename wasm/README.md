# Employee model crate

The employee model (training card values, projection, careers, planner, product switching, what a toolbox is worth) as one Rust crate built to WebAssembly: the only implementation.

The JS files that keep the old API names (`EmployeeCore`, `EmployeePlanner`, `EmployeeCareer`) are the module's JS API, and they stay: besides display text (trait names, notes, check messages, plan descriptions) they free the module's handles (`EmployeeCore.subject`, the planner's snapshots and sessions), run long work in steps so the page keeps progress and cancel (`EmployeeCareer.run`, `recommend`'s rounds, the keep session's `prepare`), and shape inputs (card pricing's subject over its options, the career's company) and results (the employee after an outcome, the output-only plan). The UI and the tests call them. They hold no rules. Tables and calls that need no shaping are the module's own: `EmployeeModel.CFG`, `NUMERIC_CARDS`, `CHURN`, `SPIKE_RATIO`, `MAX_REROLLS` and `EmployeeModel.api.*` (`careerMerge`, `careerCompare`, …), which the UI uses directly. A change to a rule goes in here, never in those files.

## Toolchain

- **Rust:** stable, pinned in `rust-toolchain.toml`. rustup installs it, with the `wasm32-unknown-unknown` target, rustfmt and clippy, on the first build. `build.sh` maps the crates.io source paths out of the binary (`--remap-path-prefix`), so a build is byte-identical whichever directory and home it runs in.
- **wasm-bindgen-cli:** must match the `wasm-bindgen` version pinned in `Cargo.toml`; `build.sh` stops if it doesn't and prints the command that installs it.
- **wasm-opt** (binaryen), pinned in `build.sh`, which runs `wasm-opt -O3` on the `.wasm` and stops if the version differs, because another version gives other bytes than the build CI deploys. Install that version's release tarball (from https://github.com/WebAssembly/binaryen/releases) and put its `bin/wasm-opt` on PATH; it is statically linked and needs no root.

## Build

```sh
wasm/build.sh
```

This writes:
- `js/wasm/employee_model.js` + `employee_model_bg.wasm` (`--target no-modules`), loaded by `js/employee-model.js` on the page and in the planner worker. They aren't in git (`.gitignore`): the `Site` workflow (`.github/workflows/site.yml`) builds them on every push to main and every pull request (cached on the sources and pins), runs `cargo test --lib`, and on main deploys that build with the site, so a change that fails to build or test never goes live. Without Rust, `wasm/fetch.sh` gets CI's build (below).

Node loads the same build through `wasm/node.cjs`: `require('./wasm/node.cjs')(js)` runs `js`'s glue as a function body, starts its `.wasm` with `initSync`, sets the global `wasm_bindgen` and returns a fresh `EmployeeModel` from `js`'s `employee-model.js` (default: this checkout's `js/`), so one process can load two checkouts. CI's smoke check (`.github/scripts/smoke-model.cjs`) starts the model this way. It isn't shipped.

Cache tags: the deploy stamps every `?v=` in `index.html` from the files' contents (`.github/scripts/stamp-tags.cjs`, run by `.github/scripts/assemble-site.sh`). `js/wasm/employee_model.js` and `js/employee-model.js` share one tag, a hash over the glue, the `.wasm` and the loader. The loader passes it on to the `.wasm`, and the page passes it to the planner workers as `model=`, beside the tags of the binding files (`traits=`, `core=`, `planner=`, `career=`). Nobody bumps a tag by hand, and the source's tags stay as they are, so a local preview needs the browser cache off (devtools' "Disable cache") to pick up a rebuild.

The build is reproducible: the same sources give the same bytes, here and in CI (remapped paths, pinned toolchain, wasm-bindgen and wasm-opt). Comments can change it too: an export's doc comment is the glue's JSDoc, and a file whose lines move changes the line numbers of its panic locations in the `.wasm`.

Unit tests for the pure Rust parts run on the host: `cargo test --lib` (from `wasm/`).

The rules keep values that come up many times over in a training outlook (`src/rules/shared.rs`), and skip a card's part that can change nothing. The unit tests work each of those out in full as well and stop where a figure differs in any bit, so a rule that comes to read something a kept value leaves out fails them, and never goes live. `wasm/build.sh --checked <folder>` makes a build that does the same (the `checked` feature), to run the model on real teams after a change to the rules. It is slower and never shipped: `build.sh` won't write it to `js/wasm/`.

## Without Rust

```sh
wasm/fetch.sh
```

downloads the build CI made on main into `js/wasm/`: the `Site` workflow's `employee-model-wasm` artifact, which every run on main uploads and GitHub keeps for 90 days. It needs the GitHub CLI, logged in (`gh auth login`): artifact downloads need a login even from a public repository. The artifact lists the sources it was built from, each file with its blob id (the same list keys CI's build cache), and `fetch.sh` installs nothing if a file here differs, uncommitted changes included: build with `build.sh` then, or bring `wasm/` level with main. It only takes builds from runs on main of the repository itself, never a pull request's.

## Rules for code in here

- Format with `cargo fmt` (`rustfmt.toml`: the Google Rust style guide's settings that stable rustfmt has, with `use_small_heuristics = "Max"`); `build.sh` refuses unformatted sources. Keep `cargo clippy` clean.

Size:
- No `serde_json`, and no `Debug`/`format!` in code that ships: they multiply the module's size.
- Sort through `sort::sort_places` (indices) or `sort::sort_list` (any list): each `sort_by` instantiation costs ~4 KB of code.

The boundary (what the facades hand over and get back):
- Decode inputs once and call by handle, never per call: a `Snapshot`, a session, or a `Subject` (made by `EmployeeCore.subject(e, ctx)` in `js/employee-core.js`; pass it as `e` wherever the same employee and context are priced more than once). Long work runs in steps the facade calls (`Recommend`, `OutputOnlySearch`, `CareerRun`, `KeepSession.prepare`), so it keeps progress and cancel.
- An export's data inputs and results are `io::Js<T>`: the JS value whose shape the Rust type `T` decodes from (`decode()?` in the body, so a wrong shape is the export's error) or serializes to (`Js::new`), so the export list in lib.rs reads as the model's API. At run time it is a plain `JsValue`. An export takes one object per input, never a positional list of its fields; a result is a named object, never a flattened number array; and kinds cross by name (`{ kind: 'companyIds', place }`, a quote's `'reroll'`, a plan's `'swap'`), which the facades map to text. Options decode with their defaults in the module (`fresh::FreshSetOptions`, `planner::RecommendInput`, the price's budget), so the facades only pass them on.
- What an input means (a missing, null, NaN or infinite number, a value of the wrong kind) is decided where it is decoded, once: `model.rs`' header has the rules for an employee, a context and a card, `snapshot.rs`' those for a planner snapshot. The rules and the projection never see NaN from an input.
- A callback (`price` in `cardPool`/`trainingOutlook`) is called through `rules::JsFn` with `catch`, so an exception it throws comes back as an `Err` instead of unwinding through the module. How many trainings ahead a rule looks (`depth`) is a finite number, else the facade's default for the call.

Inside the module:
- Numbers are plain `f64`. What an unknown or odd input means (its default, `None`, an input error) is decided where it is decoded, so the rules use `f64::max`/`min`, `round`, `total_cmp` and plain comparisons.
- A cache key is a typed value, or a structural hash, of what the cached value depends on; an approximation (a field left out on purpose) is named where the key is made, with the evidence. Employees, companies and tools go in snapshot order and ties break on it, never on id strings. A cache that lives across calls has a size chosen for the browser (`cache::Recent` keeps the most recently used entries); the reason is beside the constant.
- No libm function is used, so the host and wasm builds agree bit for bit. A fresh set's pick chances, each a difference of two near-equal powers, are summed directly (`fresh::best_of_chance`) instead of subtracting two `powf`s.
- A projection runs for a finite number of hours from 0. The exports check that at the edge (`planned_period` for a snapshot's period, `career::Model::new` for a working life), so the projection itself can't fail.
- A price given to the priced rules (`card_pool`, `training_outlook`, `second_wind_value`) is `rules::Price::Given`, a closure that may fail: the JS callback (`rules::js_quote`, failing with what it throws), the career's pool (never failing: `Infallible`) or card pricing's Reroll (failing with its `Fail`, the projection budget). The rule stops at the failure and returns it (`Result<T, E>`). Each rule is one body behind a generic shell (`price_with`), not a copy per failure type.
- The projection (`project.rs`) reads flat records and runs in a workspace kept between calls, so nothing allocates per hour. Its result is typed and kept in the workspace, its lists reused between calls (`project::Projected`: the value, PP, the daily values, each member's totals, and for a re-tooled company the terms that reprice it, `RetoolTerms`); readers take its fields. The order of its sums is part of the result (`instant`'s comments give it): a reordered sum can change the last bits, which `WASM_DIFF_STRICT=1` reports. Its hour rows are typed (`project::Row`); a part day past the last whole day, shorter than `EPS` days, counts in the last (`project::day_count`), which the planner's daily totals share.
- Memory (`alloc.rs`): blocks up to 128 bytes come from a list of free ones for each size, larger ones from the standard allocator. It is the crate's one use of raw memory. Its tests also run under Miri: `MIRIFLAGS=-Zmiri-ignore-leaks cargo +nightly miri test --lib alloc` (chunks are never given back, which Miri would call a leak).

## Layout

`src/lib.rs`' header has a line for each module, and each module's own header says what it does and how.
