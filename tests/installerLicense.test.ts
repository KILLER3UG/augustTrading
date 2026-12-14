import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8').replace(/\r\n/g, '\n');
const tauriDir = resolve(root, 'src-tauri');
const bundle = JSON.parse(read('src-tauri/tauri.conf.json')).bundle;
// Tauri resolves bundle paths against src-tauri/.
const fromTauri = (p: string) => resolve(tauriDir, p);

test('the installer shows a license page and stays per-user', () => {
    assert.ok(existsSync(fromTauri(bundle.licenseFile)), `missing ${bundle.licenseFile}`);
    assert.equal(bundle.windows.nsis.installMode, 'currentUser');
    assert.ok(existsSync(fromTauri(bundle.windows.nsis.installerHooks)), `missing ${bundle.windows.nsis.installerHooks}`);
    assert.equal(dirname(fromTauri(bundle.licenseFile)), resolve(root, 'build'));
});

test('the installer license carries the repo LICENSE verbatim plus the risk disclosure', () => {
    const agreement = readFileSync(fromTauri(bundle.licenseFile), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(agreement.includes(read('LICENSE').trim()), 'LICENSE drifted from the installer agreement');
    assert.match(agreement, /Not financial advice/);
    assert.match(agreement, /substantial risk of loss/);
    // NSIS renders the license page as plain ANSI text.
    const nonAscii = [...agreement].filter(ch => ch !== '\t' && ch !== '\n' && (ch < ' ' || ch > '~'));
    assert.deepEqual(nonAscii, [], 'license text must stay ASCII');
});

test('a silent install must accept the license; an auto-update (/UPDATE) is exempt', () => {
    const hooks = readFileSync(fromTauri(bundle.windows.nsis.installerHooks), 'utf8');
    assert.match(hooks, /!macro NSIS_HOOK_PREINSTALL/);
    assert.match(hooks, /\$\{If\} \$\{Silent\}/);
    assert.match(hooks, /"\/UPDATE"/);
    assert.match(hooks, /--accept-license/);
    assert.match(hooks, /SetErrorLevel 2/);
});
