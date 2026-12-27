#!/usr/bin/env node
/**
 * Checks that every `run:` step of several lines in a Windows job, or in a shared action, names its `shell:`. Without
 * it, Ubuntu uses bash and Windows pwsh, so a bash `if` works in one and fails in the other, at the end of a long
 * release. A single command works in both and is not checked.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const WORKFLOWS = path.join(__dirname, '..', '.github', 'workflows');
const ACTIONS = path.join(__dirname, '..', '.github', 'actions');

/** Windows runners. One given by an expression may be Windows too (verify.yml). */
const isWindowsRunner = (runsOn) => {
    const labels = Array.isArray(runsOn) ? runsOn : [runsOn];
    return labels.some(l => typeof l === 'string' && /^windows|\$\{\{/i.test(l));
};

/**
 * One message per problem.
 * @param {string} [dir] Workflow directory. Parameterised so the test can
 *  point this at a fixture containing a deliberate offender — without
 *   that, the guard is only ever exercised against files that already
 *   pass, which is exactly the shape of a gate that silently rots into
 *   a no-op.
 * @returns {string[]} One message per violation; empty means clean.
 */
const check = (dir = WORKFLOWS) => {
    const problems = [];
    const files = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f))
        : [];

    for (const file of files) {
        const full = path.join(dir, file);
        let doc;
        try {
            doc = yaml.load(fs.readFileSync(full, 'utf8'));
        } catch (e) {
            problems.push(`${file}: could not parse (${e.message})`);
            continue;
        }
        if (!doc || typeof doc !== 'object') continue;
        const jobs = doc.jobs || {};
        for (const [jobName, job] of Object.entries(jobs)) {
            if (!job || !isWindowsRunner(job['runs-on'])) continue;
            for (const [i, step] of (job.steps || []).entries()) {
                if (!step || typeof step.run !== 'string') continue;
                if (step.shell) continue;
                // A single-line run is shell-agnostic in practice; the whole
                // point is the multi-line block where syntax is chosen.
                if (step.run.trim().split('\n').length < 2) continue;
                const where = step.name ? `"${step.name}"` : `step ${i}`;
                problems.push(
                    `${file} → job "${jobName}" → ${where}: a multi-line \`run:\` on a windows runner with no \`shell:\`. `
                    + 'It will execute under pwsh, so POSIX syntax (if [ … ]; then, fi, &&, $VAR assignments) fails there '
                    + 'while passing in the ubuntu workflows. Add `shell: pwsh` (or `shell: bash`) explicitly.',
                );
            }
        }
    }
    return problems;
};

/** Shared actions run on Ubuntu and Windows, so their steps must always name the shell. */
const checkActions = (dir = ACTIONS) => {
    const problems = [];
    if (!fs.existsSync(dir)) return problems;
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) { walk(p); continue; }
            if (!/^action\.ya?ml$/.test(e.name)) continue;
            const rel = path.relative(path.join(__dirname, '..'), p);
            let doc;
            try {
                doc = yaml.load(fs.readFileSync(p, 'utf8'));
            } catch (err) {
                problems.push(`${rel}: could not parse (${err.message})`);
                continue;
            }
            const steps = doc?.runs?.steps || [];
            for (const [i, step] of steps.entries()) {
                if (!step || typeof step.run !== 'string') continue;
                if (step.shell) continue;
                if (step.run.trim().split('\n').length < 2) continue;
                const where = step.name ? `"${step.name}"` : `step ${i}`;
                problems.push(
                    `${rel} → ${where}: a multi-line \`run:\` with no \`shell:\`. `
                    + 'This action runs on both ubuntu (CI) and windows (release), so the shell is never '
                    + 'the runner default by luck. Add `shell: bash`.',
                );
            }
        }
    };
    walk(dir);
    return problems;
};

const problems = [...check(), ...checkActions()];
if (problems.length > 0) {
    console.error('[workflow-shells] FAIL — a step does not declare its shell:\n');
    for (const p of problems) console.error('  • ' + p);
    console.error('\nSee scripts/check-workflow-shells.cjs for why this fails a release, not a PR.');
    process.exit(1);
}
console.log('[workflow-shells] OK — every multi-line run: in a windows job and in a composite action declares its shell.');
module.exports = { check, checkActions };
