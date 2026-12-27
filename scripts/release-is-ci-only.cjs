#!/usr/bin/env node
/**
 * Refuses to publish a release from this computer. A release comes only from `.github/workflows/release.yml`, for a
 * `v*` tag, after all checks. A local build would skip them.
 */

'use strict';

const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(require('node:fs').readFileSync(path.join(root, 'package.json'), 'utf8'));

const lines = [
    'Releases are built and published by CI, not by this machine.',
    '',
    'To ship a release:',
    '  1. npm run tauri:build             # local build ONLY — verify locally, publish nothing',
    '  2. git push origin main',
    '  3. git tag -a v<version> -m "..." && git push origin v<version>',
    '',
    'The tag drives .github/workflows/release.yml, which runs on a GitHub',
    'windows runner and executes the full chain: typechecks, tests, lint,',
    'vite build, source-map rejection, e2e smoke, boot probe, render probe,',
    'packaged installer smoke, the Authenticode signature gate, the signed',
    'updater manifest, and only then `gh release` publishes the installer.',
    '',
    `Current version in package.json: ${pkg.version}`,
    'The tag must match it, or the release workflow fails at "Validate release tag".',
    '',
    'A local `--publish` is not a shortcut: it skips every gate above, and the',
    'artifact it uploads is the one users install.',
];

console.error(lines.join('\n'));
process.exit(1);
