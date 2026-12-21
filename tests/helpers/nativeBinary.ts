/**
 * Resolve a native `august-cli` / `august-mcp` binary for TS tests, falling
 * back to `cargo run` whenever no built binary is at least as new as the Rust
 * sources under `crates/` — so local edits to `crates/` can never silently pass
 * against a stale `target/release` binary.
 */
import fs from 'node:fs';
import path from 'node:path';

let cachedNewestSourceMs: number | null = null;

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

export const resolveFreshNativeBinary = (
    bin: 'august-cli' | 'august-mcp',
): { cmd: string; args: string[]; isCargoRun: boolean } => {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const srcNewest = newestCrateSourceMs();
    const candidates = ['debug', 'release']
        .map(profile => path.join('target', profile, `${bin}${suffix}`))
        .filter(p => fs.existsSync(p))
        .map(p => ({ p, mtimeMs: fs.statSync(p).mtimeMs }))
        .filter(c => c.mtimeMs >= srcNewest)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (candidates.length > 0) {
        return { cmd: candidates[0].p, args: [], isCargoRun: false };
    }
    return {
        cmd: 'cargo',
        args: bin === 'august-cli'
            ? ['run', '--quiet', '-p', 'august-cli', '--bin', bin, '--']
            : ['run', '--quiet', '-p', 'august-cli', '--bin', bin],
        isCargoRun: true,
    };
};
