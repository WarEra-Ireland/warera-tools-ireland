#!/usr/bin/env node
// Has browsers keep the assembled site's files until their contents change
// (sw.js, js/keep-files.js), or has them drop what they keep. Runs last on the
// scripts and the page, after stamp-tags.cjs. The checkout has neither, so a
// local preview is never answered from kept files.
//
// on   the list goes into js/keep-files.js, the worker is turned on, and the
//      page loads js/keep-files.js 3 s after everything else, the employee
//      model included.
// off  the worker ships as it is in the checkout, removing itself. The page
//      removes it too, first thing, and loads itself once more if it was being
//      answered by one, so even a worker that no longer answers can't hold on.
//
// Usage: node .github/scripts/keep-files.cjs <site directory> on <list from stamp-tags.cjs>
//        node .github/scripts/keep-files.cjs <site directory> off
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [site, mode, listFile] = process.argv.slice(2);
if (!site || !(mode === 'off' || (mode === 'on' && listFile))) {
  console.error('keep-files: takes the site directory, then "on" and the list stamp-tags.cjs wrote, or "off".');
  process.exit(1);
}

function replaceOnce(file, from, to) {
  const at = path.join(site, file), text = fs.readFileSync(at, 'utf8');
  if (text.split(from).length !== 2) {
    console.error(`keep-files: ${file} must hold "${from}" once.`);
    process.exit(1);
  }
  fs.writeFileSync(at, text.replace(from, () => to));
}

if (mode === 'off') {
  replaceOnce('index.html', '<head>', `<head>
<script>
navigator.serviceWorker?.getRegistration().then(async kept => {
  const reload = kept && navigator.serviceWorker.controller && !sessionStorage.getItem('kept-files-off');
  if (kept) await kept.unregister();
  if (reload) { sessionStorage.setItem('kept-files-off', '1'); location.reload(); }
  else await caches.delete('site-files');
}).catch(() => {});
</script>`);
  console.log('keep-files: off, browsers drop what they kept');
} else {
  const list = JSON.parse(fs.readFileSync(listFile, 'utf8'));
  replaceOnce('sw.js', 'const ON = false;', 'const ON = true;');
  replaceOnce('js/keep-files.js', 'const FILES = {};', `const FILES = ${JSON.stringify(list)};`);
  const tag = crypto.createHash('sha256').update(fs.readFileSync(path.join(site, 'js/keep-files.js'))).digest('hex').slice(0, 8);
  replaceOnce('index.html', '</body>', `<script>
addEventListener('load', async () => {
  try { await EmployeeModel.ready; } catch { /* it didn't load: the rest is kept all the same */ }
  setTimeout(() => document.head.append(Object.assign(document.createElement('script'), { src: 'js/keep-files.js?v=${tag}' })), 3000);
});
</script>
</body>`);
  console.log(`keep-files: on, ${Object.keys(list).length} addresses listed`);
}
