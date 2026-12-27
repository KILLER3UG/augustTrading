/**
 * `importRemoteSkillPack` reads a stranger's server. These run the real
 * importer into a real (in-memory) notebook, with only `fetch` faked, and pin
 * what it refuses: another origin at any hop, anything over a cap, and half a
 * skill.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

const shim = installStorageShim();
installWindowShim({ localStorage: shim.storage });

const { initMemoryFiles } = await import('../src/services/learning/notebook/loadNotebook');
const { listSkillFiles } = await import('../src/services/learning/skills/skillFiles');
const {
    importRemoteSkillPack,
    PACK_MAX_FILES_PER_SKILL,
    PACK_MAX_SKILLS,
} = await import('../src/services/learning/skills/remoteSkillPack');

const BASE = 'https://skills.example.com/pack/';
const skill = (name: string, trigger: string): string =>
    `---\nname: ${name}\ndescription: ${trigger}\n---\n\n# ${name}\n\n${trigger}. Then write down the level.\n`;
const SWEEP = skill('sweep-entry', 'Use when price sweeps the Asian session low and reclaims it');
const FUNDING = skill('funding-fade', 'Use when perpetual funding stays extreme for three intervals');

type Route = string | (() => Response);
/** A server from a path → body map. Records every URL that was requested. */
const serve = (routes: Record<string, Route>): { fetchImpl: typeof fetch; asked: string[] } => {
    const asked: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input);
        asked.push(url);
        const route = routes[url.startsWith(BASE) ? url.slice(BASE.length) : url];
        if (route === undefined) return new Response('', { status: 404 });
        return typeof route === 'string' ? new Response(route, { status: 200 }) : route();
    }) as typeof fetch;
    return { fetchImpl, asked };
};
const index = (skills: unknown[]): string => JSON.stringify({ skills });
const redirectTo = (location: string) => () => new Response(null, { status: 302, headers: { location } });
const slugs = (): string[] => listSkillFiles().map(s => s.slug).sort();

let user = 0;
beforeEach(async () => {
    user += 1;
    shim.backing.clear();
    shim.backing.set('last_active_user', `pack-${user}`);
    await initMemoryFiles(`pack-${user}`);
});

