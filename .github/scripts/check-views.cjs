#!/usr/bin/env node
// Checks index.html's script tags before a deploy. The router loads the open
// view's scripts first, by the data-views of their tags, so a view that a tag
// leaves out would open without a script it needs, for as long as the rest
// takes to load.
//
// A script needs another when it uses a name the other declares at its top
// level (comments aside). Then the other's tag
//   - names every view the script's own tag names, and
//   - stands above it, unless the two use each other.
// A script in js/ that is needed but has no tag is said too (workers aside).
// And the scripts of the tools that js/view-router.js and js/toolkit.js open name
// their view. A tag without data-views loads with the page, for every view.
//
// Usage: node .github/scripts/check-views.cjs <site directory>
'use strict';
const fs = require('fs');
const path = require('path');

const [site, ...extra] = process.argv.slice(2);
if (!site || extra.length) {
  console.error('check-views: takes one argument, the site directory.');
  process.exit(1);
}
const read = rel => fs.readFileSync(path.join(site, rel), 'utf8');
const uncommented = text => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[\s;,(){}[\]])\/\/.*$/gm, '$1');

const page = read('index.html');
const views = new Set([...page.matchAll(/<section[^>]* data-view="([\w-]+)"/g)].map(m => m[1]));
const scripts = [...page.matchAll(/<script\b([^>]*) src="([^"?]+)[^>]*>/g)].map(([, attributes, file]) => {
  const named = /data-views="([^"]*)"/.exec(attributes)?.[1].split(' ');
  return { file, views: named || [...views], code: uncommented(read(file)) };
});

const problems = [];
const owners = new Map();   // each top-level name, and the script that declares it
const untagged = fs.readdirSync(path.join(site, 'js')).filter(name => /(?<!-worker)\.js$/.test(name)).map(name => `js/${name}`)
  .filter(file => !scripts.some(script => script.file === file)).map(file => ({ file, code: uncommented(read(file)) }));
for (const script of [...untagged, ...scripts]) {   // a name both have is the page's
  for (const [, name] of script.code.matchAll(/^(?:const|let|var|class|function\*?|async function)\s+([\w$]+)/gm)) owners.set(name, script);
}
for (const script of scripts) {
  for (const view of script.views) if (!views.has(view)) problems.push(`${script.file} names the view "${view}", which the page doesn't have.`);
}

// These name every tool, and only call for one once its scripts have run.
const OPENERS = ['js/view-router.js', 'js/toolkit.js'];
const wants = new Map(scripts.map(script => [script, new Map()]));   // script -> what it needs -> by which name
for (const script of scripts.filter(({ file }) => !OPENERS.includes(file))) {
  for (const word of new Set(script.code.match(/(?<![\w$.'"-])[A-Za-z_$][\w$]*(?![\w$'"-])/g))) {
    const owner = owners.get(word);
    if (owner && owner !== script) wants.get(script).set(owner, word);
  }
}
for (const [script, needs] of wants) {
  for (const [owner, name] of needs) {
    if (!owner.views) { problems.push(`${script.file} uses ${name}, but ${owner.file} has no tag.`); continue; }
    const lacks = script.views.filter(view => !owner.views.includes(view));
    if (lacks.length) problems.push(`${script.file} uses ${name}, so ${owner.file} must name ${lacks.length > 1 ? 'these views' : 'this view'} too: ${lacks.join(' ')}.`);
    if (scripts.indexOf(owner) > scripts.indexOf(script) && !wants.get(owner).has(script)) problems.push(`${script.file} uses ${name}, so it goes below ${owner.file}.`);
  }
}

let opened = 0;
for (const file of OPENERS) {
  for (const [, view, tool] of uncommented(read(file)).matchAll(/([\w-]+)'?:\s*\(\) => ([A-Z]\w*)/g)) {
    const owner = owners.get(tool);
    opened++;
    if (!owner?.views) problems.push(`${file} opens ${view} with ${tool}, whose script has no tag.`);
    else if (!owner.views.includes(view)) problems.push(`${file} opens ${view} with ${tool}, so ${owner.file} must name that view.`);
  }
}
if (!opened) problems.push(`no tool found in ${OPENERS.join(' or ')}.`);

if (problems.length) {
  for (const problem of problems) console.error(`check-views: ${problem}`);
  process.exit(1);
}
console.log(`check-views: ${scripts.length} scripts, each with what it uses, for ${views.size} views`);
