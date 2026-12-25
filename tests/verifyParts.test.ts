/**
 * The gate ladder runs as parallel jobs, so a gate can go missing without any gate
 * going red: a step whose part no job runs is skipped, and a skipped step is green.
 * These hold the action, the job matrix and the render lanes to one list.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
interface Step { name: string; if?: string; run: string }
interface Job {
    uses?: string;
    needs?: string[];
    if?: string;
    permissions?: { contents?: string };
    strategy?: { matrix: { part: string[] } };
    steps?: Step[];
}
const yaml = require('js-yaml') as { load: (text: string) => unknown };
const { RENDER_LANES } = require('../scripts/render-lanes.cjs') as { RENDER_LANES: string[] };
const load = <T>(file: string): T => yaml.load(fs.readFileSync(file, 'utf8')) as T;
const jobs = (file: string): Record<string, Job> => load<{ jobs: Record<string, Job> }>(file).jobs;

const steps = load<{ runs: { steps: Step[] } }>('.github/actions/verify/action.yml').runs.steps;
const matrix = jobs('.github/workflows/verify.yml').part!.strategy!.matrix.part;
const release = jobs('.github/workflows/release.yml');

/** The parts that run a step, read from its `if`. */
const partsOf = (condition = ''): string[] => [
    ...[...condition.matchAll(/inputs\.part == '([^']+)'/g)].map(m => m[1]!),
    ...(/startsWith\(inputs\.part, 'render-'\)/.test(condition) ? RENDER_LANES.map(l => `render-${l}`) : []),
];

describe('the parallel gate ladder', () => {
    it('runs every step of the verify action in some job', () => {
        assert.ok(steps.length >= 20, `only ${steps.length} steps — the ladder shrank`);
        for (const step of steps) {
            const parts = partsOf(step.if);
            assert.ok(parts.length > 0, `"${step.name}" names no part, so it runs in every job or in none`);
            for (const part of parts) assert.ok(matrix.includes(part), `"${step.name}" needs part "${part}", which verify.yml does not run`);
        }
    });

    it('has no job that runs nothing, which would be green', () => {
        const used = new Set(steps.flatMap(s => partsOf(s.if)));
        for (const part of matrix) assert.ok(used.has(part), `part "${part}" matches no step`);
    });

    it('runs every render lane', () => {
        assert.deepEqual(matrix.filter(p => p.startsWith('render-')), RENDER_LANES.map(l => `render-${l}`));
        const probe = fs.readFileSync('scripts/render-probe.cjs', 'utf8');
        const guarded = new Set([...probe.matchAll(/if \(inLane\('([a-z]+)'\)\) \{/g)].map(m => m[1]!));
        assert.deepEqual([...guarded].sort(), [...RENDER_LANES].sort());
    });

    it('runs the read-only gates verify:fast runs, and the ones only CI has', () => {
        const all = steps.map(s => s.run);
        const local = fs.readFileSync('scripts/verify-fast.cjs', 'utf8').match(/ALL_GATES = \[([\s\S]*?)\]/)![1]!;
        const gates = [...local.matchAll(/'([^']+)'/g)].map(m => `npm run ${m[1]}`);
        assert.ok(gates.length >= 9);
        gates.push('cargo test --locked -p august-core -p august-runtime -p august-cli', 'npm run build', 'npm run boot-probe');
        for (const gate of gates) assert.ok(all.some(run => run.trim() === gate), `CI does not run "${gate}"`);
        assert.ok(all.some(run => /PROBE_LANE=.* npm run render-probe$/.test(run.trim())));
    });

    it('publishes only after the gates and the package are green, and only from a tag', () => {
        assert.deepEqual(release.publish!.needs, ['verify', 'package']);
        assert.equal(release.publish!.if, undefined, 'a condition here could run publish past a red gate');
        assert.equal(release.verify!.uses, './.github/workflows/verify.yml');
        const writers = Object.entries(release).filter(([, job]) => job.permissions?.contents === 'write').map(([name]) => name);
        assert.deepEqual(writers, ['publish']);
        const publish = release.publish!.steps!.at(-1)!;
        assert.match(publish.run, /gh release create/);
        assert.equal(publish.if, "startsWith(github.ref, 'refs/tags/v')");
    });
});
