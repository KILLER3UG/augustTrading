#!/usr/bin/env node
/**
 * make-update-manifest — stage the release assets and write the updater's
 * `latest.json`, refusing anything the desktop updater could not verify.
 *
 * Tauri's NSIS bundle writes `<product>_<version>_x64-setup.exe` and, with
 * `bundle.createUpdaterArtifacts`, a `.sig` beside it: the minisign signature
 * of those exact bytes under the release key (`TAURI_SIGNING_PRIVATE_KEY`).
 * The installed app downloads `latest.json`, then the installer it names, and
 * verifies the bytes against the public key compiled into it.
 *
 * This script:
 *   1. finds exactly ONE setup exe and its `.sig` in the bundle folder;
 *   2. copies the exe to the staging folder under a space-free name (GitHub
 *      rewrites spaces in asset names, which would 404 the manifest's URL);
 *   3. writes `latest.json` naming that asset's release download URL and
 *      carrying the signature, and checks the manifest names a staged file.
 *
 * Usage:
 *   node scripts/make-update-manifest.cjs <bundleDir> <stageDir> <tag> <owner/repo>
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const fail = (msg) => {
    console.error(`[update-manifest] ${msg}`);
    process.exit(1);
};

const [bundleDir, stageDir, tag, repo] = process.argv.slice(2);
if (!bundleDir || !stageDir || !tag || !repo) {
    fail('usage: make-update-manifest.cjs <bundleDir> <stageDir> <tag> <owner/repo>');
}
if (!/^v\d+\.\d+\.\d+/.test(tag)) fail(`tag ${tag} is not a vX.Y.Z release tag`);
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(`repo ${repo} is not owner/name`);
if (!fs.existsSync(bundleDir)) fail(`no bundle folder at ${bundleDir}`);

const setups = fs.readdirSync(bundleDir).filter((f) => /-setup\.exe$/i.test(f));
if (setups.length !== 1) {
    fail(`expected exactly one *-setup.exe in ${bundleDir}, found ${setups.length}: ${setups.join(', ')}`);
}
const setup = setups[0];
const sigPath = path.join(bundleDir, `${setup}.sig`);
if (!fs.existsSync(sigPath)) {
    fail(`${setup} has no .sig — the build ran without TAURI_SIGNING_PRIVATE_KEY, so no install could verify it. Refusing to publish.`);
}
const signature = fs.readFileSync(sigPath, 'utf8').trim();
if (!signature) fail(`${setup}.sig is empty`);

const version = tag.replace(/^v/, '');
const assetName = setup.replace(/\s+/g, '.');
fs.mkdirSync(stageDir, { recursive: true });
fs.copyFileSync(path.join(bundleDir, setup), path.join(stageDir, assetName));

const manifest = {
    version,
    notes: `August Trading ${tag}`,
    pub_date: new Date().toISOString(),
    platforms: {
        'windows-x86_64': {
            signature,
            url: `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(assetName)}`,
        },
    },
};
fs.writeFileSync(path.join(stageDir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// The manifest must name a file that is actually staged for upload.
const named = decodeURIComponent(manifest.platforms['windows-x86_64'].url.split('/').pop());
if (!fs.existsSync(path.join(stageDir, named))) fail(`latest.json names ${named}, which is not staged`);
console.log(`[update-manifest] OK — latest.json → ${named} (v${version}, signed)`);
