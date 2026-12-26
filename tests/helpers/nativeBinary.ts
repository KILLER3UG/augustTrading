/**
 * Resolve a native `august-cli` / `august-mcp` binary for TS tests, falling
 * back to `cargo run` whenever no built binary is at least as new as the Rust
 * sources under `crates/` — so local edits to `crates/` can never silently pass
 * against a stale `target/release` binary.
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