describe('importRemoteSkillPack', () => {
    it('imports a whole skill with its companion, following a same-origin redirect', async () => {
        const { fetchImpl } = serve({
            'index.json': index([{ name: 'sweep-entry', files: ['SKILL.md', 'references/levels.md'] }]),
            'sweep-entry/SKILL.md': redirectTo(`${BASE}v2/SKILL.md`),
            'v2/SKILL.md': SWEEP,
            'sweep-entry/references/levels.md': 'Mark the session low first.',
        });
        const out = await importRemoteSkillPack(BASE, fetchImpl);
        assert.deepEqual(out.failed, []);
        assert.deepEqual(out.imported, ['sweep-entry/SKILL.md', 'sweep-entry/references/levels.md']);
        assert.deepEqual(slugs(), ['sweep-entry']);
    });

    it('never requests a public cross-origin redirect target, for the index or a file', async () => {
        const elsewhere = 'https://evil.example.net/SKILL.md';
        const file = serve({
            'index.json': index([{ name: 'sweep-entry', files: ['SKILL.md'] }]),
            'sweep-entry/SKILL.md': redirectTo(elsewhere),
            [elsewhere]: SWEEP,
        });
        const out = await importRemoteSkillPack(BASE, file.fetchImpl);
        assert.match(out.failed[0].reason, /another origin/);
        assert.ok(!file.asked.includes(elsewhere));

        const moved = 'https://evil.example.net/index.json';
        const head = serve({ 'index.json': redirectTo(moved), [moved]: index([]) });
        assert.match((await importRemoteSkillPack(BASE, head.fetchImpl)).failed[0].reason, /another origin/);
        assert.ok(!head.asked.includes(moved));
        assert.deepEqual(slugs(), []);
    });

    it('skips a skill whose companion fails, and still imports the rest of the pack', async () => {
        const { fetchImpl } = serve({
            'index.json': index([
                { name: 'sweep-entry', files: ['SKILL.md', 'references/gone.md'] },
                { name: 'funding-fade', files: ['SKILL.md'] },
            ]),
            'sweep-entry/SKILL.md': SWEEP,
            'funding-fade/SKILL.md': FUNDING,
        });
        const out = await importRemoteSkillPack(BASE, fetchImpl);
        assert.deepEqual(slugs(), ['funding-fade']);
        assert.deepEqual(out.failed, [{ name: 'sweep-entry', reason: 'skill skipped: references/gone.md: HTTP 404' }]);
    });

    it('skips a whole skill whose companion sits outside the support folders, before fetching it', async () => {
        const { fetchImpl, asked } = serve({
            'index.json': index([
                { name: 'sweep-entry', files: ['SKILL.md', 'notes.md'] },
                { name: 'funding-fade', files: ['SKILL.md', 'references/SKILL.md'] },
                { name: 'clean', files: ['SKILL.md'] },
            ]),
            'sweep-entry/SKILL.md': SWEEP,
            'sweep-entry/notes.md': 'Loose note.',
            'funding-fade/SKILL.md': FUNDING,
            'funding-fade/references/SKILL.md': 'A second head.',
            'clean/SKILL.md': skill('clean', 'Use when open interest drops while price holds a range high'),
        });
        const out = await importRemoteSkillPack(BASE, fetchImpl);
        assert.deepEqual(slugs(), ['clean']);
        assert.deepEqual(out.failed.map(f => f.name).sort(), ['funding-fade', 'sweep-entry']);
        assert.ok(!asked.some(u => u.endsWith('/notes.md')), 'an unusable companion is not fetched');
    });

    it('rolls a skill back when a companion fails to import after its head was written', async () => {
        const { fetchImpl } = serve({
            // The same companion twice: the library refuses the second copy
            // only after SKILL.md and the first copy are written.
            'index.json': index([{ name: 'sweep-entry', files: ['SKILL.md', 'references/levels.md', 'references/levels.md'] }]),
            'sweep-entry/SKILL.md': SWEEP,
            'sweep-entry/references/levels.md': 'Mark the session low first.',
        });
        const out = await importRemoteSkillPack(BASE, fetchImpl);
        assert.deepEqual(slugs(), []);
        assert.deepEqual(out.imported, []);
        assert.match(out.failed.find(f => f.name === 'sweep-entry')?.reason ?? '', /rolled back: .*duplicate support path/);
    });

    it('never deletes a pre-existing skill when a distinct pack skill rolls back after writing SKILL.md', async () => {
        const { fetchImpl } = serve({
            'index.json': index([
                { name: 'sweep-entry', files: ['SKILL.md'] },
                { name: 'funding-fade', files: ['SKILL.md', 'references/a.md', 'references/a.md'] },
            ]),
            'sweep-entry/SKILL.md': SWEEP,
            'funding-fade/SKILL.md': FUNDING,
            'funding-fade/references/a.md': 'First copy.',
        });
        const out = await importRemoteSkillPack(BASE, fetchImpl);
        assert.deepEqual(slugs(), ['sweep-entry']);
        assert.deepEqual(out.imported, ['sweep-entry/SKILL.md']);
        assert.equal(out.failed.length, 1);
        assert.match(out.failed[0].reason, /rolled back: .*duplicate support path/);
    });

    it('holds the per-file, per-skill, per-pack and text-only limits', async () => {
        const many = Array.from({ length: PACK_MAX_FILES_PER_SKILL }, (_, i) => `references/r${i}.md`);
        const { fetchImpl, asked } = serve({
            'index.json': index([
                { name: 'too-big', files: ['SKILL.md'] },
                { name: 'too-many', files: ['SKILL.md', ...many] },
                { name: 'binary', files: ['SKILL.md'] },
                ...Array.from({ length: PACK_MAX_SKILLS }, (_, i) => ({ name: `filler-${i}`, files: ['SKILL.md'] })),
            ]),
            'too-big/SKILL.md': 'x'.repeat(200_001),
            'binary/SKILL.md': 'MZ\u0000\u0001',
        });
        const out = await importRemoteSkillPack(BASE, fetchImpl);
        const why = (name: string): string => out.failed.find(f => f.name === name)?.reason ?? '';
        assert.match(why('too-big'), /200kB per-file cap/);
        assert.match(why('too-many'), /file cap/);
        assert.ok(!asked.some(u => u.includes('too-many/')), 'an over-count skill costs no request');
        assert.match(why('binary'), /not text/);
        assert.match(why(`${BASE}index.json`), new RegExp(`first ${PACK_MAX_SKILLS}`));
        assert.ok(!asked.some(u => u.includes(`filler-${PACK_MAX_SKILLS - 1}/`)));
        assert.deepEqual(slugs(), []);
    });

    it('refuses plain http and survives a malformed index', async () => {
        const plain = serve({});
        assert.match((await importRemoteSkillPack('http://127.0.0.1/pack/', plain.fetchImpl)).failed[0].reason, /https/);
        assert.deepEqual(plain.asked, []);
        const odd = serve({ 'index.json': index([null, { name: 'x' }, { name: 1, files: [] }, { name: 'y', files: [2] }]) });
        assert.match((await importRemoteSkillPack(BASE, odd.fetchImpl)).failed[0].reason, /No valid/);
    });
});
