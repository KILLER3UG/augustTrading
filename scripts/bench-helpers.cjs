/**
 * bench-helpers: what the benchmarks on past data share: reading `--anchor`, writing the result file, and the rows for
 * a paired bootstrap.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ARTIFACT_DIR = path.join(ROOT, '.probe-artifacts');

/**
 * `--anchor` as epoch ms. Only digits means ms, anything else is a date. Text that is neither stops the run. `name` is
 * shown in the error.
 */
const resolveAnchor = (value, name) => {
    if (value === undefined) return Date.now();
    const parsed = /^\d+$/.test(String(value)) ? Number(value) : Date.parse(value);
    if (!Number.isFinite(parsed)) {
        console.error(`${name}: --anchor needs an ISO date or epoch ms, got "${value}"`);
        process.exit(1);
    }
    return parsed;
};

/**
 * Write a result file under `.probe-artifacts`, also in a subfolder (`agent-eval/agent-eval`). Returns its path in the
 * repo, or null when it failed. That never stops the run.
 */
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

/** Map of `key` (usually `sample`) to `value`, for the rows that `keep` accepts. */
const pairRows = (rows, value, { key = 'sample', keep } = {}) => new Map(
    (keep ? rows.filter(keep) : rows).map(r => [r[key], value(r)]),
);

module.exports = { resolveAnchor, writeArtifact, pairRows };
