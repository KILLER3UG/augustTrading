/**
 * Find a built `august-cli` or `august-mcp`. Uses `cargo run` when none is as new as the sources in crates/, so an old
 * binary can't make the tests pass.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

let cachedNewestSourceMs: number | null = null;
let builtOnce = false;

const newestMtimeMs = (dir: string): number => {
    let newest = 0;
    if (!fs.existsSync(dir)) return newest;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'target') continue;
            newest = Math.max(newest, newestMtimeMs(full));
        } else if (entry.name.endsWith('.rs') || entry.name === 'Cargo.toml' || entry.name === 'Cargo.lock') {
            newest = Math.max(newest, fs.statSync(full).mtimeMs);
        }
    }
    return newest;
};

const newestCrateSourceMs = (): number => {
    if (cachedNewestSourceMs === null) {
        const cratesNewest = newestMtimeMs('crates');
        const rootManifest = fs.existsSync('Cargo.toml') ? fs.statSync('Cargo.toml').mtimeMs : 0;
        const rootLock = fs.existsSync('Cargo.lock') ? fs.statSync('Cargo.lock').mtimeMs : 0;
        cachedNewestSourceMs = Math.max(cratesNewest, rootManifest, rootLock);
    }
    return cachedNewestSourceMs;
};

const findFreshBinary = (bin: 'august-cli' | 'august-mcp', srcNewest: number): string | null => {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const candidates = ['debug', 'release']
        .map(profile => path.join('target', profile, `${bin}${suffix}`))
        .filter(p => fs.existsSync(p))
        .map(p => ({ p, mtimeMs: fs.statSync(p).mtimeMs }))
        .filter(c => c.mtimeMs >= srcNewest)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.p ?? null;
};

export const resolveFreshNativeBinary = (
    bin: 'august-cli' | 'august-mcp',
): { cmd: string; args: string[]; isCargoRun: boolean } => {
    const srcNewest = newestCrateSourceMs();
    const existing = findFreshBinary(bin, srcNewest);
    if (existing) {
        return { cmd: existing, args: [], isCargoRun: false };
    }
    // Build both native binaries once instead of spawning `cargo run` per CLI/MCP call.
    if (!builtOnce) {
        builtOnce = true;
        try {
            execFileSync('cargo', ['build', '--quiet', '-p', 'august-cli', '--bins'], { stdio: 'inherit' });
        } catch {
            // Fall back to `cargo run` below if cargo build fails or is unavailable.
        }
    }
    const built = findFreshBinary(bin, srcNewest);
    if (built) {
        return { cmd: built, args: [], isCargoRun: false };
    }
    return {
        cmd: 'cargo',
        args: bin === 'august-cli'
            ? ['run', '--quiet', '-p', 'august-cli', '--bin', bin, '--']
            : ['run', '--quiet', '-p', 'august-cli', '--bin', bin],
        isCargoRun: true,
    };
};
