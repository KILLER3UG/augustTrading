#!/usr/bin/env node
/**
 * check:bundle — the entry-chunk ratchet, locally.
 *
 * This mirrors the "Startup chunk stays under the ratchet" step in
 * .github/actions/verify/action.yml: find the largest dist/assets/index-*.js,
 * fail when it exceeds CEILING_KB, and fail when it is more than 10% BELOW the
 * ceiling (a ratchet that no longer binds is not a gate — lower the ceiling in
 * the same change that shrinks the build).
 *
 * It is deliberately NOT part of verify:fast: it needs a production build, and
 * verify:fast must stay build-free and fast. Run it right after `npm run build`:
 *
 *   npm run build && npm run check:bundle
 *
 * CEILING_KB lives here and in the CI action; BUNDLE_CEILING_KB overrides it for
 * a one-off measurement without editing either.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const CEILING_KB = Number(process.env.BUNDLE_CEILING_KB || 465);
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
