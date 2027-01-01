#!/usr/bin/env node
// Fetches a version Mozilla has already signed. Mozilla takes a version only
// once, so a signing that was cut short after the upload can't be done again:
// this picks it up instead.
//
//   WEB_EXT_API_KEY=… WEB_EXT_API_SECRET=… node extension/signed.cjs <version> <file>
//
// Exits 0 with the signed file written, 3 when Mozilla has no such version,
// and 1 with the reason when it has one that isn't signed, or can't be asked.
const { createHmac } = require('node:crypto');
const fs = require('node:fs');
const config = require('./config.cjs');

const API = 'https://addons.mozilla.org/api/v5/addons/addon';

// A token for one request, good for a minute.
function token(key, secret, now = Date.now()) {
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const at = Math.floor(now / 1000), text = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ iss: key, iat: at, exp: at + 60 })}`;
  return `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`;
}

// The signed file's bytes, or null when Mozilla has no such version.
async function signed(version, { key, secret, ask = fetch }) {
  const get = url => ask(url, { headers: { Authorization: `JWT ${token(key, secret)}` } });
  const answer = await get(`${API}/${encodeURIComponent(config.fixed.firefoxId)}/versions/${version}/`);
  if (answer.status === 404) return null;
  if (!answer.ok) throw Error(`Mozilla answered ${answer.status} when asked for ${version}`);
  const { file } = await answer.json();
  if (file?.status === 'unreviewed') throw Error(`Mozilla has ${version} and hasn't signed it yet: try again once it is through review (the Developer Hub says)`);
  if (file?.status !== 'public') throw Error(`Mozilla has ${version} but won't give it out (${file?.status}): see the Developer Hub`);
  const download = await get(file.url);
  if (!download.ok) throw Error(`Mozilla answered ${download.status} for the signed file of ${version}`);
  return Buffer.from(await download.arrayBuffer());
}

async function main([version, to]) {
  const { WEB_EXT_API_KEY: key, WEB_EXT_API_SECRET: secret } = process.env;
  if (!version || !to) throw Error('give a version and the file to write');
  if (!key || !secret) throw Error('set WEB_EXT_API_KEY and WEB_EXT_API_SECRET');
  const bytes = await signed(version, { key, secret });
  if (!bytes) process.exit(3);
  fs.writeFileSync(to, bytes);
}

module.exports = { signed, token };
if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(`signed: ${error.message}`);
  process.exit(1);
});
