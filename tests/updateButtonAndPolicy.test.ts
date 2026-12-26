import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    compareSemver,
    isStrictlyNewerVersion,
    shouldShowUpdateButton,
} from '../src/utils/updateAvailability';

describe('UpdateButton visibility & semver comparison', () => {
    it('compares semver versions strictly and rejects equal or older releases', () => {
        assert.equal(compareSemver('1.5.1', '1.5.0'), 1);
        assert.equal(compareSemver('v1.6.0', '1.5.0'), 1);
        assert.equal(compareSemver('1.5.0', '1.5.0'), 0);
        assert.equal(compareSemver('1.4.9', '1.5.0'), -1);
        assert.equal(compareSemver('1.5.0', '1.5.0-rc.1'), 1);

        assert.equal(isStrictlyNewerVersion('1.5.1', '1.5.0'), true);
        assert.equal(isStrictlyNewerVersion('1.5.0', '1.5.0'), false);
        assert.equal(isStrictlyNewerVersion('1.4.9', '1.5.0'), false);
        assert.equal(isStrictlyNewerVersion(null, '1.5.0'), false);
    });

    it('hides UpdateButton when idle, checking, up-to-date, errored, installing, or same/older version', () => {
        const base = { progress: 0, version: null, error: null };
        assert.equal(shouldShowUpdateButton({ ...base, status: 'idle' }, '1.5.0'), false);
        assert.equal(shouldShowUpdateButton({ ...base, status: 'checking' }, '1.5.0'), false);
        assert.equal(shouldShowUpdateButton({ ...base, status: 'upToDate' }, '1.5.0'), false);
        assert.equal(shouldShowUpdateButton({ ...base, status: 'error', error: 'network fail' }, '1.5.0'), false);
        assert.equal(shouldShowUpdateButton({ ...base, status: 'installing', version: '1.6.0' }, '1.5.0'), false);
        assert.equal(shouldShowUpdateButton({ ...base, status: 'available', version: '1.5.0' }, '1.5.0'), false);
        assert.equal(shouldShowUpdateButton({ ...base, status: 'available', version: '1.4.9' }, '1.5.0'), false);
    });

    it('shows UpdateButton ONLY when a strictly newer release is available, downloading, or downloaded', () => {
        assert.equal(shouldShowUpdateButton({ status: 'available', progress: 0, version: '1.5.1', error: null }, '1.5.0'), true);
        assert.equal(shouldShowUpdateButton({ status: 'downloading', progress: 42, version: '1.5.1', error: null }, '1.5.0'), true);
        assert.equal(shouldShowUpdateButton({ status: 'downloaded', progress: 100, version: '1.5.1', error: null }, '1.5.0'), true);
    });

    it('uses a static monochrome Download icon (no RefreshCw or animate-spin)', () => {
        const src = fs.readFileSync(path.resolve('src/components/shared/UpdateButton.tsx'), 'utf8');
        assert.match(src, /<Download\b/);
        assert.doesNotMatch(src, /RefreshCw/);
        assert.doesNotMatch(src, /animate-spin/);
    });
});

describe('Tauri updater — verified channel pins (offline)', () => {
    const conf = JSON.parse(fs.readFileSync(path.resolve('src-tauri/tauri.conf.json'), 'utf8')) as {
        plugins?: { updater?: { pubkey?: string; endpoints?: string[] } };
    };
    const updateRs = fs.readFileSync(path.resolve('src-tauri/src/commands/update.rs'), 'utf8');

    it('reads only the pinned GitHub release feed over HTTPS and emits signed updater artifacts', () => {
        assert.deepEqual(conf.plugins?.updater?.endpoints, [
            'https://github.com/KILLER3UG/augustTrading/releases/latest/download/latest.json',
        ]);
        const release = JSON.parse(fs.readFileSync(path.resolve('src-tauri/tauri.release.conf.json'), 'utf8'));
        assert.equal(release.bundle.createUpdaterArtifacts, true, 'the CI release build signs updater artifacts');
        assert.match(fs.readFileSync(path.resolve('.github/workflows/release.yml'), 'utf8'), /tauri\.release\.conf\.json/);
        assert.equal(typeof conf.plugins?.updater?.pubkey, 'string', 'the pubkey field exists (empty until the release key is set)');
    });

    it('refuses to check without a public key, and installs only a verified download', () => {
        const check = updateRs.slice(updateRs.indexOf('pub async fn update_check'));
        assert.ok(check.indexOf('has_public_key(&app)') < check.indexOf('.check().await'), 'the key gate runs before any network check');
        assert.match(updateRs, /update\s*\.download\(/);
        assert.match(updateRs, /update\.install\(bytes\)/);
        assert.doesNotMatch(updateRs, /download_and_install/, 'download and install stay two trader-visible steps');
    });

    it('publishes only statuses the renderer knows', () => {
        const typesSrc = fs.readFileSync(path.resolve('src/types/electron.ts'), 'utf8');
        const known = new Set([...typesSrc.matchAll(/'(\w+)'/g)].map(m => m[1]));
        const published = [...updateRs.matchAll(/status = "(\w+)"/g)].map(m => m[1]);
        assert.ok(published.length >= 5);
        for (const status of published) assert.ok(known.has(status), `update.rs publishes unknown status ${status}`);
    });

    it('registers the updater plugin, state, and automatic background check+download in the Tauri builder', () => {
        const lib = fs.readFileSync(path.resolve('src-tauri/src/lib.rs'), 'utf8');
        assert.match(lib, /tauri_plugin_updater::Builder::new\(\)\.build\(\)/);
        assert.match(lib, /manage\(commands::update::UpdaterState::default\(\)\)/);
        assert.match(lib, /commands::update::start_background_updater\(/);
        assert.match(updateRs, /pub fn start_background_updater\(/);
        assert.match(updateRs, /AUGUST_SMOKE_TEST/);
    });
});
