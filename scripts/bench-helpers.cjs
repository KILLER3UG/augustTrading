/**
 * bench-helpers — the pieces the three past-data benchmarks
 * (ablation, learning-benchmark, harness-benchmark) each carried a copy of:
 * the `--anchor` parser, the artifact mkdir/write, and the row map a paired
 * bootstrap consumes.
 *
 * WHY THIS EXISTS. The copies had already started to drift (three spellings
 * of the same anchor error, two shapes of the artifact write), and a
 * benchmark whose anchor parses differently is not reproducing the same
 * population. Nothing here runs a benchmark: the helpers only serve the
 * caller's own main().
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ARTIFACT_DIR = path.join(ROOT, '.probe-artifacts');

/** `--anchor` as epoch ms: an all-digit string is ms, anything else is parsed
 *  as a date (ISO). A value that parses to neither is a run error, never a
 *  silently defaulted anchor. `name` is the script's own prefix in the error. */
const resolveAnchor = (value, name) => {
    if (value === undefined) return Date.now();
    const parsed = /^\d+$/.test(String(value)) ? Number(value) : Date.parse(value);
    if (!Number.isFinite(parsed)) {
        console.error(`${name}: --anchor needs an ISO date or epoch ms, got "${value}"`);
        process.exit(1);
    }
    return parsed;
};

/** Write a benchmark artifact under `.probe-artifacts`; returns its
 *  repo-relative path, or null when the write failed (the artifact is best
 *  effort and never fails the run). A prefix may name a subfolder
 *  (`agent-eval/agent-eval`); it is created. */
const writeArtifact = (prefix, artifact) => {
    const file = path.join(ARTIFACT_DIR, `${prefix}-${Date.now()}.json`);
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(artifact, null, 1));
        return path.relative(ROOT, file);
    } catch {
        return null;
    }
};

/** The [key, value] map a paired bootstrap consumes: rows kept by `keep`
 *  (all when omitted), keyed by `key` (default `sample`), valued by `value`. */
const pairRows = (rows, value, { key = 'sample', keep } = {}) => new Map(
    (keep ? rows.filter(keep) : rows).map(r => [r[key], value(r)]),
);

module.exports = { resolveAnchor, writeArtifact, pairRows };
