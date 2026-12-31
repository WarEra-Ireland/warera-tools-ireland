// Which files go into each of the extension's scripts, in order: each uses
// what the ones before it declare. A new file does nothing until it is here.

// Where the build puts a part it writes itself: where the model worker comes
// from, and what its self-check should answer.
const MODEL_WORKER = 'model-worker.js, written by the build';

// --- page.js: in the game's own page ---
// Started before the game's scripts. Sees React's components and the page's
// fetch, which a content script is shown neither of.
const page = [
  'extension/src/page/game-data.js',
  'extension/src/page/page-probes.js',
  'extension/src/page/react-updates.js',
  'extension/src/page/live-data.js',
  'extension/src/page/page-main.js',
];

// --- content.js: the tools ---
// Runs inside one async function, so a part can wait for something.
const content = [
  // The link to the extension's frame, which starts reading the settings,
  // and the link to page.js.
  'extension/src/shell/frame-link.js',
  'extension/src/shell/page-link.js',
  'extension/src/shell/bridge.js',
  'extension/src/page/page-probes.js',

  // The site's own modules.
  'js/figures.js',
  'js/shared.js',
  'js/loot-core.js',
  'js/loot-market.js',
  'js/employee-team.js',
  'js/energy-bar.js',
  'js/employee-summary-card.js',
  'js/economy-inputs.js',
  'js/fighting-inputs.js',

  // What the game has loaded. Then the wait for the settings, which every
  // part after it can read at once.
  'extension/src/page/game-data.js',
  'extension/src/shell/settled.js',

  // What the tools share: the game's look, marks on its page, its windows,
  // who is playing, the drawer.
  'extension/src/tools/game-look.js',
  'extension/src/tools/live-marks.js',
  'extension/src/tools/game-windows.js',
  'extension/src/tools/player.js',
  'extension/src/tools/dock.js',

  // Loot, crafting and the player's bars.
  'extension/src/tools/item-tiles.js',
  'extension/src/tools/craft-rules.js',
  'extension/src/tools/craft-window.js',
  'extension/src/tools/bar-rules.js',
  'extension/src/tools/bar-marks.js',
  'extension/src/tools/loot-view.js',

  // The employee model's worker, from this side.
  'extension/src/tools/page-sketch.js',
  'extension/src/tools/model-check.js',
  MODEL_WORKER,
  'extension/src/tools/model-worker.js',

  // Employee Training and the guide.
  'js/employee-event-table.js',
  'extension/src/tools/training-card.js',
  'extension/src/tools/guide-rules.js',
  'extension/src/tools/guide.js',
  'extension/src/tools/tool-history.js',
  'extension/src/tools/training-view.js',

  // The game's Recruit, Train and event windows.
  'extension/src/tools/hand-bar.js',
  'extension/src/tools/way-down.js',
  'extension/src/tools/hand-marks.js',
  'extension/src/tools/hire-rules.js',
  'extension/src/tools/candidate-cards.js',
  'extension/src/tools/hire-marks.js',
  'extension/src/tools/train-rules.js',
  'extension/src/tools/train-window.js',
  'extension/src/tools/train-marks.js',
  'js/employee-event-rules.js',
  'extension/src/tools/event-window.js',
  'extension/src/tools/event-marks.js',

  // Fighting builds.
  'extension/src/tools/fighting-list.js',
  'extension/src/tools/fighting-view.js',

  'extension/src/tools/diagnostics.js',

  // Other players, in battles, units and profiles.
  'extension/src/tools/damage-rules.js',
  'js/battle-loot-core.js',
  'extension/src/tools/damage-outlook.js',
  'extension/src/tools/damage-view.js',
  'extension/src/tools/damage-ranges.js',
  'extension/src/tools/battle-bonus.js',
  'extension/src/tools/players.js',
  'extension/src/tools/reading-marks.js',
  'extension/src/tools/row-readings.js',
  'extension/src/tools/battle-ties.js',
  'extension/src/tools/group-builds.js',
  'extension/src/tools/profile-readings.js',
  'extension/src/tools/battle-intel.js',
  'extension/src/tools/pill-check.js',

  // Starts them all.
  'extension/src/tools/main.js',
];

// --- model/: the employee model's worker ---
// Each file is copied as it is, side by side. The site's planner worker loads
// the rest of `planner` itself; model/worker.js then loads `worker`, where
// summary-worker.js and fighting-worker.js each take over the worker's
// onmessage from the one before.
const planner = [
  'js/employee-planner-worker.js',
  'js/figures.js',
  'js/employee-model.js',
  'js/employee-traits.js',
  'js/employee-core.js',
  'js/employee-planner.js',
  'js/employee-career.js',
];
const worker = [
  // Employee Training's summary.
  'js/economy-core.js',
  'js/energy-bar.js',
  'js/skill-rules.js',
  'js/manager-core.js',
  'js/employee-assignments.js',
  'js/employee-kept-plan.js',
  'js/economy-inputs.js',
  'js/economy-snapshot.js',
  'js/economy-plans.js',
  'js/employee-summary.js',
  'extension/src/worker/step-list.js',
  'js/employee-event-table.js',
  'js/employee-event-values.js',
  'extension/src/worker/summary-worker.js',

  // The fighting build search.
  'js/fighting-core.js',
  'js/fighting-inputs.js',
  'js/fighting-snapshot.js',
  'js/fighting-numbers.js',
  'js/fighting-search.js',
  'js/fighting-compare.js',
  'extension/src/worker/fighting-brief.js',
  'extension/src/worker/fighting-worker.js',
];
// The employee model itself, as wasm/build.sh leaves it.
const wasm = ['js/wasm/employee_model.js', 'js/wasm/employee_model_bg.wasm'];

// --- Copied as they are ---
const shell = [
  'site-link.js', 'sites.js', 'background.js', 'frame.html', 'frame.js', 'options.html', 'options.js',
  'icon.svg', 'icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png',
].map(name => `extension/src/shell/${name}`);
const gear = ['helmet', 'chest', 'gloves', 'pants', 'boots', 'knife', 'gun', 'rifle', 'sniper', 'tank', 'jet'].map(name => `images/${name}.webp`);

module.exports = { MODEL_WORKER, page, content, planner, worker, wasm, shell, gear };
