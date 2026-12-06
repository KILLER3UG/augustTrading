import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8').replace(/\r\n/g, '\n');
const nsis = JSON.parse(read('package.json')).build.nsis;

test('the installer shows a license page (assisted, not one-click)', () => {
    // electron-builder ignores `license` on a one-click installer.
    assert.equal(nsis.oneClick, false);
    assert.equal(nsis.perMachine, false);
    assert.ok(existsSync(resolve(root, nsis.license)), `missing ${nsis.license}`);
    assert.ok(existsSync(resolve(root, nsis.include)), `missing ${nsis.include}`);
});

test('the installer license carries the repo LICENSE verbatim plus the risk disclosure', () => {
    const agreement = read(nsis.license);
    assert.ok(agreement.includes(read('LICENSE').trim()), 'LICENSE drifted from the installer agreement');
    assert.match(agreement, /Not financial advice/);
    assert.match(agreement, /substantial risk of loss/);
    // NSIS renders the license page as plain ANSI text.
    const nonAscii = [...agreement].filter(ch => ch !== '\t' && ch !== '\n' && (ch < ' ' || ch > '~'));
    assert.deepEqual(nonAscii, [], 'license text must stay ASCII');
});

test('a silent install must accept the license; an auto-update is exempt', () => {
    const hooks = read(nsis.include);
    assert.match(hooks, /!macro customInit/);
    assert.match(hooks, /\$\{AndIfNot\} \$\{isUpdated\}/);
    assert.match(hooks, /--accept-license/);
    assert.match(hooks, /SetErrorLevel 2/);
    // Stay per-user, with no install-mode page.
    assert.match(hooks, /!macro customInstallMode\s+StrCpy \$isForceCurrentInstall "1"/);
});
