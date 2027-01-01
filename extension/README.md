# The browser extension

The tools inside the game's own pages: a drawer beside them, and marks on the game's windows, bars and rows. One source for Firefox and for Chrome, plain JavaScript as on the site: no framework, no bundler, no packages to install.

## Build it and try it

```bash
wasm/fetch.sh                  # the employee model CI built (or wasm/build.sh, with Rust)
node extension/build.cjs       # extension/dist/firefox/ and extension/dist/chrome/
```

- **Chrome or Brave**: `chrome://extensions`, Developer mode, "Load unpacked", `extension/dist/chrome/`. After a build press the extension's reload button, then load the game's page again.
- **Firefox**: `about:debugging`, This Firefox, "Load Temporary Add-on", `extension/dist/firefox/manifest.json`.
- **Firefox on Android**: `extension/android-dev.sh`, with the phone connected over adb.

## Where things are

| | |
|---|---|
| `config.cjs` | Addresses, ids, the oldest browsers, the version of `web-ext`. What must never change is marked |
| `parts.cjs` | Which files go into each script, in order, and what each group is for. **The place to start reading** |
| `manifest.cjs` | The builds there are, and their manifests |
| `build.cjs` | Puts them together |
| `sign.sh`, `signed.cjs`, `same.sh`, `amo/` | Signing by Mozilla, and the README of the source package Mozilla asks for |
| `site/` | The page people install it from |
| `src/tools/` | The tools: what they show, mark and say |
| `src/page/` | What reads the game's page |
| `src/worker/` | The tools' side of the employee model's worker |
| `src/shell/` | The extension itself: its frame, settings, background, options page, icons |

Every module says what it does and what it offers in the comment at its top.

## How it runs

A browser keeps an extension's parts apart, and each may do something the others can't:

| Script | Runs | Can | Can't |
|---|---|---|---|
| `page.js` | in the game's page, before the game | read React's components, hear the game's requests | use the extension's settings |
| `content.js` | beside the game's page | draw on the page, use the settings | see React's components |
| `frame.html` | in a hidden frame of the extension's | reach the tools' server, start a worker | see the game's page |
| `model/worker.js` | in a worker the frame starts | run the employee model (WebAssembly, which the game's page forbids) | see any page |
| `site-link.js` | on the tools' website | give the site a player's tools and plan when it asks | |

`content.js` asks `page.js` through `PAGE_LINK` and the frame through `FrameLink`. The tools use neither directly: they read the game's components with `PageProbes`, its data with `GameData`, and fetch and keep settings through `Bridge`.

The site's modules in `js/` do the working out, here as there. A rule belongs in one of them, or in a `*-rules.js` without a DOM, never in what draws it.

## What the tools may do

They read what the game itself loaded or drew, draw their own interface, and link to the game's pages. They don't press the game's buttons, ask the game's servers for anything themselves, or read the equipment for sale. Keep to that in anything new.

The game has 30 languages: find a place on its page by a component, a message's id or an element's id, never by its words.

## Add a module

1. Write `src/tools/<name>.js`: one `const Name = (() => { … })();`, with a comment at its top saying what it is for and what it offers.
2. Add it to `content` in `parts.cjs`, after what it uses. It isn't in the build until then.
3. A view goes in the drawer with `Dock.add`, and `main.js` says which of the game's pages it belongs to. Marks on the game's page go through `LiveMarks`, which keeps them in step with React.
4. To read something new of the game's components, add a probe to `page-probes.js`.

No two files may share a name: the worker's are copied side by side.

## Release it

Push to `main`. When the push changes what the extension is built from, the site's modules and the employee model included, the Extension workflow has Mozilla sign Firefox's build and publishes both builds as a GitHub release. The site doesn't wait for that: the push deploys it at once with the version before, and it is deployed again when the new one is out, about 10 minutes later. Firefox updates itself; Chrome's copy tells its player there is a newer version. A push that leaves the extension as it was releases nothing.

If the signing fails, the site keeps the version before and the run is marked failed. Run the workflow again on `main` (Actions, Extension, Run workflow) once the cause is gone.

The version is the commit's time, so there is none to raise. The key and secret Mozilla gave are in the repository's `extension-signing` environment, as `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET`. `sign.sh` does the signing and can be run by hand; its header has every step and option.
