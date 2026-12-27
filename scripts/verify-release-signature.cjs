#!/usr/bin/env node
/**
 * Refuses a release whose installer has no valid Windows signature (Authenticode). Windows and the trader see that
 * signature on a first install. The release key is another one and protects updates.
 * `ALLOW_UNSIGNED_RELEASE=true` accepts an unsigned installer and says what that means. There is no certificate yet, so
 * this must be a choice each time.
 * Usage: node scripts/verify-release-signature.cjs [dir]
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** The one built NSIS installer, or null when the directory has none. */
function findInstaller(dir) {
    if (!fs.existsSync(dir)) return null;
    const exes = fs.readdirSync(dir)
        .filter(f => f.toLowerCase().endsWith('.exe'))
        // The installer is `<product>_<ver>_x64-setup.exe`.
        .filter(f => /setup/i.test(f));
    if (exes.length === 0) return null;
    // Newest wins: a rebuild in the same bundle folder leaves the old one too.
    return exes
        .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)[0].f;
}

/**
 * PowerShell's output without its extra bytes: a byte-order mark, NULs (it can write UTF-16) and CR. They are compared
 * by number, because they can't be seen in the source.
 */
function normalizeOutput(raw) {
    const kept = [];
    for (const ch of raw) {
        const code = ch.codePointAt(0);
        if (code === 0x00 || code === 0xFEFF || code === 0x0D) continue;
        kept.push(ch);
    }
    return kept.join('');
}

/** PowerShell's answer as `{ status, signer }`, or null when it can't be read, which counts as unsigned. */
function readSignature(exePath) {
    const ps = `$ErrorActionPreference='Stop';`
        + `$s = Get-AuthenticodeSignature -LiteralPath '${exePath.replace(/'/g, "''")}';`
        + ` [Console]::Out.WriteLine("STATUS=" + [string]$s.Status);`
        + ` [Console]::Out.WriteLine("SIGNER=" + $(if ($s.SignerCertificate) { [string]$s.SignerCertificate.Subject } else { '' }))`;
    let raw;
    try {
        // latin1 keeps every byte, whatever encoding PowerShell chose.
        raw = execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', ps],
            { encoding: 'latin1', windowsHide: true },
        );
    } catch {
        return null;
    }
    const out = normalizeOutput(raw);
    const status = (out.match(/^STATUS=(.*)$/m) || [])[1]?.trim() ?? '';
    const signer = (out.match(/^SIGNER=(.*)$/m) || [])[1]?.trim() ?? '';
    return { status, signer };
}

/**
 * The decision, kept pure so it can be tested without a Windows host.
 * @returns {{ ok: boolean, reason: string }}
 */
function decide({ status, signer }, { allowUnsigned, exeName }) {
    if (status === 'Valid' && signer) {
        return { ok: true, reason: `signed by ${signer}` };
    }
    if (allowUnsigned) {
        return {
            ok: true,
            reason: `ALLOW_UNSIGNED_RELEASE=true — ${exeName} is ${
                status || 'of unknown signature status'}${signer ? '' : ' with no signer certificate'}. `
                + 'Updates stay authenticated: an installed app verifies each one against the release key. '
                + 'What is MISSING is a publisher identity on a FIRST install — Windows shows an unknown '
                + 'publisher, SmartScreen may block the download, and nothing but the download page binds '
                + 'a fresh installer to this project.',
        };
    }
    const detail = status === 'NotSigned'
        ? `${exeName} carries no Authenticode signature.`
        : `Signature status is "${status || 'unreadable'}"${signer ? ` (signer ${signer})` : ''}.`;
    return {
        ok: false,
        reason: `${detail} Refusing to publish an unsigned installer.\n`
            + '  Why: a first install has no app yet to check the release key, so Authenticode is the only '
            + 'publisher identity the download carries. Without it Windows shows an unknown publisher and '
            + 'SmartScreen may block the installer.\n'
            + '  Fix: add a code-signing certificate as the CSC_LINK secret (base64 .pfx) and CSC_KEY_PASSWORD; '
            + 'the release workflow then signs through bundle.windows.signCommand.\n'
            + '  Shipping unsigned on purpose? Re-run with ALLOW_UNSIGNED_RELEASE=true, which accepts the '
            + 'gap explicitly rather than by omission.',
    };
}

function main() {
    const override = String(process.argv[2] || '').trim();
    const outDir = path.join(__dirname, '..', 'target', 'release', 'bundle', 'nsis');
    const exeName = findInstaller(outDir);
    if (!exeName) {
        console.error(`[signature-gate] no installer (*Setup*.exe) in ${outDir}. `
            + 'Build one first — this gate refuses to pass on a directory with nothing in it.');
        process.exit(1);
    }
    const exePath = path.join(outDir, exeName);
    const sig = readSignature(exePath);
    if (!sig) {
        console.error(`[signature-gate] could not read the signature of ${exeName}. `
            + 'Treating that as unsigned rather than passing it silently.');
    }
    // Read once, so that the decision and the warning agree.
    const allowUnsigned = String(process.env.ALLOW_UNSIGNED_RELEASE).toLowerCase() === 'true';
    const verdict = decide(sig ?? { status: '', signer: '' }, { allowUnsigned, exeName });
    if (override && !process.env.ALLOW_UNSIGNED_RELEASE) {
        console.warn(`[signature-gate] ignoring the argument "${override}" — the override is the `
            + 'ALLOW_UNSIGNED_RELEASE=true environment variable, so a passing flag can never be the '
            + 'thing that quietly let an unsigned build through.');
    }
    console.log(`[signature-gate] ${exeName}: ${verdict.reason}`);
    // Show an unsigned release as a GitHub warning, because nobody reads the log of a green run.
    if (allowUnsigned) {
        console.log('::warning title=Unsigned release::'
            + `${exeName} is NOT signed. Anyone able to publish to this repo can ship an `
            + 'update this app will install. Buy a code-signing certificate and remove '
            + 'ALLOW_UNSIGNED_RELEASE to close this.');
    }
    process.exit(verdict.ok ? 0 : 1);
}

module.exports = { decide, findInstaller, readSignature, normalizeOutput };

if (require.main === module) main();
