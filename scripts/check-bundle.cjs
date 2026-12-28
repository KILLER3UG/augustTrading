#!/usr/bin/env node
/**
 * check:bundle: the size limit of the first file the app loads. It fails when the largest dist/assets/index-*.js is
 * over CEILING_KB, and also when it is more than 10% below, because the limit must then be lowered.
 * Same rule as .github/actions/verify/action.yml. Not part of verify:fast, because it needs a build:
 *   npm run build && npm run check:bundle
 * BUNDLE_CEILING_KB overrides the limit for one run.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const CEILING_KB = Number(process.env.BUNDLE_CEILING_KB || 310);
const STALE_FLOOR_KB = Math.floor((CEILING_KB * 90) / 100);
const assets = path.join(__dirname, '..', 'dist', 'assets');

if (!fs.existsSync(assets)) {
    console.error('check:bundle: dist/assets is missing — run `npm run build` first.');
    process.exit(1);
}

const entries = fs.readdirSync(assets)
    .filter(name => /^index-.*\.js$/.test(name))
    .map(name => ({ name, size: fs.statSync(path.join(assets, name)).size }))
    .sort((a, b) => b.size - a.size);

if (entries.length === 0) {
    console.error('check:bundle: no entry chunk found in dist/assets (index-*.js).');
    process.exit(1);
}

const entry = entries[0];
const sizeKb = Math.floor(entry.size / 1024);
console.log(`check:bundle: entry chunk ${entry.name} = ${sizeKb} kB (ceiling ${CEILING_KB} kB, stale below ${STALE_FLOOR_KB} kB)`);

if (sizeKb > CEILING_KB) {
    console.error(`check:bundle: ${sizeKb} kB exceeds the ${CEILING_KB} kB ratchet — an eager import crept into the startup graph. Use React.lazy() or manualChunks.`);
    process.exit(1);
}
if (sizeKb < STALE_FLOOR_KB) {
    console.error(`check:bundle: ${sizeKb} kB is more than 10% below the ${CEILING_KB} kB ceiling — lower CEILING_KB here and in .github/actions/verify/action.yml so the ratchet keeps binding.`);
    process.exit(1);
}
console.log('check:bundle OK — the entry chunk sits inside the ratchet.');
