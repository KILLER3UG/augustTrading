#!/usr/bin/env node
/**
 * repo-scan — the one recursive file walk and the one relative-specifier
 * resolver the check gates share. check-boundaries and check-contracts each
 * carried a copy; copies drift, and two gates that resolve the same import
 * differently are how an edge hides from one of them.
 *
 * Nothing here reads the app: the callers own what a resolved file MEANS.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const toPosix = (p) => p.replace(/\\/g, '/');

const isFile = (abs) => {
    try { return fs.statSync(abs).isFile(); } catch { return false; }
};

/**
 * Every file under `dir` (absolute) whose basename `accept` allows, in
 * directory order. `skipDirs` prunes directory NAMES (node_modules, dist, …).
 */
const walk = (dir, { skipDirs = [], accept = () => true } = {}) => {
    const skip = new Set(skipDirs);
    const out = [];
    const visit = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, entry.name);
            if (entry.isDirectory()) {
                if (!skip.has(entry.name)) visit(p);
            } else if (entry.isFile() && accept(entry.name)) {
                out.push(p);
            }
        }
    };
    visit(dir);
    return out;
};

/**
 * Path aliases, mirrored from tsconfig.json `paths` and vite.config.ts
 * `resolve.alias`: a specifier with this prefix resolves from the root folder.
 */
const PATH_ALIASES = [['@/', 'src/']];

/**
 * Resolve a relative or `@/` specifier to a repo-relative POSIX path, or null.
 * `fromFile` may be absolute or repo-relative. The caller owns the extension
 * lists, because each gate resolves exactly what its own runtime would.
 *
 * `containWithinRoot` refuses a `..` that leaves the repo (check-contracts);
 * without it a path is returned relative to the root, `..` and all
 * (check-boundaries, which only compares against in-repo prefixes).
 */
const resolveSpecifier = (root, fromFile, rawSpec, {
    extensions = ['.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs', '.json'],
    strippedExtensions = [],
    indexExtensions = extensions,
    containWithinRoot = false,
} = {}) => {
    const clean = rawSpec.split(/[?#]/)[0];
    if (!clean) return null;
    const alias = PATH_ALIASES.find(([prefix]) => clean.startsWith(prefix));
    if (!alias && !clean.startsWith('.')) return null;
    const fromAbs = path.isAbsolute(fromFile) ? fromFile : path.join(root, fromFile);
    const base = alias
        ? path.resolve(root, alias[1], clean.slice(alias[0].length))
        : path.resolve(path.dirname(fromAbs), clean);
    const relBase = toPosix(path.relative(root, base));
    if (containWithinRoot && (relBase.startsWith('..') || path.isAbsolute(relBase))) return null;
    if (isFile(base)) return relBase;
    for (const ext of extensions) {
        if (isFile(base + ext)) return toPosix(path.relative(root, base + ext));
    }
    const stripped = base.replace(/\.(?:[cm]?[tj]sx?)$/, '');
    if (stripped !== base) {
        for (const ext of strippedExtensions) {
            if (isFile(stripped + ext)) return toPosix(path.relative(root, stripped + ext));
        }
    }
    for (const ext of indexExtensions) {
        const idx = path.join(base, `index${ext}`);
        if (isFile(idx)) return toPosix(path.relative(root, idx));
    }
    return null;
};

module.exports = { walk, resolveSpecifier, PATH_ALIASES };
