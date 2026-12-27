#!/usr/bin/env node
/** repo-scan: the file walk and the import lookup that check-boundaries and check-contracts share. */
'use strict';

const fs = require('fs');
const path = require('path');

const toPosix = (p) => p.replace(/\\/g, '/');

const isFile = (abs) => {
    try { return fs.statSync(abs).isFile(); } catch { return false; }
};

/** Every file under `dir` whose name `accept` allows. Folders named in `skipDirs` are left out. */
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

/** The short import paths of tsconfig.json and vite.config.ts: this prefix means the root folder. */
const PATH_ALIASES = [['@/', 'src/']];

/**
 * The repo path of an import, or null. The caller gives the file endings, because each check looks for others.
 * `containWithinRoot` refuses a path that leaves the repo.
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
