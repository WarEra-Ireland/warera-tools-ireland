#!/usr/bin/env node
// Builds the browser extension into extension/dist/<build>/.
//
//   node extension/build.cjs [firefox] [chrome] [store]      (firefox and chrome, without any)
//
// Needs the employee model first: wasm/build.sh, or wasm/fetch.sh. Chrome's
// build also needs `zip`: it is packed as extension/dist/irish-tools-<version>.zip,
// to unzip and load unpacked.
//
// config.cjs has the settings, parts.cjs the files each script is made of,
// manifest.cjs the manifests, README.md how it all fits together. Nothing is
// minified or changed on the way.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const config = require('./config.cjs');
const parts = require('./parts.cjs');
const { BUILDS, manifest } = require('./manifest.cjs');

const DIST = 'extension/dist';
const BY = 'extension/build.cjs';

const read = file => fs.readFileSync(file, 'utf8');
const sizeOf = at => fs.statSync(at).isDirectory() ? fs.readdirSync(at).reduce((sum, name) => sum + sizeOf(path.join(at, name)), 0) : fs.statSync(at).size;

function copy(files, folder) {
  fs.mkdirSync(folder, { recursive: true });
  for (const file of files) fs.copyFileSync(file, path.join(folder, path.basename(file)));
}

// Writes a script, unless it can't be parsed.
function writeScript(file, code) {
  new vm.Script(code, { filename: file });
  fs.writeFileSync(file, code);
}

// Files one after another, each under its name.
const joined = files => files.map(file => `\n// --- ${path.basename(file)} ---\n${read(file)}`).join('');

// --- What the packages are made from ---

// When the commit was made. A source package has no git, and is told.
const madeAt = () => Number(process.env.SOURCE_DATE_EPOCH || execFileSync('git', ['log', '-1', '--format=%ct'], { encoding: 'utf8' }));

// Year, month and day, hour and minute (UTC), each a plain number: 2026.1123.152.
// Mozilla takes a version once for an add-on, in its store or out of it: the
// store's has a fourth part, so one commit can be signed both ways.
function versionOf(build, seconds) {
  const at = new Date(seconds * 1000);
  const version = [at.getUTCFullYear(), (at.getUTCMonth() + 1) * 100 + at.getUTCDate(), at.getUTCHours() * 100 + at.getUTCMinutes()].join('.');
  return build === 'store' ? `${version}.1` : version;
}

function toolsServer() {
  const server = /^const WORKER_PROD = '(https:\/\/.*)';$/m.exec(read('js/shared.js'))?.[1];
  if (!server) throw Error('no WORKER_PROD in js/shared.js');
  return server;
}

// What the model makes of the self-check's roster here: the worker in the
// player's browser should make the same.
async function expectedCheck() {
  const model = require('../wasm/node.cjs')();
  await model.ready;
  const ModelCheck = require('./src/tools/model-check.js');
  const plan = require('../js/employee-planner.js').recommend(ModelCheck.roster(), {});
  if (!plan.valid) throw Error(`the self-check's roster can't be planned: ${(plan.errors || []).join(' ')}`);
  return ModelCheck.figure(plan);
}

// --- The scripts ---

function contentScript(build, version, expected) {
  const { browser, updatesItself } = BUILDS[build];
  const generated = `\n// --- model-worker.js ---\nconst MODEL_WORKER = { start: FrameLink.worker };\nconst MODEL_CHECK_EXPECTED = ${JSON.stringify(expected)};\n`;
  const body = parts.content.map(part => part === parts.MODEL_WORKER ? generated : joined([part])).join('');
  return `// The Irish tools in the game's pages, as a ${browser} extension: written by ${BY}.
(function () {
const SCRIPT_VERSION = '${version}';
const EXTENSION_BUILD = { browser: '${browser}', updatesItself: ${updatesItself}, website: '${config.website}' };
${read('extension/src/shell/failure.js')}
try { (async function () {
${body}
})().catch(startFailed); } catch (error) { startFailed(error); }
})();
`;
}

const pageScript = () => `// The Irish tools' script in the game's own page, for the extension's content script: written by ${BY}.
(() => {
${joined(parts.page)}
})();
`;

const workerScript = () => `// The employee model's worker, written by ${BY}: the site's
// planner worker on the WebAssembly model, then the in-game tools' summary
// and fighting build messages over it.
importScripts('employee-planner-worker.js');
importScripts(
${parts.worker.map(file => `  '${path.basename(file)}',\n`).join('')});
`;

// For the extension's frame.
function releaseScript(build) {
  const { browser, updatesItself } = BUILDS[build];
  return `// Written by ${BY}: the browser this build is for, and where the site says
// its newest version (null where the browser updates the extension itself).
const RELEASE = { browser: '${browser.toLowerCase()}', latest: ${updatesItself ? null : `'${config.installPage}latest.json'`}, page: '${config.installPage}${updatesItself ? '' : '#chrome'}' };
`;
}

// --- The packages ---

function writePackage(build, version, expected) {
  const out = `${DIST}/${build}`, at = name => path.join(out, name);
  fs.rmSync(out, { recursive: true, force: true });

  copy(parts.shell, out);
  copy(parts.gear, at('gear'));
  copy([...parts.planner, ...parts.worker], at('model'));
  copy(parts.wasm, at('model/wasm'));

  for (const file of parts.shell.filter(f => f.endsWith('.js'))) new vm.Script(read(file), { filename: file });
  writeScript(at('model/worker.js'), workerScript());
  writeScript(at('content.js'), contentScript(build, version, expected));
  writeScript(at('page.js'), pageScript());
  writeScript(at('release.js'), releaseScript(build));
  if (build === 'chrome') writeScript(at('service-worker.js'), "// Chrome's service worker: the extension's background.\nimportScripts('sites.js', 'background.js');\n");
  fs.writeFileSync(at('manifest.json'), `${JSON.stringify(manifest(build, version, toolsServer()), null, 2)}\n`);
  return out;
}

// The package in one folder, irish-tools/, every file dated as the build.
function zipPackage(out, version, seconds) {
  for (const old of fs.readdirSync(DIST).filter(name => /^irish-tools-.*\.zip$/.test(name))) fs.rmSync(path.join(DIST, old));
  const zip = path.resolve(DIST, `irish-tools-${version}.zip`), work = fs.mkdtempSync(path.join(os.tmpdir(), 'irish-tools-'));
  try {
    fs.cpSync(out, path.join(work, 'irish-tools'), { recursive: true });
    const files = fs.readdirSync(work, { recursive: true }).filter(name => fs.statSync(path.join(work, name)).isFile()).sort();
    for (const name of files) fs.utimesSync(path.join(work, name), seconds, seconds);
    execFileSync('zip', ['-q', '-X', zip, '-@'], { cwd: work, input: files.join('\n'), env: { ...process.env, TZ: 'UTC' } });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return path.relative('.', zip);
}

async function main(asked) {
  process.chdir(path.join(__dirname, '..'));
  const builds = asked.length ? asked : ['firefox', 'chrome'];
  const unknown = builds.find(build => !Object.hasOwn(BUILDS, build));
  if (unknown) throw Error(`no build ${unknown} (${Object.keys(BUILDS).join(', ')})`);
  const missing = parts.wasm.find(file => !fs.existsSync(file));
  if (missing) throw Error(`no ${missing} (wasm/build.sh writes it, or wasm/fetch.sh)`);
  const names = [...parts.planner, ...parts.worker].map(file => path.basename(file)), twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice) throw Error(`two files would be model/${twice}`);

  const seconds = madeAt(), expected = await expectedCheck();
  for (const build of builds) {
    const version = versionOf(build, seconds), out = writePackage(build, version, expected);
    const zip = build === 'chrome' ? zipPackage(out, version, seconds) : null;
    console.log(`build: ${out} ${version}, ${sizeOf(out)} bytes (${sizeOf(`${out}/content.js`)} the content script, ${sizeOf(`${out}/model`)} the model)${zip ? `, zipped as ${zip} (${sizeOf(zip)} bytes)` : ''}`);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(`build: ${error.message}`);
  process.exit(1);
});
